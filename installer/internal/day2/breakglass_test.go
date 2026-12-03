package day2

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const (
	bgHost  = "Achilles.Corp.Example.com"
	bgToken = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde" // 43 characters
	bgURL   = "https://achilles.corp.example.com/api/auth/break-glass?t=" + bgToken
	bgLink  = `{"ok":true,"url":"` + bgURL + `","expiresAt":"2026-12-02T10:15:30.123Z","sessionMinutes":60}` + "\n"
	bgEnd   = `{"ok":true,"ended":2,"linksCancelled":1}` + "\n"
)

func TestBreakGlassTokenFixtureIs43Characters(t *testing.T) {
	if len(bgToken) != 43 {
		t.Fatalf("fixture token has %d characters", len(bgToken))
	}
}

func bgDeps(f *stdoutFake, repo string) Deps {
	return Deps{Cmd: f, RepoDir: repo, Host: bgHost}
}

// scriptFake answers ps with ps and the script with (out, err).
func scriptFake(ps, out string, err error) *stdoutFake {
	return &stdoutFake{answer: func(_ context.Context, args []string) ([]byte, error) {
		if slicesHas(args, "ps") {
			return []byte(ps), nil
		}
		return []byte(out), err
	}}
}

func bgCategory(err error) string {
	var be *BreakGlassError
	if !errors.As(err, &be) {
		return "not a BreakGlassError: " + errorText(err)
	}
	return be.Category
}

func errorText(err error) string {
	if err == nil {
		return "<nil>"
	}
	return err.Error()
}

func TestBreakGlassLinkRunsTheScriptInTheRunningBackend(t *testing.T) {
	repo := t.TempDir()
	f := scriptFake(psBackendUp, bgLink, nil)
	got, err := BreakGlassLink(context.Background(), bgDeps(f, repo))
	if err != nil {
		t.Fatal(err)
	}
	wantAt := time.Date(2026, 12, 2, 10, 15, 30, 123000000, time.UTC)
	if got.URL != bgURL || !got.ExpiresAt.Equal(wantAt) || got.SessionMinutes != 60 {
		t.Fatalf("link = %+v", got)
	}
	file := filepath.Join(repo, "docker-compose.server.yml")
	want := []stdoutCall{
		{"docker", []string{"compose", "-f", file, "ps", "--format", "json"}},
		{"docker", []string{"compose", "-f", file, "exec", "-T", "backend", "node", "dist/scripts/breakGlass.js"}},
	}
	if !reflect.DeepEqual(f.calls, want) {
		t.Fatalf("calls = %q\nwant %q", f.calls, want)
	}
}

func TestEndBreakGlassRunsTheScriptWithEnd(t *testing.T) {
	repo := t.TempDir()
	f := scriptFake(psBackendUp, bgEnd, nil)
	got, err := EndBreakGlass(context.Background(), bgDeps(f, repo))
	if err != nil {
		t.Fatal(err)
	}
	if got != (EndResult{Ended: 2, LinksCancelled: 1}) {
		t.Fatalf("result = %+v", got)
	}
	file := filepath.Join(repo, "docker-compose.server.yml")
	want := []stdoutCall{
		{"docker", []string{"compose", "-f", file, "ps", "--format", "json"}},
		{"docker", []string{"compose", "-f", file, "exec", "-T", "backend", "node", "dist/scripts/breakGlass.js", "--end"}},
	}
	if !reflect.DeepEqual(f.calls, want) {
		t.Fatalf("calls = %q\nwant %q", f.calls, want)
	}
}

// Never `run` for a link: it is useless without a running console.
func TestBreakGlassLinkStoppedBackendIsRefusedWithoutRunningAnythingElse(t *testing.T) {
	for _, ps := range []string{"", "[]", psBackendDown} {
		f := scriptFake(ps, bgLink, nil)
		if _, err := BreakGlassLink(context.Background(), bgDeps(f, t.TempDir())); !errors.Is(err, ErrBackendNotRunning) {
			t.Errorf("ps %q: err = %v", ps, err)
		}
		if len(f.calls) != 1 || !slicesHas(f.calls[0].args, "ps") {
			t.Errorf("ps %q: calls %q, want only ps", ps, f.calls)
		}
	}
}

