package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/engine"
	"github.com/projectachilles/ProjectAchilles/installer/internal/oidccheck"
	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
	"github.com/projectachilles/ProjectAchilles/installer/internal/tui"
)

// newSecret is the secret auth set is given in these tests; testSecret is
// the one already in the file. Neither may ever be printed.
const newSecret = "n3w-S3cr3t-Qx7Lm-never-shown"

// authOpts is the process a test runs auth in.
type authOpts struct {
	stdin     string
	stdinTTY  bool
	passwords []string // what the no-echo reads return, in turn
	fetch     func(ctx context.Context, url, ca string) ([]byte, error)
	engineErr error
	notRoot   bool
	// ps is `docker compose ps --format json`'s output (default: the
	// backend runs); report and reportErr are the organization report's
	// standard output and exit (default: no organizations).
	ps    *string
	psErr error // ps fails: Docker is not answering
	// imageMissing: the backend image is not on the server; block names a
	// docker call ("ps", "config", "inspect", "exec", "run") that hangs
	// until its context ends; reportTimeout is the report's deadline.
	imageMissing  bool
	block         string
	reportTimeout time.Duration
	report        *string
	reportErr     error
	// ctx is the command's context (default: never cancelled).
	ctx context.Context
	// runnerErr fails making the engine run; startErr fails starting it;
	// onStart runs as it starts.
	runnerErr, startErr error
	onStart             func()
	// onPassword runs at every no-echo read; stdinReader replaces stdin.
	onPassword  func()
	stdinReader io.Reader
}

type authResult struct {
	code       int
	out, err   string
	engineRuns int
	engineCfg  string // deploy.config.env as the engine saw it
	fetches    int
	calls      []string // every docker call, "docker arg arg …"
	combined   int      // calls through Run (combined output): none may read the report
	engineEnv  []string // what the engine run was given through WithEnv
	withEnv    int      // WithEnv calls
}

// reportMarker is what the fake report writes on standard error: it must
// never reach the command's output.
const reportMarker = "STDERR-of-the-report-xq81"

const (
	psUp         = `{"Service":"backend","State":"running"}` + "\n"
	noOrgsReport = `{"ok":true,"organizations":[],"unscopedRows":0}` + "\n"
	// backendImageName is what `compose config --images backend` names.
	backendImageName = "projectachilles-backend"
)

// authCmd answers the docker calls auth set makes: ps and the organization
// report, standard output alone through RunStdout. Run (combined output)
// hands back the report's standard error too, so a reader that used it
// would show or parse it.
type authCmd struct {
	res *authResult
	o   *authOpts
}

func (c authCmd) answer(ctx context.Context, args []string) ([]byte, error) {
	if c.o.block != "" && slices.Contains(args, c.o.block) {
		<-ctx.Done() // a docker call that hangs until it is killed
		return nil, exitCode(137)
	}
	switch {
	case slices.Contains(args, "ps"):
		if c.o.psErr != nil {
			return nil, c.o.psErr
		}
		if c.o.ps != nil {
			return []byte(*c.o.ps), nil
		}
		return []byte(psUp), nil
	case slices.Contains(args, "config"):
		return []byte(backendImageName + "\n"), nil
	case slices.Contains(args, "inspect"):
		if c.o.imageMissing {
			return nil, exitCode(1)
		}
		return []byte("sha256:0123\n"), nil
	}
	if c.o.report != nil {
		return []byte(*c.o.report), c.o.reportErr
	}
	return []byte(noOrgsReport), c.o.reportErr
}

func (c authCmd) RunStdout(ctx context.Context, name string, args ...string) ([]byte, error) {
	c.res.calls = append(c.res.calls, name+" "+strings.Join(args, " "))
	return c.answer(ctx, args)
}

func (c authCmd) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	c.res.calls = append(c.res.calls, name+" "+strings.Join(args, " "))
	c.res.combined++
	out, err := c.answer(ctx, args)
	return append([]byte(reportMarker+"\n"), out...), err
}

// envRun is a fake engine run that records the environment it is given.
type envRun struct {
	scripted
	res *authResult
}

func (e envRun) WithEnv(env ...string) engine.Starter {
	e.res.withEnv++
	e.res.engineEnv = append(e.res.engineEnv, env...)
	return e
}

func (a authResult) all() string { return a.out + a.err }

// showRow is one line of auth show's OIDC table.
func showRow(label, value string) string { return fmt.Sprintf("  %-20s  %s\n", label, value) }

func basicOK() func(context.Context, string, string) ([]byte, error) {
	return answer(discovery(`["client_secret_basic"]`))
}

