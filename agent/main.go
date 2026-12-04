package main

import (
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"

	"github.com/f0rt1ka/achilles-agent/internal/config"
	"github.com/f0rt1ka/achilles-agent/internal/enrollment"
	"github.com/f0rt1ka/achilles-agent/internal/service"
	"github.com/f0rt1ka/achilles-agent/internal/status"
	"github.com/f0rt1ka/achilles-agent/internal/store"
)

var version = "0.7.7"

func main() {
	enroll := flag.String("enroll", "", "Enrollment token")
	server := flag.String("server", "", "Server URL (required with --enroll)")
	install := flag.Bool("install", false, "Copy the agent to its install folder and register it as a system service (with --enroll, or alone to re-register an enrolled agent)")
	uninstall := flag.Bool("uninstall", false, "Uninstall the agent service")
	showStatus := flag.Bool("status", false, "Show agent status")
	showVersion := flag.Bool("version", false, "Print version and exit")
	configPath := flag.String("config", config.DefaultConfigPath(), "Path to config file")
	run := flag.Bool("run", false, "Run agent in foreground")
	reload := flag.Bool("reload", false, "Signal the running service to re-read its config from disk (no restart)")
	allowInsecure := flag.Bool("allow-insecure", false, "Allow skip_tls_verify for remote servers (NOT recommended)")

	flag.Parse()

	if *showVersion {
		fmt.Printf("achilles-agent v%s\n", version)
		os.Exit(0)
	}

	if *enroll != "" {
		if *server == "" {
			fmt.Fprintln(os.Stderr, "error: --server is required with --enroll")
			os.Exit(1)
		}
		// With --install, secure the agent folder before enrollment writes the
		// config (it holds the agent key) into it.
		if *install {
			if err := service.PrepareInstallDir(); err != nil {
				fmt.Fprintf(os.Stderr, "install error: %v; nothing was enrolled or installed\n", err)
				os.Exit(1)
			}
		}
		if err := enrollment.Enroll(*server, *enroll, *configPath, version); err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			os.Exit(1)
		}
		if *install {
			if err := service.Install(*configPath); err != nil {
				fmt.Fprintf(os.Stderr, "install error: %v\n", err)
				os.Exit(1)
			}
		}
		os.Exit(0)
	}

	// --install alone re-registers an already enrolled agent, copying it to
	// C:\F0 (/opt/f0) first: the way to move an agent installed elsewhere
	// without enrolling it again.
	if *install {
		if err := service.Install(*configPath); err != nil {
			fmt.Fprintf(os.Stderr, "install error: %v\n", err)
			os.Exit(1)
		}
		os.Exit(0)
	}

	if *uninstall {
		if err := service.Uninstall(); err != nil {
			fmt.Fprintf(os.Stderr, "uninstall error: %v\n", err)
			os.Exit(1)
		}
		// Also remove the work directory for consistency with remote uninstall.
		workDir := config.DefaultConfig().WorkDir
		// WorkDir points to .../tasks; remove the parent (/opt/f0 or C:\F0).
		baseDir := filepath.Dir(workDir)
		if err := os.RemoveAll(baseDir); err != nil {
			fmt.Fprintf(os.Stderr, "warning: could not remove %s: %v\n", baseDir, err)
		} else {
			fmt.Printf("Removed %s\n", baseDir)
		}
		os.Exit(0)
	}

	if *showStatus {
		status.PrintStatus(*configPath, version)
		os.Exit(0)
	}

	if *reload {
		if err := service.SendReload(); err != nil {
			fmt.Fprintf(os.Stderr, "reload error: %v\n", err)
			os.Exit(1)
		}
		fmt.Println("Reload signal sent. The agent will re-read its config on its next loop tick.")
		os.Exit(0)
	}

	// Default: load config and run or print usage
	cfg, err := config.Load(*configPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}

	if err := cfg.Validate(); err != nil {
		fmt.Fprintf(os.Stderr, "config validation error: %v\n", err)
		os.Exit(1)
	}

	if err := cfg.ValidateTLSConfig(*allowInsecure); err != nil {
		fmt.Fprintf(os.Stderr, "TLS config error: %v\n", err)
		os.Exit(1)
	}
	if *allowInsecure && cfg.SkipTLSVerify {
		log.Println("WARNING: TLS certificate verification is disabled via --allow-insecure. This is NOT recommended for production.")
	}

	// Harden the config (it holds the agent key) on every startup, like the
	// binary below: older agents' icacls calls failed on non-English Windows.
	if err := config.SecureConfigPermissions(*configPath); err != nil {
		log.Printf("warning: could not secure config permissions: %v", err)
	}

	// Harden own binary permissions on every startup.
	// Fixes permissions left by older applyUpdate() code in a single restart cycle.
	var exePath string
	if exe, err := os.Executable(); err == nil {
		if resolved, err := filepath.EvalSymlinks(exe); err == nil {
			exePath = resolved
			// Lock the folder first: test binaries run as SYSTEM from the work
			// dir inside it, and the updater stages new binaries in it.
			if err := config.SecureAgentDir(resolved, cfg.WorkDir); err != nil {
				log.Printf("warning: could not secure agent folder: %v", err)
			}
			if err := config.SecureBinaryPermissions(resolved); err != nil {
				log.Printf("warning: could not secure binary permissions: %v", err)
			}
		}
	}

	if *run {
		// Wire up log file if configured. When running as a Windows service,
		// os.Stderr is typically a null handle — io.MultiWriter stops on the
		// first writer error and never reaches the file. Put the file first
		// so logs are always written, with stderr as a best-effort copy.
		if cfg.LogFile != "" {
			f, err := os.OpenFile(cfg.LogFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0640)
			if err != nil {
				fmt.Fprintf(os.Stderr, "warning: could not open log file %s: %v\n", cfg.LogFile, err)
			} else {
				log.SetOutput(io.MultiWriter(f, os.Stderr))
			}
		}

		log.Printf("Starting agent v%s (server=%s, poll=%s, update=%s)",
			version, cfg.ServerURL, cfg.PollInterval, cfg.UpdateInterval)

		// Installs from before --install copied the agent into place can run
		// from wherever it was downloaded. Not moved automatically: the
		// self-update safety checks all assume the binary stays where it runs.
		if exePath != "" {
			if w := service.OutOfPlaceWarning(exePath); w != "" {
				log.Println(w)
			}
			service.RemoveReplacedLeftover(exePath)
		}

		// log, not only stderr: under the service manager stderr is a null
		// handle, and an exit here otherwise shows up only as "error 1053".
		st, err := store.New(cfg.WorkDir)
		if err != nil {
			log.Printf("error initializing store: %v", err)
			os.Exit(1)
		}

		if err := service.RunService(cfg, st, version); err != nil {
			log.Printf("agent error: %v", err)
			os.Exit(1)
		}
		os.Exit(0)
	}

	fmt.Println("achilles-agent: no command specified")
	fmt.Println("Usage:")
	fmt.Println("  --enroll TOKEN --server URL  Enroll this agent")
	fmt.Println("  --install                    Copy to C:\\F0 (Windows) or /opt/f0 and register as a system service")
	fmt.Println("                               (with --enroll, or alone to re-register an enrolled agent)")
	fmt.Println("  --run                        Run agent in foreground")
	fmt.Println("  --reload                     Signal running service to re-read config (no restart)")
	fmt.Println("  --status                     Show agent status")
	fmt.Println("  --uninstall                  Remove agent service")
	fmt.Println("  --version                    Print version")
	fmt.Println()
	fmt.Println("Service control (use the platform service manager):")
	fmt.Println("  Linux:    sudo systemctl {start|stop|restart} achilles-agent")
	fmt.Println("  Windows:  sc {start|stop} AchillesAgent")
	fmt.Println("  macOS:    sudo launchctl {load|unload} -w /Library/LaunchDaemons/com.f0rtika.achilles-agent.plist")
	fmt.Println()
	fmt.Println("To apply config changes WITHOUT bouncing the service, use --reload (preferred over restart).")
}