// --end only writes one table: with the backend stopped it runs in a
// one-off container, once the image is found on this server.
func TestEndBreakGlassRunsInAOneOffContainerWhenTheBackendIsDown(t *testing.T) {
	repo := t.TempDir()
	file := filepath.Join(repo, "docker-compose.server.yml")
	for _, ps := range []string{"", "[]", psBackendDown} {
		f := reportFake(ps, bgEnd, nil)
		got, err := EndBreakGlass(context.Background(), bgDeps(f, repo))
		if err != nil || got != (EndResult{Ended: 2, LinksCancelled: 1}) {
			t.Fatalf("ps %q: %+v, %v", ps, got, err)
		}
		want := []stdoutCall{
			{"docker", []string{"compose", "-f", file, "ps", "--format", "json"}},
			{"docker", []string{"compose", "-f", file, "config", "--images", "backend"}},
			{"docker", []string{"image", "inspect", "--format", "{{.Id}}", "--", backendImage}},
			{"docker", []string{"compose", "-f", file, "run", "--rm", "--no-deps", "--pull", "never", "-T", "backend", "node", "dist/scripts/breakGlass.js", "--end"}},
		}
		if !reflect.DeepEqual(f.calls, want) {
			t.Fatalf("ps %q: calls = %q\nwant %q", ps, f.calls, want)
		}
	}
}

// The image is not there: no run, which would build it.
func TestEndBreakGlassImageMissing(t *testing.T) {
	for name, answer := range map[string]func(args []string) ([]byte, error){
		"inspect: no such image": func(args []string) ([]byte, error) {
			if slicesHas(args, "inspect") {
				return nil, exitStatus(1)
			}
			return []byte(backendImage + "\n"), nil
		},
		"config fails":         func(args []string) ([]byte, error) { return nil, exitStatus(15) },
		"config names nothing": func(args []string) ([]byte, error) { return []byte("\n"), nil },
	} {
		f := &stdoutFake{answer: func(_ context.Context, args []string) ([]byte, error) {
			if slicesHas(args, "ps") {
				return []byte(psBackendDown), nil
			}
			if slicesHas(args, "run") {
				return []byte(bgEnd), nil
			}
			return answer(args)
		}}
		if _, err := EndBreakGlass(context.Background(), bgDeps(f, t.TempDir())); !errors.Is(err, ErrBackendImageMissing) {
			t.Errorf("%s: err = %v", name, err)
		}
		for _, c := range f.calls {
			if slicesHas(c.args, "run") {
				t.Errorf("%s: a run was made: %q", name, f.calls)
			}
		}
	}
}

func TestBreakGlassFailedPsIsDockerNotAnswering(t *testing.T) {
	for name, psErr := range map[string]error{
		"exits non-zero": exitStatus(1),
		"cannot start":   errors.New(`exec: "docker": executable file not found in $PATH`),
	} {
		f := &stdoutFake{answer: func(_ context.Context, args []string) ([]byte, error) {
			if slicesHas(args, "ps") {
				return nil, psErr
			}
			return []byte(bgLink), nil
		}}
		if _, err := BreakGlassLink(context.Background(), bgDeps(f, t.TempDir())); !errors.Is(err, ErrDockerNotAnswering) || len(f.calls) != 1 {
			t.Errorf("link %s: err = %v, calls %q", name, err, f.calls)
		}
		f = &stdoutFake{answer: f.answer}
		if _, err := EndBreakGlass(context.Background(), bgDeps(f, t.TempDir())); !errors.Is(err, ErrDockerNotAnswering) || len(f.calls) != 1 {
			t.Errorf("end %s: err = %v, calls %q", name, err, f.calls)
		}
	}
}

// No output (Node's "Cannot find module" goes to standard error, which is
// not read: an image older than the script), or the call cannot be started.
func TestBreakGlassNoOutputIsUpgradeFirst(t *testing.T) {
	for name, tc := range map[string]struct {
		out string
		err error
	}{
		"cannot start":        {"", errors.New(`exec: "docker": executable file not found in $PATH`)},
		"non-zero, no output": {"", exitStatus(1)},
		"non-zero, blank":     {" \n", exitStatus(1)},
	} {
		if _, err := BreakGlassLink(context.Background(), bgDeps(scriptFake(psBackendUp, tc.out, tc.err), t.TempDir())); !errors.Is(err, ErrBreakGlassUnavailable) {
			t.Errorf("link %s: err = %v", name, err)
		}
		if _, err := EndBreakGlass(context.Background(), bgDeps(scriptFake(psBackendUp, tc.out, tc.err), t.TempDir())); !errors.Is(err, ErrBreakGlassUnavailable) {
			t.Errorf("end %s: err = %v", name, err)
		}
	}
}

