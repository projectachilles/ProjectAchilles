package cli

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	bgTestToken = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde" // 43 characters
	bgTestURL   = "https://achilles.corp.example.com/api/auth/break-glass?t=" + bgTestToken
	bgTestAt    = "2026-12-02T10:15:30.000Z"
)

func bgLinkAnswer(url string) *string {
	s := `{"ok":true,"url":"` + url + `","expiresAt":"` + bgTestAt + `","sessionMinutes":60}` + "\n"
	return &s
}

func bgScriptCalls(repo string, extra ...string) []string {
	f := filepath.Join(repo, "docker-compose.server.yml")
	return []string{
		"docker compose -f " + f + " ps --format json",
		strings.Join(append([]string{"docker compose -f " + f + " exec -T backend node dist/scripts/breakGlass.js"}, extra...), " "),
	}
}

func runBG(t *testing.T, repo string, o authOpts, args ...string) authResult {
	t.Helper()
	res := runAuth(t, repo, o, append([]string{"break-glass"}, args...)...)
	if strings.Contains(res.all(), bgTestToken[:30]) && res.code != 0 {
		t.Fatalf("a failed run printed the token:\n%s", res.all())
	}
	return res
}

func TestBreakGlassPrintsTheLinkAndWhatItIs(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runBG(t, repo, authOpts{report: bgLinkAnswer(bgTestURL)})
	if res.code != 0 {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	at, _ := time.Parse(time.RFC3339Nano, bgTestAt)
	want := "One-time break-glass link (valid until " + at.Local().Format("15:04") + ", about 10 minutes; it works once):\n" +
		"  " + bgTestURL + "\n" +
		"Open it in your own browser and press \"Open the break-glass session\". Do not send it by mail or chat: link scanners and previews open links.\n" +
		"It opens a 60-minute administrator session that is not checked with your identity provider. It cannot manage users, API keys or CLI sign-ins. Its use is written to the backend's log.\n" +
		"To end it early: sudo " + filepath.Join(repo, "achilles-installer") + " break-glass --end\n"
	if res.out != want {
		t.Fatalf("stdout:\n%s\nwant:\n%s", res.out, want)
	}
	if res.err != "" {
		t.Errorf("stderr is not empty: %q", res.err)
	}
	if !slices.Equal(res.calls, bgScriptCalls(repo)) {
		t.Errorf("docker calls %q", res.calls)
	}
}

func TestBreakGlassLinkIsOnStandardOutputOnly(t *testing.T) {
	// Every way a run can end: the token is on standard error on none of them.
	cases := map[string]authOpts{
		"another host": {report: bgLinkAnswer(strings.Replace(bgTestURL, "achilles.corp", "evil.corp", 1))},
		"not oidc":     {report: ptr(`{"ok":false,"error":"not_oidc"}`), reportErr: exitCode(1)},
		"two lines":    {report: ptr(*bgLinkAnswer(bgTestURL) + *bgLinkAnswer(bgTestURL))},
		"exit 1":       {report: bgLinkAnswer(bgTestURL), reportErr: exitCode(1)},
		"stopped":      {ps: ptr("[]"), report: bgLinkAnswer(bgTestURL)},
		"timeout":      {block: "exec", reportTimeout: 20 * time.Millisecond, report: bgLinkAnswer(bgTestURL)},
	}
	for name, o := range cases {
		repo := authRepo(t, "oidc", authOIDCCfg)
		res := runAuth(t, repo, o, "break-glass")
		if res.code != 1 {
			t.Errorf("%s: exit %d: %s", name, res.code, res.all())
		}
		if strings.Contains(res.all(), bgTestToken[:20]) || strings.Contains(res.all(), "evil.corp") {
			t.Errorf("%s: the link reached the output:\n%s", name, res.all())
		}
	}
	// A context cancelled mid-call.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	res := runAuth(t, authRepo(t, "oidc", authOIDCCfg), authOpts{ctx: ctx, report: bgLinkAnswer(bgTestURL)}, "break-glass")
	if res.code != 130 || strings.Contains(res.all(), bgTestToken[:20]) {
		t.Errorf("cancelled: exit %d:\n%s", res.code, res.all())
	}
}

func TestBreakGlassEndEndsAndSays(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runBG(t, repo, authOpts{report: ptr(`{"ok":true,"ended":2,"linksCancelled":1}` + "\n")}, "--end")
	if res.code != 0 || res.out != "Ended 2 break-glass session(s) and cancelled 1 unused link(s).\n" || res.err != "" {
		t.Fatalf("exit %d:\n%s", res.code, res.all())
	}
	if !slices.Equal(res.calls, bgScriptCalls(repo, "--end")) {
		t.Errorf("docker calls %q", res.calls)
	}
	// Nothing to end is still an answer.
	res = runBG(t, repo, authOpts{report: ptr(`{"ok":true,"ended":0,"linksCancelled":0}`)}, "--end")
	if res.code != 0 || !strings.HasPrefix(res.out, "Ended 0 break-glass session(s) and cancelled 0 unused link(s).") {
		t.Errorf("exit %d:\n%s", res.code, res.all())
	}
	// A broken answer ends nothing it can claim.
	res = runBG(t, repo, authOpts{report: ptr(`{"ok":true,"ended":-1,"linksCancelled":0}`)}, "--end")
	if res.code != 1 || strings.Contains(res.out, "Ended") {
		t.Errorf("bad answer: exit %d:\n%s", res.code, res.all())
	}
}

func TestBreakGlassClerkInstallIsRefused(t *testing.T) {
	for _, args := range [][]string{nil, {"--end"}} {
		repo := authRepo(t, "clerk", clerkCfg)
		res := runBG(t, repo, authOpts{report: bgLinkAnswer(bgTestURL)}, args...)
		if res.code != 1 || !strings.Contains(res.err, "Break-glass exists only on installs that sign in with OIDC. This install signs in with Clerk.\n") {
			t.Errorf("%v: exit %d:\n%s", args, res.code, res.all())
		}
		if len(res.calls) != 0 || res.out != "" {
			t.Errorf("%v: docker calls %q, stdout %q", args, res.calls, res.out)
		}
	}
}

func TestBreakGlassNothingInstalledIsRefused(t *testing.T) {
	repo := authRepo(t, "", authOIDCCfg)
	res := runBG(t, repo, authOpts{})
	want := "Nothing is installed yet. Run the install and choose how people sign in there:\n" + cmdLine(repo, "install")
	if res.code != 1 || !strings.Contains(res.err, want) || len(res.calls) != 0 {
		t.Fatalf("exit %d, calls %q:\n%s", res.code, res.calls, res.all())
	}
}

func TestBreakGlassStoppedBackendNamesTheFix(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runBG(t, repo, authOpts{ps: ptr(`[{"Service":"backend","State":"exited"}]`)})
	want := "The console's backend is not running, and a break-glass link needs it. Start it with:\n" +
		cmdLine(repo, "install", "--config", filepath.Join(repo, "deploy.config.env"), "--yes")
	if res.code != 1 || !strings.Contains(res.err, want) || res.out != "" {
		t.Fatalf("exit %d:\n%s", res.code, res.all())
	}
	if !slices.Equal(res.calls, bgScriptCalls(repo)[:1]) {
		t.Errorf("docker calls %q, want only ps", res.calls)
	}
}

func TestBreakGlassDockerNotAnswering(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runBG(t, repo, authOpts{psErr: exitCode(1)})
	if res.code != 1 || !strings.Contains(res.err, "docker compose ps failed") || res.out != "" {
		t.Fatalf("exit %d:\n%s", res.code, res.all())
	}
}

func TestBreakGlassOldImageSaysToUpgrade(t *testing.T) {
	for name, o := range map[string]authOpts{
		"no output":    {report: ptr(""), reportErr: exitCode(1)},
		"cannot start": {report: ptr(""), reportErr: errors.New(`exec: "docker": executable file not found in $PATH`)},
	} {
		repo := authRepo(t, "oidc", authOIDCCfg)
		res := runBG(t, repo, o)
		want := "This install's backend could not run the break-glass script; it may be older than this command. Upgrade first:\n" + cmdLine(repo, "upgrade")
		if res.code != 1 || !strings.Contains(res.err, want) || res.out != "" {
			t.Errorf("%s: exit %d:\n%s", name, res.code, res.all())
		}
	}
}

func composeLine(repo string, words string) string {
	return "  docker compose -f " + filepath.Join(repo, "docker-compose.server.yml") + " " + words
}

func TestBreakGlassScriptCategories(t *testing.T) {
	for cat, want := range map[string]func(repo string) string{
		"not_oidc": func(repo string) string {
			return "The running console does not sign in with OIDC. Apply the settings first:\n" +
				cmdLine(repo, "install", "--config", filepath.Join(repo, "deploy.config.env"), "--yes")
		},
		"not_ready": func(repo string) string {
			return "The console's OIDC sign-in is not ready yet: it has to start once with the current settings. Restart the backend and run this again:\n" +
				composeLine(repo, "restart backend")
		},
		"database_unreadable": func(repo string) string {
			return "The backend could not read its database. See the backend's log:\n" + composeLine(repo, "logs --tail 50 backend")
		},
		"unexpected": func(repo string) string {
			return "The backend gave no usable answer (unexpected). See the backend's log:\n" + composeLine(repo, "logs --tail 50 backend")
		},
	} {
		repo := authRepo(t, "oidc", authOIDCCfg)
		res := runBG(t, repo, authOpts{report: ptr(`{"ok":false,"error":"` + cat + `"}`), reportErr: exitCode(1)})
		if res.code != 1 || !strings.Contains(res.err, want(repo)+"\n") || res.out != "" {
			t.Errorf("%s: exit %d, want %q in:\n%s", cat, res.code, want(repo), res.all())
		}
	}
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runBG(t, repo, authOpts{report: ptr("hello\n")})
	if res.code != 1 || !strings.Contains(res.err, "The backend gave no usable answer (unreadable answer).") {
		t.Errorf("exit %d:\n%s", res.code, res.all())
	}
}

func TestBreakGlassEmptyDomainIsRefusedBeforeDocker(t *testing.T) {
	cfg := strings.Replace(authOIDCCfg, "ACHILLES_DOMAIN='achilles.corp.example.com'\n", "", 1)
	repo := authRepo(t, "oidc", cfg)
	res := runBG(t, repo, authOpts{report: bgLinkAnswer(bgTestURL)})
	want := "ACHILLES_DOMAIN is not set in " + filepath.Join(repo, "deploy.config.env") + ", so the link cannot be checked. Nothing was made.\n"
	if res.code != 1 || !strings.Contains(res.err, want) || len(res.calls) != 0 || res.out != "" {
		t.Fatalf("exit %d, calls %q:\n%s", res.code, res.calls, res.all())
	}
}

func TestBreakGlassMissingConfigIsSaidInLinkMode(t *testing.T) {
	repo := authRepo(t, "oidc", "")
	res := runBG(t, repo, authOpts{report: bgLinkAnswer(bgTestURL)})
	want := filepath.Join(repo, "deploy.config.env") + " is missing, and break-glass needs ACHILLES_DOMAIN from it to check the link.\n"
	if res.code != 1 || !strings.Contains(res.err, want) || len(res.calls) != 0 || strings.Contains(res.err, "Welcome") {
		t.Fatalf("exit %d, calls %q:\n%s", res.code, res.calls, res.all())
	}
}

func TestBreakGlassLinkForAnotherAddress(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	cfg := filepath.Join(repo, "deploy.config.env")
	for _, url := range []string{
		"https://evil.example.net/api/auth/break-glass?t=" + bgTestToken,
		"http://achilles.corp.example.com/api/auth/break-glass?t=" + bgTestToken,
	} {
		res := runBG(t, repo, authOpts{report: bgLinkAnswer(url)})
		want := "The backend made a link for another address than achilles.corp.example.com (deploy.config.env). If the domain changed, apply it first:\n" +
			cmdLine(repo, "install", "--config", cfg, "--yes") + "\n" +
			"The link it made was not shown and expires unused; to cancel it now:\n" +
			cmdLine(repo, "break-glass", "--end") + "\n"
		if res.code != 1 || res.err != "achilles-installer break-glass: "+want || res.out != "" {
			t.Errorf("%s: exit %d:\n%s", url, res.code, res.all())
		}
		if strings.Contains(res.all(), bgTestToken[:20]) || strings.Contains(res.all(), "evil") {
			t.Errorf("the refused link reached the output:\n%s", res.all())
		}
	}
}

func TestBreakGlassTextNamesTheSessionMinutes(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	a := strings.Replace(*bgLinkAnswer(bgTestURL), `"sessionMinutes":60`, `"sessionMinutes":45`, 1)
	res := runBG(t, repo, authOpts{report: &a})
	if res.code != 0 || !strings.Contains(res.out, "It opens a 45-minute administrator session that is not checked") || strings.Contains(res.out, "60-minute") {
		t.Fatalf("exit %d:\n%s", res.code, res.all())
	}
}

// --end works with the backend stopped: a one-off container, once the image is there.
func TestBreakGlassEndWithTheBackendStopped(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	f := filepath.Join(repo, "docker-compose.server.yml")
	res := runBG(t, repo, authOpts{ps: ptr("[]"), report: ptr(`{"ok":true,"ended":1,"linksCancelled":0}`)}, "--end")
	want := []string{
		"docker compose -f " + f + " ps --format json",
		"docker compose -f " + f + " config --images backend",
		"docker image inspect --format {{.Id}} -- " + backendImageName,
		"docker compose -f " + f + " run --rm --no-deps --pull never -T backend node dist/scripts/breakGlass.js --end",
	}
	if res.code != 0 || res.out != "Ended 1 break-glass session(s) and cancelled 0 unused link(s).\n" || !slices.Equal(res.calls, want) {
		t.Fatalf("exit %d, calls %q:\n%s", res.code, res.calls, res.all())
	}
	// No file for the config: the same.
	res = runBG(t, authRepo(t, "oidc", ""), authOpts{ps: ptr("[]"), report: ptr(`{"ok":true,"ended":0,"linksCancelled":0}`)}, "--end")
	if res.code != 0 {
		t.Fatalf("no config: exit %d:\n%s", res.code, res.all())
	}
	// The image is not on this server: no run, and the fix named.
	res = runBG(t, repo, authOpts{ps: ptr("[]"), imageMissing: true}, "--end")
	fix := cmdLine(repo, "install", "--config", filepath.Join(repo, "deploy.config.env"), "--yes")
	if res.code != 1 || !strings.Contains(res.err, "The backend image is not on this server, so the console's backend could not be asked to end break-glass sessions. Start it with:\n"+fix+"\n") {
		t.Fatalf("image missing: exit %d:\n%s", res.code, res.all())
	}
	for _, c := range res.calls {
		if strings.Contains(c, " run ") {
			t.Errorf("a run was made: %q", res.calls)
		}
	}
	// With no config file the fix is Compose's, never a missing file.
	bare := authRepo(t, "oidc", "")
	res = runBG(t, bare, authOpts{ps: ptr("[]"), imageMissing: true}, "--end")
	if res.code != 1 || !strings.Contains(res.err, "Start it with:\n"+composeLine(bare, "up -d backend")+"\n") || strings.Contains(res.err, "install --config") {
		t.Fatalf("image missing, no config: exit %d:\n%s", res.code, res.all())
	}
}

func TestBreakGlassEndDockerNotAnswering(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runBG(t, repo, authOpts{psErr: exitCode(1)}, "--end")
	if res.code != 1 || !strings.Contains(res.err, "docker compose ps failed, so the console's backend could not be asked to end break-glass sessions.") {
		t.Fatalf("exit %d:\n%s", res.code, res.all())
	}
}

func TestBreakGlassDeadline(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runBG(t, repo, authOpts{block: "exec", reportTimeout: 20 * time.Millisecond})
	if res.code != 1 || !strings.Contains(res.err, "The install did not answer in time.") {
		t.Fatalf("exit %d:\n%s", res.code, res.all())
	}
}

func TestBreakGlassNeedsRootAndRepeatsNoArgument(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{notRoot: true}, "break-glass", "--end")
	if res.code != 1 || !strings.HasSuffix(res.err, " break-glass --end --repo …\n") || !strings.Contains(res.err, "needs root: sudo ") {
		t.Errorf("exit %d: %q", res.code, res.err)
	}
	res = runAuth(t, repo, authOpts{notRoot: true}, "break-glass", "hunter2-word", "--tok=abc")
	if res.code != 1 || strings.Contains(res.all(), "hunter2") || strings.Contains(res.all(), "abc") || !strings.Contains(res.err, "needs root: sudo ") {
		t.Errorf("exit %d: %q", res.code, res.all())
	}
	if len(res.calls) != 0 {
		t.Errorf("docker calls %q", res.calls)
	}
}