// runAuth runs `achilles-installer <args…> --repo repo` and fails the test
// when either secret shows up in any byte written to stdout or stderr.
func runAuth(t *testing.T, repo string, o authOpts, args ...string) authResult {
	t.Helper()
	var res authResult
	var out, errb bytes.Buffer
	pw := o.passwords
	if o.fetch == nil {
		o.fetch = basicOK()
	}
	var stdin io.Reader = strings.NewReader(o.stdin)
	if o.stdinReader != nil {
		stdin = o.stdinReader
	}
	dio := day2IO{
		stdin: stdin, stdout: &out, stderr: &errb, cmd: authCmd{&res, &o},
		newRunner: func(root, cfgPath, _ string) (engine.Starter, error) {
			res.engineRuns++
			b, _ := os.ReadFile(cfgPath)
			res.engineCfg = string(b)
			if o.runnerErr != nil {
				return nil, o.runnerErr
			}
			run := envRun{scripted{events: []engine.Event{{Kind: engine.OK, ID: "up"}}, err: o.engineErr}, &res}
			if o.onStart != nil || o.startErr != nil {
				return hookRun{run, o.onStart, o.startErr}, nil
			}
			return run, nil
		},
		system: fetchSys{fetch: func(ctx context.Context, u, ca string) ([]byte, error) {
			res.fetches++
			return o.fetch(ctx, u, ca)
		}},
		stdinTTY:      func() bool { return o.stdinTTY },
		reportTimeout: o.reportTimeout,
		readPassword: func() ([]byte, error) {
			if o.onPassword != nil {
				o.onPassword()
			}
			if len(pw) == 0 {
				return nil, errors.New("no more input")
			}
			p := pw[0]
			pw = pw[1:]
			return []byte(p), nil
		},
	}
	if o.notRoot {
		dio.isRoot = func() bool { return false }
	}
	r := NewRegistry("test")
	registerDay2(r, dio)
	full := append(append([]string{}, args...), "--repo", repo)
	ctx := o.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	res.code = r.runCtx(ctx, full, &out, &errb)
	res.out, res.err = out.String(), errb.String()
	for _, s := range []string{testSecret, newSecret, reportMarker} {
		if strings.Contains(res.all(), s) {
			t.Fatalf("%v: a client secret or the report's standard error is in the output:\n%s", args, res.all())
		}
	}
	if res.combined != 0 {
		t.Fatalf("%v: %d docker calls read combined output: %q", args, res.combined, res.calls)
	}
	return res
}

const authOIDCCfg = "ACHILLES_DOMAIN='achilles.corp.example.com'\nTLS_MODE='internal'\nAUTH_MODE='oidc'\n" +
	"OIDC_ISSUER='" + goodIssuer + "'\nOIDC_CLIENT_ID='achilles'\nOIDC_CLIENT_SECRET='" + testSecret + "'\n" +
	"OIDC_PROVIDER_NAME='Corp SSO'\nOIDC_REVALIDATE_MINUTES='90'\n"

// authRepo is an OIDC install (backend/.env says oidc) with cfg as its
// deploy.config.env.
func authRepo(t *testing.T, mode, cfg string) string {
	t.Helper()
	repo := oidcRepo(t, mode)
	if cfg != "" {
		writeT(t, filepath.Join(repo, "deploy.config.env"), cfg)
	}
	return repo
}

func cfgOf(t *testing.T, repo string) config.Config {
	t.Helper()
	c, err := config.Load(filepath.Join(repo, "deploy.config.env"))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// unchanged fails when the run wrote the config, a backup, or ran the engine.
func unchanged(t *testing.T, repo, before string, res authResult) {
	t.Helper()
	if got := readFileT(t, filepath.Join(repo, "deploy.config.env")); got != before {
		t.Errorf("deploy.config.env changed:\n%s", got)
	}
	if _, err := os.Stat(filepath.Join(repo, "deploy.config.env.bak")); err == nil {
		t.Error("a .bak was written")
	}
	if res.engineRuns != 0 {
		t.Error("the engine ran")
	}
}

func TestAuthShowOIDC(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg+"OIDC_CA_CERT_FILE='deploy/idp-ca.pem'\n")
	for _, cmd := range [][]string{{"auth"}, {"auth", "show"}} {
		res := runAuth(t, repo, authOpts{}, cmd...)
		if res.code != 0 {
			t.Fatalf("%v: exit %d: %s", cmd, res.code, res.all())
		}
		for _, want := range []string{
			"Sign-in: OIDC\n",
			"provider name", "Corp SSO",
			"issuer", goodIssuer,
			"client id", "achilles",
			showRow("client secret", "set"),
			showRow("redirect URI", oidccheck.RedirectURI("achilles.corp.example.com")),
			showRow("scopes", "(not set) (default: openid profile email offline_access)"),
			showRow("role claim", "(not set) (default: roles)"),
			showRow("role map", "(not set) (default: "+config.DefaultOIDCRoleMap+")"),
			showRow("organization id", "(not set)"),
			showRow("session idle minutes", "(not set) (default: 120)"),
			showRow("session max hours", "(not set) (default: 12)"),
			showRow("revalidate minutes", "90"),
			showRow("re-check", "every 90 min"),
			showRow("logout", "(not set) (default: local)"),
			showRow("token auth method", "(not set) (default: basic)"),
			showRow("CA file", "deploy/idp-ca.pem (file not found)"),
		} {
			if !strings.Contains(res.out, want) {
				t.Errorf("%v: output lacks %q:\n%s", cmd, want, res.out)
			}
		}
		if res.fetches != 0 || res.engineRuns != 0 {
			t.Errorf("show made %d fetches, %d engine runs", res.fetches, res.engineRuns)
		}
	}
	writeT(t, filepath.Join(repo, "deploy", "idp-ca.pem"), "x\n")
	res := runAuth(t, repo, authOpts{}, "auth", "show")
	if !strings.Contains(res.out, showRow("CA file", "deploy/idp-ca.pem (file present)")) ||
		!strings.Contains(runAuth(t, authRepo(t, "oidc", authOIDCCfg), authOpts{}, "auth").out, showRow("re-check", "every 90 min")) {
		t.Errorf("output:\n%s", res.out)
	}
	if res := runAuth(t, authRepo(t, "oidc", strings.Replace(authOIDCCfg, "OIDC_CLIENT_SECRET='"+testSecret+"'\n", "", 1)), authOpts{}, "auth"); !strings.Contains(res.out, showRow("client secret", "not set")) {
		t.Errorf("no secret:\n%s", res.out)
	}
}

