package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/day2"
	"github.com/projectachilles/ProjectAchilles/installer/internal/tui"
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
		cfgPath := filepath.Join(root, "deploy.config.env")
		_, statErr := os.Stat(cfgPath)
		bg := breakGlassCtx{root: root, cfgPath: cfgPath, hasCfg: statErr == nil}
		d := day2Deps(dio, root, "")
		if !*f.end {
			// The link is checked against the install's own host.
			if errors.Is(statErr, fs.ErrNotExist) {
				return exitWith(1, fmt.Errorf("%s is missing, and break-glass needs ACHILLES_DOMAIN from it to check the link.", cfgPath))
			}
			c, _, err := readAuthConfig(root)
			if err != nil {
				return err
			}
			if strings.TrimSpace(c.AchillesDomain) == "" {
				return exitWith(1, fmt.Errorf("ACHILLES_DOMAIN is not set in %s, so the link cannot be checked. Nothing was made.", cfgPath))
			}
			bg.domain = c.AchillesDomain
			bg.asked = "the install could not be asked for a break-glass link"
			bg.need = "a break-glass link"
			link, err := day2.BreakGlassLink(ctx, d)
			if err != nil {
				return bg.refusal(ctx, err)
			}
			fmt.Fprintf(dio.stdout, "One-time break-glass link (valid until %s, about 10 minutes; it works once):\n", link.ExpiresAt.Local().Format("15:04"))
			fmt.Fprintf(dio.stdout, "  %s\n", link.URL)
			fmt.Fprintln(dio.stdout, "Open it in your own browser and press \"Open the break-glass session\". Do not send it by mail or chat: link scanners and previews open links.")
			fmt.Fprintf(dio.stdout, "It opens a %d-minute administrator session that is not checked with your identity provider. It cannot manage users, API keys or CLI sign-ins. Its use is written to the backend's log.\n", link.SessionMinutes)
			fmt.Fprintf(dio.stdout, "To end it early: %s break-glass --end\n", strings.TrimSpace(cmdLine(root)))
			return nil
		}
		bg.asked = "the console's backend could not be asked to end break-glass sessions"
		res, err := day2.EndBreakGlass(ctx, d)
		if err != nil {
			return bg.refusal(ctx, err)
		}
		fmt.Fprintf(dio.stdout, "Ended %d break-glass session(s) and cancelled %d unused link(s).\n", res.Ended, res.LinksCancelled)
		return nil
	}
}

// breakGlassCtx is what the refusals need to name a next step.
type breakGlassCtx struct {
	root, cfgPath string
	hasCfg        bool   // deploy.config.env exists
	domain        string // link mode: ACHILLES_DOMAIN
	asked         string // what could not be asked, for a failed ps
	need          string // what needs the running backend (link mode)
}

// composeCmdLine is a docker compose command on this install's compose file,
// alone on its line like cmdLine's.
func composeCmdLine(root, words string) string {
	return "  docker compose -f " + filepath.Join(root, "docker-compose.server.yml") + " " + words
}

// installLine applies deploy.config.env, or, with no such file, falls back
// to Compose's own command.
func (b breakGlassCtx) installLine(fallback string) string {
	if b.hasCfg {
		return cmdLine(b.root, "install", "--config", b.cfgPath, "--yes")
	}
	return composeCmdLine(b.root, fallback)
}

// refusal is the answer when the script gave none. No text here holds the
// script's output: a link is a credential.
func (b breakGlassCtx) refusal(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return exitWith(130, errors.New("Interrupted."))
	}
	var be *day2.BreakGlassError
	switch {
	case errors.Is(err, day2.ErrDockerNotAnswering):
		return exitWith(1, errors.New("docker compose ps failed, so "+b.asked+". "+
			"Check that Docker is running and that this install's files can be read, then run this again."))
	case errors.Is(err, day2.ErrBackendNotRunning):
		return exitWith(1, errors.New("The console's backend is not running, and "+b.need+" needs it. Start it with:\n"+b.installLine("up -d backend")))
	case errors.Is(err, day2.ErrBackendImageMissing):
		return exitWith(1, errors.New("The backend image is not on this server, so "+b.asked+". Start it with:\n"+b.installLine("up -d backend")))
	case errors.Is(err, day2.ErrBreakGlassOtherHost):
		return exitWith(1, errors.New("The backend made a link for another address than "+tui.ShownValue(b.domain)+" (deploy.config.env). If the domain changed, apply it first:\n"+
			cmdLine(b.root, "install", "--config", b.cfgPath, "--yes")+"\n"+
			"The link it made was not shown and expires unused; to cancel it now:\n"+cmdLine(b.root, "break-glass", "--end")))
	case errors.Is(err, day2.ErrBreakGlassTimeout):
		return exitWith(1, errors.New("The install did not answer in time. Run this again."))
	case errors.Is(err, day2.ErrBreakGlassUnavailable):
		return exitWith(1, errors.New("This install's backend could not run the break-glass script; it may be older than this command. Upgrade first:\n"+cmdLine(b.root, "upgrade")))
	case errors.As(err, &be):
		logs := "See the backend's log:\n" + composeCmdLine(b.root, "logs --tail 50 backend")
		switch be.Category {
		case "not_oidc":
			if !b.hasCfg {
				return exitWith(1, errors.New("The running console does not sign in with OIDC, and "+b.cfgPath+" is missing, so there are no settings to apply."))
			}
			return exitWith(1, errors.New("The running console does not sign in with OIDC. Apply the settings first:\n"+b.installLine("")))
		case "not_ready":
			return exitWith(1, errors.New("The console's OIDC sign-in is not ready yet: it has to start once with the current settings. Restart the backend and run this again:\n"+composeCmdLine(b.root, "restart backend")))
		case "database_unreadable":
			return exitWith(1, errors.New("The backend could not read its database. "+logs))
		case "unexpected":
			return exitWith(1, errors.New("The backend gave no usable answer (unexpected). "+logs))
		}
		return exitWith(1, errors.New("The backend gave no usable answer ("+be.Category+")."))
	}
	return exitWith(1, errors.New(sentence(err)))
}
