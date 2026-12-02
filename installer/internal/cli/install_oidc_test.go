package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/projectachilles/ProjectAchilles/installer/internal/clerkadmin"
	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/engine"
	"github.com/projectachilles/ProjectAchilles/installer/internal/oidccheck"
	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
)

const testSecret = "s3cr3t-Zk9Qw-not-for-output"

// fetchSys is a sysprobe.System whose FetchJSON is scripted.
type fetchSys struct {
	fetch func(ctx context.Context, url, caFile string) ([]byte, error)
	// storeUnknown is FetchJSON's flag on a successful answer.
	storeUnknown bool
}

func (f fetchSys) FetchJSON(ctx context.Context, url, ca string) (sysprobe.Fetched, error) {
	b, err := f.fetch(ctx, url, ca)
	if err != nil {
		return sysprobe.Fetched{}, err
	}
	return sysprobe.Fetched{Body: b, StoreUnknown: f.storeUnknown}, nil
}
func (fetchSys) MemTotalBytes() (uint64, error)              { return 8 << 30, nil }
func (fetchSys) DiskFreeBytes(string) (uint64, error)        { return 100 << 30, nil }
func (fetchSys) PortFree(int) bool                           { return true }
func (fetchSys) HTTPReachable(context.Context, string) error { return nil }
func (fetchSys) DockerVersion() (string, error)              { return "27", nil }
func (fetchSys) TimeSynced() (bool, error)                   { return true, nil }
func (fetchSys) IsRoot() bool                                { return true }
func (fetchSys) DirExists(string) bool                       { return false }
func (fetchSys) OSRelease() (id, version string, err error)  { return "ubuntu", "24.04", nil }

const goodIssuer = "https://idp.corp.example.com"

func discovery(methods string) []byte {
	return []byte(`{"issuer":"` + goodIssuer + `","authorization_endpoint":"` + goodIssuer + `/a","token_endpoint":"` + goodIssuer +
		`/t","jwks_uri":"` + goodIssuer + `/j","token_endpoint_auth_methods_supported":` + methods +
		`,"scopes_supported":["openid","offline_access"],"response_types_supported":["code"]}`)
}

func oidcConfig(t *testing.T, mutate func(*config.Config)) string {
	t.Helper()
	c := config.Config{
		AchillesDomain: "achilles.corp.example.com", TLSMode: "achilles-ca", CaddyBindIP: "10.0.5.20", CAZone: "corp.example.com",
		AuthMode: "oidc", OIDCIssuer: goodIssuer, OIDCClientID: "achilles", OIDCClientSecret: testSecret,
		OIDCProviderName: "Corp SSO",
	}
	if mutate != nil {
		mutate(&c)
	}
	p := filepath.Join(t.TempDir(), "deploy.config.env")
	if err := c.Write(p); err != nil {
		t.Fatal(err)
	}
	return p
}

type oidcRun struct {
	code    int
	bufs    *ioBufs
	calls   *[]runnerCall
	admin   *int
	fetched *[][2]string
}

func runOIDC(t *testing.T, cfg, repo string, fetch func(ctx context.Context, url, ca string) ([]byte, error), args ...string) oidcRun {
	t.Helper()
	return runOIDCStore(t, cfg, repo, fetch, false, args...)
}

// runOIDCStore is runOIDC with FetchJSON's store flag set to storeUnknown.
func runOIDCStore(t *testing.T, cfg, repo string, fetch func(ctx context.Context, url, ca string) ([]byte, error), storeUnknown bool, args ...string) oidcRun {
	t.Helper()
	r, b := NewRegistry("dev"), &ioBufs{}
	var calls []runnerCall
	var fetched [][2]string
	admin := 0
	registerInstall(r, installIO{
		stdin: strings.NewReader(""), stdout: &b.out, stderr: &b.err,
		getenv: func(string) string { return "" },
		newRunner: func(root, cfgPath, caDir string) (engine.Starter, error) {
			calls = append(calls, runnerCall{root, cfgPath, caDir})
			return scripted{events: []engine.Event{{Kind: engine.OK, ID: "up"}}}, nil
		},
		admin: func(context.Context, config.Config) (clerkadmin.Result, error) {
			admin++
			return clerkadmin.Result{}, nil
		},
		system: fetchSys{storeUnknown: storeUnknown, fetch: func(ctx context.Context, u, ca string) ([]byte, error) {
			fetched = append(fetched, [2]string{u, ca})
			return fetch(ctx, u, ca)
		}},
	})
	code := r.Run(append([]string{"install", "--config", cfg, "--yes", "--repo", repo}, args...), &b.out, &b.err)
	return oidcRun{code, b, &calls, &admin, &fetched}
}

