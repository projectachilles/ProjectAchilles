package cli

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The texts a failed run prints, built from the rules: every command alone
// on its own line, two spaces in, after a line that ends in a colon.

func binOf(repo string) string { return filepath.Join(repo, "achilles-installer") }
func cfgIn(repo string) string { return filepath.Join(repo, "deploy.config.env") }

// stillOldRoute: backend/.env still names the old mode; only the file changed.
func stillOldRoute(repo, oldName, newMode string, hasBak bool) string {
	cfg := cfgIn(repo)
	s := "The install still signs in with " + oldName + "; only deploy.config.env was changed.\n" +
		"To try again after fixing the cause:\n  sudo " + binOf(repo) + " auth set --mode " + newMode + "\n"
	switch {
	case hasBak:
		return s + "To undo:\n  sudo cp " + cfg + ".bak " + cfg
	case newMode == "oidc":
		return s + "To undo: remove the AUTH_MODE line from " + cfg + "."
	default:
		return s + "To undo: put AUTH_MODE=oidc back in " + cfg + "."
	}
}

// nowNewRoute: the script got as far as rewriting backend/.env, so the
// install and the file agree on the new mode.
func nowNewRoute(repo, newName, oldName, oldMode string, interrupted bool) string {
	did := "did not start"
	if interrupted {
		did = "may not have started"
	}
	s := "The install is now set to " + newName + ", but the console " + did + " with it.\n" +
		"To try again after fixing the cause:\n  sudo " + binOf(repo) + " install --config " + cfgIn(repo) + " --yes\n"
	if newName == "OIDC" {
		s += "If a setting has to change first, see:\n  sudo " + binOf(repo) + " auth set --help\n"
	}
	return s + "To go back to " + oldName + ":\n  sudo " + binOf(repo) + " auth set --mode " + oldMode
}

// genericRoute: a plain auth set, or a switch whose install cannot be read.
func genericRoute(repo string, interrupted bool) string {
	cfg := cfgIn(repo)
	s := "The settings in " + cfg + " are the new ones; the previous file is " + cfg + ".bak.\n"
	if interrupted {
		s = "The settings in " + cfg + " are the new ones and the console has not been restarted with them; the previous file is " + cfg + ".bak.\n"
	}
	return s + "To go back:\n  sudo cp " + cfg + ".bak " + cfg + "\n  sudo " + binOf(repo) + " install --config " + cfg + " --yes"
}

// printedCommands are the command lines of an output: "  sudo …".
func printedCommands(out string) []string {
	var cmds []string
	for _, l := range strings.Split(out, "\n") {
		if strings.HasPrefix(l, "  sudo ") {
			cmds = append(cmds, strings.TrimPrefix(l, "  sudo "))
		}
	}
	return cmds
}

// follow runs one printed command against the tree as the installer would
// (the same code path), adding --yes where the command asks: it returns the
// exit code and how many engine runs it made.
func follow(t *testing.T, repo, cmd string) (int, int) {
	t.Helper()
	bin := binOf(repo) + " "
	switch {
	case strings.HasPrefix(cmd, "cp "):
		f := strings.Fields(cmd)
		b, err := os.ReadFile(f[1])
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f[2], b, 0o600); err != nil {
			t.Fatal(err)
		}
		return 0, 0
	case cmd == bin+"install --config "+cfgIn(repo)+" --yes":
		r := runOIDC(t, cfgIn(repo), repo, basicOK())
		return r.code, len(*r.calls)
	case strings.HasPrefix(cmd, bin+"auth set"):
		args := strings.Fields(strings.TrimPrefix(cmd, bin))
		if !strings.HasSuffix(cmd, "--help") {
			args = append(args, "--yes")
		}
		r := runAuth(t, repo, authOpts{}, args...)
		return r.code, r.engineRuns
	}
	t.Fatalf("not a command the installer prints: %q", cmd)
	return 0, 0
}

