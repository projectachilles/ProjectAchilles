package cli

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/projectachilles/ProjectAchilles/installer/internal/clerkadmin"
	"github.com/projectachilles/ProjectAchilles/installer/internal/clerkkey"
	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/day2"
	"github.com/projectachilles/ProjectAchilles/installer/internal/oidccheck"
	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
	"github.com/projectachilles/ProjectAchilles/installer/internal/tui"
)

// Texts of achilles-installer auth.
const (
	clerkSetRefusal      = "This install signs in with Clerk. To switch it to your identity provider, add --mode oidc with at least --issuer and --client-id."
	unreachableRefusal   = "This server could not reach the provider, so the new settings were not checked. Nothing was changed. To write them anyway, add --no-issuer-check (it skips this check only; certificate verification is never skipped)."
	postOnlyRefusal      = "This provider wants the client secret in the request body. Use --token-auth-method post."
	noPromptRefusal      = "Run with --yes to change settings without a prompt."
	secretStdinOnTTY     = "--secret-stdin reads the secret from a pipe; use --rotate-secret to type it."
	rotateWithoutTTY     = "--rotate-secret asks for the secret on the terminal; to read it from a pipe, use --secret-stdin."
	bothSecretInputs     = "Use either --rotate-secret or --secret-stdin, not both."
	secretsDiffer        = "The two entries differ."
	authConfirmPrompt    = "Write these settings and re-run the deploy script (the console restarts)? [y/N] "
	authUpdated          = "The sign-in settings were updated."
	authNothingToChange  = "Nothing to change."
	authNothingChanged   = "Nothing was changed."
	authNotSet           = "(not set)"
	authSecretChangeLine = "client secret: changed"
)

// Texts of auth set --mode (switching the sign-in mode).
const (
	nothingInstalled  = "Nothing is installed yet. Run the install and choose how people sign in there:\n%s"
	secretNeeded      = "The client secret is needed: pipe it with --secret-stdin."
	switchSignOutLine = "People signed in now will be signed out, and CLI sign-ins will have to be made again."
	cliLoginAgain     = "CLI sign-ins from before the switch no longer work: run achilles login again."
	reviewAPIKeys     = "Review the API keys in Settings: they keep the organization they were created with."
	clerkAgain        = "The install signs in with Clerk. The OIDC settings are kept in deploy.config.env for a later switch."
	severalOrgs       = "This install holds data for more than one organization. Choose the one people will sign in to with --org <id>. The others' data stays in place and out of reach."
	orgNotNeeded      = "This install holds no data under an organization, so --org is not needed. Leave it out."
	unknownOrg        = "--org names no organization this install holds data for. Choose one of those listed above."
	// switchAuthModeEnv tells the deploy script the run is a deliberate
	// switch (its guard otherwise stops an OIDC install going to Clerk). It
	// is given to a switch's run only.
	switchAuthModeEnv = "ACHILLES_SWITCH_AUTH_MODE=1"
)

// registerAuth binds auth (= auth show), auth show and auth set. show reads
// without root when the files are readable; set needs root like the other
// day-2 commands that re-run the deploy script.
func registerAuth(r *Registry, dio day2IO) {
	r.Register("auth", authShowCmd(dio, "auth"))
	r.Register("auth show", authShowCmd(dio, "auth show"))
	r.Register("auth set", asRootShown(dio, "auth set", func(args []string) error {
		return authRootError("auth set", newAuthSetFlags(io.Discard).fset, args)
	}, withSignals(authSetCmd(dio))))
}

// unknownFlagProblem: an argument that looks like a flag but is none of
// the command's. It is not repeated: it may be a secret.
const unknownFlagProblem = "An argument is not one of this command's flags. It is not repeated here, in case it is a secret."

// authToken is one argument as the flag package reads it.
type authToken struct {
	flag     bool   // a flag (false: the flags end here, or "--")
	bad      bool   // a dash token the flag package refuses ("---x", "--=x")
	dashes   string // "-" or "--", as typed
	name     string // the flag's name, up to "="
	hasValue bool   // "=value" follows the name
	value    string
}

func readAuthToken(t string) authToken {
	if len(t) < 2 || t[0] != '-' {
		return authToken{} // a word: the flags end
	}
	n := 1
	if t[1] == '-' {
		n = 2
		if len(t) == 2 {
			return authToken{} // "--": the flags end
		}
	}
	name := t[n:]
	if name == "" || name[0] == '-' || name[0] == '=' {
		return authToken{bad: true}
	}
	tok := authToken{flag: true, dashes: t[:n], name: name}
	if i := strings.IndexByte(name, '='); i >= 0 {
		tok.name, tok.value, tok.hasValue = name[:i], name[i+1:], true
	}
	return tok
}

func isBoolFlag(f *flag.Flag) bool {
	b, ok := f.Value.(interface{ IsBoolFlag() bool })
	return ok && b.IsBoolFlag()
}

// checkAuthArgs reads args as the flag package will, before it does: the
// flag package's own errors repeat a token that may be a secret (an
// unknown "-<secret>" whole, a refused value of a flag that takes none).
// It returns the problem, in words that name only a flag of the command,
// or help when a help flag is reached.
func checkAuthArgs(fset *flag.FlagSet, args []string) (problem string, help bool) {
	for i := 0; i < len(args); i++ {
		tok := readAuthToken(args[i])
		switch {
		case tok.bad:
			return unknownFlagProblem, false
		case !tok.flag:
			return "", false // the rest is for parseAuthFlags' "no arguments"
		}
		f := fset.Lookup(tok.name)
		switch {
		case f == nil && (tok.name == "h" || tok.name == "help"):
			return "", true
		case f == nil:
			return unknownFlagProblem, false
		case isBoolFlag(f):
			if _, err := strconv.ParseBool(tok.value); tok.hasValue && err != nil {
				return "--" + tok.name + " takes no value.", false
			}
		case !tok.hasValue:
			if i+1 == len(args) {
				return "--" + tok.name + " needs a value.", false
			}
			i++ // its value, whatever it looks like
		}
	}
	return "", false
}

