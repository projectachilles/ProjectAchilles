package cli

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/projectachilles/ProjectAchilles/installer/internal/engine"
	"github.com/projectachilles/ProjectAchilles/installer/internal/oidccheck"
	"github.com/projectachilles/ProjectAchilles/installer/internal/tui"
)

// engineCase is one way the engine part of auth set can end.
type engineCase struct {
	name string
	o    func(ctx context.Context, cancel context.CancelFunc) authOpts
	code int
	// lead is what the error starts with; the recovery lines follow.
	lead, settings string
}

var engineCases = []engineCase{
	{"ran and failed", func(context.Context, context.CancelFunc) authOpts { return authOpts{engineErr: exitCode(3)} }, 1,
		"The deploy script failed. ", "The settings in deploy.config.env are the new ones; the previous file is deploy.config.env.bak."},
	{"runner could not be made", func(context.Context, context.CancelFunc) authOpts {
		return authOpts{runnerErr: errors.New("no engine here\x1b[31m")}
	}, 1, `no engine here\x1b[31m. `, "The settings in deploy.config.env are the new ones; the previous file is deploy.config.env.bak."},
	{"script could not be launched", func(context.Context, context.CancelFunc) authOpts {
		return authOpts{startErr: errors.New("bash: not found")}
	}, 1, "could not start scripts/deploy-server.sh: bash: not found. ", "The settings in deploy.config.env are the new ones; the previous file is deploy.config.env.bak."},
	{"interrupted", func(_ context.Context, cancel context.CancelFunc) authOpts { return authOpts{onStart: cancel} }, 130,
		"Interrupted. ", "The settings in deploy.config.env are the new ones and the console has not been restarted with them; the previous file is deploy.config.env.bak."},
}

func TestAuthSetEngineEndings(t *testing.T) {
	for _, switching := range []bool{false, true} {
		for _, ec := range engineCases {
			ctx, cancel := context.WithCancel(context.Background())
			o := ec.o(ctx, cancel)
			o.ctx = ctx
			var repo, before string
			var args []string
			if switching {
				repo, before = authRepo(t, "clerk", clerkCfg), clerkCfg
				o.stdin = newSecret + "\n"
				args = toOIDC
			} else {
				repo, before = authRepo(t, "oidc", authOIDCCfg), authOIDCCfg
				args = []string{"auth", "set", "--yes", "--client-id", "x2"}
			}
			res := runAuth(t, repo, o, args...)
			cancel()
			cfg := filepath.Join(repo, "deploy.config.env")
			bin := filepath.Join(repo, "achilles-installer")
			want := "achilles-installer auth set: " + ec.lead + ec.settings +
				" To go back: copy it over deploy.config.env and run sudo " + bin + " install --config " + cfg + " --yes"
			if switching {
				// backend/.env untouched: the install still signs in with Clerk.
				want = "achilles-installer auth set: " + ec.lead + stillOldRoute("Clerk")
			}
			want += "\n"
			if res.code != ec.code || !strings.HasSuffix(res.err, want) {
				t.Errorf("switch=%v %s: exit %d (want %d), stderr does not end with\n%q:\n%s", switching, ec.name, res.code, ec.code, want, res.all())
			}
			if ec.name != "ran and failed" && strings.Contains(res.all(), "The deploy script failed") {
				t.Errorf("switch=%v %s: says the script failed", switching, ec.name)
			}
			if strings.Contains(res.all(), "\x1b") {
				t.Errorf("switch=%v %s: an escape character reached the output", switching, ec.name)
			}
			if readFileT(t, cfg+".bak") != before {
				t.Errorf("switch=%v %s: the backup is not the previous file", switching, ec.name)
			}
		}
	}
}

// The switch to Clerk ends the same three ways; with backend/.env untouched
// the install still signs in with OIDC, and only the undo route is named.
func TestAuthSwitchToClerkEngineEndings(t *testing.T) {
	for _, ec := range engineCases {
		ctx, cancel := context.WithCancel(context.Background())
		o := ec.o(ctx, cancel)
		o.ctx = ctx
		repo := authRepo(t, "oidc", oidcWithClerkCfg)
		res := runAuth(t, repo, o, "auth", "set", "--mode", "clerk", "--yes")
		cancel()
		if res.code != ec.code || !strings.Contains(res.err, ec.lead+stillOldRoute("OIDC")) || strings.Contains(res.err, "To go back") {
			t.Errorf("%s: exit %d: %s", ec.name, res.code, res.all())
		}
	}
}

