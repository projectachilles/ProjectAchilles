package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/oidccheck"
	"github.com/projectachilles/ProjectAchilles/installer/internal/tui"
)

// A plain auth set with nothing installed refuses like --mode does.
func TestAuthSetWithNothingInstalled(t *testing.T) {
	repo := authRepo(t, "", authOIDCCfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--client-id", "x2", "--yes")
	want := "achilles-installer auth set: Nothing is installed yet. Run the install and choose how people sign in there:\n  sudo " + binOf(repo) + " install\n"
	if res.code != 1 || res.err != want {
		t.Fatalf("exit %d: %q", res.code, res.err)
	}
	unchanged(t, repo, authOIDCCfg, res)
}

// A relative --repo: every path and command printed is absolute.
func TestAuthPrintsAbsolutePaths(t *testing.T) {
	repo := authRepo(t, "clerk", authOIDCCfg)
	wd, _ := os.Getwd()
	t.Cleanup(func() { os.Chdir(wd) })
	if err := os.Chdir(filepath.Dir(repo)); err != nil {
		t.Fatal(err)
	}
	res := runAuth(t, filepath.Base(repo), authOpts{}, "auth")
	if res.code != 1 || !strings.Contains(res.err, "\n  sudo "+binOf(repo)+" auth set --mode oidc\n") ||
		!strings.Contains(res.err, cfgIn(repo)) {
		t.Fatalf("exit %d:\n%s", res.code, res.err)
	}
}

// The prompt says what runs.
func TestAuthPromptSaysWhatRuns(t *testing.T) {
	if authConfirmPrompt != "Write these settings and re-run the deploy script (the console restarts)? [y/N] " {
		t.Fatalf("prompt %q", authConfirmPrompt)
	}
}

// A switch to Clerk checks the publishable key before anything is written,
// and its success text says how to get a first admin, with no call to Clerk.
func TestAuthSwitchToClerkChecksThePublishableKey(t *testing.T) {
	bad := strings.Replace(oidcWithClerkCfg, "pk_test_Y2xlcmsuY29ycC5leGFtcGxlLmNvbSQ=", "pk_test_not-a-key", 1)
	repo := authRepo(t, "oidc", bad)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "clerk", "--yes")
	want := "CLERK_PUBLISHABLE_KEY in " + cfgIn(repo) + " is not a Clerk publishable key. Nothing was changed."
	if res.code != 1 || !strings.Contains(res.err, want) || strings.Contains(res.all(), "not-a-key") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, bad, res)

	repo = authRepo(t, "oidc", oidcWithClerkCfg)
	res = runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "clerk", "--yes")
	if res.code != 0 || !strings.HasSuffix(res.out, clerkDone("achilles.corp.example.com")+bakNote(repo, true)) || strings.Contains(res.out, "Clerk again") {
		t.Fatalf("exit %d:\n%s", res.code, res.out)
	}
}

// The report's refusals name a command that works, on its own line; with a
// file that already says OIDC (a switch from a disagreement) the install is
// re-run only after the file says Clerk again.
func TestAuthReportRefusalsNameAWorkingCommand(t *testing.T) {
	down := `[{"Service":"backend","State":"exited"}]`
	for name, o := range map[string]authOpts{
		"no output":     {report: ptr(""), reportErr: exitCode(1)},
		"image missing": {ps: &down, imageMissing: true},
	} {
		repo := authRepo(t, "clerk", clerkCfg)
		o.stdin = newSecret + "\n"
		res := runAuth(t, repo, o, toOIDC...)
		cmds := printedCommands(res.err)
		if res.code != 1 || len(cmds) != 1 {
			t.Fatalf("%s: exit %d: %s", name, res.code, res.all())
		}
		if code, runs := follow(t, repo, cmds[0]); code != 0 || runs != 1 {
			t.Errorf("%s: %q: exit %d, %d runs", name, cmds[0], code, runs)
		}

		handOIDC := clerkCfg + "AUTH_MODE='oidc'\nOIDC_ISSUER='" + goodIssuer + "'\nOIDC_CLIENT_ID='achilles'\nOIDC_CLIENT_SECRET='" + testSecret + "'\n"
		repo = authRepo(t, "clerk", handOIDC)
		res = runAuth(t, repo, authOpts{report: o.report, reportErr: o.reportErr, ps: o.ps, imageMissing: o.imageMissing}, "auth", "set", "--mode", "oidc", "--yes")
		first := "Remove the AUTH_MODE line from " + cfgIn(repo) + " (the OIDC_* settings can stay), re-run the install, then run this again:\n"
		if res.code != 1 || !strings.Contains(res.err, first) {
			t.Fatalf("%s, from a disagreement: exit %d: %s", name, res.code, res.all())
		}
		c := cfgOf(t, repo)
		c.AuthMode = ""
		if err := c.Write(cfgIn(repo)); err != nil {
			t.Fatal(err)
		}
		cmds = printedCommands(res.err)
		if code, runs := follow(t, repo, cmds[0]); code != 0 || runs != 1 {
			t.Errorf("%s, from a disagreement: %q: exit %d, %d runs", name, cmds[0], code, runs)
		}
	}
}

// auth set --help lists the exit codes and how a relative --ca-file is read.
func TestAuthSetHelpExitCodesAndCAFile(t *testing.T) {
	res := runAuth(t, authRepo(t, "oidc", authOIDCCfg), authOpts{}, "auth", "set", "--help")
	for _, want := range []string{
		"Exit codes: 0 done, nothing to change, or declined at the prompt; 1 refused or failed; 2 usage; 130 interrupted.",
		"A relative --ca-file is read from the repository root.",
	} {
		if res.code != 0 || !strings.Contains(res.err, want) {
			t.Errorf("help lacks %q:\n%s", want, res.err)
		}
	}
}

// The registry's unknown-command error repeats only the first word, escaped.
func TestUnknownCommandRepeatsOnlyTheFirstWord(t *testing.T) {
	var out, errb bytes.Buffer
	code := NewRegistry("t").Run([]string{"frob\x1b[2J", "s3cr3t-value"}, &out, &errb)
	if code != 2 || strings.Contains(errb.String(), "s3cr3t") || strings.Contains(errb.String(), "\x1b") ||
		!strings.HasPrefix(errb.String(), `achilles-installer: unknown command "frob\x1b[2J"`) {
		t.Fatalf("exit %d: %q", code, errb.String())
	}
}

// The unattended install's success line shows the redirect URI escaped.
func TestUnattendedInstallEscapesTheRedirectURI(t *testing.T) {
	const domain = "achilles.corp.example.com\x1b[2J"
	repo := oidcRepo(t, "")
	cfg := oidcConfig(t, func(c *config.Config) { c.AchillesDomain = domain })
	o := runOIDC(t, cfg, repo, basicOK())
	// The redirect URI's line (the domain line above it is the generic
	// install output, outside this change).
	if !strings.Contains(o.bufs.out.String(), "Register this redirect URI at the provider:\n"+tui.ShownValue(oidccheck.RedirectURI(domain))+"\n") {
		t.Fatalf("exit %d:\n%q", o.code, o.all())
	}
}