// shownAuthArgs is what a message may repeat of args: the names of the
// command's own flags as typed, never a value, a word or an unknown flag,
// with "…" at the end when anything was left out.
func shownAuthArgs(fset *flag.FlagSet, args []string) []string {
	var out []string
	cut := false
	for i := 0; i < len(args); i++ {
		if args[i] == "--" {
			cut = true // every word after it is an argument
			break
		}
		tok := readAuthToken(args[i])
		f := fset.Lookup(tok.name)
		help := tok.name == "h" || tok.name == "help"
		if !tok.flag || (f == nil && !help) {
			cut = true
			continue
		}
		out = append(out, tok.dashes+tok.name)
		switch {
		case tok.hasValue:
			cut = true
		case f != nil && !isBoolFlag(f) && i+1 < len(args):
			i++
			cut = true
		}
	}
	if cut {
		out = append(out, "…")
	}
	return out
}

// authRootError is rootError for the auth commands: it repeats the command
// and its flag names only, since an argument may be a secret.
func authRootError(name string, fset *flag.FlagSet, args []string) error {
	return fmt.Errorf("needs root: sudo %s %s", os.Args[0], strings.Join(append([]string{name}, shownAuthArgs(fset, args)...), " "))
}

// parseAuthFlags parses args. A flag error or a stray argument exits 2 with
// the usage; a stray argument is not repeated, since it may be a secret
// typed in the wrong place. A help request returns flag.ErrHelp.
func parseAuthFlags(fset *flag.FlagSet, name string, args []string) error {
	out := fset.Output()
	problem, help := checkAuthArgs(fset, args)
	switch {
	case help:
		fset.Usage()
		return flag.ErrHelp
	case problem != "":
		fmt.Fprintf(out, "achilles-installer %s: %s\n", name, problem)
		fset.Usage()
		return exitWith(2, nil)
	}
	// The flag package's own error text could repeat a value: never shown.
	fset.SetOutput(io.Discard)
	err := fset.Parse(args)
	fset.SetOutput(out)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fset.Usage()
			return err
		}
		fmt.Fprintf(out, "achilles-installer %s: the flags could not be read.\n", name)
		fset.Usage()
		return exitWith(2, nil)
	}
	if fset.NArg() > 0 {
		fmt.Fprintf(fset.Output(), "achilles-installer %s takes no arguments, only flags.\n", name)
		fset.Usage()
		return exitWith(2, nil)
	}
	return nil
}

// readAuthConfig reads <root>/deploy.config.env, the one place the sign-in
// settings live, and refuses an AUTH_MODE the tooling does not know. An OIDC
// install with no file gets the wizard's Welcome sentence.
func readAuthConfig(root string) (config.Config, string, error) {
	cfgPath := filepath.Join(root, "deploy.config.env")
	installedAs, installed := config.InstalledMode(root)
	c, err := config.Load(cfgPath)
	switch {
	case err == nil:
	case errors.Is(err, fs.ErrNotExist) && installed && installedAs == "oidc":
		return c, cfgPath, exitWith(1, errors.New(tui.InstalledOIDCMessage))
	case errors.Is(err, fs.ErrNotExist):
		return c, cfgPath, fmt.Errorf("%s not found: the sign-in settings are kept in it", cfgPath)
	default:
		return c, cfgPath, err
	}
	for _, p := range c.Validate() {
		if p.Key == "AUTH_MODE" {
			return c, cfgPath, exitWith(1, fmt.Errorf("%s: %s", p.Key, p.Message))
		}
	}
	return c, cfgPath, nil
}

// configMode is the sign-in mode a config file says.
func configMode(c config.Config) string {
	if c.IsOIDC() {
		return "oidc"
	}
	return "clerk"
}

// loadAuthConfig is readAuthConfig that also stops when the file names
// another sign-in mode than the install has (auth, auth show and a plain
// auth set), naming the commands that work from there. Without an install
// the file's own mode counts.
func loadAuthConfig(root string) (config.Config, string, error) {
	c, cfgPath, err := readAuthConfig(root)
	if err != nil {
		return c, cfgPath, err
	}
	if installedAs, installed := config.InstalledMode(root); installed && installedAs != configMode(c) {
		return c, cfgPath, modeDisagreement(root, cfgPath, installedAs)
	}
	return c, cfgPath, nil
}

// modeDisagreement is the stop for a file that says another mode than the
// install runs.
func modeDisagreement(root, cfgPath, installedAs string) error {
	if installedAs == "oidc" {
		return exitWith(1, errors.New(tui.InstalledOIDCMessage+"\nTo switch to Clerk instead:\n"+cmdLine(root, "auth", "set", "--mode", "clerk")))
	}
	return exitWith(1, fmt.Errorf("This install signs in with Clerk, but %s says OIDC.\nTo finish switching to OIDC:\n%s\n"+
		"To stay with Clerk: remove the AUTH_MODE line from %s (the OIDC_* settings can stay).",
		cfgPath, cmdLine(root, "auth", "set", "--mode", "oidc"), cfgPath))
}

// cmdLine is an installer command as the auth commands print one: alone on
// its line, two spaces in, pasteable (sudo and the binary's path).
func cmdLine(root string, words ...string) string {
	return "  " + strings.Join(append([]string{"sudo", filepath.Join(root, "achilles-installer")}, words...), " ")
}

// absRoot makes the checkout's path absolute, so every command and path the
// auth commands print can be pasted from anywhere.
func absRoot(root string) string {
	if a, err := filepath.Abs(root); err == nil {
		return a
	}
	return root
}

// permissionDenied reports whether a file exists but this user cannot read it.
func permissionDenied(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return errors.Is(err, fs.ErrPermission)
	}
	f.Close()
	return false
}

