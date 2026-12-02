package cli

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// stillOldRoute is what a failed switch says when backend/.env still names
// the old mode: only deploy.config.env changed.
func stillOldRoute(old string) string {
	return "The install still signs in with " + old + "; only deploy.config.env was changed. " +
		"To undo: copy deploy.config.env.bak over deploy.config.env. " +
		"To try the switch again after fixing the cause: copy it back first, then run this command again."
}

// nowNewRoute is what a failed switch says when the script got as far as
// rewriting backend/.env: the install and the config agree on the new mode.
// The retry re-runs the deploy script in both directions; after a switch to
// OIDC a second line names auth set for a setting that has to change.
func nowNewRoute(repo, newName, oldName, oldMode string) string {
	bin := filepath.Join(repo, "achilles-installer")
	s := "The install is now set to " + newName + ", but the console did not start with it. " +
		"To try again after fixing the cause: sudo " + bin + " install --config " + filepath.Join(repo, "deploy.config.env") + " --yes "
	if newName == "OIDC" {
		s += "If a setting has to change first: sudo " + bin + " auth set <flags> "
	}
	return s + "To go back to " + oldName + ": sudo " + bin + " auth set --mode " + oldMode
}

// A switch that does not end well names the one route that works, read
// from backend/.env after the run.
func TestAuthSwitchFailureNamesTheRouteThatWorks(t *testing.T) {
	type dir struct {
		name                 string
		installed, cfg, args []string
		oldName, newName     string
		oldMode, newMode     string
		stdin                string
	}
	dirs := []dir{
		{name: "to OIDC", installed: []string{"clerk"}, cfg: []string{clerkCfg}, args: toOIDC, stdin: newSecret + "\n",
			oldName: "Clerk", newName: "OIDC", oldMode: "clerk", newMode: "oidc"},
		{name: "to Clerk", installed: []string{"oidc"}, cfg: []string{oidcWithClerkCfg}, args: []string{"auth", "set", "--mode", "clerk", "--yes"},
			oldName: "OIDC", newName: "Clerk", oldMode: "oidc", newMode: "clerk"},
	}
	rewrite := func(repo, mode string) {
		line := "NODE_ENV=production\n"
		if mode == "oidc" {
			line += "AUTH_MODE='oidc'\n"
		}
		writeT(t, filepath.Join(repo, "backend", ".env"), line)
	}
	for _, d := range dirs {
		cases := []struct {
			name    string
			opts    func(repo string, cancel context.CancelFunc) authOpts
			code    int
			lead    string
			rewrote bool
		}{
			{"rewrote backend/.env, then failed", func(repo string, _ context.CancelFunc) authOpts {
				return authOpts{onStart: func() { rewrite(repo, d.newMode) }, engineErr: exitCode(3)}
			}, 1, "The deploy script failed. ", true},
			{"failed without touching it", func(string, context.CancelFunc) authOpts { return authOpts{engineErr: exitCode(3)} }, 1, "The deploy script failed. ", false},
			{"never started", func(string, context.CancelFunc) authOpts {
				return authOpts{startErr: errors.New("bash: not found")}
			}, 1, "could not start scripts/deploy-server.sh: bash: not found. ", false},
			{"interrupted", func(_ string, cancel context.CancelFunc) authOpts { return authOpts{onStart: cancel} }, 130, "Interrupted. ", false},
			{"interrupted after the rewrite", func(repo string, cancel context.CancelFunc) authOpts {
				return authOpts{onStart: func() { rewrite(repo, d.newMode); cancel() }}
			}, 130, "Interrupted. ", true},
		}
		for _, c := range cases {
			repo := authRepo(t, d.installed[0], d.cfg[0])
			ctx, cancel := context.WithCancel(context.Background())
			o := c.opts(repo, cancel)
			o.ctx, o.stdin = ctx, d.stdin
			res := runAuth(t, repo, o, d.args...)
			cancel()
			want := c.lead + stillOldRoute(d.oldName)
			other := "The install is now set to"
			if c.rewrote {
				want = c.lead + nowNewRoute(repo, d.newName, d.oldName, d.oldMode)
				other = "copy deploy.config.env.bak"
			}
			if res.code != c.code || !strings.HasSuffix(res.err, "achilles-installer auth set: "+want+"\n") {
				t.Errorf("%s, %s: exit %d (want %d), stderr does not end with\n%q:\n%s", d.name, c.name, res.code, c.code, want, res.all())
			}
			for _, absent := range []string{other, "To go back: copy"} {
				if strings.Contains(res.all(), absent) {
					t.Errorf("%s, %s: names another route (%q):\n%s", d.name, c.name, absent, res.all())
				}
			}
			if !c.rewrote {
				continue
			}
			// The printed retry is accepted in both directions: the
			// unattended install's own path gets past its mode checks and
			// reaches the engine.
			retry := runOIDC(t, filepath.Join(repo, "deploy.config.env"), repo, basicOK())
			if retry.code != 0 || len(*retry.calls) != 1 {
				t.Errorf("%s, %s: the retry was refused: exit %d: %s", d.name, c.name, retry.code, retry.all())
			}
			// So is the auth set the OIDC direction names for a changed setting.
			if d.newMode == "oidc" {
				set := runAuth(t, repo, authOpts{}, "auth", "set", "--client-id", "achilles-2", "--yes")
				if set.code != 0 || set.engineRuns != 1 {
					t.Errorf("%s, %s: auth set was refused: exit %d: %s", d.name, c.name, set.code, set.all())
				}
			}
			// The printed way back is accepted: it gets past the mode checks
			// and switches the install back.
			back := runAuth(t, repo, authOpts{}, "auth", "set", "--mode", d.oldMode, "--yes")
			if back.code != 0 || back.engineRuns != 1 || cfgOf(t, repo).AuthMode != d.oldMode {
				t.Errorf("%s, %s: the way back was refused: exit %d: %s", d.name, c.name, back.code, back.all())
			}
		}
	}
}

// A switch whose install state cannot be read afterwards (backend/.env gone)
// keeps the generic recovery text.
func TestAuthSwitchFailureWithoutAReadableInstall(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", engineErr: exitCode(3), onStart: func() {
		if err := os.Remove(filepath.Join(repo, "backend", ".env")); err != nil {
			t.Fatal(err)
		}
	}}, toOIDC...)
	cfg := filepath.Join(repo, "deploy.config.env")
	want := "The deploy script failed. The settings in deploy.config.env are the new ones; the previous file is deploy.config.env.bak. " +
		"To go back: copy it over deploy.config.env and run sudo " + filepath.Join(repo, "achilles-installer") + " install --config " + cfg + " --yes\n"
	if res.code != 1 || !strings.HasSuffix(res.err, want) {
		t.Fatalf("exit %d, stderr does not end with %q:\n%s", res.code, want, res.all())
	}
}
