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
	clerkSetRefusal      = "This install signs in with Clerk. Switching to an identity provider is not available in this version of the installer."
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

// registerAuth binds auth (= auth show), auth show and auth set. show reads
// without root when the files are readable; set needs root like the other
// day-2 commands that re-run the deploy script.
func registerAuth(r *Registry, dio day2IO) {
	r.Register("auth", authShowCmd(dio, "auth"))
	r.Register("auth show", authShowCmd(dio, "auth show"))
	r.Register("auth set", asRoot(dio, "auth set", withSignals(authSetCmd(dio))))
}

// parseAuthFlags parses args. A flag error or a stray argument exits 2 with
// the usage; a stray argument is not repeated, since it may be a secret
// typed in the wrong place. A help request returns flag.ErrHelp.
func parseAuthFlags(fset *flag.FlagSet, name string, args []string) error {
	if err := fset.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return err
		}
		return exitWith(2, nil) // flag has printed the error and the usage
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
		if err := parseAuthFlags(fset, name, args); err != nil {
			return helpOK(err)
		}
		root := repoDir(*repo)
		// No root needed to read files this user can read; otherwise the
		// same requirement as the other day-2 commands.
		if dio.isRoot != nil && !dio.isRoot() &&
			(permissionDenied(filepath.Join(root, "deploy.config.env")) || permissionDenied(filepath.Join(root, "backend", ".env"))) {
			return rootError(name, args)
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
			rows = append(rows, [2]string{"redirect URI", oidccheck.RedirectURI(c.AchillesDomain)})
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

func authSetCmd(dio day2IO) Handler {
	return func(ctx context.Context, args []string) error {
		fset := newFlagSet("auth set", dio.stderr)
		vals := map[string]*string{}
		for _, s := range day2.AuthSettings {
			if s.Flag != "" {
				vals[s.Flag] = fset.String(s.Flag, "", s.Help)
			}
		}
		rotate := fset.Bool("rotate-secret", false, "type a new client secret (asked twice, never shown)")
		fromStdin := fset.Bool("secret-stdin", false, "read a new client secret from one line of standard input")
		noCheck := fset.Bool("no-issuer-check", false, "do not read the provider's discovery document")
		yes := fset.Bool("yes", false, "do not ask for confirmation")
		repo := fset.String("repo", "", repoFlagHelp)
		caDir := fset.String("ca-dir", defaultCADir, "CA directory")
		fset.Usage = authSetUsage(fset)
		if err := parseAuthFlags(fset, "auth set", args); err != nil {
			return helpOK(err)
		}
		given := map[string]bool{}
		fset.Visit(func(f *flag.Flag) { given[f.Name] = true })

		root := repoDir(*repo)
		old, cfgPath, err := loadAuthConfig(root)
		if err != nil {
			return err
		}
		if !old.IsOIDC() {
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

		// 1. The flags, applied to a copy.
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
		if *rotate || *fromStdin {
			secret, err := readSecret(dio, *rotate)
			if err != nil {
				return err
			}
			if p := config.OIDCFieldProblem("OIDC_CLIENT_SECRET", secret); p != "" {
				fmt.Fprintf(dio.stderr, "OIDC_CLIENT_SECRET: %s\n", p)
				return stopUnchanged("The new client secret cannot be used.")
			}
			nw.OIDCClientSecret = secret
		}
		if len(day2.AuthChanges(old, nw)) == 0 {
			fmt.Fprintln(dio.stdout, authNothingToChange)
			return nil
		}

		// 2. The same rules as the deploy script and the backend.
		if ps := nw.Validate(); len(ps) > 0 {
			for _, p := range ps {
				fmt.Fprintf(dio.stderr, "%s: %s\n", p.Key, p.Message)
			}
			return exitWith(1, fmt.Errorf("%d setting(s) need fixing. Nothing was changed", len(ps)))
		}

		// 3. The provider.
		if *noCheck {
			fmt.Fprintln(dio.stderr, "Warning: the provider was not checked.")
			// The deploy script still reads the CA file: say now when it is gone.
			_, usedCopy, err := sysprobe.ResolveCAFile(root, nw.OIDCCACertFile)
			if err != nil {
				return stopUnchanged(sentence(err))
			}
			if usedCopy {
				fmt.Fprintln(dio.stderr, tui.CACopyNote(nw.OIDCCACertFile))
			}
		} else {
			r, err := checkProvider(ctx, dio.system, dio.stderr, root, nw, func() error {
				return exitWith(1, errors.New(unreachableRefusal))
			})
			if err != nil {
				return err
			}
			if r.TokenAuthMethod == "post" && nw.OIDCTokenAuthMethod != "post" {
				if given["token-auth-method"] {
					return stopUnchanged(postOnlyRefusal)
				}
				nw.OIDCTokenAuthMethod = "post" // proposed: shown below
			}
		}

		// 4. What changes, then the operator's word.
		fmt.Fprintln(dio.stdout, "Changes to deploy.config.env:")
		for _, ch := range day2.AuthChanges(old, nw) {
			if ch.Key == "OIDC_CLIENT_SECRET" {
				fmt.Fprintln(dio.stdout, "  "+authSecretChangeLine)
				continue
			}
			fmt.Fprintf(dio.stdout, "  %s: %s → %s\n", ch.Key, authShown(ch.Old), authShown(ch.New))
		}
		if !*yes {
			fmt.Fprint(dio.stdout, authConfirmPrompt)
			a, _ := bufio.NewReader(dio.stdin).ReadString('\n')
			if a := strings.ToLower(strings.TrimSpace(a)); a != "y" && a != "yes" {
				fmt.Fprintln(dio.stdout, authNothingChanged)
				return nil
			}
		}

		// 5. Write, then re-run the deploy script as upgrade does.
		if err := day2.WriteAuthConfig(cfgPath, nw); err != nil {
			return fmt.Errorf("writing %s: %w", cfgPath, err)
		}
		if err := runEngine(dio, root, *caDir)(ctx); err != nil {
			back := fmt.Sprintf("sudo %s install --config %s --yes", filepath.Join(root, "achilles-installer"), cfgPath)
			return exitWith(1, errors.New("The deploy script failed. The settings in deploy.config.env are the new ones; "+
				"the previous file is deploy.config.env.bak. To go back: copy it over deploy.config.env and run "+back))
		}
		if old.OIDCIssuer != nw.OIDCIssuer || old.OIDCRoleMap != nw.OIDCRoleMap || old.AchillesDomain != nw.AchillesDomain {
			steps := tui.OIDCSteps(&nw)
			fmt.Fprintf(dio.stdout, "%s\n%s\n%s\n", steps[0], oidccheck.RedirectURI(nw.AchillesDomain), steps[1])
		} else {
			fmt.Fprintln(dio.stdout, authUpdated)
		}
		return nil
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
