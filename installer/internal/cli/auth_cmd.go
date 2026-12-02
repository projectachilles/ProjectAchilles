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
	authConfirmPrompt    = "Write these settings and restart the console's backend? [y/N] "
	authUpdated          = "The sign-in settings were updated."
	authNothingToChange  = "Nothing to change."
	authNothingChanged   = "Nothing was changed."
	authNotSet           = "(not set)"
	authSecretChangeLine = "client secret: changed"
)

// Texts of auth set --mode (switching the sign-in mode).
const (
	nothingInstalled  = "Nothing is installed yet. Run sudo %s install and choose how people sign in there."
	secretNeeded      = "The client secret is needed: pipe it with --secret-stdin."
	switchSignOutLine = "People signed in now will be signed out, and CLI sign-ins will have to be made again."
	cliLoginAgain     = "CLI sign-ins from before the switch no longer work: run achilles login again."
	reviewAPIKeys     = "Review the API keys in Settings: they keep the organization they were created with."
	clerkAgain        = "The install signs in with Clerk again. The OIDC settings are kept in deploy.config.env for a later switch."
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

// loadAuthConfig reads <root>/deploy.config.env, the one place the sign-in
// settings live, and stops when it names another sign-in mode than the
// install has: with the sentence the wizard's Welcome screen uses for an
// OIDC install, the unattended install's for a Clerk one. Without an install
// the config's own mode counts.
func loadAuthConfig(root string) (config.Config, string, error) {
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
	says := "clerk"
	if c.IsOIDC() {
		says = "oidc"
	}
	if installed && installedAs != says {
		if installedAs == "oidc" {
			return c, cfgPath, exitWith(1, errors.New(tui.InstalledOIDCMessage))
		}
		return c, cfgPath, modeMismatch(root, cfgPath, installedAs, says)
	}
	return c, cfgPath, nil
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
		root := repoDir(*repo)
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
		printAuth(dio.stdout, root, c)
		return nil
	}
}