func TestBreakGlassHelpNeedsNoRoot(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{notRoot: true}, "break-glass", "--help")
	if res.code != 0 || len(res.calls) != 0 {
		t.Fatalf("exit %d, calls %q:\n%s", res.code, res.calls, res.all())
	}
	for _, want := range []string{"Usage: achilles-installer break-glass [--end] [--repo DIR]", "--end", "Exit codes: 0 done, 1 refused or failed, 2 usage, 130 interrupted."} {
		if !strings.Contains(res.err, want) {
			t.Errorf("help lacks %q:\n%s", want, res.err)
		}
	}
}

func TestBreakGlassStrayArgumentIsNotRepeated(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	for _, args := range [][]string{{"s3cr3t-word"}, {"--end", "s3cr3t-word"}, {"--s3cr3t-flag"}, {"--end=s3cr3t"}} {
		res := runAuth(t, repo, authOpts{}, append([]string{"break-glass"}, args...)...)
		if res.code != 2 || strings.Contains(res.all(), "s3cr3t") || len(res.calls) != 0 {
			t.Errorf("%v: exit %d, calls %q:\n%s", args, res.code, res.calls, res.all())
		}
	}
}

func TestBreakGlassIsInTheCommandTable(t *testing.T) {
	if !slices.Contains(commands, "break-glass") {
		t.Fatal("break-glass is not in the command table")
	}
}

// With no config file there are no settings to apply: no command is offered.
func TestBreakGlassNotOIDCWithNoConfigFile(t *testing.T) {
	repo := authRepo(t, "oidc", "")
	res := runBG(t, repo, authOpts{report: ptr(`{"ok":false,"error":"not_oidc"}`), reportErr: exitCode(1)}, "--end")
	want := "The running console does not sign in with OIDC, and " + filepath.Join(repo, "deploy.config.env") + " is missing, so there are no settings to apply.\n"
	if res.code != 1 || res.err != "achilles-installer break-glass: "+want {
		t.Fatalf("exit %d:\n%s", res.code, res.all())
	}
}