func TestBreakGlassPassesOnTheScriptsOwnCategories(t *testing.T) {
	for _, cat := range []string{"not_oidc", "not_ready", "database_unreadable", "unexpected"} {
		out := `{"ok":false,"error":"` + cat + `"}` + "\n"
		_, err := BreakGlassLink(context.Background(), bgDeps(scriptFake(psBackendUp, out, exitStatus(1)), t.TempDir()))
		if got := bgCategory(err); got != cat {
			t.Errorf("link: category %q, want %q", got, cat)
		}
		_, err = EndBreakGlass(context.Background(), bgDeps(scriptFake(psBackendUp, out, exitStatus(1)), t.TempDir()))
		if got := bgCategory(err); got != cat {
			t.Errorf("end: category %q, want %q", got, cat)
		}
	}
	for name, out := range map[string]string{
		"another word":     `{"ok":false,"error":"usage"}`,
		"control chars":    `{"ok":false,"error":"\u001b[31mboom"}`,
		"no error field":   `{"ok":false}`,
		"error not text":   `{"ok":false,"error":3}`,
		"ok false, exit 0": `{"ok":false,"error":"not_oidc"}`,
	} {
		var runErr error = exitStatus(1)
		if name == "ok false, exit 0" {
			runErr = nil
		}
		_, err := BreakGlassLink(context.Background(), bgDeps(scriptFake(psBackendUp, out, runErr), t.TempDir()))
		want := "unreadable answer"
		if name == "ok false, exit 0" {
			want = "not_oidc" // the script's category is kept whatever the exit
		}
		if got := bgCategory(err); got != want {
			t.Errorf("%s: category %q, want %q", name, got, want)
		}
		if err != nil && strings.Contains(err.Error(), "\x1b") {
			t.Errorf("%s: a control character in the error", name)
		}
	}
}

func TestBreakGlassLinkMustBeThisInstalls(t *testing.T) {
	good := "https://achilles.corp.example.com/api/auth/break-glass?t="
	wrap := func(url string) string {
		return `{"ok":true,"url":"` + url + `","expiresAt":"2026-12-02T10:15:30Z","sessionMinutes":60}`
	}
	// The deploy config's own spelling of the host may use capitals.
	if _, err := BreakGlassLink(context.Background(), bgDeps(scriptFake(psBackendUp, wrap(good+bgToken), nil), t.TempDir())); err != nil {
		t.Fatalf("this install's link refused: %v", err)
	}
	for name, url := range map[string]string{
		"a userinfo host":   "https://achilles.corp.example.com@evil.example.net/api/auth/break-glass?t=" + bgToken,
		"another path":      "https://achilles.corp.example.com/api/auth/other?t=" + bgToken,
		"another parameter": good[:len(good)-2] + "u=" + bgToken,
		"a short token":     good + bgToken[:42],
		"a long token":      good + bgToken + "a",
		"an empty token":    good,
		"a bad character":   good + bgToken[:42] + "+",
		"a padded token":    good + bgToken[:42] + "=",
		"a fragment":        good + bgToken + "#x",
		"a trailing space":  good + bgToken + " ",
		"a line feed":       good + bgToken[:20] + `\n` + bgToken[20:],
	} {
		_, err := BreakGlassLink(context.Background(), bgDeps(scriptFake(psBackendUp, wrap(url), nil), t.TempDir()))
		if got := bgCategory(err); got != "unreadable answer" {
			t.Errorf("%s: category %q", name, got)
			continue
		}
		if strings.Contains(err.Error(), bgToken) || strings.Contains(err.Error(), bgToken[:20]) || strings.Contains(err.Error(), "evil") {
			t.Errorf("%s: the refused text is in the error: %q", name, err)
		}
	}
	// No host known: nothing can be this install's.
	f := scriptFake(psBackendUp, wrap(good+bgToken), nil)
	if _, err := BreakGlassLink(context.Background(), Deps{Cmd: f, RepoDir: t.TempDir()}); bgCategory(err) != "unreadable answer" {
		t.Errorf("no host: err = %v", err)
	}
}

