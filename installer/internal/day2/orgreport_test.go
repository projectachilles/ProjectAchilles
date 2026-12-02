package day2

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// stdoutCall is one call a stdoutFake answered.
type stdoutCall struct {
	name string
	args []string
}

// stdoutFake is a Cmd that also answers RunStdout, the way the organization
// report is read: standard output alone.
type stdoutFake struct {
	calls  []stdoutCall
	answer func(args []string) ([]byte, error)
}

func (f *stdoutFake) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	f.calls = append(f.calls, stdoutCall{"Run " + name, args})
	return nil, errors.New("Run is not how the report is read")
}

func (f *stdoutFake) RunStdout(_ context.Context, name string, args ...string) ([]byte, error) {
	f.calls = append(f.calls, stdoutCall{name, args})
	return f.answer(args)
}

type exitStatus int

func (e exitStatus) Error() string { return fmt.Sprintf("exit status %d", int(e)) }
func (e exitStatus) ExitCode() int { return int(e) }

const psBackendUp = `{"Service":"backend","State":"running"}` + "\n" + `{"Service":"caddy","State":"running"}` + "\n"

// reportFake answers ps with ps and the report with (out, err).
func reportFake(ps string, out string, err error) *stdoutFake {
	return &stdoutFake{answer: func(args []string) ([]byte, error) {
		if slicesHas(args, "ps") {
			return []byte(ps), nil
		}
		return []byte(out), err
	}}
}

func slicesHas(s []string, v string) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}

func TestReadOrgReportExecWhenTheBackendRuns(t *testing.T) {
	repo := t.TempDir()
	f := reportFake(psBackendUp, `{"ok":true,"organizations":[{"id":"org_a","rows":3,"settings":true}],"unscopedRows":2}`+"\n", nil)
	got, err := ReadOrgReport(context.Background(), Deps{Cmd: f, RepoDir: repo})
	if err != nil {
		t.Fatal(err)
	}
	if want := (OrgReport{Organizations: []OrgEntry{{ID: "org_a", Rows: 3, Settings: true}}, UnscopedRows: 2}); !reflect.DeepEqual(got, want) {
		t.Fatalf("report = %+v, want %+v", got, want)
	}
	file := filepath.Join(repo, "docker-compose.server.yml")
	want := []stdoutCall{
		{"docker", []string{"compose", "-f", file, "ps", "--format", "json"}},
		{"docker", []string{"compose", "-f", file, "exec", "-T", "backend", "node", "dist/scripts/orgReport.js"}},
	}
	if !reflect.DeepEqual(f.calls, want) {
		t.Fatalf("calls = %q\nwant %q", f.calls, want)
	}
}

func TestReadOrgReportRunWhenTheBackendIsDown(t *testing.T) {
	repo := t.TempDir()
	for _, ps := range []string{"", `[{"Service":"backend","State":"exited"},{"Service":"caddy","State":"running"}]`} {
		f := reportFake(ps, `{"ok":true,"organizations":[],"unscopedRows":0}`, nil)
		if _, err := ReadOrgReport(context.Background(), Deps{Cmd: f, RepoDir: repo}); err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(repo, "docker-compose.server.yml")
		if want := []string{"compose", "-f", file, "run", "--rm", "--no-deps", "-T", "backend", "node", "dist/scripts/orgReport.js"}; len(f.calls) != 2 || !reflect.DeepEqual(f.calls[1].args, want) {
			t.Fatalf("ps %q: calls = %q", ps, f.calls)
		}
	}
	// ps itself fails (the daemon is down): the run form is tried.
	f := &stdoutFake{answer: func(args []string) ([]byte, error) {
		if slicesHas(args, "ps") {
			return nil, exitStatus(1)
		}
		return []byte(`{"ok":true,"organizations":[],"unscopedRows":0}`), nil
	}}
	if _, err := ReadOrgReport(context.Background(), Deps{Cmd: f, RepoDir: repo}); err != nil || len(f.calls) != 2 || !slicesHas(f.calls[1].args, "run") {
		t.Fatalf("ps failed: %v %q", err, f.calls)
	}
}

// The script is missing from the image, or the command cannot be started:
// ErrOrgReportUnavailable (the caller says to upgrade first).
func TestReadOrgReportUnavailable(t *testing.T) {
	for name, tc := range map[string]struct {
		out string
		err error
	}{
		"cannot start":        {"", errors.New(`exec: "docker": executable file not found in $PATH`)},
		"non-zero, no output": {"", exitStatus(1)},
		"non-zero, blank":     {" \n", exitStatus(1)},
		"module not found":    {"Error: Cannot find module '/app/dist/scripts/orgReport.js'\n", exitStatus(1)},
		"module code":         {"code: 'ERR_MODULE_NOT_FOUND'\n", exitStatus(1)},
	} {
		_, err := ReadOrgReport(context.Background(), Deps{Cmd: reportFake(psBackendUp, tc.out, tc.err), RepoDir: t.TempDir()})
		if !errors.Is(err, ErrOrgReportUnavailable) {
			t.Errorf("%s: err = %v, want ErrOrgReportUnavailable", name, err)
		}
	}
}

func category(err error) string {
	var re *OrgReportError
	if !errors.As(err, &re) {
		return fmt.Sprintf("not an OrgReportError: %v", err)
	}
	return re.Category
}