func authShowCmd(dio day2IO, name string) Handler {
	return func(_ context.Context, args []string) error {
		fset := newFlagSet(name, dio.stderr)
		repo := fset.String("repo", "", repoFlagHelp)
		fset.Usage = func() {
			fmt.Fprintf(fset.Output(), "Usage: achilles-installer %s [--repo DIR]\n", name)
			fset.PrintDefaults()
		}
		if err := parseAuthFlags(fset, name, args); err != nil {
			return helpOK(err)
		}
		root := absRoot(repoDir(*repo))
		// No root needed to read files this user can read; otherwise the
		// same requirement as the other day-2 commands.
		if dio.isRoot != nil && !dio.isRoot() &&
			(permissionDenied(filepath.Join(root, "deploy.config.env")) || permissionDenied(filepath.Join(root, "backend", ".env"))) {
			return authRootError(name, fset, args)
		}
		c, _, err := loadAuthConfig(root)
		if err != nil {
			return err
		}
		_, installed := config.InstalledMode(root)
		printAuth(dio.stdout, root, c, installed)
		return nil
	}
}

// printAuth shows the sign-in settings, never the client secret.
func printAuth(w io.Writer, root string, c config.Config, installed bool) {
	if !c.IsOIDC() {
		fmt.Fprintln(w, "Sign-in: Clerk")
		// As the wizard's Review shows it; never the secret key.
		clerk := authNotSet
		if k, err := clerkkey.DecodePublishable(c.ClerkPublishableKey); err == nil {
			env := "development"
			if k.Live {
				env = "production"
			}
			clerk = fmt.Sprintf("%s key for %s (%s)", tui.ShownValue(strings.TrimSpace(c.ClerkPublishableKey)[:8]), tui.ShownValue(k.FAPIHost), env)
		}
		fmt.Fprintf(w, "  %s  %s\n", "Clerk", clerk)
		if !installed {
			// auth set refuses with nothing installed: the wizard chooses.
			fmt.Fprintln(w, "Nothing is installed yet. To choose how people sign in, run:")
			fmt.Fprintln(w, cmdLine(root, "install"))
			return
		}
		fmt.Fprintln(w, "To sign people in with your identity provider, run:")
		fmt.Fprintln(w, cmdLine(root, "auth", "set", "--mode", "oidc", "--issuer", "<url>", "--client-id", "<id>"))
		return
	}
	fmt.Fprintln(w, "Sign-in: OIDC")
	var rows [][2]string
	for _, s := range day2.AuthSettings {
		v := *s.Field(&c)
		shown := authNotSet
		switch {
		case s.Key == "OIDC_CLIENT_SECRET":
			shown = "not set"
			if v != "" {
				shown = "set"
			}
		case v != "" && s.Key == "OIDC_CA_CERT_FILE":
			shown = tui.ShownValue(v) + " (" + caFileState(root, v) + ")"
		case v != "":
			shown = tui.ShownValue(v)
		case s.Default != "":
			shown += " (default: " + s.Default + ")"
		}
		rows = append(rows, [2]string{s.Label, shown})
		switch s.Key {
		case "OIDC_CLIENT_SECRET":
			rows = append(rows, [2]string{"redirect URI", tui.ShownValue(oidccheck.RedirectURI(c.AchillesDomain))})
		case "OIDC_REVALIDATE_MINUTES":
			n := v
			if n == "" {
				n = s.Default
			}
			rows = append(rows, [2]string{"re-check", "every " + tui.ShownValue(n) + " min"})
		}
	}
	width := 0
	for _, r := range rows {
		width = max(width, len(r[0]))
	}
	for _, r := range rows {
		fmt.Fprintf(w, "  %-*s  %s\n", width, r[0], r[1])
	}
}

// caFileState says whether the configured CA file exists, read from the
// repository root when relative, as the deploy script reads it. When it does
// not exist, the installed copy deploy/oidc/ca.pem stands in for it by the
// installer's one rule (sysprobe.ResolveCAFile), as the deploy script does
// for a regular file only, so a symlinked copy does not count.
func caFileState(root, configured string) string {
	p, usedCopy, err := sysprobe.ResolveCAFile(root, configured)
	if err == nil && usedCopy {
		if fi, lerr := os.Lstat(p); lerr == nil && fi.Mode().IsRegular() {
			return "not found; the installed copy deploy/oidc/ca.pem is used"
		}
		return "file not found"
	}
	if err != nil {
		return "file not found"
	}
	switch _, err := os.Stat(p); {
	case err == nil:
		return "file present"
	case errors.Is(err, fs.ErrNotExist):
		return "file not found"
	default:
		return "file cannot be checked"
	}
}

// authSetUsage lists auth set's flags, one line each. No flag takes the
// client secret.
func authSetUsage(fset *flag.FlagSet) func() {
	return func() {
		w := fset.Output()
		fmt.Fprintln(w, "Usage: achilles-installer auth set [flags]")
		fmt.Fprintln(w, "Changes the sign-in settings in deploy.config.env, then re-runs the deploy script. An empty value returns an optional setting to its default.")
		line := func(name, arg string) {
			f := fset.Lookup(name)
			flagText := "--" + name
			if arg != "" {
				flagText += " " + arg
			}
			fmt.Fprintf(w, "  %-36s %s\n", flagText, f.Usage)
		}
		line("mode", "oidc|clerk")
		for _, s := range day2.AuthSettings {
			if s.Flag != "" {
				line(s.Flag, s.Arg)
			}
		}
		for _, n := range []string{"rotate-secret", "secret-stdin", "no-issuer-check", "yes"} {
			line(n, "")
		}
		line("repo", "DIR")
		line("ca-dir", "DIR")
		fmt.Fprintln(w, "A relative --ca-file is read from the repository root.")
		fmt.Fprintln(w, "Exit codes: 0 done, nothing to change, or declined at the prompt; 1 refused or failed; 2 usage; 130 interrupted.")
	}
}

// authSetFlags are auth set's flags.
type authSetFlags struct {
	fset                            *flag.FlagSet
	mode, repo, caDir               *string
	vals                            map[string]*string
	rotate, fromStdin, noCheck, yes *bool
}