// Ctrl-C while the secret is typed, or at the confirmation, is seen only
// after Enter: nothing is written then.
func TestAuthSetInterruptedBeforeWritingChangesNothing(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{ctx: ctx, stdinTTY: true, passwords: []string{newSecret, newSecret}, onPassword: cancel},
		"auth", "set", "--rotate-secret", "--yes")
	if res.code != 130 || !strings.Contains(res.err, "Interrupted. Nothing was changed.") {
		t.Fatalf("secret: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
	if res.fetches != 0 {
		t.Error("the provider was asked after the interrupt")
	}

	for _, args := range [][]string{
		{"auth", "set", "--client-id", "x2"},
		{"auth", "set", "--mode", "oidc", "--issuer", goodIssuer, "--client-id", "achilles"},
		{"auth", "set", "--mode", "clerk"},
	} {
		ctx, cancel := context.WithCancel(context.Background())
		repo, before := authRepo(t, "oidc", oidcWithClerkCfg), oidcWithClerkCfg
		var pw []string
		if args[3] == "oidc" {
			repo, before = authRepo(t, "clerk", clerkCfg), clerkCfg
			pw = []string{newSecret, newSecret}
		}
		res := runAuth(t, repo, authOpts{ctx: ctx, stdinTTY: true, passwords: pw, stdinReader: &cancelOnRead{cancel: cancel, data: "y\n"}}, args...)
		if res.code != 130 || !strings.Contains(res.err, "Interrupted. Nothing was changed.") {
			t.Errorf("%v: exit %d: %s", args, res.code, res.all())
		}
		unchanged(t, repo, before, res)
	}
}

// cancelOnRead cancels the command's context when the answer is read, as a
// Ctrl-C typed before Enter does.
type cancelOnRead struct {
	cancel context.CancelFunc
	data   string
}

func (c *cancelOnRead) Read(p []byte) (int, error) {
	c.cancel()
	if c.data == "" {
		return 0, errors.New("EOF")
	}
	n := copy(p, c.data)
	c.data = c.data[n:]
	return n, nil
}

// The redirect URI comes from ACHILLES_DOMAIN in the file: shown escaped.
func TestAuthRedirectURIIsEscaped(t *testing.T) {
	const domain = "achilles.corp.example.com\x1b[2J"
	cfg := strings.Replace(authOIDCCfg, "ACHILLES_DOMAIN='achilles.corp.example.com'", "ACHILLES_DOMAIN='"+domain+"'", 1)
	repo := authRepo(t, "oidc", cfg)
	res := runAuth(t, repo, authOpts{}, "auth")
	want := tui.ShownValue(oidccheck.RedirectURI(domain))
	if strings.Contains(res.out, "\x1b") || !strings.Contains(res.out, want) {
		t.Fatalf("show:\n%q", res.out)
	}
	res = runAuth(t, repo, authOpts{}, "auth", "set", "--yes", "--role-map", "admin=Sec")
	if res.code != 0 || strings.Contains(res.out, "\x1b") || !strings.Contains(res.out, "\n"+want+"\n") {
		t.Fatalf("set: exit %d:\n%q", res.code, res.out)
	}
}

// hookRun is an engine run whose Start can fail or run a hook first.
type hookRun struct {
	envRun
	onStart  func()
	startErr error
}

func (h hookRun) Start(ctx context.Context) (<-chan engine.Event, func() error, error) {
	if h.startErr != nil {
		return nil, nil, h.startErr
	}
	if h.onStart != nil {
		h.onStart()
	}
	return h.envRun.Start(ctx)
}

func (h hookRun) WithEnv(env ...string) engine.Starter {
	h.envRun = h.envRun.WithEnv(env...).(envRun)
	return h
}