func TestReadOrgReportFailures(t *testing.T) {
	for name, tc := range map[string]struct {
		out  string
		err  error
		want string
	}{
		"database_unreadable": {`{"ok":false,"error":"database_unreadable"}` + "\n", exitStatus(1), "database_unreadable"},
		"settings_unreadable": {`{"ok":false,"error":"settings_unreadable"}` + "\n", exitStatus(1), "settings_unreadable"},
		"unexpected":          {`{"ok":false,"error":"unexpected"}` + "\n", exitStatus(1), "unexpected"},
		"unknown category":    {`{"ok":false,"error":"\u001b[31mboom"}`, exitStatus(1), "unreadable answer"},
		"ok false, exit 0":    {`{"ok":false}`, nil, "unreadable answer"},
		"empty, exit 0":       {"", nil, "unreadable answer"},
		"blank, exit 0":       {"\n", nil, "unreadable answer"},
		"two lines":           {`{"ok":true,"organizations":[],"unscopedRows":0}` + "\n" + `{"ok":true,"organizations":[],"unscopedRows":0}` + "\n", nil, "unreadable answer"},
		"not JSON":            {"hello\n", nil, "unreadable answer"},
		"an array":            {`[{"ok":true}]`, nil, "unreadable answer"},
		"null":                {"null", nil, "unreadable answer"},
		"ok is a string":      {`{"ok":"true","organizations":[],"unscopedRows":0}`, nil, "unreadable answer"},
		"ok missing":          {`{"organizations":[],"unscopedRows":0}`, nil, "unreadable answer"},
		"orgs missing":        {`{"ok":true,"unscopedRows":0}`, nil, "unreadable answer"},
		"orgs null":           {`{"ok":true,"organizations":null,"unscopedRows":0}`, nil, "unreadable answer"},
		"orgs an object":      {`{"ok":true,"organizations":{},"unscopedRows":0}`, nil, "unreadable answer"},
		"org null":            {`{"ok":true,"organizations":[null],"unscopedRows":0}`, nil, "unreadable answer"},
		"id a number":         {`{"ok":true,"organizations":[{"id":7,"rows":1,"settings":false}],"unscopedRows":0}`, nil, "unreadable answer"},
		"id missing":          {`{"ok":true,"organizations":[{"rows":1,"settings":false}],"unscopedRows":0}`, nil, "unreadable answer"},
		"rows negative":       {`{"ok":true,"organizations":[{"id":"a","rows":-1,"settings":false}],"unscopedRows":0}`, nil, "unreadable answer"},
		"rows fractional":     {`{"ok":true,"organizations":[{"id":"a","rows":1.5,"settings":false}],"unscopedRows":0}`, nil, "unreadable answer"},
		"rows a string":       {`{"ok":true,"organizations":[{"id":"a","rows":"1","settings":false}],"unscopedRows":0}`, nil, "unreadable answer"},
		"settings missing":    {`{"ok":true,"organizations":[{"id":"a","rows":1}],"unscopedRows":0}`, nil, "unreadable answer"},
		"settings a string":   {`{"ok":true,"organizations":[{"id":"a","rows":1,"settings":"yes"}],"unscopedRows":0}`, nil, "unreadable answer"},
		"unscoped missing":    {`{"ok":true,"organizations":[]}`, nil, "unreadable answer"},
		"unscoped negative":   {`{"ok":true,"organizations":[],"unscopedRows":-2}`, nil, "unreadable answer"},
		"unscoped too large":  {`{"ok":true,"organizations":[],"unscopedRows":1e40}`, nil, "unreadable answer"},
		"trailing garbage":    {`{"ok":true,"organizations":[],"unscopedRows":0} x`, nil, "unreadable answer"},
		"ok but exit 1":       {`{"ok":true,"organizations":[],"unscopedRows":0}`, exitStatus(1), "unreadable answer"},
	} {
		_, err := ReadOrgReport(context.Background(), Deps{Cmd: reportFake(psBackendUp, tc.out, tc.err), RepoDir: t.TempDir()})
		if got := category(err); got != tc.want {
			t.Errorf("%s: category %q, want %q", name, got, tc.want)
		}
		if err != nil && strings.Contains(err.Error(), "\x1b") {
			t.Errorf("%s: a control character in the error: %q", name, err)
		}
	}
}

// Unknown fields are fine; ids are kept exactly as reported, never interpreted.
func TestReadOrgReportKeepsIDsAsTheyAre(t *testing.T) {
	out := `{"ok":true,"extra":1,"organizations":[{"id":"","rows":0,"settings":true,"x":null},{"id":"default","rows":4,"settings":false},{"id":"a b\u001b","rows":9007199254740991,"settings":false}],"unscopedRows":5}`
	got, err := ReadOrgReport(context.Background(), Deps{Cmd: reportFake(psBackendUp, out+"\r\n", nil), RepoDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	want := OrgReport{Organizations: []OrgEntry{{ID: "", Rows: 0, Settings: true}, {ID: "default", Rows: 4}, {ID: "a b\x1b", Rows: 9007199254740991}}, UnscopedRows: 5}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("report = %+v\nwant %+v", got, want)
	}
}

// The real runner hands back standard output alone: what the program wrote
// on standard error is neither returned nor in the error.
func TestExecCmdRunStdoutDropsStandardError(t *testing.T) {
	out, err := ExecCmd{}.RunStdout(context.Background(), "sh", "-c", "echo out; echo hidden-stderr-text >&2; exit 3")
	if string(out) != "out\n" {
		t.Fatalf("stdout = %q", out)
	}
	var ec interface{ ExitCode() int }
	if !errors.As(err, &ec) || ec.ExitCode() != 3 {
		t.Fatalf("err = %v, want exit status 3", err)
	}
	if strings.Contains(err.Error(), "hidden-stderr-text") {
		t.Fatalf("standard error in the error: %v", err)
	}
	if _, err := (ExecCmd{}).RunStdout(context.Background(), "/nonexistent/achilles-no-such-program"); err == nil || errors.As(err, &ec) {
		t.Fatalf("a program that cannot start: %v", err)
	}
}