// newAuthSetFlags defines auth set's flags on a new set writing to w.
func newAuthSetFlags(w io.Writer) authSetFlags {
	fset := newFlagSet("auth set", w)
	fl := authSetFlags{fset: fset, vals: map[string]*string{}}
	fl.mode = fset.String("mode", "", "switch the install's sign-in to oidc or clerk")
	for _, s := range day2.AuthSettings {
		if s.Flag != "" {
			fl.vals[s.Flag] = fset.String(s.Flag, "", s.Help)
		}
	}
	fl.rotate = fset.Bool("rotate-secret", false, "type a new client secret (asked twice, never shown)")
	fl.fromStdin = fset.Bool("secret-stdin", false, "read a new client secret from one line of standard input")
	fl.noCheck = fset.Bool("no-issuer-check", false, "do not read the provider's discovery document")
	fl.yes = fset.Bool("yes", false, "do not ask for confirmation")
	fl.repo = fset.String("repo", "", repoFlagHelp)
	fl.caDir = fset.String("ca-dir", defaultCADir, "CA directory")
	fset.Usage = authSetUsage(fset)
	return fl
}

func authSetCmd(dio day2IO) Handler {
	return func(ctx context.Context, args []string) error {
		fl := newAuthSetFlags(dio.stderr)
		fset, mode, vals, repo, caDir := fl.fset, fl.mode, fl.vals, fl.repo, fl.caDir
		rotate, fromStdin, noCheck, yes := fl.rotate, fl.fromStdin, fl.noCheck, fl.yes
		if err := parseAuthFlags(fset, "auth set", args); err != nil {
			return helpOK(err)
		}
		given := map[string]bool{}
		fset.Visit(func(f *flag.Flag) { given[f.Name] = true })
		if given["mode"] && *mode != "oidc" && *mode != "clerk" {
			fmt.Fprintln(fset.Output(), "--mode is oidc or clerk.")
			fset.Usage()
			return exitWith(2, nil)
		}

		root := absRoot(repoDir(*repo))
		// A new install's sign-in is chosen in the wizard.
		installedAs, installed := config.InstalledMode(root)
		if !installed {
			return exitWith(1, fmt.Errorf(nothingInstalled, cmdLine(root, "install")))
		}
		old, cfgPath, err := readAuthConfig(root)
		if err != nil {
			return err
		}
		// The current mode is the installed one, whatever the file says:
		// --mode naming it is ignored, any other is a switch from it (also
		// from a file that already says the new mode: a hand edit, or a
		// switch that stopped before the deploy script rewrote backend/.env).
		switching := given["mode"] && *mode != installedAs
		if !switching && configMode(old) != installedAs {
			return modeDisagreement(root, cfgPath, installedAs)
		}
		// The .bak keeps "the settings the install last ran with": it is
		// written from the file only when the file says the installed mode.
		backup := configMode(old) == installedAs
		if switching && *mode == "clerk" {
			return authSwitchToClerk(ctx, dio, root, cfgPath, *caDir, old, given, *yes, backup)
		}
		if !switching && !old.IsOIDC() {
			return exitWith(1, errors.New(clerkSetRefusal))
		}
		if !config.ScriptSupportsOIDC(root) {
			return exitWith(1, errors.New(tui.OldScriptMessage))
		}
		tty := dio.stdinTTY != nil && dio.stdinTTY()
		switch {
		case *rotate && *fromStdin:
			return stopUnchanged(bothSecretInputs)
		case *fromStdin && tty:
			return exitWith(1, errors.New(secretStdinOnTTY))
		case *rotate && !tty:
			return exitWith(1, errors.New(rotateWithoutTTY))
		case !*yes && !tty:
			return exitWith(1, errors.New(noPromptRefusal))
		}

		// 1. The flags, applied to a copy (on a switch, over the OIDC
		// settings an earlier switch back left in the file).
		nw := old
		for _, s := range day2.AuthSettings {
			if s.Flag == "" || !given[s.Flag] {
				continue
			}
			v := *vals[s.Flag]
			if s.Required && strings.TrimSpace(v) == "" {
				return stopUnchanged(fmt.Sprintf("--%s cannot be empty: it is required.", s.Flag))
			}
			*s.Field(&nw) = v
		}
		if switching {
			nw.AuthMode = "oidc"
			nw.OIDCOrgID = "" // the organization report decides it (step 4)
		}
		// The secret is read last of all the steps that can refuse without
		// it: typed (--rotate-secret, or on a switch that finds none in the
		// file; never taken from a flag) or piped (--secret-stdin, read late
		// too, so a refusal leaves the pipe unread).
		typed := *rotate
		if switching && !*rotate && !*fromStdin && nw.OIDCClientSecret == "" {
			if !tty {
				return exitWith(1, errors.New(secretNeeded))
			}
			typed = true
		}
		readSecretNow := typed || *fromStdin
		if !switching && !readSecretNow && len(day2.AuthChanges(old, nw)) == 0 {
			fmt.Fprintln(dio.stdout, authNothingToChange)
			return nil
		}

		// 2. The same rules as the deploy script and the backend, but for
		// the secret still to be read.
		probe := nw
		if readSecretNow {
			probe.OIDCClientSecret = "placeholder-not-a-secret"
		}
		var ps []config.Problem
		for _, p := range probe.Validate() {
			if !readSecretNow || p.Key != "OIDC_CLIENT_SECRET" {
				ps = append(ps, p)
			}
		}
		if err := settingProblems(dio, ps); err != nil {
			return err
		}

		// 3. The provider (it never sees the secret).
		if err := authProviderCheck(ctx, dio, root, &nw, *noCheck, given["token-auth-method"]); err != nil {
			return err
		}

		// 4. On a switch, the organization people will sign in to, from
		// what the install holds data for.
		var extra []string
		if switching {
			rep, err := day2.ReadOrgReport(ctx, day2Deps(dio, root, *caDir))
			if err != nil {
				return orgReportRefusal(ctx, root, cfgPath, old.IsOIDC(), err)
			}
			id, lines, err := chooseOrg(dio.stderr, rep, given["org"], *vals["org"], old.OIDCOrgID, cfgPath)
			if err != nil {
				return err
			}
			nw.OIDCOrgID, extra = id, lines
		}

		// 5. The secret, then every rule again on the whole.
		if readSecretNow {
			secret, err := readSecret(dio, typed)
			if err != nil {
				return err
			}
			if err := interrupted(ctx); err != nil {
				return err
			}
			if p := config.OIDCFieldProblem("OIDC_CLIENT_SECRET", secret); p != "" {
				fmt.Fprintf(dio.stderr, "OIDC_CLIENT_SECRET: %s\n", p)
				return stopUnchanged("The new client secret cannot be used.")
			}
			nw.OIDCClientSecret = secret
			if !switching && len(day2.AuthChanges(old, nw)) == 0 {
				fmt.Fprintln(dio.stdout, authNothingToChange)
				return nil
			}
		}
		if err := settingProblems(dio, nw.Validate()); err != nil {
			return err
		}

		// 6. What changes, then the operator's word.
		first := ""
		if switching {
			first = "sign-in: Clerk → OIDC"
		}
		printAuthSummary(dio.stdout, old, nw, first, append(extra, bakKeptLine(cfgPath, installedAs, backup)...))
		if switching {
			fmt.Fprintln(dio.stdout, switchSignOutLine)
		}
		ok := authConfirmed(dio, *yes)
		if err := interrupted(ctx); err != nil {
			return err
		}
		if !ok {
			fmt.Fprintln(dio.stdout, authNothingChanged)
			return nil
		}

		// 7. Write, then re-run the deploy script as upgrade does; a switch
		// tells the script it is one.
		var env []string
		if switching {
			env = []string{switchAuthModeEnv}
		}
		from, to := "", ""
		if switching {
			from, to = "clerk", "oidc"
		}
		// The retry after a failed switch carries an organization chosen
		// with --org (by now a reported, usable id): without it the report
		// would ask again.
		retryOrg := ""
		if switching && given["org"] && pasteableArg(nw.OIDCOrgID) {
			retryOrg = nw.OIDCOrgID
		}
		wr, err := writeAndRunAuth(ctx, dio, root, cfgPath, *caDir, nw, backup, from, to, retryOrg, env...)
		if err != nil {
			return err
		}
		if switching || old.OIDCIssuer != nw.OIDCIssuer || old.OIDCRoleMap != nw.OIDCRoleMap || old.AchillesDomain != nw.AchillesDomain {
			steps := tui.OIDCSteps(&nw)
			fmt.Fprintf(dio.stdout, "%s\n%s\n%s\n", steps[0], tui.ShownValue(oidccheck.RedirectURI(nw.AchillesDomain)), steps[1])
		} else {
			fmt.Fprintln(dio.stdout, authUpdated)
		}
		if switching {
			fmt.Fprintln(dio.stdout, cliLoginAgain)
			fmt.Fprintln(dio.stdout, reviewAPIKeys)
		}
		backupNote(dio.stdout, cfgPath, old, wr)
		return nil
	}
}