// A value from the file is shown escaped: no terminal control reaches the screen.
func TestAuthShowEscapesValues(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg+"OIDC_ROLE_CLAIM='a\x1b[31mb'\n")
	res := runAuth(t, repo, authOpts{}, "auth")
	if strings.Contains(res.out, "\x1b") || !strings.Contains(res.out, `a\x1b[31mb`) {
		t.Fatalf("output:\n%q", res.out)
	}
}

const clerkCfg = "ACHILLES_DOMAIN='achilles.corp.example.com'\nTLS_MODE='internal'\n" +
	"CLERK_PUBLISHABLE_KEY='pk_test_Y2xlcmsuY29ycC5leGFtcGxlLmNvbSQ='\nCLERK_SECRET_KEY='sk_test_Zq81-not-for-output'\n"

func TestAuthShowClerk(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	res := runAuth(t, repo, authOpts{}, "auth")
	if res.code != 0 {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	want := "Sign-in: Clerk\n  Clerk  pk_test_ key for clerk.corp.example.com (development)\n" +
		"To sign people in with your identity provider, run:\n  sudo " + filepath.Join(repo, "achilles-installer") + " auth set --mode oidc --issuer <url> --client-id <id>\n"
	if res.out != want {
		t.Fatalf("output:\n%q\nwant\n%q", res.out, want)
	}
	if strings.Contains(res.all(), "sk_test") {
		t.Fatal("the Clerk secret key is in the output")
	}
}

func TestAuthSetOnClerkInstallRefuses(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	const want = "This install signs in with Clerk. To switch it to your identity provider, add --mode oidc with at least --issuer and --client-id."
	// Without --mode, and with --mode equal to the install's mode (ignored).
	for _, args := range [][]string{{"auth", "set", "--issuer", goodIssuer, "--yes"}, {"auth", "set", "--mode", "clerk", "--issuer", goodIssuer, "--yes"}} {
		res := runAuth(t, repo, authOpts{stdinTTY: true}, args...)
		if res.code != 1 || !strings.Contains(res.err, want) {
			t.Fatalf("%v: exit %d: %s", args, res.code, res.all())
		}
		unchanged(t, repo, clerkCfg, res)
		if res.fetches != 0 || len(res.calls) != 0 {
			t.Errorf("%v: the provider or docker was asked: %d %q", args, res.fetches, res.calls)
		}
	}
}

// The install's mode and the config's disagree: auth stops with the
// sentences Welcome and the unattended install use.
func TestAuthStopsWhenTheModesDisagree(t *testing.T) {
	for _, tc := range []struct {
		installed, cfg string
		want           func(repo string) string
	}{
		{"oidc", clerkCfg, func(repo string) string {
			return tui.InstalledOIDCMessage + "\nTo switch to Clerk instead:\n  sudo " + binOf(repo) + " auth set --mode clerk\n"
		}},
		{"clerk", authOIDCCfg, func(repo string) string {
			cfg := cfgIn(repo)
			return "This install signs in with Clerk, but " + cfg + " says OIDC.\nTo finish switching to OIDC:\n  sudo " + binOf(repo) +
				" auth set --mode oidc\nTo stay with Clerk: remove the AUTH_MODE line from " + cfg + " (the OIDC_* settings can stay).\n"
		}},
	} {
		// --mode naming the install's own mode is ignored: the plain path,
		// which stops the same way.
		for _, cmd := range [][]string{{"auth"}, {"auth", "show"}, {"auth", "set", "--scopes", "openid", "--yes"},
			{"auth", "set", "--mode", tc.installed, "--yes"}} {
			repo := authRepo(t, tc.installed, tc.cfg)
			res := runAuth(t, repo, authOpts{stdinTTY: true}, cmd...)
			want := "achilles-installer " + strings.Join(cmd[:min(2, len(cmd))], " ")
			if cmd[0] == "auth" && len(cmd) > 1 && cmd[1] != "show" && cmd[1] != "set" {
				want = "achilles-installer auth"
			}
			want += ": " + tc.want(repo)
			if res.code != 1 || res.err != want {
				t.Errorf("%s install, %v: exit %d, stderr\n%q\nwant\n%q", tc.installed, cmd, res.code, res.err, want)
			}
			unchanged(t, repo, tc.cfg, res)
		}
	}
	// An OIDC install with no deploy.config.env at all: Welcome's sentence
	// alone (auth set --mode clerk would find no file).
	repo := authRepo(t, "oidc", "")
	if res := runAuth(t, repo, authOpts{}, "auth"); res.code != 1 || res.err != "achilles-installer auth: "+tui.InstalledOIDCMessage+"\n" {
		t.Errorf("no config: exit %d: %q", res.code, res.err)
	}
}

// A switch starts from a disagreement: installed Clerk with a file that
// already says OIDC (a hand edit), and the mirror. The file is the settings
// base, nothing is backed up from it (the install never ran it), and an
// existing .bak is kept and said so.
func TestAuthSwitchFromADisagreement(t *testing.T) {
	handOIDC := clerkCfg + "AUTH_MODE='oidc'\nOIDC_ISSUER='" + goodIssuer + "'\nOIDC_CLIENT_ID='achilles'\nOIDC_CLIENT_SECRET='" + testSecret + "'\n"
	repo := authRepo(t, "clerk", handOIDC)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "oidc", "--yes")
	if res.code != 0 || res.engineRuns != 1 || res.withEnv != 1 || !slices.Equal(res.calls, reportCalls(repo, true)) {
		t.Fatalf("exit %d, engine %d, env %d, calls %q: %s", res.code, res.engineRuns, res.withEnv, res.calls, res.all())
	}
	if !strings.HasPrefix(res.out, "Changes to deploy.config.env:\n  sign-in: Clerk → OIDC\n") || strings.Contains(res.out, ".bak") {
		t.Errorf("summary:\n%s", res.out)
	}
	if _, err := os.Stat(cfgIn(repo) + ".bak"); err == nil {
		t.Error("a .bak was made from a file the install never ran")
	}

	// An existing .bak (the settings the install runs with) is kept.
	repo = authRepo(t, "clerk", handOIDC)
	writeT(t, cfgIn(repo)+".bak", clerkCfg)
	res = runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "oidc", "--client-id", "achilles-2", "--yes")
	if res.code != 0 || readFileT(t, cfgIn(repo)+".bak") != clerkCfg || cfgOf(t, repo).OIDCClientID != "achilles-2" {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	if !strings.Contains(res.out, "  deploy.config.env.bak is kept as it is (the settings from before the switch was first tried).\n") ||
		strings.Contains(res.out, "The previous settings") {
		t.Errorf("summary:\n%s", res.out)
	}

	// The mirror: installed OIDC, the file says Clerk.
	handClerk := strings.Replace(oidcWithClerkCfg, "AUTH_MODE='oidc'\n", "", 1)
	repo = authRepo(t, "oidc", handClerk)
	res = runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "clerk", "--yes")
	if res.code != 0 || res.engineRuns != 1 || res.withEnv != 1 || len(res.calls) != 0 {
		t.Fatalf("mirror: exit %d, engine %d, env %d: %s", res.code, res.engineRuns, res.withEnv, res.all())
	}
	if !strings.HasPrefix(res.out, "Changes to deploy.config.env:\n  sign-in: OIDC → Clerk\n") {
		t.Errorf("mirror summary:\n%s", res.out)
	}
	if _, err := os.Stat(cfgIn(repo) + ".bak"); err == nil {
		t.Error("mirror: a .bak was made")
	}
}