func answer(body []byte) func(context.Context, string, string) ([]byte, error) {
	return func(context.Context, string, string) ([]byte, error) { return body, nil }
}

func fail(err error) func(context.Context, string, string) ([]byte, error) {
	return func(context.Context, string, string) ([]byte, error) { return nil, err }
}

func (o oidcRun) all() string { return o.bufs.out.String() + o.bufs.err.String() }

func TestUnattendedOIDCInstallPrintsOIDCLinesAndNoClerk(t *testing.T) {
	repo := oidcRepo(t, "")
	o := runOIDC(t, oidcConfig(t, nil), repo, answer(discovery(`["client_secret_basic"]`)))
	if o.code != 0 {
		t.Fatalf("exit %d: %s", o.code, o.all())
	}
	if *o.admin != 0 {
		t.Fatal("clerkadmin was called in OIDC mode")
	}
	out := o.bufs.out.String()
	for _, want := range []string{
		"ProjectAchilles is installed: https://achilles.corp.example.com\n",
		"Register this redirect URI at the provider:\n" + oidccheck.RedirectURI("achilles.corp.example.com") + "\n",
		"The first administrator is whoever holds the admin role value (admin) in the \"roles\" claim at Corp SSO.\n",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("stdout missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(strings.ToLower(o.all()), "clerk") || strings.Contains(o.all(), "First admin:") {
		t.Errorf("Clerk text in OIDC output:\n%s", o.all())
	}
	if len(*o.fetched) != 1 || (*o.fetched)[0][0] != goodIssuer+"/.well-known/openid-configuration" {
		t.Errorf("fetched %v", *o.fetched)
	}
}

func TestUnattendedOIDCNeverPrintsTheClientSecret(t *testing.T) {
	for name, fetch := range map[string]func(context.Context, string, string) ([]byte, error){
		"ok":          answer(discovery(`["client_secret_basic"]`)),
		"problem":     answer([]byte(`{}`)),
		"unreachable": fail(sysprobe.ErrUnreachable),
		"post":        answer(discovery(`["client_secret_post"]`)),
	} {
		o := runOIDC(t, oidcConfig(t, nil), oidcRepo(t, ""), fetch)
		if strings.Contains(o.all(), testSecret) {
			t.Errorf("%s: the client secret is in the output:\n%s", name, o.all())
		}
	}
}

func TestUnattendedOIDCCheckProblemsStopBeforeAnythingIsWritten(t *testing.T) {
	repo := oidcRepo(t, "")
	o := runOIDC(t, oidcConfig(t, nil), repo, answer([]byte(`{"issuer":"https://other.example.com"}`)))
	if o.code != 1 {
		t.Fatalf("exit %d, want 1: %s", o.code, o.all())
	}
	if !strings.Contains(o.bufs.err.String(), "does not match the issuer") || !strings.Contains(o.bufs.err.String(), "no token_endpoint") {
		t.Errorf("problems not printed as they are:\n%s", o.bufs.err.String())
	}
	if len(*o.calls) != 0 {
		t.Error("the engine started")
	}
	if _, err := os.Stat(filepath.Join(repo, "deploy.config.env")); err == nil {
		t.Error("the config was copied into the checkout")
	}
}

func TestUnattendedOIDCFetchErrorsStopWithTheirText(t *testing.T) {
	for _, err := range []error{sysprobe.ErrCAFile, sysprobe.ErrBadAnswer, sysprobe.ErrURLNotAllowed,
		errors.Join(sysprobe.ErrUnreachable, sysprobe.ErrUntrustedCertificate)} {
		repo := oidcRepo(t, "")
		o := runOIDC(t, oidcConfig(t, nil), repo, fail(err))
		if o.code != 1 {
			t.Errorf("%v: exit %d, want 1", err, o.code)
		}
		if !strings.Contains(o.bufs.err.String(), err.Error()) {
			t.Errorf("%v: stderr %q lacks the error's text", err, o.bufs.err.String())
		}
		if strings.Contains(o.all(), "Warning: this server could not reach") {
			t.Errorf("%v: an untrusted certificate is not the unreachable warning", err)
		}
		if len(*o.calls) != 0 {
			t.Errorf("%v: the engine started", err)
		}
		if _, e := os.Stat(filepath.Join(repo, "deploy.config.env")); e == nil {
			t.Errorf("%v: the config was copied", err)
		}
	}
}

func TestUnattendedOIDCUnreachableWarnsAndContinues(t *testing.T) {
	o := runOIDC(t, oidcConfig(t, nil), oidcRepo(t, ""), fail(sysprobe.ErrUnreachable))
	if o.code != 0 {
		t.Fatalf("exit %d: %s", o.code, o.all())
	}
	const w = "Warning: this server could not reach the provider now. The install continues, but nobody can sign in until it can.\n"
	if !strings.Contains(o.bufs.err.String(), w) {
		t.Errorf("stderr %q lacks the warning", o.bufs.err.String())
	}
	if len(*o.calls) != 1 {
		t.Error("the engine did not run")
	}
}

func TestUnattendedOIDCCheckWarningsDoNotStop(t *testing.T) {
	body := []byte(`{"issuer":"` + goodIssuer + `","authorization_endpoint":"a","token_endpoint":"t","jwks_uri":"j","scopes_supported":["openid"]}`)
	o := runOIDC(t, oidcConfig(t, nil), oidcRepo(t, ""), answer(body))
	if o.code != 0 {
		t.Fatalf("exit %d: %s", o.code, o.all())
	}
	if !strings.Contains(o.bufs.err.String(), "Warning: The provider does not list offline_access") {
		t.Errorf("stderr %q", o.bufs.err.String())
	}
}

func TestUnattendedOIDCPostMethodNeedsTheConfigToSayPost(t *testing.T) {
	cfg := oidcConfig(t, nil)
	before := readFileT(t, cfg)
	repo := oidcRepo(t, "")
	o := runOIDC(t, cfg, repo, answer(discovery(`["client_secret_post"]`)))
	if o.code != 1 {
		t.Fatalf("exit %d, want 1: %s", o.code, o.all())
	}
	const note = "Note: this provider wants the client secret in the request body. Add OIDC_TOKEN_AUTH_METHOD=post to the config.\n"
	if !strings.Contains(o.all(), note) {
		t.Errorf("output lacks the note:\n%s", o.all())
	}
	if len(*o.calls) != 0 || readFileT(t, cfg) != before {
		t.Error("something ran or the operator's file changed")
	}
	if _, err := os.Stat(filepath.Join(repo, "deploy.config.env")); err == nil {
		t.Error("the config was copied")
	}

	// With the setting present, it goes on.
	o = runOIDC(t, oidcConfig(t, func(c *config.Config) { c.OIDCTokenAuthMethod = "post" }), oidcRepo(t, ""), answer(discovery(`["client_secret_post"]`)))
	if o.code != 0 || strings.Contains(o.all(), "Note:") {
		t.Fatalf("exit %d: %s", o.code, o.all())
	}
}

func TestUnattendedOIDCRelativeCAFileResolvedAgainstTheRepo(t *testing.T) {
	repo := oidcRepo(t, "")
	writeT(t, filepath.Join(repo, "deploy", "oidc-src", "idp-ca.pem"), "placeholder (the fetch is faked)\n")
	o := runOIDC(t, oidcConfig(t, func(c *config.Config) { c.OIDCCACertFile = "deploy/oidc-src/idp-ca.pem" }), repo, answer(discovery(`["client_secret_basic"]`)))
	if o.code != 0 {
		t.Fatalf("exit %d: %s", o.code, o.all())
	}
	if got, want := (*o.fetched)[0][1], filepath.Join(repo, "deploy/oidc-src/idp-ca.pem"); got != want {
		t.Errorf("CA file passed = %q, want %q", got, want)
	}
	abs := filepath.Join(t.TempDir(), "ca.pem")
	writeT(t, abs, "placeholder (the fetch is faked)\n")
	o = runOIDC(t, oidcConfig(t, func(c *config.Config) { c.OIDCCACertFile = abs }), oidcRepo(t, ""), answer(discovery(`["client_secret_basic"]`)))
	if got := (*o.fetched)[0][1]; got != abs {
		t.Errorf("absolute CA file passed = %q, want %q", got, abs)
	}
}

func TestUnattendedOIDCValidationStillFirst(t *testing.T) {
	cfg := oidcConfig(t, func(c *config.Config) { c.OIDCClientSecret = "" })
	o := runOIDC(t, cfg, oidcRepo(t, ""), answer(nil))
	if o.code != 1 || !strings.Contains(o.bufs.err.String(), "OIDC_CLIENT_SECRET") {
		t.Fatalf("exit %d: %s", o.code, o.all())
	}
	if len(*o.fetched) != 0 {
		t.Error("the provider was asked although the config is invalid")
	}
}

// The Clerk output is exactly what it was.
func TestUnattendedClerkOutputUnchanged(t *testing.T) {
	cfg := validConfig(t)
	r, _, b := unattendedRegistry(t, scripted{events: []engine.Event{{Kind: engine.OK, ID: "up"}}})
	var out, errb bytes.Buffer
	if code := r.Run([]string{"install", "--config", cfg, "--yes", "--repo", t.TempDir()}, &out, &errb); code != 0 {
		t.Fatalf("exit %d", code)
	}
	want := "  ✓ up\nProjectAchilles is installed: https://achilles.corp.example.com\nFirst admin: " +
		clerkadmin.ManualSteps("achilles.corp.example.com") + "\n"
	if b.out.String() != want || b.err.String() != "" {
		t.Fatalf("stdout %q stderr %q", b.out.String(), b.err.String())
	}
}

// Trust only this host has is refused before anything is written, with the
// sentence that says what to do.
func TestUnattendedOIDCHostOnlyTrustStops(t *testing.T) {
	cfg := oidcConfig(t, nil)
	before := readFileT(t, cfg)
	repo := oidcRepo(t, "")
	o := runOIDC(t, cfg, repo, fail(sysprobe.ErrHostOnlyTrust))
	if o.code != 1 {
		t.Fatalf("exit %d, want 1: %s", o.code, o.all())
	}
	const want = "This server trusts the provider through a certificate authority installed on this server, which the console does not use. Give that CA's certificate as the private CA file. Nothing was changed."
	if !strings.Contains(o.bufs.err.String(), want) {
		t.Errorf("stderr lacks the sentence:\n%s", o.bufs.err.String())
	}
	if len(*o.calls) != 0 || readFileT(t, cfg) != before {
		t.Error("the engine started or the operator's file changed")
	}
	if _, err := os.Stat(filepath.Join(repo, "deploy.config.env")); err == nil {
		t.Error("the config was copied into the checkout")
	}
}

// oidcRepo is a temp checkout whose deploy script (never run) supports OIDC;
// mode, when set, makes it an install in that mode (backend/.env).
func oidcRepo(t *testing.T, mode string) string {
	t.Helper()
	repo := t.TempDir()
	writeT(t, filepath.Join(repo, "scripts", "deploy-server.sh"), "#!/usr/bin/env bash\nOIDC_KEYS=(OIDC_ISSUER)\n")
	switch mode {
	case "oidc":
		writeT(t, filepath.Join(repo, "backend", ".env"), "NODE_ENV=production\nAUTH_MODE='oidc'\n")
	case "clerk":
		writeT(t, filepath.Join(repo, "backend", ".env"), "NODE_ENV=production\n")
	}
	return repo
}

func writeT(t *testing.T, p, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// A config of the other mode than the install's stops before anything in
// the checkout is replaced: its deploy.config.env keeps every byte.
func TestUnattendedRefusesAConfigOfTheOtherMode(t *testing.T) {
	for _, tc := range []struct {
		name, installed, says string
		cfg                   func(t *testing.T) string
	}{
		{"Clerk config over an OIDC install", "oidc", "clerk", validConfig},
		{"OIDC config over a Clerk install", "clerk", "oidc", func(t *testing.T) string { return oidcConfig(t, nil) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := oidcRepo(t, tc.installed)
			inRepo := filepath.Join(repo, "deploy.config.env")
			const kept = "# the install's own settings\nAUTH_MODE='kept'\n"
			writeT(t, inRepo, kept)
			cfg := tc.cfg(t)
			o := runOIDC(t, cfg, repo, answer(discovery(`["client_secret_basic"]`)))
			if o.code != 1 {
				t.Fatalf("exit %d, want 1: %s", o.code, o.all())
			}
			want := "This install signs in with " + tc.installed + ", but " + cfg + " says " + tc.says +
				". Nothing was changed. To change how people sign in on this install, run: sudo " +
				filepath.Join(repo, "achilles-installer") + " auth set --mode " + tc.says + "\n"
			if !strings.Contains(o.bufs.err.String(), want) {
				t.Errorf("stderr lacks %q:\n%s", want, o.bufs.err.String())
			}
			if got := readFileT(t, inRepo); got != kept {
				t.Errorf("the checkout's config changed:\n%s", got)
			}
			if len(*o.calls) != 0 || len(*o.fetched) != 0 {
				t.Errorf("engine calls %d, fetches %d", len(*o.calls), len(*o.fetched))
			}
		})
	}
}

// Same mode, or no install yet: it goes on.
func TestUnattendedSameModeOrNoInstallGoesOn(t *testing.T) {
	for _, mode := range []string{"oidc", ""} {
		o := runOIDC(t, oidcConfig(t, nil), oidcRepo(t, mode), answer(discovery(`["client_secret_basic"]`)))
		if o.code != 0 {
			t.Errorf("installed %q: exit %d: %s", mode, o.code, o.all())
		}
	}
}

// A checkout whose deploy script predates OIDC support: an OIDC config
// stops with the upgrade sentence, nothing written.
func TestUnattendedOIDCOldScriptStops(t *testing.T) {
	repo := t.TempDir()
	writeT(t, filepath.Join(repo, "scripts", "deploy-server.sh"), "#!/usr/bin/env bash\n# before OIDC\n")
	o := runOIDC(t, oidcConfig(t, nil), repo, answer(discovery(`["client_secret_basic"]`)))
	if o.code != 1 {
		t.Fatalf("exit %d, want 1: %s", o.code, o.all())
	}
	const want = "This checkout's deploy script does not support identity-provider sign-in yet: upgrade first (achilles-installer upgrade)."
	if !strings.Contains(o.bufs.err.String(), want) {
		t.Errorf("stderr lacks the sentence:\n%s", o.bufs.err.String())
	}
	if len(*o.calls) != 0 || len(*o.fetched) != 0 {
		t.Errorf("engine calls %d, fetches %d", len(*o.calls), len(*o.fetched))
	}
	if _, err := os.Stat(filepath.Join(repo, "deploy.config.env")); err == nil {
		t.Error("the config was copied")
	}
}

// The configured CA file is gone, the installed copy is there: the check
// reads the copy and says so in one line.
func TestUnattendedOIDCCAFileFallsBackToInstalledCopy(t *testing.T) {
	repo := oidcRepo(t, "")
	writeT(t, filepath.Join(repo, "deploy", "oidc", "ca.pem"), "placeholder\n")
	o := runOIDC(t, oidcConfig(t, func(c *config.Config) { c.OIDCCACertFile = "/etc/ssl/moved-away.pem" }), repo, answer(discovery(`["client_secret_basic"]`)))
	if o.code != 0 {
		t.Fatalf("exit %d: %s", o.code, o.all())
	}
	if got, want := (*o.fetched)[0][1], filepath.Join(repo, "deploy", "oidc", "ca.pem"); got != want {
		t.Errorf("CA file read = %q, want %q", got, want)
	}
	const line = "The configured CA file /etc/ssl/moved-away.pem is not there; using the installed copy deploy/oidc/ca.pem.\n"
	if !strings.Contains(o.bufs.err.String(), line) {
		t.Errorf("stderr lacks the line:\n%s", o.bufs.err.String())
	}
}

// Neither: stop before any fetch, naming the configured path.
func TestUnattendedOIDCCAFileMissingStops(t *testing.T) {
	repo := oidcRepo(t, "")
	o := runOIDC(t, oidcConfig(t, func(c *config.Config) { c.OIDCCACertFile = "certs/missing.pem" }), repo, answer(discovery(`["client_secret_basic"]`)))
	if o.code != 1 || !strings.Contains(o.bufs.err.String(), "certs/missing.pem does not exist") {
		t.Fatalf("exit %d: %s", o.code, o.all())
	}
	if len(*o.fetched) != 0 || len(*o.calls) != 0 {
		t.Errorf("fetches %d, engine calls %d", len(*o.fetched), len(*o.calls))
	}
}

// The first-administrator line names the role claim the config sets.
func TestUnattendedOIDCFirstAdminNamesTheClaim(t *testing.T) {
	cfg := oidcConfig(t, func(c *config.Config) { c.OIDCRoleClaim, c.OIDCRoleMap = "groups", "admin=/Security Team" })
	o := runOIDC(t, cfg, oidcRepo(t, ""), answer(discovery(`["client_secret_basic"]`)))
	const want = "The first administrator is whoever holds the admin role value (/Security Team) in the \"groups\" claim at Corp SSO.\n"
	if o.code != 0 || !strings.Contains(o.bufs.out.String(), want) {
		t.Fatalf("exit %d, stdout lacks %q:\n%s", o.code, want, o.all())
	}
}

// A basic-only provider and a config that says post: stop, with what to
// remove. Both methods listed, or none: the config's post stands.
func TestUnattendedOIDCPostAgainstBasicOnly(t *testing.T) {
	post := func(c *config.Config) { c.OIDCTokenAuthMethod = "post" }
	o := runOIDC(t, oidcConfig(t, post), oidcRepo(t, ""), answer(discovery(`["client_secret_basic"]`)))
	const want = "This provider does not accept the client secret in the request body. Remove OIDC_TOKEN_AUTH_METHOD=post from the config. Nothing was changed."
	if o.code != 1 || !strings.Contains(o.bufs.err.String(), want) {
		t.Fatalf("exit %d, stderr lacks %q:\n%s", o.code, want, o.all())
	}
	if len(*o.calls) != 0 {
		t.Error("the engine started")
	}
	for _, methods := range []string{`["client_secret_basic","client_secret_post"]`, `null`} {
		o = runOIDC(t, oidcConfig(t, post), oidcRepo(t, ""), answer(discovery(methods)))
		if o.code != 0 {
			t.Errorf("%s: exit %d: %s", methods, o.code, o.all())
		}
	}
}

// A discovery URL that answers 404 says what to check.
func TestUnattendedOIDCNoDocumentSaysWhatToCheck(t *testing.T) {
	err := fmt.Errorf("%w: %w", sysprobe.ErrBadAnswer, &sysprobe.StatusError{Status: 404})
	o := runOIDC(t, oidcConfig(t, nil), oidcRepo(t, ""), fail(err))
	want := "The provider did not answer with a discovery document at " + goodIssuer +
		"/.well-known/openid-configuration (HTTP 404). Check the issuer URL: it must be the exact issuer, without /.well-known/… at the end. Nothing was changed."
	if o.code != 1 || !strings.Contains(o.bufs.err.String(), want) {
		t.Fatalf("exit %d, stderr lacks %q:\n%s", o.code, want, o.all())
	}
}