// bakKeptLine is the summary's line for a write that keeps an existing
// .bak as it is (the file already says another mode than the install runs).
// Only a .bak of the installed mode counts: one of the other mode (the file
// from before an earlier successful switch) is not what the install runs.
func bakKeptLine(cfgPath, installedAs string, backup bool) []string {
	if backup || !bakOfInstalledMode(cfgPath, installedAs) {
		return nil
	}
	return []string{"deploy.config.env.bak is kept as it is (the settings from before the switch was first tried)."}
}

// bakOfInstalledMode reports whether <cfgPath>.bak can be loaded and says
// the installed sign-in mode: only then is it an undo.
func bakOfInstalledMode(cfgPath, installedAs string) bool {
	b, err := config.Load(cfgPath + ".bak")
	if err != nil {
		return false
	}
	for _, p := range b.Validate() {
		if p.Key == "AUTH_MODE" {
			return false
		}
	}
	return configMode(b) == installedAs
}

// backupNote names the .bak once, when this run wrote one: it holds the
// previous settings, secrets included.
func backupNote(w io.Writer, cfgPath string, old config.Config, wr day2.WriteResult) {
	if !wr.Backup {
		return
	}
	with := ""
	if old.OIDCClientSecret != "" {
		with = ", with the previous client secret,"
	}
	fmt.Fprintf(w, "The previous settings%s are in %s.bak (readable by root only). Delete it when you no longer need it.\n", with, cfgPath)
}