// Content byte for byte the file's: nothing is written and the engine runs.
func TestAuthSwitchRetryWithTheSameBytesWritesNothing(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	if r := runAuth(t, repo, authOpts{stdin: newSecret + "\n", engineErr: exitCode(3)}, toOIDC...); r.code != 1 {
		t.Fatalf("first run: exit %d", r.code)
	}
	before, _ := os.Stat(cfgIn(repo))
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "oidc", "--yes")
	if res.code != 0 || res.engineRuns != 1 {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	if after, _ := os.Stat(cfgIn(repo)); !os.SameFile(before, after) {
		t.Error("the file was replaced")
	}
	if readFileT(t, cfgIn(repo)+".bak") != clerkCfg {
		t.Error("the .bak changed")
	}
}

// bakNote is success's line about the .bak this run wrote.
func bakNote(repo string, withSecret bool) string {
	with := ""
	if withSecret {
		with = ", with the previous client secret,"
	}
	return "The previous settings" + with + " are in " + cfgIn(repo) + ".bak (readable by root only). Delete it when you no longer need it.\n"
}

// Success names the backup once, when one was written.
func TestAuthSetNamesTheBackup(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--client-id", "x2", "--yes")
	want := "The previous settings, with the previous client secret, are in " + cfgIn(repo) + ".bak (readable by root only). Delete it when you no longer need it.\n"
	if res.code != 0 || strings.Count(res.out, ".bak") != 1 || !strings.HasSuffix(res.out, want) {
		t.Fatalf("exit %d:\n%s", res.code, res.out)
	}
	// From Clerk the previous file has no client secret to speak of.
	repo = authRepo(t, "clerk", clerkCfg)
	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n"}, toOIDC...)
	want = "The previous settings are in " + cfgIn(repo) + ".bak (readable by root only). Delete it when you no longer need it.\n"
	if res.code != 0 || !strings.HasSuffix(res.out, want) {
		t.Fatalf("from Clerk: exit %d:\n%s", res.code, res.out)
	}
}

// No install yet: the config's own mode counts.
func TestAuthWithoutAnInstallFollowsTheConfig(t *testing.T) {
	res := runAuth(t, authRepo(t, "", authOIDCCfg), authOpts{}, "auth")
	if res.code != 0 || !strings.Contains(res.out, "Sign-in: OIDC") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
}