func TestBreakGlassLinkStrictJSON(t *testing.T) {
	const ts = `"expiresAt":"2026-12-02T10:15:30Z","sessionMinutes":60`
	u := `"url":"` + bgURL + `"`
	for name, tc := range map[string]struct {
		out string
		err error
	}{
		"two lines":              {bgLink + bgLink, nil},
		"trailing bytes":         {strings.TrimSuffix(bgLink, "\n") + " x", nil},
		"empty, exit 0":          {"", nil},
		"not JSON":               {"hello\n", nil},
		"an array":               {`[{"ok":true}]`, nil},
		"null":                   {"null", nil},
		"ok a string":            {`{"ok":"true",` + u + "," + ts + `}`, nil},
		"ok missing":             {`{` + u + "," + ts + `}`, nil},
		"url missing":            {`{"ok":true,` + ts + `}`, nil},
		"url a number":           {`{"ok":true,"url":4,` + ts + `}`, nil},
		"expiresAt missing":      {`{"ok":true,` + u + `,"sessionMinutes":60}`, nil},
		"expiresAt a number":     {`{"ok":true,` + u + `,"expiresAt":5,"sessionMinutes":60}`, nil},
		"expiresAt not a time":   {`{"ok":true,` + u + `,"expiresAt":"soon","sessionMinutes":60}`, nil},
		"minutes missing":        {`{"ok":true,` + u + `,"expiresAt":"2026-12-02T10:15:30Z"}`, nil},
		"minutes a string":       {`{"ok":true,` + u + `,"expiresAt":"2026-12-02T10:15:30Z","sessionMinutes":"60"}`, nil},
		"minutes fractional":     {`{"ok":true,` + u + `,"expiresAt":"2026-12-02T10:15:30Z","sessionMinutes":60.5}`, nil},
		"minutes zero":           {`{"ok":true,` + u + `,"expiresAt":"2026-12-02T10:15:30Z","sessionMinutes":0}`, nil},
		"minutes negative":       {`{"ok":true,` + u + `,"expiresAt":"2026-12-02T10:15:30Z","sessionMinutes":-60}`, nil},
		"ok true with exit code": {bgLink, exitStatus(1)},
	} {
		_, err := BreakGlassLink(context.Background(), bgDeps(scriptFake(psBackendUp, tc.out, tc.err), t.TempDir()))
		if got := bgCategory(err); got != "unreadable answer" {
			t.Errorf("%s: category %q", name, got)
		}
		if err != nil && strings.Contains(err.Error(), bgToken) {
			t.Errorf("%s: the token is in the error", name)
		}
	}
	// A CRLF line end and unknown fields are fine.
	extra := `{"ok":true,"extra":1,` + u + "," + ts + "}\r\n"
	if _, err := BreakGlassLink(context.Background(), bgDeps(scriptFake(psBackendUp, extra, nil), t.TempDir())); err != nil {
		t.Errorf("extra field: %v", err)
	}
}

func TestEndBreakGlassStrictJSON(t *testing.T) {
	for name, tc := range map[string]struct {
		out string
		err error
	}{
		"two lines":              {bgEnd + bgEnd, nil},
		"trailing bytes":         {strings.TrimSuffix(bgEnd, "\n") + " x", nil},
		"empty, exit 0":          {"", nil},
		"not JSON":               {"ended\n", nil},
		"ok missing":             {`{"ended":1,"linksCancelled":1}`, nil},
		"ok a string":            {`{"ok":"true","ended":1,"linksCancelled":1}`, nil},
		"ended missing":          {`{"ok":true,"linksCancelled":1}`, nil},
		"cancelled missing":      {`{"ok":true,"ended":1}`, nil},
		"ended negative":         {`{"ok":true,"ended":-1,"linksCancelled":1}`, nil},
		"cancelled negative":     {`{"ok":true,"ended":1,"linksCancelled":-1}`, nil},
		"ended fractional":       {`{"ok":true,"ended":1.5,"linksCancelled":1}`, nil},
		"ended a string":         {`{"ok":true,"ended":"1","linksCancelled":1}`, nil},
		"cancelled null":         {`{"ok":true,"ended":1,"linksCancelled":null}`, nil},
		"ok true with exit code": {bgEnd, exitStatus(1)},
	} {
		_, err := EndBreakGlass(context.Background(), bgDeps(scriptFake(psBackendUp, tc.out, tc.err), t.TempDir()))
		if got := bgCategory(err); got != "unreadable answer" {
			t.Errorf("%s: category %q", name, got)
		}
	}
	got, err := EndBreakGlass(context.Background(), bgDeps(scriptFake(psBackendUp, `{"ok":true,"ended":0,"linksCancelled":0}`+"\r\n", nil), t.TempDir()))
	if err != nil || got != (EndResult{}) {
		t.Errorf("zero counts: %+v, %v", got, err)
	}
}