// authSwitchToClerk switches an OIDC install back to Clerk with the Clerk
// keys deploy.config.env still holds. The OIDC settings stay in the file;
// there is no provider check and no organization report.
func authSwitchToClerk(ctx context.Context, dio day2IO, root, cfgPath, caDir string, old config.Config, given map[string]bool, yes, backup bool) error {
	var stray []string
	for _, s := range day2.AuthSettings {
		if s.Flag != "" && given[s.Flag] {
			stray = append(stray, "--"+s.Flag)
		}
	}
	for _, n := range []string{"rotate-secret", "secret-stdin", "no-issuer-check"} {
		if given[n] {
			stray = append(stray, "--"+n)
		}
	}
	if len(stray) > 0 {
		return stopUnchanged("--mode clerk takes no OIDC settings: leave out " + strings.Join(stray, ", ") + ".")
	}
	if strings.TrimSpace(old.ClerkPublishableKey) == "" || strings.TrimSpace(old.ClerkSecretKey) == "" {
		return stopUnchanged(fmt.Sprintf("Switching to Clerk needs CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY. Add them to %s, then run this again.", cfgPath))
	}
	if _, err := clerkkey.DecodePublishable(old.ClerkPublishableKey); err != nil {
		return stopUnchanged(fmt.Sprintf("CLERK_PUBLISHABLE_KEY in %s is not a Clerk publishable key.", cfgPath))
	}
	if !yes && (dio.stdinTTY == nil || !dio.stdinTTY()) {
		return exitWith(1, errors.New(noPromptRefusal))
	}
	nw := old
	nw.AuthMode = "clerk"
	if ps := nw.Validate(); len(ps) > 0 {
		for _, p := range ps {
			fmt.Fprintf(dio.stderr, "%s: %s\n", p.Key, p.Message)
		}
		return exitWith(1, fmt.Errorf("%d setting(s) need fixing. Nothing was changed", len(ps)))
	}
	printAuthSummary(dio.stdout, old, nw, "sign-in: OIDC → Clerk", bakKeptLine(cfgPath, "oidc", backup))
	fmt.Fprintln(dio.stdout, switchSignOutLine)
	ok := authConfirmed(dio, yes)
	if err := interrupted(ctx); err != nil {
		return err
	}
	if !ok {
		fmt.Fprintln(dio.stdout, authNothingChanged)
		return nil
	}
	wr, err := writeAndRunAuth(ctx, dio, root, cfgPath, caDir, nw, backup, "oidc", "clerk", "", switchAuthModeEnv)
	if err != nil {
		return err
	}
	fmt.Fprintln(dio.stdout, clerkAgain)
	// No call to Clerk: how to make a first admin by hand.
	fmt.Fprintln(dio.stdout, "If nobody has the admin role in Clerk yet:")
	fmt.Fprintln(dio.stdout, clerkadmin.ManualSteps(tui.ShownValue(nw.AchillesDomain)))
	backupNote(dio.stdout, cfgPath, old, wr)
	return nil
}

// settingProblems prints ps, one per line, and refuses when there are any.
func settingProblems(dio day2IO, ps []config.Problem) error {
	if len(ps) == 0 {
		return nil
	}
	for _, p := range ps {
		fmt.Fprintf(dio.stderr, "%s: %s\n", p.Key, p.Message)
	}
	return exitWith(1, fmt.Errorf("%d setting(s) need fixing. Nothing was changed", len(ps)))
}

// authProviderCheck reads the provider's discovery document for nw (or,
// with --no-issuer-check, only where the CA file is) and applies the
// post-only rule: proposed in nw when the method was not given, refused
// when it was.
func authProviderCheck(ctx context.Context, dio day2IO, root string, nw *config.Config, noCheck, methodGiven bool) error {
	if noCheck {
		fmt.Fprintln(dio.stderr, "Warning: the provider was not checked.")
		// The deploy script still reads the CA file: say now when it is gone.
		_, usedCopy, err := sysprobe.ResolveCAFile(root, nw.OIDCCACertFile)
		if err != nil {
			return stopUnchanged(sentence(err))
		}
		if usedCopy {
			fmt.Fprintln(dio.stderr, tui.CACopyNote(nw.OIDCCACertFile))
		}
		return nil
	}
	r, err := checkProvider(ctx, dio.system, dio.stderr, root, *nw, func() error {
		return exitWith(1, errors.New(unreachableRefusal))
	})
	if err != nil {
		return err
	}
	if r.TokenAuthMethod == "post" && nw.OIDCTokenAuthMethod != "post" {
		if methodGiven {
			return stopUnchanged(postOnlyRefusal)
		}
		nw.OIDCTokenAuthMethod = "post" // proposed: shown in the summary
	}
	return nil
}

// printAuthSummary lists what changes in deploy.config.env: first (the
// sign-in mode on a switch), the settings, then extra lines.
func printAuthSummary(w io.Writer, old, nw config.Config, first string, extra []string) {
	fmt.Fprintln(w, "Changes to deploy.config.env:")
	if first != "" {
		fmt.Fprintln(w, "  "+first)
	}
	for _, ch := range day2.AuthChanges(old, nw) {
		if ch.Key == "OIDC_CLIENT_SECRET" {
			fmt.Fprintln(w, "  "+authSecretChangeLine)
			continue
		}
		fmt.Fprintf(w, "  %s: %s → %s\n", ch.Key, authShown(ch.Old), authShown(ch.New))
	}
	for _, l := range extra {
		fmt.Fprintln(w, "  "+l)
	}
}

// authConfirmed asks the [y/N] question unless yes.
func authConfirmed(dio day2IO, yes bool) bool {
	if yes {
		return true
	}
	fmt.Fprint(dio.stdout, authConfirmPrompt)
	a, _ := bufio.NewReader(dio.stdin).ReadString('\n')
	a = strings.ToLower(strings.TrimSpace(a))
	return a == "y" || a == "yes"
}

// interrupted stops a command cancelled (Ctrl-C) before anything was
// written: while the secret was typed or the confirmation asked, the cancel
// is seen only after Enter.
func interrupted(ctx context.Context) error {
	if ctx.Err() != nil {
		return exitWith(130, errors.New("Interrupted. Nothing was changed."))
	}
	return nil
}

// writeAndRunAuth writes nw (the previous file kept as .bak when backup,
// nothing at all when nw is the file byte for byte) and re-runs the deploy
// script with env added to that run. from and to are the sign-in modes of a
// switch ("" for a plain auth set). When the run does not end well it says
// why: the script ran and failed (its own lines are printed above, exit 1);
// it could not be started (the cause, exit 1); or it was interrupted (exit
// 130). Then how to go on: after a switch, the routes that work, read from
// what backend/.env says now (switchRecovery); otherwise genericRecovery.
func writeAndRunAuth(ctx context.Context, dio day2IO, root, cfgPath, caDir string, nw config.Config, backup bool, from, to, retryOrg string, env ...string) (day2.WriteResult, error) {
	if err := interrupted(ctx); err != nil {
		return day2.WriteResult{}, err
	}
	wr, err := day2.WriteAuthConfig(cfgPath, nw, backup)
	if err != nil {
		return wr, fmt.Errorf("writing %s: %w", cfgPath, err)
	}
	err = runEngine(dio, root, caDir, env...)(ctx)
	if err == nil {
		return wr, nil
	}
	var lead string
	code, intr := 1, false
	var ee *exitError
	switch {
	case ctx.Err() != nil || (errors.As(err, &ee) && ee.code == 130):
		code, intr, lead = 130, true, "Interrupted. "
	case errors.As(err, &ee):
		// The script ran: its failure is in the lines printed above.
		lead = "The deploy script failed. "
	default:
		// It never started: the runner could not be made or the script
		// could not be launched.
		cause := tui.ShownValue(err.Error())
		if !strings.HasSuffix(cause, ".") {
			cause += "."
		}
		lead = cause + " "
	}
	if from != "" {
		if r := switchRecovery(root, cfgPath, from, to, retryOrg, intr); r != "" {
			return wr, exitWith(code, errors.New(lead+r))
		}
	}
	return wr, exitWith(code, errors.New(lead+genericRecovery(root, cfgPath, intr)))
}