func TestAuthSetEachFlagLandsInTheFile(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	writeT(t, filepath.Join(repo, "certs", "idp.pem"), "placeholder (the fetch is faked)\n")
	const issuer2 = "https://login.corp.example.com/realm"
	var fetchedURL, fetchedCA string
	res := runAuth(t, repo, authOpts{stdinTTY: true, fetch: func(_ context.Context, u, ca string) ([]byte, error) {
		fetchedURL, fetchedCA = u, ca
		return []byte(strings.ReplaceAll(string(discovery(`["client_secret_basic","client_secret_post"]`)), goodIssuer, issuer2)), nil
	}},
		"auth", "set", "--yes",
		"--issuer", issuer2, "--client-id", "achilles-2", "--provider-name", "Corp Login",
		"--scopes", "openid email", "--role-claim", "groups", "--role-map", "admin=/Sec,analyst=/All",
		"--org", "corp", "--idle-minutes", "240", "--max-hours", "24", "--revalidate-minutes", "30",
		"--logout", "provider", "--token-auth-method", "post", "--ca-file", "certs/idp.pem")
	if res.code != 0 {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	c := cfgOf(t, repo)
	got := []string{c.OIDCIssuer, c.OIDCClientID, c.OIDCProviderName, c.OIDCScopes, c.OIDCRoleClaim, c.OIDCRoleMap, c.OIDCOrgID,
		c.OIDCSessionIdleMinutes, c.OIDCSessionMaxHours, c.OIDCRevalidateMinutes, c.OIDCLogout, c.OIDCTokenAuthMethod, c.OIDCCACertFile, c.OIDCClientSecret, c.AchillesDomain}
	want := []string{issuer2, "achilles-2", "Corp Login", "openid email", "groups", "admin=/Sec,analyst=/All", "corp",
		"240", "24", "30", "provider", "post", "certs/idp.pem", testSecret, "achilles.corp.example.com"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("file:\n%q\nwant\n%q", got, want)
	}
	if fetchedURL != issuer2+"/.well-known/openid-configuration" || fetchedCA != filepath.Join(repo, "certs/idp.pem") {
		t.Errorf("fetched %q with CA %q", fetchedURL, fetchedCA)
	}
	for _, line := range []string{
		"OIDC_ISSUER: " + goodIssuer + " → " + issuer2 + "\n",
		"OIDC_CLIENT_ID: achilles → achilles-2\n",
		"OIDC_ORG_ID: (not set) → corp\n",
		"OIDC_REVALIDATE_MINUTES: 90 → 30\n",
		"OIDC_CA_CERT_FILE: (not set) → certs/idp.pem\n",
	} {
		if !strings.Contains(res.out, line) {
			t.Errorf("summary lacks %q:\n%s", line, res.out)
		}
	}
	if strings.Contains(res.out, "client secret: changed") {
		t.Error("the secret did not change but the summary says so")
	}
	if res.engineRuns != 1 || res.engineCfg != readFileT(t, filepath.Join(repo, "deploy.config.env")) {
		t.Errorf("engine runs %d, saw:\n%s", res.engineRuns, res.engineCfg)
	}
	bak := filepath.Join(repo, "deploy.config.env.bak")
	if readFileT(t, bak) != authOIDCCfg {
		t.Errorf(".bak is not the previous file:\n%s", readFileT(t, bak))
	}
	for _, f := range []string{bak, filepath.Join(repo, "deploy.config.env")} {
		if fi, err := os.Stat(f); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v %v", f, fi, err)
		}
	}
	// The issuer and the role map changed: the two lines of the wizard's last screen.
	steps := tui.OIDCSteps(&c)
	if want := steps[0] + "\n" + oidccheck.RedirectURI(c.AchillesDomain) + "\n" + steps[1] + "\n" + bakNote(repo, true); !strings.HasSuffix(res.out, want) {
		t.Errorf("output does not end with the OIDC steps and the backup note:\n%s", res.out)
	}
}