func TestBreakGlassDeadline(t *testing.T) {
	for _, mode := range []string{"link", "end"} {
		call := func(ctx context.Context, d Deps) error {
			if mode == "link" {
				_, err := BreakGlassLink(ctx, d)
				return err
			}
			_, err := EndBreakGlass(ctx, d)
			return err
		}
		for _, stage := range []string{"ps", "exec"} {
			f := &stdoutFake{answer: func(ctx context.Context, args []string) ([]byte, error) {
				if slicesHas(args, stage) {
					<-ctx.Done()
					return nil, exitStatus(-1)
				}
				return []byte(psBackendUp), nil
			}}
			d := bgDeps(f, t.TempDir())
			d.BreakGlassTimeout = 30 * time.Millisecond
			start := time.Now()
			if err := call(context.Background(), d); !errors.Is(err, ErrBreakGlassTimeout) {
				t.Errorf("%s, %s blocks: err = %v", mode, stage, err)
			}
			if time.Since(start) > 5*time.Second {
				t.Errorf("%s, %s blocks: the deadline did not end it", mode, stage)
			}
		}
	}
	if breakGlassTimeout(Deps{}) != time.Minute {
		t.Errorf("default deadline %v", breakGlassTimeout(Deps{}))
	}
}

func TestBreakGlassACancelIsACancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	f := &stdoutFake{answer: func(c context.Context, args []string) ([]byte, error) {
		cancel()
		<-c.Done()
		return nil, exitStatus(-1)
	}}
	if _, err := BreakGlassLink(ctx, bgDeps(f, t.TempDir())); !errors.Is(err, context.Canceled) {
		t.Errorf("link: err = %v, want context.Canceled", err)
	}
	ctx, cancel = context.WithCancel(context.Background())
	if _, err := EndBreakGlass(ctx, bgDeps(&stdoutFake{answer: f.answer}, t.TempDir())); !errors.Is(err, context.Canceled) {
		t.Errorf("end: err = %v, want context.Canceled", err)
	}
	cancel()
}

// A well-formed break-glass link for another host or scheme is its own
// answer, and the refused URL is kept nowhere.
func TestBreakGlassLinkForAnotherAddress(t *testing.T) {
	wrap := func(url string) string {
		return `{"ok":true,"url":"` + url + `","expiresAt":"2026-12-02T10:15:30Z","sessionMinutes":60}`
	}
	p := "/api/auth/break-glass?t=" + bgToken
	for name, url := range map[string]string{
		"another host":        "https://evil.example.net" + p,
		"a host that extends": "https://achilles.corp.example.com.evil.example.net" + p,
		"http":                "http://achilles.corp.example.com" + p,
		"a port":              "https://achilles.corp.example.com:8443" + p,
		"upper-cased host":    "https://ACHILLES.corp.example.com" + p,
	} {
		link, err := BreakGlassLink(context.Background(), bgDeps(scriptFake(psBackendUp, wrap(url), nil), t.TempDir()))
		if !errors.Is(err, ErrBreakGlassOtherHost) {
			t.Errorf("%s: err = %v", name, err)
			continue
		}
		if link != (BreakGlass{}) || strings.Contains(err.Error(), bgToken[:20]) || strings.Contains(err.Error(), "evil") {
			t.Errorf("%s: the refused link is kept: %+v, %q", name, link, err)
		}
	}
	// A malformed one stays unreadable, even for another host.
	for name, url := range map[string]string{
		"short token": "https://evil.example.net" + p[:len(p)-1],
		"userinfo":    "https://achilles.corp.example.com@evil.example.net" + p,
		"other path":  "https://evil.example.net/api/auth/other?t=" + bgToken,
	} {
		_, err := BreakGlassLink(context.Background(), bgDeps(scriptFake(psBackendUp, wrap(url), nil), t.TempDir()))
		if bgCategory(err) != "unreadable answer" {
			t.Errorf("%s: err = %v", name, err)
		}
	}
}