// printAuth shows the sign-in settings, never the client secret.
func printAuth(w io.Writer, root string, c config.Config) {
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
		fmt.Fprintln(w, "To sign people in with your identity provider, run: "+strings.Join(tui.SwitchModeCommand(root, "oidc"), " "))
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
// repository root when relative, as the deploy script reads it.
func caFileState(root, configured string) string {
	p := configured
	if !filepath.IsAbs(p) {
		p = filepath.Join(root, p)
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

		root := repoDir(*repo)
		bin := filepath.Join(root, "achilles-installer")
		if given["mode"] {
			// A new install's sign-in is chosen in the wizard.
			if _, installed := config.InstalledMode(root); !installed {
				return exitWith(1, fmt.Errorf(nothingInstalled, bin))
			}
		}
		old, cfgPath, err := loadAuthConfig(root)
		if err != nil {
			return err
		}
		current := "clerk"
		if old.IsOIDC() {
			current = "oidc"
		}
		// --mode naming the install's own mode is ignored.
		switching := given["mode"] && *mode != current
		if switching && *mode == "clerk" {
			return authSwitchToClerk(ctx, dio, root, cfgPath, *caDir, old, given, *yes)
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
		if switching {
			// Every other problem first: the secret is asked for last.
			probe := nw
			probe.OIDCClientSecret = "placeholder-not-a-secret"
			var ps []config.Problem
			for _, p := range probe.Validate() {
				if p.Key != "OIDC_CLIENT_SECRET" {
					ps = append(ps, p)
				}
			}
			if err := settingProblems(dio, ps); err != nil {
				return err
			}
		}
		typed := *rotate
		if switching && !*rotate && !*fromStdin && nw.OIDCClientSecret == "" {
			// No secret in the file: asked for, never taken from a flag.
			if !tty {
				return exitWith(1, errors.New(secretNeeded))
			}
			typed = true
		}
		if typed || *fromStdin {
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
		}
		if !switching && len(day2.AuthChanges(old, nw)) == 0 {
			fmt.Fprintln(dio.stdout, authNothingToChange)
			return nil
		}

		// 2. The same rules as the deploy script and the backend.
		if err := settingProblems(dio, nw.Validate()); err != nil {
			return err
		}

		// 3. The provider.
		if err := authProviderCheck(ctx, dio, root, &nw, *noCheck, given["token-auth-method"]); err != nil {
			return err
		}

		// 4. On a switch, the organization people will sign in to, from
		// what the install holds data for.
		var extra []string
		if switching {
			rep, err := day2.ReadOrgReport(ctx, day2Deps(dio, root, *caDir))
			if err != nil {
				return orgReportRefusal(ctx, bin, err)
			}
			id, lines, err := chooseOrg(dio.stderr, rep, given["org"], *vals["org"])
			if err != nil {
				return err
			}
			nw.OIDCOrgID, extra = id, lines
		}

		// 5. What changes, then the operator's word.
		first := ""
		if switching {
			first = "sign-in: Clerk → OIDC"
		}
		printAuthSummary(dio.stdout, old, nw, first, extra)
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

		// 6. Write, then re-run the deploy script as upgrade does; a switch
		// tells the script it is one.
		var env []string
		if switching {
			env = []string{switchAuthModeEnv}
		}
		from, to := "", ""
		if switching {
			from, to = "clerk", "oidc"
		}
		if err := writeAndRunAuth(ctx, dio, root, cfgPath, *caDir, nw, from, to, env...); err != nil {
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
		return nil
	}
}

// authSwitchToClerk switches an OIDC install back to Clerk with the Clerk
// keys deploy.config.env still holds. The OIDC settings stay in the file;
// there is no provider check and no organization report.
func authSwitchToClerk(ctx context.Context, dio day2IO, root, cfgPath, caDir string, old config.Config, given map[string]bool, yes bool) error {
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
	printAuthSummary(dio.stdout, old, nw, "sign-in: OIDC → Clerk", nil)
	fmt.Fprintln(dio.stdout, switchSignOutLine)
	ok := authConfirmed(dio, yes)
	if err := interrupted(ctx); err != nil {
		return err
	}
	if !ok {
		fmt.Fprintln(dio.stdout, authNothingChanged)
		return nil
	}
	if err := writeAndRunAuth(ctx, dio, root, cfgPath, caDir, nw, "oidc", "clerk", switchAuthModeEnv); err != nil {
		return err
	}
	fmt.Fprintln(dio.stdout, clerkAgain)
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

// writeAndRunAuth writes nw (the previous file kept as .bak) and re-runs
// the deploy script with env added to that run. from and to are the
// sign-in modes of a switch ("" for a plain auth set). When the run does not
// end well it says why: the script ran and failed (its own lines are
// printed above, exit 1); it could not be started (the cause, exit 1); or it
// was interrupted (exit 130). Then how to go on: after a switch, the one
// route that works, read from what backend/.env says now (switchRecovery).
func writeAndRunAuth(ctx context.Context, dio day2IO, root, cfgPath, caDir string, nw config.Config, from, to string, env ...string) error {
	if err := interrupted(ctx); err != nil {
		return err
	}
	if err := day2.WriteAuthConfig(cfgPath, nw); err != nil {
		return fmt.Errorf("writing %s: %w", cfgPath, err)
	}
	err := runEngine(dio, root, caDir, env...)(ctx)
	if err == nil {
		return nil
	}
	bin := filepath.Join(root, "achilles-installer")
	back := " To go back: copy it over deploy.config.env and run " +
		fmt.Sprintf("sudo %s install --config %s --yes", bin, cfgPath)
	const newSettings = "The settings in deploy.config.env are the new ones; the previous file is deploy.config.env.bak."
	var lead, generic string
	code := 1
	var ee *exitError
	switch {
	case ctx.Err() != nil || (errors.As(err, &ee) && ee.code == 130):
		code, lead = 130, "Interrupted. "
		generic = "The settings in deploy.config.env are the new ones and the console has not been restarted with them; " +
			"the previous file is deploy.config.env.bak." + back
	case errors.As(err, &ee):
		// The script ran: its failure is in the lines printed above.
		lead, generic = "The deploy script failed. ", newSettings+back
	default:
		// It never started: the runner could not be made or the script
		// could not be launched.
		cause := tui.ShownValue(err.Error())
		if !strings.HasSuffix(cause, ".") {
			cause += "."
		}
		lead, generic = cause+" ", newSettings+back
	}
	if from != "" {
		if r := switchRecovery(root, cfgPath, from, to); r != "" {
			return exitWith(code, errors.New(lead+r))
		}
	}
	return exitWith(code, errors.New(lead+generic))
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
// it cannot be read: the caller's generic text). Each sentence names only a
// route the installer accepts in that state:
//   - backend/.env says the new mode: the install and deploy.config.env
//     agree, so install --config re-runs the script and auth set --mode
//     goes back (the .bak must not be copied back: the install and the file
//     would then disagree, and both install and auth set refuse that);
//   - it says the old mode: only deploy.config.env changed, so undoing is
//     copying the .bak back, and nothing needs to run.
func switchRecovery(root, cfgPath, from, to string) string {
	installed, ok := config.InstalledMode(root)
	switch {
	case !ok:
		return ""
	case installed == to:
		bin := filepath.Join(root, "achilles-installer")
		// The install and the file agree on the new mode: the unattended
		// install re-runs the deploy script on the file as it is, in either
		// direction (a plain auth set with no flag changes nothing and does
		// not run it).
		retry := fmt.Sprintf("To try again after fixing the cause: sudo %s install --config %s --yes", bin, cfgPath)
		if to == "oidc" {
			retry += fmt.Sprintf(" If a setting has to change first: sudo %s auth set <flags>", bin)
		}
		return fmt.Sprintf("The install is now set to %s, but the console did not start with it. %s To go back to %s: %s",
			modeName(to), retry, modeName(from), strings.Join(tui.SwitchModeCommand(root, from), " "))
	default:
		return "The install still signs in with " + modeName(from) + "; only deploy.config.env was changed. " +
			"To undo: copy deploy.config.env.bak over deploy.config.env. " +
			"To try the switch again after fixing the cause: copy it back first, then run this command again."
	}
}

// orgReportRefusal is auth set's answer when the organization report gave
// none. Nothing was written: a Ctrl-C is an interrupt.
func orgReportRefusal(ctx context.Context, bin string, err error) error {
	if e := interrupted(ctx); e != nil {
		return e
	}
	var re *day2.OrgReportError
	switch {
	case errors.Is(err, day2.ErrDockerNotAnswering):
		return exitWith(1, errors.New("Docker did not answer (docker compose ps failed), so the install could not be asked which organizations it holds data for. Start Docker, then run this again. Nothing was changed."))
	case errors.Is(err, day2.ErrBackendImageMissing):
		return exitWith(1, fmt.Errorf("The console's backend image is not on this server, so the install could not be asked which organizations it holds data for. Run sudo %s install (or upgrade) first, then run this again. Nothing was changed.", bin))
	case errors.Is(err, day2.ErrOrgReportTimeout):
		return exitWith(1, errors.New("The install did not answer in time when asked which organizations it holds data for. Nothing was changed."))
	case errors.Is(err, day2.ErrOrgReportUnavailable):
		return exitWith(1, fmt.Errorf("Upgrade this install first (sudo %s upgrade), then run this again. Nothing was changed.", bin))
	case errors.As(err, &re):
		return exitWith(1, fmt.Errorf("The install could not report which organizations it holds data for (%s). Nothing was changed.", re.Category))
	}
	return stopUnchanged(sentence(err))
}

// orgUsable reports whether the console can take id as OIDC_ORG_ID: not
// empty, not "default", and a value the deploy script can write.
func orgUsable(id string) bool {
	return id != "" && config.OIDCFieldProblem("OIDC_ORG_ID", id) == ""
}

// chooseOrg decides OIDC_ORG_ID from the organization report and --org, and
// returns the summary's extra lines. A refusal lists the organizations on w
// first when it asks for a choice.
func chooseOrg(w io.Writer, rep day2.OrgReport, orgGiven bool, org string) (string, []string, error) {
	orgs := rep.Organizations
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
			listOrgs(w, orgs)
			return "", nil, stopUnchanged(unknownOrg)
		}
		if !orgUsable(org) {
			return "", nil, cannotUse(org)
		}
		chosen = org
	case len(orgs) == 1:
		if !orgUsable(orgs[0].ID) {
			return "", nil, cannotUse(orgs[0].ID)
		}
		chosen = orgs[0].ID
		lines = append(lines, "organization: "+tui.ShownValue(chosen)+" (the one this install holds data for)")
	default:
		listOrgs(w, orgs)
		return "", nil, exitWith(1, errors.New(severalOrgs))
	}
	if rep.UnscopedRows > 0 {
		lines = append(lines, fmt.Sprintf("%d rows written without an organization stay hidden, as they are today for the organization's members.", rep.UnscopedRows))
	}
	return chosen, lines, nil
}

// listOrgs writes the reported organizations, one per line, ids escaped.
func listOrgs(w io.Writer, orgs []day2.OrgEntry) {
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
