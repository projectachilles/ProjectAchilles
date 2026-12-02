package cli

import (
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// secretArgs are the ways a secret can end up among auth's arguments: a
// stray argument, the word after a flag that takes no value, a flag's value,
// a token that starts with "-", a value given to a flag that takes none,
// and tokens the flag package calls bad syntax.
var secretArgs = map[string][]string{
	"stray argument":        {newSecret},
	"after --secret-stdin":  {"--secret-stdin", newSecret},
	"a flag's value":        {"--issuer=" + newSecret},
	"a flag's next word":    {"--client-id", newSecret},
	"token starting with -": {"-" + newSecret},
	"--name=value unknown":  {"--" + newSecret + "=x"},
	"value of a bool flag":  {"--yes=" + newSecret},
	"three dashes":          {"---" + newSecret},
	"empty name":            {"--=" + newSecret},
}

// Without root, auth set's and auth show's "needs root" line repeats the
// command words and known flag names only (runAuth fails the test when the
// secret is in any output).
func TestAuthNeedsRootNeverRepeatsASecret(t *testing.T) {
	for name, args := range secretArgs {
		repo := authRepo(t, "oidc", authOIDCCfg)
		res := runAuth(t, repo, authOpts{notRoot: true}, append([]string{"auth", "set"}, args...)...)
		if res.code != 1 || !strings.Contains(res.err, "needs root: sudo ") {
			t.Errorf("%s: exit %d: %s", name, res.code, res.all())
		}
		unchanged(t, repo, authOIDCCfg, res)
	}
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{notRoot: true}, "auth", "set", "--secret-stdin", newSecret)
	if want := " auth set --secret-stdin --repo …\n"; !strings.HasSuffix(res.err, want) {
		t.Errorf("stderr %q does not end with %q", res.err, want)
	}
	res = runAuth(t, repo, authOpts{notRoot: true}, "auth", "set", "--yes", "--issuer="+newSecret)
	if want := " auth set --yes --issuer --repo …\n"; !strings.HasSuffix(res.err, want) {
		t.Errorf("stderr %q does not end with %q", res.err, want)
	}

	// auth show asks for root only when it cannot read the files.
	if os.Geteuid() == 0 {
		t.Skip("root reads every file")
	}
	cfg := filepath.Join(repo, "deploy.config.env")
	if err := os.Chmod(cfg, 0o000); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(cfg, 0o600)
	for _, cmd := range [][]string{{"auth"}, {"auth", "show"}} {
		for name, args := range secretArgs {
			res := runAuth(t, repo, authOpts{notRoot: true}, append(slices.Clone(cmd), args...)...)
			if res.code == 0 {
				t.Errorf("%v %s: exit 0: %s", cmd, name, res.all())
			}
		}
	}
}

// The other day-2 commands repeat their arguments as before.
func TestDay2NeedsRootRepeatsArgumentsAsBefore(t *testing.T) {
	res := runAuth(t, t.TempDir(), authOpts{notRoot: true}, "upgrade", "--ref", "v9.9.9")
	if !strings.Contains(res.err, " upgrade --ref v9.9.9 --repo ") {
		t.Fatalf("stderr %q", res.err)
	}
}

// As root, the same arguments stop at the flags with exit 2 (or at the
// settings' rules), the secret repeated nowhere.
func TestAuthFlagErrorsNeverRepeatASecret(t *testing.T) {
	for _, cmd := range [][]string{{"auth", "set"}, {"auth", "show"}, {"auth"}} {
		for name, args := range secretArgs {
			if name == "a flag's next word" {
				// As root --client-id <word> is a client id, shown in the
				// summary as the operator typed it.
				continue
			}
			repo := authRepo(t, "oidc", authOIDCCfg)
			res := runAuth(t, repo, authOpts{stdinTTY: true}, append(slices.Clone(cmd), args...)...)
			if res.code == 0 {
				t.Errorf("%v %s: exit 0: %s", cmd, name, res.all())
			}
			unchanged(t, repo, authOIDCCfg, res)
		}
	}
}

// The reading of auth's arguments before the flag package sees them: what
// is refused, and what a "needs root" line may repeat.
func TestAuthArgsReading(t *testing.T) {
	fl := newAuthSetFlags(io.Discard)
	for _, tc := range []struct {
		args    []string
		problem string
		help    bool
		shown   string
	}{
		{[]string{"--yes", "--issuer", "https://x"}, "", false, "--yes --issuer …"},
		{[]string{"--issuer=https://x", "-yes=true"}, "", false, "--issuer -yes …"},
		{[]string{"--issuer"}, "--issuer needs a value.", false, "--issuer"},
		{[]string{"--yes=" + newSecret}, "--yes takes no value.", false, "--yes …"},
		{[]string{"-" + newSecret}, unknownFlagProblem, false, "…"},
		{[]string{"---" + newSecret}, unknownFlagProblem, false, "…"},
		{[]string{"--=" + newSecret}, unknownFlagProblem, false, "…"},
		{[]string{"--client-id", "-" + newSecret, "--yes"}, "", false, "--client-id --yes …"},
		// The flags end at the stray word (the check stops there; the "no
		// arguments" refusal follows), but a later flag name may be shown.
		{[]string{"--yes", newSecret, "--issuer"}, "", false, "--yes --issuer …"},
		{[]string{"--", newSecret}, "", false, "…"},
		{[]string{"--yes", "-h"}, "", true, "--yes -h"},
		{[]string{"--help"}, "", true, "--help"},
	} {
		problem, help := checkAuthArgs(fl.fset, tc.args)
		shown := strings.Join(shownAuthArgs(fl.fset, tc.args), " ")
		if problem != tc.problem || help != tc.help || shown != tc.shown {
			t.Errorf("%q: problem %q help %v shown %q; want %q %v %q", tc.args, problem, help, shown, tc.problem, tc.help, tc.shown)
		}
		if strings.Contains(problem+shown, newSecret) {
			t.Errorf("%q: the secret is repeated", tc.args)
		}
	}
}

// Help still works with the stricter reading.
func TestAuthHelpStillWorks(t *testing.T) {
	for _, h := range []string{"-h", "--help", "-help"} {
		res := runAuth(t, authRepo(t, "oidc", authOIDCCfg), authOpts{}, "auth", "set", h)
		if res.code != 0 || !strings.Contains(res.err, "Usage: achilles-installer auth set") {
			t.Errorf("%s: exit %d: %s", h, res.code, res.all())
		}
	}
}