// genericRecovery: the new settings are in the file; going back is the
// .bak copied over it and the deploy script re-run.
func genericRecovery(root, cfgPath string, intr bool) string {
	bak := cfgPath + ".bak"
	_, err := os.Lstat(bak)
	hasBak := err == nil
	s := "The settings in " + cfgPath + " are the new ones"
	if intr {
		s += " and the console has not been restarted with them"
	}
	if !hasBak {
		return s + "."
	}
	return s + "; the previous file is " + bak + ".\nTo go back:\n  sudo cp " + bak + " " + cfgPath + "\n" +
		cmdLine(root, "install", "--config", cfgPath, "--yes")
}

// retryWords is the retry of a switch to mode: auth set --mode <mode>, and
// --org <id> when the run was given one.
func retryWords(mode, org string) []string {
	w := []string{"auth", "set", "--mode", mode}
	if org != "" {
		w = append(w, "--org", org)
	}
	return w
}

// pasteableArg reports whether v can be printed in a command line exactly as
// typed: shown unchanged by the escaping helper and holding nothing a shell
// would read otherwise.
func pasteableArg(v string) bool {
	return v != "" && tui.ShownValue(v) == v && !strings.ContainsFunc(v, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("_.:@+-", r))
	})
}

// modeName is a sign-in mode as the texts name it.
func modeName(mode string) string {
	if mode == "oidc" {
		return "OIDC"
	}
	return "Clerk"
}

// switchRecovery is how to go on after a switch from one mode to another
// whose run did not end well, read from backend/.env after the run ("" when
// it cannot be read: the caller's generic text). Each command it names is
// one the installer accepts in that state:
//   - backend/.env says the new mode: the install and the file agree, so the
//     unattended install re-runs the script (a plain auth set with no flag
//     would change nothing and run nothing) and auth set --mode goes back;
//     the .bak must not be copied back (the install and the file would then
//     disagree);
//   - it says the old mode: only the file changed, so auth set --mode <new>
//     (with the --org the run was given) tries again (it starts from a
//     disagreement), and undoing is the .bak copied back when it holds the
//     installed mode, or else the AUTH_MODE line put right.
func switchRecovery(root, cfgPath, from, to, retryOrg string, intr bool) string {
	installed, ok := config.InstalledMode(root)
	switch {
	case !ok:
		return ""
	case installed == to:
		did := "did not start"
		if intr {
			did = "may not have started"
		}
		s := fmt.Sprintf("The install is now set to %s, but the console %s with it.\nTo try again after fixing the cause:\n%s\n",
			modeName(to), did, cmdLine(root, "install", "--config", cfgPath, "--yes"))
		if to == "oidc" {
			s += "If a setting has to change first, see:\n" + cmdLine(root, "auth", "set", "--help") + "\n"
		}
		return s + "To go back to " + modeName(from) + ":\n" + cmdLine(root, "auth", "set", "--mode", from)
	default:
		s := "The install still signs in with " + modeName(from) + "; only deploy.config.env was changed.\n" +
			"To try again after fixing the cause:\n" + cmdLine(root, retryWords(to, retryOrg)...) + "\n"
		switch {
		case bakOfInstalledMode(cfgPath, installed):
			return s + "To undo:\n  sudo cp " + cfgPath + ".bak " + cfgPath
		case to == "oidc":
			return s + "To undo: remove the AUTH_MODE line from " + cfgPath + "."
		default:
			return s + "To undo: put AUTH_MODE=oidc and the OIDC_* settings back in " + cfgPath +
				" (the installed values are in " + filepath.Join(root, "backend", ".env") + ")."
		}
	}
}

// orgReportRefusal is auth set's answer when the organization report gave
// none. Nothing was written: a Ctrl-C is an interrupt. Where re-running the
// install helps, the command is one the installer accepts now: with a file
// that already says OIDC on a Clerk install (a switch from a disagreement),
// the unattended install refuses until the file says Clerk again.
func orgReportRefusal(ctx context.Context, root, cfgPath string, fileSaysOIDC bool, err error) error {
	if e := interrupted(ctx); e != nil {
		return e
	}
	reRun := "Re-run the install, then run this again:\n"
	if fileSaysOIDC {
		reRun = "Remove the AUTH_MODE line from " + cfgPath + " (the OIDC_* settings can stay), re-run the install, then run this again:\n"
	}
	reRun += cmdLine(root, "install", "--config", cfgPath, "--yes") + "\nNothing was changed."
	var re *day2.OrgReportError
	switch {
	case errors.Is(err, day2.ErrDockerNotAnswering):
		return exitWith(1, errors.New("docker compose ps failed, so the install could not be asked which organizations it holds data for. "+
			"Check that Docker is running and that this install's files can be read, then run this again. Nothing was changed."))
	case errors.Is(err, day2.ErrBackendImageMissing):
		return exitWith(1, errors.New("The console's backend image is not on this server, so the install could not be asked which organizations it holds data for. "+reRun))
	case errors.Is(err, day2.ErrOrgReportTimeout):
		return exitWith(1, errors.New("The install did not answer in time when asked which organizations it holds data for. Nothing was changed."))
	case errors.Is(err, day2.ErrOrgReportUnavailable):
		return exitWith(1, errors.New("This install's backend could not report which organizations it holds data for; it may be older than this command. "+reRun))
	case errors.As(err, &re):
		return exitWith(1, fmt.Errorf("The install could not report which organizations it holds data for (%s). Nothing was changed.", re.Category))
	}
	return stopUnchanged(sentence(err))
}

