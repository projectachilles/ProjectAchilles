package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"strings"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/day2"
)

// Texts of achilles-installer break-glass.
const (
	breakGlassClerk = "Break-glass exists only on installs that sign in with OIDC. This install signs in with Clerk."
	breakGlassUsage = "Usage: achilles-installer break-glass [--end] [--repo DIR]"
	breakGlassExits = "Exit codes: 0 done, 1 refused or failed, 2 usage, 130 interrupted."
)

// registerBreakGlass binds break-glass: root only, like the auth commands,
// and no argument is repeated back.
func registerBreakGlass(r *Registry, dio day2IO) {
	r.Register("break-glass", asRootShown(dio, "break-glass", func(args []string) error {
		return authRootError("break-glass", newBreakGlassFlags(io.Discard).fset, args)
	}, withSignals(breakGlassCmd(dio))))
}

type breakGlassFlags struct {
	fset *flag.FlagSet
	repo *string
	end  *bool
}

func newBreakGlassFlags(out io.Writer) breakGlassFlags {
	fset := newFlagSet("break-glass", out)
	f := breakGlassFlags{fset: fset}
	f.repo = fset.String("repo", "", repoFlagHelp)
	f.end = fset.Bool("end", false, "end every open break-glass session and cancel the unused links, instead of printing a link")
	fset.Usage = func() {
		fmt.Fprintln(fset.Output(), breakGlassUsage)
		fset.PrintDefaults()
		fmt.Fprintln(fset.Output(), breakGlassExits)
	}
	return f
}

// breakGlassCmd prints a one-time break-glass link, or with --end ends the
// sessions. Nothing is prompted and no file is written. The link is the
// credential: it goes to standard output and to no other stream or message.
func breakGlassCmd(dio day2IO) Handler {
	return func(ctx context.Context, args []string) error {
		f := newBreakGlassFlags(dio.stderr)
		if err := parseAuthFlags(f.fset, "break-glass", args); err != nil {
			return helpOK(err)
		}
		root := absRoot(repoDir(*f.repo))
		mode, installed := config.InstalledMode(root)
		switch {
		case !installed:
			return exitWith(1, fmt.Errorf(nothingInstalled, cmdLine(root, "install")))
		case mode != "oidc":
			return exitWith(1, errors.New(breakGlassClerk))
		}
		d := day2Deps(dio, root, "")
		if !*f.end {
			// The link is checked against the install's own host.
			if _, _, err := readAuthConfig(root); err != nil {
				return err
			}
			link, err := day2.BreakGlassLink(ctx, d)
			if err != nil {
				return breakGlassRefusal(ctx, root, "a break-glass link", err)
			}
			fmt.Fprintf(dio.stdout, "One-time break-glass link (valid until %s, about 10 minutes; it works once):\n", link.ExpiresAt.Local().Format("15:04"))
			fmt.Fprintf(dio.stdout, "  %s\n", link.URL)
			fmt.Fprintln(dio.stdout, "Open it in your own browser and press \"Open the break-glass session\". Do not send it by mail or chat: link scanners and previews open links.")
			fmt.Fprintln(dio.stdout, "It opens a 60-minute administrator session that is not checked with your identity provider. It cannot manage users, API keys or CLI sign-ins. Its use is written to the backend's log.")
			fmt.Fprintf(dio.stdout, "To end it early: %s break-glass --end\n", strings.TrimSpace(cmdLine(root)))
			return nil
		}
		res, err := day2.EndBreakGlass(ctx, d)
		if err != nil {
			return breakGlassRefusal(ctx, root, "ending break-glass sessions", err)
		}
		fmt.Fprintf(dio.stdout, "Ended %d break-glass session(s) and cancelled %d unused link(s).\n", res.Ended, res.LinksCancelled)
		return nil
	}
}

// breakGlassRefusal is the answer when the script gave none. need names what
// needs the running backend ("a break-glass link"). No text here holds the
// script's output: a link is a credential.
func breakGlassRefusal(ctx context.Context, root, need string, err error) error {
	if ctx.Err() != nil {
		return exitWith(130, errors.New("Interrupted."))
	}
	var be *day2.BreakGlassError
	switch {
	case errors.Is(err, day2.ErrDockerNotAnswering):
		return exitWith(1, errors.New("docker compose ps failed, so the install could not be asked for "+need+". "+
			"Check that Docker is running and that this install's files can be read, then run this again."))
	case errors.Is(err, day2.ErrBackendNotRunning):
		return exitWith(1, errors.New("The console's backend is not running, and "+need+" needs it. Start it with:\n"+
			cmdLine(root, "install", "--config", filepath.Join(root, "deploy.config.env"), "--yes")))
	case errors.Is(err, day2.ErrBreakGlassTimeout):
		return exitWith(1, errors.New("The install did not answer in time. Run this again."))
	case errors.Is(err, day2.ErrBreakGlassUnavailable):
		return exitWith(1, errors.New("This install's backend could not run the break-glass script; it may be older than this command. Upgrade first:\n"+cmdLine(root, "upgrade")))
	case errors.As(err, &be):
		switch be.Category {
		case "not_oidc":
			return exitWith(1, errors.New("The running console does not sign in with OIDC (it may not have restarted since the sign-in mode changed), so there is no break-glass."))
		case "not_ready":
			return exitWith(1, errors.New("The console's OIDC sign-in is not ready yet: it has to start once with the current settings. Start the console once, then run this again."))
		case "database_unreadable":
			return exitWith(1, errors.New("The backend could not read its database."))
		}
		return exitWith(1, errors.New("The backend gave no usable answer ("+be.Category+")."))
	}
	return exitWith(1, errors.New(sentence(err)))
}