func rewriteBackend(t *testing.T, repo, mode string) {
	t.Helper()
	line := "NODE_ENV=production\n"
	if mode == "oidc" {
		line += "AUTH_MODE='oidc'\n"
	}
	writeT(t, filepath.Join(repo, "backend", ".env"), line)
}

// A switch that does not end well names the routes that work, read from
// backend/.env after the run, and each printed command is accepted by the
// installer against the tree the failure left.
func TestAuthSwitchFailureNamesTheRouteThatWorks(t *testing.T) {
	type dir struct {
		name             string
		installed, cfg   string
		args             []string
		stdin            string
		oldName, newName string
		oldMode, newMode string
	}
	dirs := []dir{
		{"to OIDC", "clerk", clerkCfg, toOIDC, newSecret + "\n", "Clerk", "OIDC", "clerk", "oidc"},
		{"to Clerk", "oidc", oidcWithClerkCfg, []string{"auth", "set", "--mode", "clerk", "--yes"}, "", "OIDC", "Clerk", "oidc", "clerk"},
	}
	for _, d := range dirs {
		cases := []struct {
			name    string
			opts    func(repo string, cancel context.CancelFunc) authOpts
			code    int
			lead    string
			rewrote bool
			intr    bool
		}{
			{"rewrote backend/.env, then failed", func(repo string, _ context.CancelFunc) authOpts {
				return authOpts{onStart: func() { rewriteBackend(t, repo, d.newMode) }, engineErr: exitCode(3)}
			}, 1, "The deploy script failed. ", true, false},
			{"failed without touching it", func(string, context.CancelFunc) authOpts { return authOpts{engineErr: exitCode(3)} }, 1, "The deploy script failed. ", false, false},
			{"never started", func(string, context.CancelFunc) authOpts {
				return authOpts{startErr: errors.New("bash: not found")}
			}, 1, "could not start scripts/deploy-server.sh: bash: not found. ", false, false},
			{"interrupted", func(_ string, cancel context.CancelFunc) authOpts { return authOpts{onStart: cancel} }, 130, "Interrupted. ", false, true},
			{"interrupted after the rewrite", func(repo string, cancel context.CancelFunc) authOpts {
				return authOpts{onStart: func() { rewriteBackend(t, repo, d.newMode); cancel() }}
			}, 130, "Interrupted. ", true, true},
		}
		for _, c := range cases {
			repo := authRepo(t, d.installed, d.cfg)
			ctx, cancel := context.WithCancel(context.Background())
			o := c.opts(repo, cancel)
			o.ctx, o.stdin = ctx, d.stdin
			res := runAuth(t, repo, o, d.args...)
			cancel()
			want := c.lead + stillOldRoute(repo, d.oldName, d.newMode, true)
			if c.rewrote {
				want = c.lead + nowNewRoute(repo, d.newName, d.oldName, d.oldMode, c.intr)
			}
			label := d.name + ", " + c.name
			if res.code != c.code || !strings.HasSuffix(res.err, "achilles-installer auth set: "+want+"\n") {
				t.Errorf("%s: exit %d (want %d), stderr does not end with\n%s\ngot:\n%s", label, res.code, c.code, want, res.all())
				continue
			}
			if !c.rewrote {
				// The retry (auth set --mode <new>) is accepted from the
				// disagreement the failure left and reaches the engine; the
				// .bak still holds the settings from before the switch.
				cmds := printedCommands(res.err)
				if code, runs := follow(t, repo, cmds[0]); code != 0 || runs != 1 {
					t.Errorf("%s: the retry %q: exit %d, %d engine runs", label, cmds[0], code, runs)
				}
				if got := readFileT(t, cfgIn(repo)+".bak"); got != d.cfg {
					t.Errorf("%s: .bak changed by the retry:\n%s", label, got)
				}
				// The printed undo restores a file the installer accepts.
				rewriteBackend(t, repo, d.oldMode)
				follow(t, repo, cmds[1])
				if r := runAuth(t, repo, authOpts{}, "auth", "show"); r.code != 0 || !strings.Contains(r.out, "Sign-in: "+d.oldName) {
					t.Errorf("%s: after the undo auth show: exit %d: %s", label, r.code, r.all())
				}
				continue
			}
			// The install agrees with the file on the new mode: the retry
			// re-runs the deploy script, --help answers, and the way back is
			// accepted, in that order on the same tree.
			for _, cmd := range printedCommands(res.err) {
				code, runs := follow(t, repo, cmd)
				wantRuns := 1
				if strings.HasSuffix(cmd, "--help") {
					wantRuns = 0
				}
				if code != 0 || runs != wantRuns {
					t.Errorf("%s: %q: exit %d, %d engine runs", label, cmd, code, runs)
				}
			}
			if got := cfgOf(t, repo).AuthMode; got != d.oldMode {
				t.Errorf("%s: after the way back the file says %q", label, got)
			}
		}
	}
}