// orgUsable reports whether the console can take id as OIDC_ORG_ID: not
// empty, not "default", a value the deploy script can write, and one the
// backend reads as written (it trims OIDC_ORG_ID, so an id with spaces
// around it, or a control character, would match nothing).
func orgUsable(id string) bool {
	return id != "" && id == strings.TrimSpace(id) && !strings.ContainsFunc(id, unicode.IsControl) &&
		config.OIDCFieldProblem("OIDC_ORG_ID", id) == ""
}

// chooseOrg decides OIDC_ORG_ID from the organization report and --org, and
// returns the summary's extra lines. Rows that belong to no organization are
// seen today by people signed in to Clerk without an active organization;
// after the switch every person signs in to one organization, so nobody
// would see them (and schedules among them keep running): with one
// organization and such rows, the switch waits for --org. stored is the
// OIDC_ORG_ID the file names (from an earlier switch). A refusal that asks
// for a choice lists the organizations on w first.
func chooseOrg(w io.Writer, rep day2.OrgReport, orgGiven bool, org, stored, cfgPath string) (string, []string, error) {
	orgs := rep.Organizations
	n := rep.UnscopedRows
	cannotUse := func(id string) error {
		return exitWith(1, fmt.Errorf("This install holds data under an organization id the console cannot use (\"%s\"). Nothing was changed.", tui.ShownValue(id)))
	}
	var chosen string
	var lines []string
	switch {
	case len(orgs) == 0 && orgGiven:
		return "", nil, exitWith(1, errors.New(orgNotNeeded))
	case len(orgs) == 0:
		return "", nil, nil
	case orgGiven:
		if !slices.ContainsFunc(orgs, func(o day2.OrgEntry) bool { return o.ID == org }) {
			listOrgs(w, orgs, n)
			return "", nil, stopUnchanged(unknownOrg)
		}
		if !orgUsable(org) {
			return "", nil, cannotUse(org)
		}
		chosen = org
	case len(orgs) == 1:
		o := orgs[0]
		if !orgUsable(o.ID) {
			return "", nil, cannotUse(o.ID)
		}
		if n > 0 {
			id := tui.ShownValue(o.ID)
			settings := ""
			if o.Settings {
				settings = ", settings"
			}
			return "", nil, exitWith(1, fmt.Errorf("This install holds data for one organization and data that belongs to no organization:\n"+
				"  %s  %d rows%s\n  (no organization)  %d rows\n"+
				"People who sign in to Clerk without an active organization see the rows of no organization today. "+
				"After the switch every person signs in to %s, so nobody will see those rows in the console, and schedules among them keep running.\n"+
				"To go ahead, add --org %s. Nothing was changed.", id, o.Rows, settings, n, id, id))
		}
		chosen = o.ID
		lines = append(lines, "organization: "+tui.ShownValue(chosen)+" (the one this install holds data for)")
	default:
		listOrgs(w, orgs, n)
		msg := severalOrgs
		if orgUsable(stored) && slices.ContainsFunc(orgs, func(o day2.OrgEntry) bool { return o.ID == stored }) {
			id := tui.ShownValue(stored)
			msg += fmt.Sprintf("\n%s names %s from an earlier switch: add --org %s to keep it.", cfgPath, id, id)
		}
		return "", nil, exitWith(1, errors.New(msg))
	}
	if n > 0 {
		lines = append(lines, fmt.Sprintf("%d rows belong to no organization. After the switch nobody will see them in the console (every person signs in to %s), and schedules among them keep running.", n, tui.ShownValue(chosen)))
	}
	return chosen, lines, nil
}

// listOrgs writes the reported organizations, one per line, ids escaped,
// then the rows that belong to none.
func listOrgs(w io.Writer, orgs []day2.OrgEntry, unscoped int64) {
	for _, o := range orgs {
		id := `""`
		if o.ID != "" {
			id = tui.ShownValue(o.ID)
		}
		settings := "no settings"
		if o.Settings {
			settings = "settings"
		}
		line := fmt.Sprintf("  %s   %d rows, %s", id, o.Rows, settings)
		if !orgUsable(o.ID) {
			line += "   (the console cannot use this id)"
		}
		fmt.Fprintln(w, line)
	}
	if unscoped > 0 {
		fmt.Fprintf(w, "  (no organization)  %d rows\n", unscoped)
	}
}

// authShown is a value in the summary of changes: escaped and capped.
func authShown(v string) string {
	if v == "" {
		return authNotSet
	}
	return tui.ShownValue(v)
}

// readSecret reads the new client secret: typed twice with no echo
// (--rotate-secret), or one line of standard input (--secret-stdin), the
// line break removed. It is never echoed and never in an error.
func readSecret(dio day2IO, typed bool) (string, error) {
	if !typed {
		line, err := bufio.NewReader(dio.stdin).ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return "", errors.New("could not read the secret from standard input. Nothing was changed")
		}
		return strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r"), nil
	}
	if dio.readPassword == nil {
		return "", exitWith(1, errors.New(rotateWithoutTTY))
	}
	read := func(prompt string) (string, error) {
		fmt.Fprint(dio.stderr, prompt)
		b, err := dio.readPassword()
		fmt.Fprintln(dio.stderr) // the Enter was not echoed
		if err != nil {
			return "", errors.New("could not read the secret from the terminal. Nothing was changed")
		}
		return string(b), nil
	}
	a, err := read("New client secret: ")
	if err != nil {
		return "", err
	}
	b, err := read("Type it again: ")
	if err != nil {
		return "", err
	}
	if a != b {
		return "", stopUnchanged(secretsDiffer)
	}
	return a, nil
}
