package day2

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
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
	answer func(ctx context.Context, args []string) ([]byte, error)
}

func (f *stdoutFake) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	f.calls = append(f.calls, stdoutCall{"Run " + name, args})
	return nil, errors.New("Run is not how the report is read")
}

func (f *stdoutFake) RunStdout(ctx context.Context, name string, args ...string) ([]byte, error) {
	f.calls = append(f.calls, stdoutCall{name, args})
	return f.answer(ctx, args)
}

type exitStatus int

func (e exitStatus) Error() string { return fmt.Sprintf("exit status %d", int(e)) }
func (e exitStatus) ExitCode() int { return int(e) }

const (
	psBackendUp   = `{"Service":"backend","State":"running"}` + "\n" + `{"Service":"caddy","State":"running"}` + "\n"
	psBackendDown = `[{"Service":"backend","State":"exited"},{"Service":"caddy","State":"running"}]`
	backendImage  = "projectachilles-backend"
	noOrgs        = `{"ok":true,"organizations":[],"unscopedRows":0}`
)

// reportFake answers ps with ps, the image question with the backend
// image (present), and the report with (out, err).
func reportFake(ps string, out string, err error) *stdoutFake {
	return &stdoutFake{answer: func(_ context.Context, args []string) ([]byte, error) {
		switch {
		case slicesHas(args, "ps"):
			return []byte(ps), nil
		case slicesHas(args, "config"):
			return []byte(backendImage + "\n"), nil
		case slicesHas(args, "inspect"):
			return []byte("sha256:0123\n"), nil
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

// The backend is not running: the image is looked for without asking
// Compose to make it, then the report runs in a one-off container that
// never pulls.
func TestReadOrgReportRunWhenTheBackendIsDown(t *testing.T) {
	repo := t.TempDir()
	file := filepath.Join(repo, "docker-compose.server.yml")
	for _, ps := range []string{"", "[]", psBackendDown} {
		f := reportFake(ps, noOrgs, nil)
		if _, err := ReadOrgReport(context.Background(), Deps{Cmd: f, RepoDir: repo}); err != nil {
			t.Fatal(err)
		}
		want := []stdoutCall{
			{"docker", []string{"compose", "-f", file, "ps", "--format", "json"}},
			{"docker", []string{"compose", "-f", file, "config", "--images", "backend"}},
			{"docker", []string{"image", "inspect", "--format", "{{.Id}}", "--", backendImage}},
			{"docker", []string{"compose", "-f", file, "run", "--rm", "--no-deps", "--pull", "never", "-T", "backend", "node", "dist/scripts/orgReport.js"}},
		}
		if !reflect.DeepEqual(f.calls, want) {
			t.Fatalf("ps %q: calls = %q\nwant %q", ps, f.calls, want)
		}
	}
}

// The image is not there (or Compose cannot name it): no run, which would
// build it.
func TestReadOrgReportImageMissing(t *testing.T) {
	for name, answer := range map[string]func(args []string) ([]byte, error){
		"inspect: no such image": func(args []string) ([]byte, error) {
			if slicesHas(args, "inspect") {
				return nil, exitStatus(1)
			}
			return []byte(backendImage + "\n"), nil
		},
		"config fails": func(args []string) ([]byte, error) { return nil, exitStatus(15) },
		"config names nothing": func(args []string) ([]byte, error) {
			return []byte("\n"), nil
		},
		"config names two": func(args []string) ([]byte, error) {
			return []byte("a\nb\n"), nil
		},
	} {
		f := &stdoutFake{answer: func(_ context.Context, args []string) ([]byte, error) {
			if slicesHas(args, "ps") {
				return []byte(psBackendDown), nil
			}
			if slicesHas(args, "run") {
				return []byte(noOrgs), nil
			}
			return answer(args)
		}}
		_, err := ReadOrgReport(context.Background(), Deps{Cmd: f, RepoDir: t.TempDir()})
		if !errors.Is(err, ErrBackendImageMissing) {
			t.Errorf("%s: err = %v, want ErrBackendImageMissing", name, err)
		}
		for _, c := range f.calls {
			if slicesHas(c.args, "run") {
				t.Errorf("%s: run was called: %q", name, f.calls)
			}
		}
	}
}

// ps itself fails: Docker or Compose is not answering. Nothing else runs.
func TestReadOrgReportDockerNotAnswering(t *testing.T) {
	for name, psErr := range map[string]error{
		"exits non-zero": exitStatus(1),
		"cannot start":   errors.New(`exec: "docker": executable file not found in $PATH`),
	} {
		f := &stdoutFake{answer: func(_ context.Context, args []string) ([]byte, error) {
			if slicesHas(args, "ps") {
				return nil, psErr
			}
			return []byte(noOrgs), nil
		}}
		_, err := ReadOrgReport(context.Background(), Deps{Cmd: f, RepoDir: t.TempDir()})
		if !errors.Is(err, ErrDockerNotAnswering) || len(f.calls) != 1 {
			t.Errorf("%s: err = %v, calls %q", name, err, f.calls)
		}
	}
}

// The docker calls share one deadline; a cancel of the caller's context is
// a cancel, not a timeout.
func TestReadOrgReportDeadline(t *testing.T) {
	block := func(stage string) *stdoutFake {
		base := reportFake(psBackendDown, noOrgs, nil)
		return &stdoutFake{answer: func(ctx context.Context, args []string) ([]byte, error) {
			if slicesHas(args, stage) {
				<-ctx.Done()
				return nil, exitStatus(-1) // killed
			}
			return base.answer(ctx, args)
		}}
	}
	for _, stage := range []string{"ps", "config", "inspect", "run"} {
		f := block(stage)
		start := time.Now()
		_, err := ReadOrgReport(context.Background(), Deps{Cmd: f, RepoDir: t.TempDir(), OrgReportTimeout: 30 * time.Millisecond})
		if !errors.Is(err, ErrOrgReportTimeout) {
			t.Errorf("%s blocks: err = %v, want ErrOrgReportTimeout", stage, err)
		}
		if time.Since(start) > 5*time.Second {
			t.Errorf("%s blocks: the deadline did not end it", stage)
		}
		last := f.calls[len(f.calls)-1]
		if !slicesHas(last.args, stage) {
			t.Errorf("%s blocks: something ran after it: %q", stage, f.calls)
		}
	}
	// Ctrl-C: the caller's context ends first.
	ctx, cancel := context.WithCancel(context.Background())
	f := &stdoutFake{answer: func(c context.Context, args []string) ([]byte, error) {
		cancel()
		<-c.Done()
		return nil, exitStatus(-1)
	}}
	if _, err := ReadOrgReport(ctx, Deps{Cmd: f, RepoDir: t.TempDir()}); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: err = %v, want context.Canceled", err)
	}
	// The default deadline is two minutes.
	if orgReportTimeout(Deps{}) != 2*time.Minute {
		t.Errorf("default deadline %v", orgReportTimeout(Deps{}))
	}
}

// After a successful ps, the report fails with no output (Node writes
// "Cannot find module" on standard error, which is not read: an image older
// than the script), or cannot be started: ErrOrgReportUnavailable (the
// caller says to upgrade first).
func TestReadOrgReportUnavailable(t *testing.T) {
	for name, tc := range map[string]struct {
		out string
		err error
	}{
		"cannot start":        {"", errors.New(`exec: "docker": executable file not found in $PATH`)},
		"non-zero, no output": {"", exitStatus(1)},
		"non-zero, blank":     {" \n", exitStatus(1)},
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