// A switch that started from a disagreement (a hand-edited file, no .bak)
// and failed before the rewrite: the undo names the AUTH_MODE line, and
// doing that gives a file the installer accepts.
func TestAuthSwitchFailureWithoutABak(t *testing.T) {
	handOIDC := clerkCfg + "AUTH_MODE='oidc'\nOIDC_ISSUER='" + goodIssuer + "'\nOIDC_CLIENT_ID='achilles'\nOIDC_CLIENT_SECRET='" + testSecret + "'\n"
	repo := authRepo(t, "clerk", handOIDC)
	res := runAuth(t, repo, authOpts{engineErr: exitCode(3)}, "auth", "set", "--mode", "oidc", "--yes")
	if want := "The deploy script failed. " + stillOldRoute(repo, "Clerk", "oidc", false) + "\n"; res.code != 1 || !strings.HasSuffix(res.err, want) {
		t.Fatalf("to OIDC: exit %d, want suffix\n%s\ngot:\n%s", res.code, want, res.all())
	}
	if _, err := os.Stat(cfgIn(repo) + ".bak"); err == nil {
		t.Fatal("a .bak was made from a file the install never ran")
	}
	c := cfgOf(t, repo)
	c.AuthMode = ""
	if err := c.Write(cfgIn(repo)); err != nil {
		t.Fatal(err)
	}
	if r := runAuth(t, repo, authOpts{}, "auth", "show"); r.code != 0 || !strings.Contains(r.out, "Sign-in: Clerk") {
		t.Fatalf("after removing AUTH_MODE: exit %d: %s", r.code, r.all())
	}

	handClerk := strings.Replace(oidcWithClerkCfg, "AUTH_MODE='oidc'\n", "", 1)
	repo = authRepo(t, "oidc", handClerk)
	res = runAuth(t, repo, authOpts{engineErr: exitCode(3)}, "auth", "set", "--mode", "clerk", "--yes")
	if want := "The deploy script failed. " + stillOldRoute(repo, "OIDC", "clerk", false) + "\n"; res.code != 1 || !strings.HasSuffix(res.err, want) {
		t.Fatalf("to Clerk: exit %d, want suffix\n%s\ngot:\n%s", res.code, want, res.all())
	}
	c = cfgOf(t, repo)
	c.AuthMode = "oidc"
	if err := c.Write(cfgIn(repo)); err != nil {
		t.Fatal(err)
	}
	if r := runAuth(t, repo, authOpts{}, "auth", "show"); r.code != 0 || !strings.Contains(r.out, "Sign-in: OIDC") {
		t.Fatalf("after putting AUTH_MODE=oidc back: exit %d: %s", r.code, r.all())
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
	want := "The deploy script failed. " + genericRoute(repo, false) + "\n"
	if res.code != 1 || !strings.HasSuffix(res.err, want) {
		t.Fatalf("exit %d, stderr does not end with %q:\n%s", res.code, want, res.all())
	}
}