// An empty value clears an optional setting; a required one is refused.
func TestAuthSetEmptyValues(t *testing.T) {
	cfg := authOIDCCfg + "OIDC_SCOPES='openid'\nOIDC_CA_CERT_FILE='certs/idp.pem'\n"
	repo := authRepo(t, "oidc", cfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--yes", "--scopes", "", "--ca-file", "", "--revalidate-minutes=")
	if res.code != 0 {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	c := cfgOf(t, repo)
	if c.OIDCScopes != "" || c.OIDCCACertFile != "" || c.OIDCRevalidateMinutes != "" {
		t.Fatalf("not cleared: %+v", c)
	}
	if !strings.Contains(res.out, "OIDC_SCOPES: openid → (not set)\n") || !strings.Contains(res.out, "The sign-in settings were updated.\n") {
		t.Errorf("output:\n%s", res.out)
	}
	if strings.Contains(res.out, "Register this redirect URI") {
		t.Error("the OIDC steps are printed although neither the issuer nor the role map changed")
	}
	for _, flag := range []string{"--issuer", "--client-id"} {
		repo := authRepo(t, "oidc", authOIDCCfg)
		res := runAuth(t, repo, authOpts{}, "auth", "set", "--yes", flag, "")
		if res.code != 1 || !strings.Contains(res.err, flag+" cannot be empty") {
			t.Errorf("%s \"\": exit %d: %s", flag, res.code, res.all())
		}
		unchanged(t, repo, authOIDCCfg, res)
	}
}

func TestAuthSetBadValueRefusesAndWritesNothing(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--yes", "--role-map", "boss=x")
	if res.code != 1 || !strings.Contains(res.err, "OIDC_ROLE_MAP: OIDC_ROLE_MAP: \"boss\" is not an Achilles role") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
	if res.fetches != 0 {
		t.Error("the provider was asked about an invalid config")
	}
}

func TestAuthSetDiscoveryMismatchRefuses(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--yes", "--issuer", "https://wrong.corp.example.com")
	if res.code != 1 || !strings.Contains(res.err, "does not match the issuer") || !strings.Contains(res.err, "Nothing was changed.") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
}

func TestAuthSetUnreachableRefusesUnlessNoIssuerCheck(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{fetch: fail(sysprobe.ErrUnreachable)}, "auth", "set", "--yes", "--client-id", "x2")
	const want = "This server could not reach the provider, so the new settings were not checked. Nothing was changed. To write them anyway, add --no-issuer-check (it skips this check only; certificate verification is never skipped)."
	if res.code != 1 || !strings.Contains(res.err, want) {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)

	// An untrusted certificate is not "unreachable": --no-issuer-check is not offered.
	res = runAuth(t, repo, authOpts{fetch: fail(errors.Join(sysprobe.ErrUnreachable, sysprobe.ErrUntrustedCertificate))}, "auth", "set", "--yes", "--client-id", "x2")
	if res.code != 1 || strings.Contains(res.err, "--no-issuer-check") {
		t.Fatalf("untrusted: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)

	res = runAuth(t, repo, authOpts{fetch: fail(sysprobe.ErrUnreachable)}, "auth", "set", "--yes", "--client-id", "x2", "--no-issuer-check")
	if res.code != 0 || res.fetches != 0 || !strings.Contains(res.err, "Warning: the provider was not checked.\n") {
		t.Fatalf("exit %d, fetches %d: %s", res.code, res.fetches, res.all())
	}
	if cfgOf(t, repo).OIDCClientID != "x2" || res.engineRuns != 1 {
		t.Fatal("not written or not applied")
	}
}

// --no-issuer-check still reads where the CA file is: a missing one stops,
// the installed copy is named.
func TestAuthSetNoIssuerCheckStillResolvesTheCAFile(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--yes", "--no-issuer-check", "--ca-file", "certs/missing.pem")
	if res.code != 1 || !strings.Contains(res.err, "certs/missing.pem does not exist") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
	writeT(t, filepath.Join(repo, "deploy", "oidc", "ca.pem"), "x\n")
	res = runAuth(t, repo, authOpts{}, "auth", "set", "--yes", "--no-issuer-check", "--ca-file", "/etc/ssl/moved.pem")
	if res.code != 0 || !strings.Contains(res.all(), tui.CACopyNote("/etc/ssl/moved.pem")) {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
}

func TestAuthSetRotateSecret(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{stdinTTY: true, passwords: []string{newSecret, newSecret}}, "auth", "set", "--rotate-secret", "--yes")
	if res.code != 0 {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	c := cfgOf(t, repo)
	if c.OIDCClientSecret != newSecret {
		t.Fatal("the secret was not written")
	}
	// Only the secret changed.
	old, _ := config.Load(filepath.Join(repo, "deploy.config.env.bak"))
	old.OIDCClientSecret = newSecret
	if !strings.Contains(res.out, "client secret: changed\n") || strings.Count(res.out, " → ") != 0 {
		t.Errorf("summary:\n%s", res.out)
	}
	cmpCfg := func(c config.Config) string {
		return strings.Join([]string{c.OIDCIssuer, c.OIDCClientID, c.OIDCProviderName, c.OIDCRevalidateMinutes, c.AchillesDomain, c.TLSMode}, "|")
	}
	if cmpCfg(old) != cmpCfg(c) {
		t.Errorf("other settings changed: %s vs %s", cmpCfg(old), cmpCfg(c))
	}
	if res.engineRuns != 1 {
		t.Error("the engine did not run")
	}

	// The two entries differ.
	repo = authRepo(t, "oidc", authOIDCCfg)
	res = runAuth(t, repo, authOpts{stdinTTY: true, passwords: []string{newSecret, newSecret + "x"}}, "auth", "set", "--rotate-secret", "--yes")
	if res.code != 1 || !strings.Contains(res.err, "The two entries differ.") {
		t.Fatalf("mismatch: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)

	// No terminal to type it on.
	res = runAuth(t, repo, authOpts{passwords: []string{newSecret, newSecret}}, "auth", "set", "--rotate-secret", "--yes")
	if res.code != 1 || !strings.Contains(res.err, "--secret-stdin") {
		t.Fatalf("no terminal: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)

	// A value the deploy script cannot write: refused like any other.
	res = runAuth(t, repo, authOpts{stdinTTY: true, passwords: []string{newSecret + "'", newSecret + "'"}}, "auth", "set", "--rotate-secret", "--yes")
	if res.code != 1 || !strings.Contains(res.err, "OIDC_CLIENT_SECRET must not contain a single quote") {
		t.Fatalf("unquotable: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
}

func TestAuthSetSecretStdin(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\r\nsecond line\n"}, "auth", "set", "--secret-stdin", "--yes")
	if res.code != 0 || cfgOf(t, repo).OIDCClientSecret != newSecret {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	// Without a newline at the end.
	repo = authRepo(t, "oidc", authOIDCCfg)
	if res := runAuth(t, repo, authOpts{stdin: newSecret}, "auth", "set", "--secret-stdin", "--yes"); res.code != 0 || cfgOf(t, repo).OIDCClientSecret != newSecret {
		t.Fatalf("no newline: exit %d: %s", res.code, res.all())
	}

	repo = authRepo(t, "oidc", authOIDCCfg)
	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", stdinTTY: true}, "auth", "set", "--secret-stdin", "--yes")
	if res.code != 1 || !strings.Contains(res.err, "--secret-stdin reads the secret from a pipe; use --rotate-secret to type it.") {
		t.Fatalf("terminal: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)

	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", stdinTTY: true, passwords: []string{newSecret, newSecret}}, "auth", "set", "--secret-stdin", "--rotate-secret", "--yes")
	if res.code != 1 || !strings.Contains(res.err, "--rotate-secret") {
		t.Fatalf("both: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)

	// An empty line is no secret.
	res = runAuth(t, repo, authOpts{stdin: "\n"}, "auth", "set", "--secret-stdin", "--yes")
	if res.code != 1 || !strings.Contains(res.err, "OIDC client secret is required") {
		t.Fatalf("empty: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
}

func TestAuthSetNothingToChange(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	for _, args := range [][]string{{"auth", "set", "--yes"}, {"auth", "set", "--yes", "--client-id", "achilles"}} {
		res := runAuth(t, repo, authOpts{}, args...)
		if res.code != 0 || res.out != "Nothing to change.\n" {
			t.Fatalf("%v: exit %d: %q %q", args, res.code, res.out, res.err)
		}
		unchanged(t, repo, authOIDCCfg, res)
		if res.fetches != 0 {
			t.Error("the provider was asked")
		}
	}
}

func TestAuthSetPrompt(t *testing.T) {
	for _, answer := range []string{"\n", "n\n", "no\n", "yess\n", ""} {
		repo := authRepo(t, "oidc", authOIDCCfg)
		res := runAuth(t, repo, authOpts{stdinTTY: true, stdin: answer}, "auth", "set", "--client-id", "x2")
		if res.code != 0 || !strings.Contains(res.out, "Write these settings and re-run the deploy script (the console restarts)? [y/N] ") ||
			!strings.HasSuffix(res.out, "Nothing was changed.\n") {
			t.Errorf("answer %q: exit %d: %s", answer, res.code, res.all())
		}
		unchanged(t, repo, authOIDCCfg, res)
	}
	for _, answer := range []string{"y\n", "YES\n", "Yes"} {
		repo := authRepo(t, "oidc", authOIDCCfg)
		res := runAuth(t, repo, authOpts{stdinTTY: true, stdin: answer}, "auth", "set", "--client-id", "x2")
		if res.code != 0 || cfgOf(t, repo).OIDCClientID != "x2" || res.engineRuns != 1 {
			t.Errorf("answer %q: exit %d: %s", answer, res.code, res.all())
		}
	}
	// No terminal and no --yes.
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{stdin: "y\n"}, "auth", "set", "--client-id", "x2")
	if res.code != 1 || !strings.Contains(res.err, "Run with --yes to change settings without a prompt.") {
		t.Fatalf("no terminal: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
}

func TestAuthSetEngineFailureSaysHowToGoBack(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{engineErr: exitCode(3)}, "auth", "set", "--yes", "--client-id", "x2")
	if res.code != 1 {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	cfg := filepath.Join(repo, "deploy.config.env")
	want := "The deploy script failed. " + genericRoute(repo, false) + "\n"
	if !strings.HasSuffix(res.err, want) {
		t.Fatalf("stderr does not end with %q:\n%s", want, res.all())
	}
	if res.engineRuns != 1 || cfgOf(t, repo).OIDCClientID != "x2" || readFileT(t, cfg+".bak") != authOIDCCfg {
		t.Fatal("the new file and the backup must stay")
	}
}

// The provider's client-secret methods.
func TestAuthSetTokenAuthMethodRules(t *testing.T) {
	postOnly := answer(discovery(`["client_secret_post"]`))
	basicOnly := answer(discovery(`["client_secret_basic"]`))

	// Post only, the config does not say post: proposed in the summary.
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{fetch: postOnly}, "auth", "set", "--yes", "--client-id", "x2")
	if res.code != 0 || !strings.Contains(res.out, "OIDC_TOKEN_AUTH_METHOD: (not set) → post\n") || cfgOf(t, repo).OIDCTokenAuthMethod != "post" {
		t.Fatalf("proposal: exit %d: %s", res.code, res.all())
	}

	// Post only, explicitly basic (or cleared): refused.
	for _, v := range []string{"basic", ""} {
		repo = authRepo(t, "oidc", authOIDCCfg+"OIDC_TOKEN_AUTH_METHOD='post'\n")
		before := readFileT(t, filepath.Join(repo, "deploy.config.env"))
		res = runAuth(t, repo, authOpts{fetch: postOnly}, "auth", "set", "--yes", "--token-auth-method", v)
		if res.code != 1 || !strings.Contains(res.err, "This provider wants the client secret in the request body. Use --token-auth-method post.") {
			t.Fatalf("explicit %q: exit %d: %s", v, res.code, res.all())
		}
		unchanged(t, repo, before, res)
	}

	// Basic only, and the result says post (from the file or from the flag): refused.
	const sentence = "This provider does not accept the client secret in the request body. Remove OIDC_TOKEN_AUTH_METHOD=post from the config. Nothing was changed."
	repo = authRepo(t, "oidc", authOIDCCfg+"OIDC_TOKEN_AUTH_METHOD='post'\n")
	before := readFileT(t, filepath.Join(repo, "deploy.config.env"))
	res = runAuth(t, repo, authOpts{fetch: basicOnly}, "auth", "set", "--yes", "--client-id", "x2")
	if res.code != 1 || !strings.Contains(res.err, sentence) {
		t.Fatalf("basic-only, post in file: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, before, res)
	repo = authRepo(t, "oidc", authOIDCCfg)
	res = runAuth(t, repo, authOpts{fetch: basicOnly}, "auth", "set", "--yes", "--token-auth-method", "post")
	if res.code != 1 || !strings.Contains(res.err, sentence) {
		t.Fatalf("basic-only, explicit post: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
}

func TestAuthSetOldScriptStops(t *testing.T) {
	repo := t.TempDir()
	writeT(t, filepath.Join(repo, "scripts", "deploy-server.sh"), "#!/usr/bin/env bash\n# before OIDC\n")
	writeT(t, filepath.Join(repo, "backend", ".env"), "AUTH_MODE='oidc'\n")
	writeT(t, filepath.Join(repo, "deploy.config.env"), authOIDCCfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--yes", "--client-id", "x2")
	if res.code != 1 || !strings.Contains(res.err, tui.OldScriptMessage) {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
}

func TestAuthSetFlagErrors(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--client-secret", "x")
	if res.code != 2 || !strings.Contains(res.err, "Usage: achilles-installer auth set") {
		t.Fatalf("unknown flag: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
	// A stray argument is refused without being repeated (it may be a secret).
	res = runAuth(t, repo, authOpts{}, "auth", "set", newSecret+"-typo")
	if res.code != 2 || strings.Contains(res.all(), "-typo") {
		t.Fatalf("argument: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
	if res := runAuth(t, repo, authOpts{}, "auth", "show", "--bogus"); res.code != 2 {
		t.Fatalf("show: exit %d", res.code)
	}
}

func TestAuthSetHelpListsTheFlagsOneLineEach(t *testing.T) {
	res := runAuth(t, authRepo(t, "oidc", authOIDCCfg), authOpts{}, "auth", "set", "--help")
	if res.code != 0 {
		t.Fatalf("exit %d", res.code)
	}
	for _, f := range []string{"mode", "issuer", "client-id", "provider-name", "scopes", "role-claim", "role-map", "org", "idle-minutes",
		"max-hours", "revalidate-minutes", "logout", "token-auth-method", "ca-file", "rotate-secret", "secret-stdin", "no-issuer-check", "yes", "repo", "ca-dir"} {
		n := 0
		for _, line := range strings.Split(res.err, "\n") {
			if strings.HasPrefix(strings.TrimSpace(line), "--"+f+" ") || strings.TrimSpace(line) == "--"+f {
				n++
			}
		}
		if n != 1 {
			t.Errorf("--%s on %d lines:\n%s", f, n, res.err)
		}
	}
	if strings.Contains(res.err, "\n    \t") {
		t.Errorf("a flag's help is on a second line:\n%s", res.err)
	}
}

func TestAuthRoot(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	// show reads a readable config without root.
	if res := runAuth(t, repo, authOpts{notRoot: true}, "auth"); res.code != 0 {
		t.Fatalf("show without root: exit %d: %s", res.code, res.all())
	}
	res := runAuth(t, repo, authOpts{notRoot: true}, "auth", "set", "--client-id", "x2", "--yes")
	if res.code != 1 || !strings.Contains(res.err, "needs root: sudo ") {
		t.Fatalf("set without root: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
	if os.Geteuid() != 0 {
		if err := os.Chmod(filepath.Join(repo, "deploy.config.env"), 0o000); err != nil {
			t.Fatal(err)
		}
		defer os.Chmod(filepath.Join(repo, "deploy.config.env"), 0o600)
		if res := runAuth(t, repo, authOpts{notRoot: true}, "auth", "show"); res.code != 1 || !strings.Contains(res.err, "needs root: sudo ") {
			t.Fatalf("unreadable: exit %d: %s", res.code, res.all())
		}
	}
}

func TestAuthCommandsAreListed(t *testing.T) {
	var out bytes.Buffer
	NewRegistry("t").usage(&out)
	for _, c := range []string{"  auth\n", "  auth show\n", "  auth set\n"} {
		if !strings.Contains(out.String(), c) {
			t.Errorf("usage lacks %q:\n%s", c, out.String())
		}
	}
}

func TestCAFileStateNamesInstalledCopy(t *testing.T) {
	const copyUsed = "not found; the installed copy deploy/oidc/ca.pem is used"
	cases := map[string]struct {
		setup func(t *testing.T, root string)
		want  string
	}{
		"configured present": {func(t *testing.T, root string) {
			writeT(t, filepath.Join(root, "deploy", "idp-ca.pem"), "x\n")
		}, "file present"},
		"missing, copy present": {func(t *testing.T, root string) {
			writeT(t, filepath.Join(root, "deploy", "oidc", "ca.pem"), "x\n")
		}, copyUsed},
		"missing, copy is a symlink": {func(t *testing.T, root string) {
			writeT(t, filepath.Join(root, "elsewhere.pem"), "x\n")
			if err := os.MkdirAll(filepath.Join(root, "deploy", "oidc"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(filepath.Join(root, "elsewhere.pem"), filepath.Join(root, "deploy", "oidc", "ca.pem")); err != nil {
				t.Fatal(err)
			}
		}, "file not found"},
		"missing, no copy": {func(t *testing.T, root string) {}, "file not found"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			tc.setup(t, root)
			if got := caFileState(root, "deploy/idp-ca.pem"); got != tc.want {
				t.Errorf("caFileState = %q, want %q", got, tc.want)
			}
		})
	}
}
