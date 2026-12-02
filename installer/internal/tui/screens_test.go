package tui

// Flow tests for the second half of the wizard: login, analytics,
// organisation, review, install and done. They use the driver and fakes in
// app_test.go, plus a fake engine.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"

	"github.com/projectachilles/ProjectAchilles/installer/internal/ca"
	"github.com/projectachilles/ProjectAchilles/installer/internal/clerkadmin"
	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/engine"
	"github.com/projectachilles/ProjectAchilles/installer/internal/oidccheck"
	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
)

// ---------------------------------------------------------------------------
// Clerk keys
// ---------------------------------------------------------------------------

func pkFor(live bool, fapiHost string) string {
	prefix := "pk_test_"
	if live {
		prefix = "pk_live_"
	}
	return prefix + base64.StdEncoding.EncodeToString([]byte(fapiHost+"$"))
}

const (
	devFAPI  = "happy-cat-12.clerk.accounts.dev"
	testSK   = "sk_test_SECRETVALUE0123456789abcd"
	testGHPA = "ghp_tokenvalue000000000009876"
)

var devPK = pkFor(false, devFAPI)

// ---------------------------------------------------------------------------
// Fake engine
// ---------------------------------------------------------------------------

type fakeExit int

func (e fakeExit) Error() string { return fmt.Sprintf("exit status %d", int(e)) }
func (e fakeExit) ExitCode() int { return int(e) }

// fakeRun is one scripted engine run. With hold set, the run blocks after
// its events until hold is closed or the context is cancelled.
type fakeRun struct {
	events []engine.Event
	err    error
	hold   chan struct{}
}

// fakeEngine hands out one scripted run per Runner call (the last one
// repeats) and records the config each run was created with.
type fakeEngine struct {
	mu      sync.Mutex
	runs    []fakeRun
	configs []config.Config
}

func (f *fakeEngine) runner(c config.Config) engine.Starter {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := f.runs[min(len(f.configs), len(f.runs)-1)]
	f.configs = append(f.configs, c)
	return fakeStarter{r}
}

func (f *fakeEngine) started() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.configs)
}

type fakeStarter struct{ r fakeRun }

func (s fakeStarter) Start(ctx context.Context) (<-chan engine.Event, func() error, error) {
	ch := make(chan engine.Event)
	done := make(chan struct{})
	var err error
	go func() {
		defer close(done)
		defer close(ch)
		for _, ev := range s.r.events {
			select {
			case ch <- ev:
			case <-ctx.Done():
				err = ctx.Err()
				return
			}
		}
		if s.r.hold != nil {
			select {
			case <-s.r.hold:
			case <-ctx.Done():
				err = ctx.Err()
				return
			}
		}
		err = s.r.err
	}()
	return ch, func() error { <-done; return err }, nil
}

var phaseTitles = map[string]string{
	"config": "Loading configuration", "validate": "Validating settings", "docker": "Checking Docker",
	"ca": "Preparing the ProjectAchilles CA", "caddy-render": "Configuring Caddy TLS (achilles-ca)",
	"backend-env": "Writing backend/.env", "root-env": "Writing root .env",
	"firewall":  "Opening 80/443 to the LAN subnets",
	"up":        "Building and starting the stack (this can take several minutes)",
	"ca-export": "Exporting Caddy internal root CA for agents/browsers",
	"bootstrap": "Rendering endpoint bootstrap scripts", "renew-timer": "Installing the weekly CA renewal timer",
}

// phases emits Phase + a log line + OK for each id.
func phases(ids ...string) []engine.Event {
	var evs []engine.Event
	for _, id := range ids {
		evs = append(evs,
			engine.Event{Kind: engine.Phase, ID: id, Text: phaseTitles[id]},
			engine.Event{Kind: engine.Log, Text: "  doing " + id},
			engine.Event{Kind: engine.OK, ID: id})
	}
	return evs
}

// achillesPhases is what an achilles-ca run emits (no ca-export).
var achillesPhases = []string{"config", "validate", "docker", "ca", "caddy-render", "backend-env",
	"root-env", "firewall", "up", "bootstrap", "renew-timer"}

func okRun() fakeRun { return fakeRun{events: phases(achillesPhases...)} }

// failUpRun fails in `up` after 40 log lines.
func failUpRun() fakeRun {
	evs := phases("config", "validate", "docker", "ca", "caddy-render", "backend-env", "root-env", "firewall")
	evs = append(evs, engine.Event{Kind: engine.Phase, ID: "up", Text: phaseTitles["up"]})
	for i := 1; i <= 40; i++ {
		evs = append(evs, engine.Event{Kind: engine.Log, Text: fmt.Sprintf("#%d building layer %d", i, i)})
	}
	evs = append(evs, engine.Event{Kind: engine.Fail, ID: "up", Text: "docker compose up failed (see the output above)."})
	return fakeRun{events: evs, err: fakeExit(1)}
}

// ---------------------------------------------------------------------------
// Walk helpers
// ---------------------------------------------------------------------------

// focus waits until the form field titled title has focus (huh moves focus
// asynchronously, so typing straight after enter could land in the previous
// field).
func (d *driver) focus(title string) {
	d.t.Helper()
	d.waitText("┃ " + title)
}

// passCertsCA takes the ProjectAchilles CA defaults (zone, no IP).
// quitRunning aborts while the engine runs: ctrl+c asks first, a second
// ctrl+c stops the engine and quits.
func (d *driver) quitRunning() *App {
	d.t.Helper()
	d.ctrlC()
	d.waitText("Stop the install?")
	d.ctrlC()
	return d.final()
}

func (d *driver) passCertsCA() {
	d.t.Helper()
	d.waitText("Certificates", "ProjectAchilles CA")
	d.enter()
	d.waitText("name-constrained")
	d.enter()
	d.waitText("the IP " + testIP)
	d.enter()
}

// chooseClerk takes the sign-in choice's default, Clerk.
func (d *driver) chooseClerk() {
	d.t.Helper()
	d.waitText("Login", "> Clerk", oidcChoice)
	d.enter()
}

func (d *driver) passLogin(pk, sk string) {
	d.t.Helper()
	d.chooseClerk()
	d.focus("Clerk publishable key")
	d.typ(pk)
	d.enter()
	d.focus("Clerk secret key")
	d.typ(sk)
	d.enter()
}

// passAdmin leaves the optional first admin email blank.
func (d *driver) passAdmin() {
	d.t.Helper()
	d.focus("First admin email (optional: invited as admin)")
	d.enter()
}

func (d *driver) passAnalyticsSelf() {
	d.t.Helper()
	d.waitText("Where should Elasticsearch run?")
	d.enter() // self-hosted (default)
	d.waitText("Load demo data?")
	d.enter() // No (default)
}

func (d *driver) passOrg(name, token string) {
	d.t.Helper()
	d.focus("Organisation name")
	d.typ(name)
	d.enter()
	d.focus("Test library repository")
	d.enter() // default repo
	d.focus("Test library branch")
	d.enter() // default branch
	d.focus("GitHub token")
	d.typ(token)
	d.enter()
}

// toReview walks a new install with the ProjectAchilles CA, development
// keys and self-hosted ES up to the Review screen.
func (d *driver) toReview() string {
	d.t.Helper()
	d.toCerts(testHost)
	d.passCertsCA()
	d.passLogin(devPK, testSK)
	d.passAdmin()
	d.passAnalyticsSelf()
	d.passOrg("Acme Corp", testGHPA)
	return d.waitText("Review", "Yes, install")
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

func TestLoginBlocksOnLiveKeyForPrivateZone(t *testing.T) {
	deps := testDeps(t)
	deps.Resolver = fakeResolver{hosts: map[string][]string{"achilles.corp.lan": {testIP}}}
	d := start(t, deps, nil)
	d.passWelcome()
	d.passPreflight()
	d.passNetwork("achilles.corp.lan", 0)
	d.passCertsCA()
	d.passLogin(pkFor(true, "clerk.corp.lan"), "sk_live_abcdefghijklmnop")
	f := d.waitText("need a public domain")
	if !strings.Contains(f, "Clerk publishable key") || strings.Contains(f, "Elasticsearch") {
		t.Fatalf("left the login screen with an error finding:\n%s", f)
	}
	d.enter()
	if f := d.waitText("need a public domain"); strings.Contains(f, "Where should Elasticsearch run?") {
		t.Fatalf("a second enter got past the error:\n%s", f)
	}
	if a := d.quit(); a.cfg.ClerkPublishableKey != "" {
		t.Fatalf("blocked keys were applied: %q", a.cfg.ClerkPublishableKey)
	}
}

func TestLoginLiveKeyAsksAboutClerkDNS(t *testing.T) {
	d := start(t, testDeps(t), nil)
	d.toCerts(testHost)
	d.passCertsCA()
	d.passLogin(pkFor(true, "clerk.corp.example.com"), "sk_live_abcdefghijklmnop")
	d.passAdmin()
	f := d.waitText("Have you published the DNS records Clerk lists?")
	if !strings.Contains(f, "clerk.corp.example.com") {
		t.Errorf("FAPI host not shown:\n%s", f)
	}
	d.enter() // Yes
	d.waitText("Where should Elasticsearch run?")
	if c := d.quit().cfg; c.ClerkSecretKey != "sk_live_abcdefghijklmnop" || !strings.HasPrefix(c.ClerkPublishableKey, "pk_live_") {
		t.Fatalf("keys not applied: %q %q", c.ClerkPublishableKey, c.ClerkSecretKey)
	}
}

// The Frontend API reachability probe only warns.
func TestLoginProbeWarnsButDoesNotBlock(t *testing.T) {
	deps := testDeps(t)
	deps.System = fakeSys{unreachable: map[string]bool{"https://" + devFAPI + "/v1/environment": true}}
	d := start(t, deps, nil)
	d.toCerts(testHost)
	d.passCertsCA()
	d.chooseClerk()
	d.focus("Clerk publishable key")
	d.typ(devPK)
	d.waitText(devFAPI, "not reachable")
	d.enter()
	d.focus("Clerk secret key")
	d.typ(testSK)
	d.enter()
	d.focus("First admin email (optional: invited as admin)")
	d.enter()
	d.waitText("Where should Elasticsearch run?")
	d.quit()
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

func TestAnalyticsSelfDisabledLowRAM(t *testing.T) {
	deps := testDeps(t)
	deps.System = fakeSys{mem: 3 << 30} // preflight warns; ES self needs 4 GiB
	d := start(t, deps, nil)
	d.passWelcome()
	d.waitText("Preflight", "0 failed", "3.0 GiB RAM")
	d.enter()
	d.passNetwork(testHost, 0)
	d.passCertsCA()
	d.passLogin(devPK, testSK)
	d.passAdmin()
	f := d.waitText("Where should Elasticsearch run?", "isn't available")
	if !strings.Contains(f, "3.0 GiB RAM") {
		t.Errorf("RAM reason missing:\n%s", f)
	}
	if strings.Contains(f, "> Self-hosted") {
		t.Errorf("self-hosted is selectable:\n%s", f)
	}
	d.enter() // the only choice: Elastic Cloud
	d.focus("Elastic Cloud ID")
	d.typ("prod:ZXUtd2VzdC0xLmF3cy5mb3VuZC5pbyQ=")
	d.enter()
	d.focus("Elastic Cloud API key")
	d.typ("es-api-key-0000000000wxyz")
	d.enter()
	d.waitText("Organisation name")
	c := d.quit().cfg
	if c.ESMode != "cloud" || c.ElasticsearchAPIKey != "es-api-key-0000000000wxyz" || c.SeedES != "false" {
		t.Fatalf("ES_MODE=%q key=%q seed=%q", c.ESMode, c.ElasticsearchAPIKey, c.SeedES)
	}
}

func TestAnalyticsSelfWithSeed(t *testing.T) {
	d := start(t, testDeps(t), nil)
	d.toCerts(testHost)
	d.passCertsCA()
	d.passLogin(devPK, testSK)
	d.passAdmin()
	d.waitText("Where should Elasticsearch run?", "Self-hosted on this server")
	d.enter()
	d.waitText("Load demo data?")
	d.press(tea.KeyLeft) // Yes
	d.enter()
	d.waitText("Organisation name")
	if c := d.quit().cfg; c.ESMode != "self" || c.SeedES != "true" {
		t.Fatalf("ES_MODE=%q SEED_ES=%q", c.ESMode, c.SeedES)
	}
}

// ---------------------------------------------------------------------------
// Organisation & content
// ---------------------------------------------------------------------------

func TestOrgNameCounterBlocksAt57(t *testing.T) {
	d := start(t, testDeps(t), nil)
	d.toCerts(testHost)
	d.passCertsCA()
	d.passLogin(devPK, testSK)
	d.passAdmin()
	d.passAnalyticsSelf()
	d.waitText("0 / 56")
	d.focus("Organisation name")
	d.typ(strings.Repeat("a", 57))
	d.waitText("57 / 56")
	d.enter()
	f := d.waitText("at most 56 characters")
	if strings.Contains(f, "Review") {
		t.Fatalf("advanced with a 57-character name:\n%s", f)
	}
	d.press(tea.KeyBackspace)
	d.waitText("56 / 56")
	d.enter() // name accepted: on to the repository field
	d.focus("Test library repository")
	d.enter() // repository (default)
	d.focus("Test library branch")
	d.enter() // branch (default)
	d.focus("GitHub token")
	d.enter() // token (none)
	d.waitText("Review", "Yes, install")
	c := d.quit().cfg
	if len(c.OrganizationName) != 56 {
		t.Fatalf("ORGANIZATION_NAME has %d characters", len(c.OrganizationName))
	}
	if c.TestsRepoURL == "" || c.TestsRepoBranch != "main" || c.AgentRepoURL == "" {
		t.Errorf("repo defaults not applied: %q %q %q", c.TestsRepoURL, c.TestsRepoBranch, c.AgentRepoURL)
	}
}

// ---------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------

func TestReviewMasksSecrets(t *testing.T) {
	deps := testDeps(t)
	eng := &fakeEngine{runs: []fakeRun{{hold: make(chan struct{})}}}
	deps.Runner = eng.runner
	d := start(t, deps, nil)
	d.forbid = []string{testSK, "SECRETVALUE", testGHPA, "tokenvalue"}
	f := d.toReview()
	for _, want := range []string{"••••abcd" /* CLERK_SECRET_KEY */, "••••9876" /* GITHUB_TOKEN */, testHost, "Acme Corp"} {
		if !strings.Contains(f, want) {
			t.Errorf("review missing %q:\n%s", want, f)
		}
	}
	// The command may be split with shell line continuations.
	flat := strings.ReplaceAll(strings.Join(strings.Fields(f), " "), " \\ ", " ")
	if cmd := "sudo " + filepath.Join(deps.RepoRoot, "achilles-installer") + " install --config " + deps.ConfigPath + " --yes"; !strings.Contains(flat, cmd) {
		t.Errorf("review missing %q:\n%s", cmd, f)
	}
	if _, err := os.Stat(deps.ConfigPath); !os.IsNotExist(err) {
		t.Fatalf("config written before confirming: %v", err)
	}
	d.enter() // Yes, install
	d.waitText("Installing")
	fi, err := os.Stat(deps.ConfigPath)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("config after confirm: %v %v", fi, err)
	}
	c, err := config.Load(deps.ConfigPath)
	if err != nil || c.ClerkSecretKey != testSK || c.GithubToken != testGHPA || c.OrganizationName != "Acme Corp" {
		t.Fatalf("written config: %v %+v", err, c)
	}
	if p := c.Validate(); len(p) != 0 {
		t.Errorf("written config does not validate: %v", p)
	}
	// A Clerk install's file is what it was before the sign-in choice existed.
	if raw, _ := os.ReadFile(deps.ConfigPath); strings.Contains(string(raw), "AUTH_MODE") || strings.Contains(string(raw), "OIDC_") {
		t.Errorf("a Clerk install wrote sign-in mode lines:\n%s", raw)
	}
	if a := d.quitRunning(); a.Outcome().Action != ActionInstallFailed {
		t.Fatalf("outcome = %v, want ActionInstallFailed", a.Outcome().Action)
	}
}

// Existing generated secrets are masked too.
func TestReviewMasksExistingSecrets(t *testing.T) {
	deps := testDeps(t)
	existing := existingConfig()
	existing.SessionSecret = "sessionsecretvalueAAAA1111"
	existing.EncryptionSecret = "encryptionsecretvalueBBBB2222"
	existing.CLIAuthSecret = "cliauthsecretvalueCCCC3333"
	existing.ClerkPublishableKey, existing.ClerkSecretKey = devPK, testSK
	d := startInstalled(t, deps, existing)
	d.forbid = []string{testSK, "sessionsecretvalue", "encryptionsecretvalue", "cliauthsecretvalue"}
	d.waitText("Reconfigure")
	d.enter()
	d.passPreflight()
	d.waitText("Network", "ens18")
	d.enter()
	d.waitText("Server hostname", testHost)
	d.enter()
	d.waitText("resolves to " + testIP)
	d.enter()
	d.waitText("LAN subnets")
	d.enter()
	d.passCertsCA()
	d.focus("Clerk publishable key") // a Reconfigure opens on the install's mode
	d.enter()                        // keys pre-filled
	d.focus("Clerk secret key")
	d.enter()
	d.focus("First admin email (optional: invited as admin)")
	d.enter()
	d.passAnalyticsSelf()
	for _, f := range []string{"Organisation name", "Test library repository", "Test library branch", "GitHub token"} {
		d.focus(f)
		d.enter()
	}
	d.waitText("Review", "Yes, install", "••••abcd")
	for range 5 {
		d.down() // the rows scroll when the long temp paths wrap the command
	}
	d.waitText("••••1111", "••••2222", "••••3333")
	d.quit()
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

func TestInstallScreenRetryAfterFail(t *testing.T) {
	deps := testDeps(t)
	mkCA(t, deps, "corp.example.com", false)
	eng := &fakeEngine{runs: []fakeRun{failUpRun(), okRun()}}
	deps.Runner = eng.runner
	d := start(t, deps, nil)
	d.toReview()
	d.enter()
	f := d.waitText("Install failed", "r retry")
	for _, want := range []string{"Building and starting the stack", "docker compose up failed", "#40 building layer 40", "q quit"} {
		if !strings.Contains(f, want) {
			t.Errorf("failure view missing %q:\n%s", want, f)
		}
	}
	d.press('r')
	f = d.waitText("Install complete")
	if eng.started() != 2 {
		t.Fatalf("engine started %d times, want 2", eng.started())
	}
	// ca-export never ran in this mode: skipped, not pending or failed.
	if !strings.Contains(f, "skipped") || strings.Contains(f, "failed") || strings.Contains(f, "pending") {
		t.Errorf("checklist after success:\n%s", f)
	}
	d.enter()
	d.waitText("Done", "ProjectAchilles is installed")
	d.enter()
	a := d.final()
	if a.Outcome().Action != ActionInstall {
		t.Fatalf("outcome = %v, want ActionInstall", a.Outcome().Action)
	}
	if got := eng.configs[1].ClerkSecretKey; got != testSK {
		t.Errorf("retry ran with config sk %q", got)
	}
}

func TestInstallLogKeepsRunsWithSeparator(t *testing.T) {
	deps := testDeps(t)
	eng := &fakeEngine{runs: []fakeRun{failUpRun()}}
	deps.Runner = eng.runner
	d := start(t, deps, nil)
	d.toReview()
	d.enter()
	d.waitText("Install failed")
	d.press('r')
	d.waitFor("second run failed", func(string) bool { return eng.started() == 2 })
	d.waitText("Install failed")
	var lines []string
	ch := make(chan []string, 1)
	d.tm.Send(probeMsg{fn: func(a *App) {
		for _, sc := range a.screens {
			if in, ok := sc.(*installScreen); ok {
				ch <- in.log.all()
			}
		}
	}})
	lines = <-ch
	seps := 0
	for _, l := range lines {
		if strings.Contains(l, "retry 1") {
			seps++
		}
	}
	if seps != 1 || !strings.Contains(strings.Join(lines, "\n"), "#40 building layer 40") {
		t.Fatalf("log across retries: %d separators\n%s", seps, strings.Join(lines, "\n"))
	}
	d.press('q')
	if a := d.final(); a.Outcome().Action != ActionInstallFailed {
		t.Fatalf("outcome = %v, want ActionInstallFailed", a.Outcome().Action)
	}
}

// After a failed run, going back to Review and quitting is still a failed
// install (the server changed), not "nothing was changed".
func TestQuitAfterFailedRunIsNotACancel(t *testing.T) {
	deps := testDeps(t)
	eng := &fakeEngine{runs: []fakeRun{failUpRun()}}
	deps.Runner = eng.runner
	d := start(t, deps, nil)
	d.toReview()
	d.enter()
	d.waitText("Install failed")
	d.esc()
	d.waitText("Review", "Yes, install")
	if a := d.quit(); a.Outcome().Action != ActionInstallFailed {
		t.Fatalf("outcome = %v, want ActionInstallFailed", a.Outcome().Action)
	}
}

func TestLogBufferKeepsLast2000(t *testing.T) {
	var b logBuffer
	for i := range 2500 {
		b.add(fmt.Sprintf("line %d", i))
	}
	all := b.all()
	if len(all) != 2000 || all[0] != "line 500" || all[1999] != "line 2499" {
		t.Fatalf("len=%d first=%q last=%q", len(all), all[0], all[len(all)-1])
	}
}

func TestInstallEscConfirmsCancel(t *testing.T) {
	deps := testDeps(t)
	hold := make(chan struct{})
	eng := &fakeEngine{runs: []fakeRun{
		{events: phases("config", "validate"), hold: hold},
		okRun(),
	}}
	deps.Runner = eng.runner
	d := start(t, deps, nil)
	d.toReview()
	d.enter()
	d.waitText("Installing", "Validating settings")
	d.esc()
	d.waitText("Stop the install?")
	d.enter() // default: keep going
	f := d.waitFor("confirm dismissed", func(f string) bool { return !strings.Contains(f, "Stop the install?") })
	if !strings.Contains(f, "Installing") {
		t.Fatalf("enter on the confirm did not keep the install running:\n%s", f)
	}
	d.esc()
	d.waitText("Stop the install?")
	d.press('y')
	f = d.waitText("Install stopped", "r retry")
	if !strings.Contains(f, "Validating settings") {
		t.Errorf("partial state should name where it stopped:\n%s", f)
	}
	d.press('r')
	d.waitText("Install complete")
	d.quit()
}

// ---------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------

func TestDoneShowsFingerprintsAndNoToken(t *testing.T) {
	deps := testDeps(t)
	mkCA(t, deps, "corp.example.com", false)
	b, err := ca.Load(deps.CADir)
	if err != nil {
		t.Fatal(err)
	}
	sha256, thumb := ca.Fingerprints(b.Root)
	eng := &fakeEngine{runs: []fakeRun{okRun()}}
	deps.Runner = eng.runner
	d := start(t, deps, nil)
	d.forbid = []string{testSK, "SECRETVALUE", testGHPA}
	d.toReview()
	d.enter()
	d.waitText("Install complete")
	d.enter()
	f := d.waitText("ProjectAchilles is installed")
	if testing.Verbose() {
		t.Logf("done frame:\n%s", f)
	}
	for _, want := range []string{
		"https://" + testHost, testIP,
		filepath.Join(deps.CADir, "public", "root.cer"),
		filepath.Join(deps.CADir, "public", "root.crt"),
		sha256[:47], sha256[48:], // split over two lines
		thumb, "Windows thumbprint",
		"powershell -ExecutionPolicy Bypass -File bootstrap-windows.ps1 -Token <TOKEN>",
	} {
		if !strings.Contains(f, want) {
			t.Errorf("done frame missing %q:\n%s", want, f)
		}
	}
	// Scroll to the end for the rest.
	for range 30 {
		d.down()
	}
	f = d.waitText("achilles-installer restore")
	if testing.Verbose() {
		t.Logf("done frame (end):\n%s", f)
	}
	full := strings.Join(strings.Fields(doneText(t, d)), " ")
	for _, want := range []string{
		filepath.Join(deps.RepoRoot, "deploy", "onprem", "bootstrap-windows.ps1"),
		filepath.Join(deps.RepoRoot, "deploy", "onprem", "bootstrap-unix.sh"),
		// The scripts are 0644: `sudo ./bootstrap-unix.sh` would not run.
		"sudo bash bootstrap-unix.sh <TOKEN>",
		"Push root.cer via GPO (Computer Configuration → Policies → Windows Settings → Security Settings → Public Key Policies → Trusted Root Certification Authorities). Never put enrollment tokens in GPO/SYSVOL.",
		"Register an agent version in the web UI before enrolling",
		"sudo ./achilles-installer status", "sudo ./achilles-installer upgrade", "sudo ./achilles-installer backup", "sudo ./achilles-installer restore",
	} {
		if !strings.Contains(full, want) {
			t.Errorf("done content missing %q:\n%s", want, full)
		}
	}
	// Only the placeholder: no enrollment token, no secret.
	for _, l := range strings.Split(full, "-Token")[1:] {
		if !strings.HasPrefix(strings.TrimSpace(l), "<TOKEN>") {
			t.Errorf("-Token followed by something other than <TOKEN>: %q", l)
		}
	}
	d.enter()
	a := d.final()
	if s := a.Outcome().Summary; !strings.Contains(s, thumb) || strings.Contains(s, testSK) {
		t.Errorf("summary for the terminal:\n%s", s)
	}
}

// doneText returns the done screen's whole content (all scroll positions),
// unstyled.
func doneText(t *testing.T, d *driver) string {
	t.Helper()
	ch := make(chan string, 1)
	d.tm.Send(probeMsg{fn: func(a *App) {
		for _, sc := range a.screens {
			if dn, ok := sc.(*doneScreen); ok {
				ch <- dn.plain()
			}
		}
	}})
	return <-ch
}

func TestDoneNonCAModesExplainTrust(t *testing.T) {
	for mode, want := range map[string]string{
		"acme-http": "publicly trusted",
		"acme-dns":  "publicly trusted",
		"byo":       "distribute",
		"internal":  "deploy/caddy/certs/root-ca.crt",
	} {
		s := &shared{deps: Deps{RepoRoot: "/opt/projectachilles", CADir: DefaultCADir}, theme: newTheme(true), width: 78, height: 20,
			cfg: &config.Config{TLSMode: mode, AchillesDomain: testHost, CaddyBindIP: testIP}}
		dn := newDone(s)
		dn.Init()
		txt := strings.Join(strings.Fields(dn.plain()), " ")
		if !strings.Contains(txt, want) {
			t.Errorf("%s: missing %q:\n%s", mode, want, txt)
		}
		if strings.Contains(txt, "bootstrap-windows.ps1") || strings.Contains(txt, "Windows thumbprint") {
			t.Errorf("%s: shows the achilles-ca block:\n%s", mode, txt)
		}
	}
}

// The done screen makes ADMIN_EMAIL an admin through Clerk and says what
// happened; without an address (or on failure) it gives the manual steps.
func TestDoneFirstAdmin(t *testing.T) {
	for _, tc := range []struct {
		name, email string
		err         error
		want        []string
	}{
		{"invited", "ops@example.com", nil, []string{"Invitation sent to ops@example.com", "Then sign in at https://" + testHost}},
		{"failed", "ops@example.com", errors.New("HTTP 401: bad key"), []string{"Could not make ops@example.com an admin", "HTTP 401: bad key", `{"role": "admin"}`}},
		{"no email", "", nil, []string{"Sign up at https://" + testHost + "/sign-up", `{"role": "admin"}`}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			deps := Deps{RepoRoot: "/opt/projectachilles", CADir: DefaultCADir,
				Admin: func(_ context.Context, c config.Config) (clerkadmin.Result, error) {
					calls++
					return clerkadmin.Result{Outcome: clerkadmin.Invited, Email: c.AdminEmail}, tc.err
				}}
			s := &shared{deps: deps, theme: newTheme(true), width: 100, height: 40,
				cfg: &config.Config{TLSMode: "acme-http", AchillesDomain: testHost, AdminEmail: tc.email}}
			dn := newDone(s)
			cmd := dn.Init()
			if tc.email != "" {
				if !strings.Contains(dn.plain(), "Inviting "+tc.email) {
					t.Errorf("no progress line before the result:\n%s", dn.plain())
				}
				dn.Update(cmd())
			} else if cmd != nil {
				t.Fatal("no ADMIN_EMAIL: nothing to run")
			}
			txt := strings.Join(strings.Fields(dn.plain()), " ")
			for _, w := range tc.want {
				if !strings.Contains(txt, w) {
					t.Errorf("missing %q:\n%s", w, dn.plain())
				}
			}
			if s.summary != dn.plain() {
				t.Error("the terminal summary must carry the result")
			}
			if want := map[bool]int{true: 1, false: 0}[tc.email != ""]; calls != want {
				t.Errorf("admin calls = %d, want %d", calls, want)
			}
		})
	}
}

// The enroll command must stay on one line at any width: word-wrap breaks at
// hyphens, and a split "--server" can't be copied. Found on a 100-column
// terminal in the Hetzner test.
func TestDoneEnrollCommandIsOneLine(t *testing.T) {
	want := "achilles-agent --enroll <TOKEN> --server https://" + testHost + " --install"
	for _, w := range []int{60, 78, 100, 140} {
		s := &shared{deps: Deps{RepoRoot: "/opt/projectachilles", CADir: DefaultCADir}, theme: newTheme(true), width: w, height: 20,
			cfg: &config.Config{TLSMode: "acme-http", AchillesDomain: testHost, CaddyBindIP: testIP}}
		dn := newDone(s)
		dn.Init()
		found := false
		for _, l := range strings.Split(dn.plain(), "\n") {
			if strings.TrimSpace(l) == want {
				found = true
			}
		}
		if !found {
			t.Errorf("width %d: no line holds %q:\n%s", w, want, dn.plain())
		}
	}
}

// ---------------------------------------------------------------------------
// 80x24 frames
// ---------------------------------------------------------------------------

func TestFramesLaterScreens(t *testing.T) {
	deps := testDeps(t)
	deps.RepoRoot = "/opt/projectachilles" // shown on review; never written in this walk
	deps.ConfigPath = "/opt/projectachilles/deploy.config.env"
	d := start(t, deps, nil)
	d.forbid = []string{testSK, testGHPA}
	d.toCerts(testHost)
	d.passCertsCA()
	d.chooseClerk()
	d.focus("Clerk publishable key")
	d.typ(devPK)
	d.enter()
	d.focus("Clerk secret key")
	d.typ(testSK)
	checkGolden(t, "14-login", d.waitText("reachable from this server", "This is a Clerk development key"))
	d.enter()
	d.focus("First admin email (optional: invited as admin)")
	d.typ("admin@example.com")
	d.enter()
	checkGolden(t, "15-analytics", d.waitText("Where should Elasticsearch run?"))
	d.enter()
	checkGolden(t, "16-analytics-seed", d.waitText("Load demo data?"))
	d.enter()
	d.focus("Organisation name")
	d.typ("Acme Corp")
	checkGolden(t, "17-org", d.waitText("9 / 56"))
	d.enter()
	d.focus("Test library repository")
	d.enter()
	d.focus("Test library branch")
	d.enter()
	d.focus("GitHub token")
	d.typ(testGHPA)
	d.enter()
	checkGolden(t, "18-review", d.waitText("Review", "Yes, install"))
	d.quit()
}

func TestFramesLoginLiveAndBlocked(t *testing.T) {
	deps := testDeps(t)
	d := start(t, deps, nil)
	d.toCerts(testHost)
	d.passCertsCA()
	d.passLogin(pkFor(true, "clerk.other.example.org"), "sk_live_abcdefghijklmnop")
	checkGolden(t, "19-login-blocked", d.waitText("This production key belongs to"))
	d.quit()

	d = start(t, deps, nil)
	d.toCerts(testHost)
	d.passCertsCA()
	d.passLogin(pkFor(true, "clerk.corp.example.com"), "sk_live_abcdefghijklmnop")
	d.passAdmin()
	checkGolden(t, "20-login-clerk-dns", d.waitText("Have you published the DNS records Clerk lists?"))
	d.quit()
}

func TestFramesInstall(t *testing.T) {
	deps := testDeps(t)
	hold := make(chan struct{})
	eng := &fakeEngine{runs: []fakeRun{
		{events: append(phases("config", "validate", "docker", "ca"),
			engine.Event{Kind: engine.Warn, Text: "ufw is inactive: no firewall rules were added."},
			engine.Event{Kind: engine.Phase, ID: "caddy-render", Text: phaseTitles["caddy-render"]},
			engine.Event{Kind: engine.Log, Text: "  rendering deploy/caddy/rendered/tls.caddy"}), hold: hold},
		failUpRun(),
		okRun(),
	}}
	deps.Runner = eng.runner
	d := start(t, deps, nil)
	d.toReview()
	d.enter()
	checkGolden(t, "21-install-running", d.waitText("Installing", "rendering deploy/caddy/rendered/tls.caddy"))
	d.esc()
	checkGolden(t, "22-install-stop-confirm", d.waitText("Stop the install?"))
	d.press('y')
	checkGolden(t, "23-install-stopped", d.waitText("Install stopped"))
	d.press('r')
	checkGolden(t, "24-install-failed", d.waitText("Install failed"))
	d.press('r')
	checkGolden(t, "25-install-complete", d.waitText("Install complete"))
	d.quit()
}

// The engine can finish while "Stop the install?" is open. The question
// must go away with it, and a late y must not touch the finished run.
func TestInstallFinishesWhileStopConfirmOpen(t *testing.T) {
	deps := testDeps(t)
	hold := make(chan struct{})
	eng := &fakeEngine{runs: []fakeRun{{events: phases(achillesPhases...), hold: hold}}}
	deps.Runner = eng.runner
	d := start(t, deps, nil)
	d.toReview()
	d.enter()
	d.waitText("Installing", "Installing the weekly CA renewal timer")
	d.esc()
	d.waitText("Stop the install?")
	close(hold) // the engine exits 0 with the question still open
	f := d.waitText("Install complete")
	if strings.Contains(f, "Stop the install?") || strings.Contains(f, "y stop the install") {
		t.Fatalf("stop question still shown after the engine finished:\n%s", f)
	}
	d.press('y') // late answer: must be a no-op, not a nil cancel
	d.enter()
	d.waitText("Done", "ProjectAchilles is installed")
	d.enter()
	if a := d.final(); a.Outcome().Action != ActionInstall {
		t.Fatalf("outcome = %v, want ActionInstall", a.Outcome().Action)
	}
}

// ---------------------------------------------------------------------------
// Login: the sign-in choice and OIDC
// ---------------------------------------------------------------------------

const (
	loginHeader = "Login  5 / 10"
	oidcChoice  = "Your identity provider (OIDC)"
	oidcIssuer  = "https://idp.example.org/realms/main"
	// oidcSecret is recognisable: no frame may hold any 5 characters of it.
	oidcSecret = "QzXv9TkWpR7mNb3yLc2s"

	untrustedText   = "The provider's certificate is not trusted by this server. If it uses a private certificate authority, give that CA's certificate as the private CA file."
	unreachableText = "This server could not reach the provider now. The install can continue, but nobody can sign in until it can."
	postNoteText    = "This provider wants the client secret in the request body; the installer set that."
)

var oidcRedirect = oidccheck.RedirectURI(testHost)

// secretParts lists every 5-character piece of a secret: a frame may show
// its last 4 (mask) but nothing longer.
func secretParts(secret string) []string {
	var out []string
	for i := 0; i+5 <= len(secret); i++ {
		out = append(out, secret[i:i+5])
	}
	return out
}

// discoveryJSON is a usable discovery document for issuer; extra replaces
// members (nil removes one).
func discoveryJSON(issuer string, extra map[string]any) []byte {
	doc := map[string]any{
		"issuer":                   issuer,
		"authorization_endpoint":   issuer + "/protocol/openid-connect/auth",
		"token_endpoint":           issuer + "/protocol/openid-connect/token",
		"jwks_uri":                 issuer + "/protocol/openid-connect/certs",
		"scopes_supported":         []string{"openid", "offline_access"},
		"response_types_supported": []string{"code"},
	}
	for k, v := range extra {
		if v == nil {
			delete(doc, k)
		} else {
			doc[k] = v
		}
	}
	b, _ := json.Marshal(doc)
	return b
}

// fetchRecord records what the wizard asked FetchJSON for.
type fetchRecord struct {
	mu        sync.Mutex
	urls, cas []string
}

func (r *fetchRecord) add(url, ca string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.urls, r.cas = append(r.urls, url), append(r.cas, ca)
}

func (r *fetchRecord) calls() ([]string, []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.urls...), append([]string(nil), r.cas...)
}

// answer always gives body / err.
func answer(body []byte, err error, rec *fetchRecord) func(context.Context, string, string) ([]byte, error) {
	return func(_ context.Context, url, ca string) ([]byte, error) {
		if rec != nil {
			rec.add(url, ca)
		}
		return body, err
	}
}

func oidcDeps(t *testing.T, fetch func(context.Context, string, string) ([]byte, error)) Deps {
	deps := testDeps(t)
	deps.System = fakeSys{fetch: fetch}
	return deps
}

// toLoginChoice walks a new install to the sign-in choice.
func (d *driver) toLoginChoice() string {
	d.t.Helper()
	d.toCerts(testHost)
	d.passCertsCA()
	return d.waitText("Login", oidcChoice)
}

func (d *driver) chooseOIDC() {
	d.t.Helper()
	d.waitText(oidcChoice)
	d.down()
	d.enter()
	d.focus("Provider name")
}

func (d *driver) clearInput() { d.tm.Send(tea.KeyPressMsg{Code: 'u', Mod: tea.ModCtrl}) }

// fillOIDC types the four main answers and takes the role map and CA file
// as they are; the last enter submits the form.
func (d *driver) fillOIDC(name, issuer, id, secret string) {
	d.t.Helper()
	d.focus("Provider name")
	d.typ(name)
	d.enter()
	d.focus("Issuer URL")
	d.typ(issuer)
	d.enter()
	d.focus("Client ID")
	d.typ(id)
	d.enter()
	d.focus("Client secret")
	d.typ(secret)
	d.enter()
	d.focus("Role map")
	d.enter()
	d.focus("Private CA file")
	d.enter()
}

// flatText collapses whitespace and the form's focus bar, so a wrapped
// sentence can be found whole.
func flatText(f string) string {
	return strings.Join(strings.Fields(strings.ReplaceAll(f, "┃", "")), " ")
}

func (d *driver) waitFlat(s ...string) string {
	d.t.Helper()
	return d.waitFor(strings.Join(s, " + "), func(f string) bool {
		fl := flatText(f)
		for _, x := range s {
			if !strings.Contains(fl, x) {
				return false
			}
		}
		return true
	})
}

// The sign-in choice comes first on the Login screen; Clerk is the default
// and leads to today's form.
func TestLoginChoiceDefaultsToClerk(t *testing.T) {
	d := start(t, testDeps(t), nil)
	f := d.toLoginChoice()
	if !strings.Contains(f, "Login  5 / 10") || strings.Contains(f, "Login (Clerk)") {
		t.Errorf("screen title:\n%s", f)
	}
	ci, oi := strings.Index(f, "> Clerk"), strings.Index(f, oidcChoice)
	if ci < 0 || oi < ci {
		t.Errorf("options: Clerk (selected) then %q expected:\n%s", oidcChoice, f)
	}
	d.enter()
	d.focus("Clerk publishable key")
	if c := d.quit().cfg; c.AuthMode != "" {
		t.Errorf("AUTH_MODE = %q before the screen completed", c.AuthMode)
	}
}

// Every OIDC field refuses what config.Validate refuses, with its message.
func TestLoginOIDCFieldRefusals(t *testing.T) {
	rec := &fetchRecord{}
	d := start(t, oidcDeps(t, answer(discoveryJSON(oidcIssuer, nil), nil, rec)), nil)
	d.forbid = secretParts(oidcSecret)
	d.toLoginChoice()
	d.chooseOIDC()
	d.waitFlat("Redirect URI to register at the provider:", oidcRedirect)

	d.typ("Bob's IdP")
	d.enter()
	d.waitFlat("OIDC_PROVIDER_NAME must not contain a single quote")
	d.clearInput()
	d.typ("Example IdP")
	d.enter()

	d.focus("Issuer URL")
	d.enter()
	d.waitFlat("OIDC issuer URL is required")
	d.typ("http://idp.example.org")
	d.enter()
	d.waitFlat("OIDC_ISSUER must be an https:// URL")
	d.clearInput()
	d.typ(oidcIssuer)
	d.enter()

	d.focus("Client ID")
	d.enter()
	d.waitFlat("OIDC client ID is required")
	d.typ("achilles")
	d.enter()

	d.focus("Client secret")
	d.enter()
	d.waitFlat("OIDC client secret is required") // a new install has no stored secret
	d.typ(oidcSecret)
	d.enter()

	d.focus("Role map")
	d.waitText(config.DefaultOIDCRoleMap) // prefilled
	d.clearInput()
	d.typ("boss=admin")
	d.enter()
	d.waitFlat(`"boss" is not an Achilles role`)
	d.clearInput()
	d.typ(config.DefaultOIDCRoleMap)
	d.enter()

	d.focus("Private CA file")
	d.typ(`/etc/ssl/ca\`)
	d.enter()
	d.waitFlat("OIDC_CA_CERT_FILE must not contain a single quote")
	d.clearInput()
	d.enter() // optional

	d.waitText("Where should Elasticsearch run?")
	c := d.quit().cfg
	if c.AuthMode != "oidc" || c.OIDCIssuer != oidcIssuer || c.OIDCClientID != "achilles" || c.OIDCClientSecret != oidcSecret ||
		c.OIDCProviderName != "Example IdP" || c.OIDCRoleMap != config.DefaultOIDCRoleMap || c.OIDCCACertFile != "" {
		t.Fatalf("applied: %+v", c)
	}
	urls, cas := rec.calls()
	if len(urls) != 1 || urls[0] != oidccheck.DiscoveryURL(oidcIssuer) || cas[0] != "" {
		t.Fatalf("fetches: %v %v", urls, cas)
	}
}

// A discovery document for another issuer blocks: the form stays and
// nothing is applied.
func TestLoginOIDCDiscoveryMismatchBlocks(t *testing.T) {
	d := start(t, oidcDeps(t, answer(discoveryJSON("https://idp.example.org/realms/other", nil), nil, nil)), nil)
	d.forbid = secretParts(oidcSecret)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("Example IdP", oidcIssuer, "achilles", oidcSecret)
	f := d.waitFlat("does not match the issuer in the provider's discovery document")
	if !strings.Contains(f, "Issuer URL") || strings.Contains(f, "Elasticsearch") || strings.Contains(f, "Continue") {
		t.Fatalf("expected the form with the problem:\n%s", f)
	}
	d.focus("Provider name")
	if c := d.quit().cfg; c.AuthMode != "" || c.OIDCIssuer != "" || c.OIDCClientSecret != "" {
		t.Fatalf("a refused provider was applied: %+v", c)
	}
}

// A certificate this server does not trust, an unusable CA file and an
// unusable answer block, each with its own text; none offers to continue.
func TestLoginOIDCFetchErrorsBlock(t *testing.T) {
	for _, tc := range []struct {
		name  string
		err   error
		want  string
		focus string // the field the form reopens on
	}{
		{"untrusted", fmt.Errorf("%w: %w: x509: certificate signed by unknown authority", sysprobe.ErrUnreachable, sysprobe.ErrUntrustedCertificate), untrustedText, "Private CA file"},
		{"ca file", fmt.Errorf("%w: /etc/ssl/idp-ca.pem holds no certificate", sysprobe.ErrCAFile), "/etc/ssl/idp-ca.pem holds no certificate", "Private CA file"},
		{"host-only trust", sysprobe.ErrHostOnlyTrust, hostOnlyText, "Private CA file"},
		{"bad answer", fmt.Errorf("%w: HTTP 404", sysprobe.ErrBadAnswer), "HTTP 404", "Provider name"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := start(t, oidcDeps(t, answer(nil, tc.err, nil)), nil)
			d.forbid = secretParts(oidcSecret)
			d.toLoginChoice()
			d.chooseOIDC()
			d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
			f := d.waitFlat(tc.want)
			if strings.Contains(f, "Continue anyway") || strings.Contains(flatText(f), "could not reach the provider") {
				t.Fatalf("offered to continue:\n%s", f)
			}
			d.focus(tc.focus)
			if c := d.quit().cfg; c.AuthMode != "" {
				t.Fatalf("applied: %+v", c)
			}
		})
	}
}

// An unreachable provider is a warning: continue anyway, or go back.
func TestLoginOIDCUnreachableOffersContinue(t *testing.T) {
	d := start(t, oidcDeps(t, answer(nil, fmt.Errorf("%w: dial tcp: i/o timeout", sysprobe.ErrUnreachable), nil)), nil)
	d.forbid = secretParts(oidcSecret)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("Example IdP", oidcIssuer, "achilles", oidcSecret)
	d.waitFlat(unreachableText, "Continue anyway", "Go back and change it")
	d.down()
	d.enter() // go back
	d.focus("Provider name")
	if f := d.waitText("Example IdP"); strings.Contains(flatText(f), unreachableText) {
		t.Fatalf("warning still shown on the form:\n%s", f)
	}
	for range 6 { // every answer kept: submit again
		d.enter()
	}
	d.waitFlat(unreachableText)
	d.enter() // Continue anyway
	d.waitText("Where should Elasticsearch run?")
	c := d.quit().cfg
	if c.AuthMode != "oidc" || c.OIDCClientSecret != oidcSecret || c.OIDCTokenAuthMethod != "" {
		t.Fatalf("applied: %+v", c)
	}
}

// Going back while the check runs cancels it, and its late answer (an
// unreachable error, as a cancelled fetch gives) shows nothing.
func TestLoginOIDCBackDuringCheckIgnoresLateAnswer(t *testing.T) {
	started, release, returned := make(chan struct{}, 1), make(chan struct{}), make(chan error, 1)
	fetch := func(ctx context.Context, _, _ string) ([]byte, error) {
		started <- struct{}{}
		<-release
		returned <- ctx.Err()
		return nil, fmt.Errorf("%w: context canceled", sysprobe.ErrUnreachable)
	}
	d := start(t, oidcDeps(t, fetch), nil)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("Example IdP", oidcIssuer, "achilles", oidcSecret)
	d.waitText("Checking")
	<-started
	d.esc()
	d.focus("Provider name")
	close(release)
	if err := <-returned; err == nil {
		t.Fatal("going back did not cancel the fetch")
	}
	deadline := time.Now().Add(300 * time.Millisecond)
	for time.Now().Before(deadline) {
		f := d.waitText("Provider name")
		if strings.Contains(flatText(f), "could not reach the provider") || strings.Contains(f, "Continue anyway") {
			t.Fatalf("a cancelled check showed its answer:\n%s", f)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if c := d.quit().cfg; c.AuthMode != "" || c.OIDCIssuer != "" {
		t.Fatalf("applied: %+v", c)
	}
}

// Warnings are shown on the way through; a post-only provider sets
// OIDC_TOKEN_AUTH_METHOD and says so.
func TestLoginOIDCWarningsAndPostOnly(t *testing.T) {
	doc := discoveryJSON(oidcIssuer, map[string]any{
		"token_endpoint_auth_methods_supported": []string{"client_secret_post", "private_key_jwt"},
		"scopes_supported":                      []string{"openid"},
	})
	d := start(t, oidcDeps(t, answer(doc, nil, nil)), nil)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
	f := d.waitFlat("does not list offline_access", postNoteText, "Continue")
	if strings.Contains(f, "Continue anyway") {
		t.Errorf("warnings are not a failure:\n%s", f)
	}
	d.enter()
	d.passAnalyticsSelf()
	d.passOrg("Acme Corp", "")
	// Review says what will be written.
	d.waitFlat("Review", "token auth method post (secret in the request body)")
	if c := d.quit().cfg; c.OIDCTokenAuthMethod != "post" || c.AuthMode != "oidc" {
		t.Fatalf("applied: %+v", c)
	}
}

// reconfigureToLogin walks a Reconfigure of an existing install to the
// sign-in choice.
func (d *driver) reconfigureToLogin() string {
	d.t.Helper()
	d.waitText("Reconfigure")
	d.enter()
	d.passPreflight()
	d.waitText("Network", "ens18")
	d.enter()
	d.waitText("Server hostname", testHost)
	d.enter()
	d.waitText("resolves to " + testIP)
	d.enter()
	d.waitText("LAN subnets")
	d.enter()
	d.passCertsCA()
	return d.waitText(loginHeader)
}

func existingOIDC() *config.Config {
	c := existingConfig()
	c.ClerkPublishableKey, c.ClerkSecretKey, c.AdminEmail = devPK, testSK, "ops@example.com"
	c.AuthMode, c.OIDCIssuer, c.OIDCClientID, c.OIDCClientSecret = "oidc", oidcIssuer, "achilles", "Hn4WqZ8xKc2PvT7rYb5m"
	c.OIDCProviderName, c.OIDCRoleMap, c.OIDCTokenAuthMethod = "Example IdP", "admin=pa-admins,operator=pa-ops", "basic"
	return c
}

// A Reconfigure of an OIDC install opens on OIDC with its answers; the
// secret field starts empty and an empty entry keeps the stored secret.
func TestLoginOIDCReconfigureKeepsStoredSecret(t *testing.T) {
	d := startInstalled(t, oidcDeps(t, answer(discoveryJSON(oidcIssuer, nil), nil, nil)), existingOIDC())
	d.forbid = secretParts("Hn4WqZ8xKc2PvT7rYb5m")
	d.reconfigureToLogin()
	d.focus("Provider name") // opened on OIDC, no choice
	d.waitText("Example IdP", oidcIssuer, "achilles")
	for _, title := range []string{"Provider name", "Issuer URL", "Client ID"} {
		d.focus(title)
		d.enter()
	}
	d.focus("Client secret")
	d.waitFlat("leave empty to keep the stored secret")
	d.enter() // empty: keep
	d.focus("Role map")
	d.waitText("admin=pa-admins,operator=pa-ops")
	d.enter()
	d.focus("Private CA file")
	d.enter()
	d.waitText("Where should Elasticsearch run?")
	c := d.quit().cfg
	if c.OIDCClientSecret != "Hn4WqZ8xKc2PvT7rYb5m" || c.AuthMode != "oidc" || c.OIDCTokenAuthMethod != "basic" {
		t.Fatalf("applied: %+v", c)
	}
	// The other mode's answers stay, so switching back is one step.
	if c.ClerkPublishableKey != devPK || c.ClerkSecretKey != testSK || c.AdminEmail != "ops@example.com" {
		t.Fatalf("Clerk answers lost: %+v", c)
	}
}

// switchLine is the line above the form on an existing install: the wizard
// does not switch its sign-in mode (achilles-installer auth does, after
// checking the install's organization data).
// The tests that look for it show RepoRoot /opt/projectachilles.
func switchLine(mode string) string {
	return "To change how people sign in on this install, run: sudo /opt/projectachilles/achilles-installer auth set --mode " + mode
}

// fixedRoot shows RepoRoot as /opt/projectachilles (the wizard still reads
// the temp checkout).
func fixedRoot(d Deps) Deps {
	d.RepoRoot = "/opt/projectachilles"
	return d
}

// A Reconfigure of an OIDC install offers no choice: the OIDC form, and how
// to switch.
func TestLoginReconfigureOIDCShowsOnlyOIDC(t *testing.T) {
	d := startInstalled(t, fixedRoot(testDeps(t)), existingOIDC())
	d.forbid = secretParts("Hn4WqZ8xKc2PvT7rYb5m")
	d.reconfigureToLogin()
	d.focus("Provider name")
	f := d.waitFlat(switchLine("clerk"))
	checkGolden(t, "40-login-reconfigure-oidc", f)
	if strings.Contains(f, oidcChoice) || strings.Contains(f, "Clerk publishable key") {
		t.Fatalf("a choice offered on an existing install:\n%s", f)
	}
	d.esc() // no choice step to go back to
	d.waitText("Certificates")
	d.quit()
}

// A Reconfigure of a Clerk install (AUTH_MODE unset) offers no choice, and
// no switch hint either: its frames are exactly a new install's in the same
// state (the pre-existing goldens), so nothing the operator must act on is
// pushed off an 80x24 screen.
func TestLoginReconfigureClerkShowsOnlyClerk(t *testing.T) {
	existing := existingConfig()
	existing.ClerkPublishableKey, existing.ClerkSecretKey = devPK, testSK
	d := startInstalled(t, testDeps(t), existing)
	d.forbid = []string{testSK, "achilles-installer auth"}
	d.reconfigureToLogin()
	d.focus("Clerk publishable key")
	d.enter()
	d.focus("Clerk secret key")
	f := d.waitText("reachable from this server", "This is a Clerk development key")
	checkGolden(t, "14-login", f)
	if strings.Contains(f, oidcChoice) {
		t.Fatalf("a choice offered on an existing install:\n%s", f)
	}
	d.esc()
	d.waitText("Certificates")
	d.quit()
}

// The reviewer's state: a Reconfigure whose stored production key belongs to
// another name. The lines naming the acceptable Clerk domains stay visible.
func TestLoginReconfigureClerkMismatchedKeyFrame(t *testing.T) {
	existing := existingConfig()
	existing.ClerkPublishableKey, existing.ClerkSecretKey = "pk_live_Y2xlcmsub3RoZXIuZXhhbXBsZS5vcmck", "sk_live_abcdefghijklmnop"
	d := startInstalled(t, testDeps(t), existing)
	d.forbid = []string{"achilles-installer auth"}
	d.reconfigureToLogin()
	d.focus("Clerk publishable key")
	d.enter()
	d.focus("Clerk secret key")
	d.enter()
	f := d.waitFlat("fix the problem shown below first",
		"needs a Clerk app on one of: clerk.achilles.corp.example.com, clerk.corp.example.com, clerk.example.com.")
	checkGolden(t, "19-login-blocked", f)
	d.quit()
}

// Fresh install keeps the old backend/.env and data, so it is treated like
// a Reconfigure: only the install's mode, and no Clerk egress check for an
// OIDC install.
func TestLoginFreshOverOIDCShowsOnlyOIDC(t *testing.T) {
	d := startInstalled(t, fixedRoot(oidcDeps(t, answer(discoveryJSON(oidcIssuer, nil), nil, nil))), existingOIDC())
	d.waitText("Fresh install")
	d.down()
	d.down()
	d.down()
	d.enter()
	d.waitText("Type " + testHost)
	d.typ(testHost)
	d.enter()
	if f := d.waitText("Preflight", "0 failed"); strings.Contains(f, "Clerk API reachable") {
		t.Fatalf("Clerk check before an OIDC-only Login:\n%s", f)
	}
	d.enter()
	d.passNetwork(testHost, 0)
	d.passCertsCA()
	d.waitText(loginHeader)
	d.focus("Provider name")
	f := d.waitFlat(switchLine("clerk"))
	if strings.Contains(f, oidcChoice) || strings.Contains(f, "Example IdP") {
		t.Fatalf("Fresh: a choice, or old answers:\n%s", f)
	}
	d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
	d.waitText("Where should Elasticsearch run?")
	if c := d.quit().cfg; c.AuthMode != "oidc" || c.OIDCClientSecret != oidcSecret {
		t.Fatalf("applied: %+v", c)
	}
}

// An existing OIDC install has no use for the Clerk egress check.
func TestPreflightLeavesOutClerkForOIDCInstall(t *testing.T) {
	d := startInstalled(t, testDeps(t), existingOIDC())
	d.waitText("Reconfigure")
	d.enter()
	if f := d.waitText("Preflight", "0 failed"); strings.Contains(f, "Clerk API reachable") {
		t.Fatalf("Clerk check on an OIDC install:\n%s", f)
	}
	d.quit()

	d = start(t, testDeps(t), nil)
	d.passWelcome()
	d.waitText("Preflight", "0 failed", "Clerk API reachable")
	d.quit()
}

func TestWelcomeStepListNamesLogin(t *testing.T) {
	d := start(t, testDeps(t), nil)
	f := d.waitText("Press enter to start")
	if !strings.Contains(f, "Login, analytics and organisation settings") || strings.Contains(f, "Clerk") {
		t.Fatalf("step list:\n%s", f)
	}
	d.quit()
}

// In OIDC mode the done screen makes no Clerk call, even with an
// ADMIN_EMAIL left from a Clerk past, and says who the first admin is.
func TestDoneOIDCNoAdminCall(t *testing.T) {
	for _, tc := range []struct {
		name, provider, roleMap, wantAdmin string
	}{
		{"named", "Example IdP", "admin=pa-admins,operator=pa-ops", `The first administrator is whoever holds the admin role value (pa-admins) in the "roles" claim at Example IdP.`},
		{"defaults", "", "", `The first administrator is whoever holds the admin role value (admin) in the "roles" claim at your identity provider.`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			deps := Deps{RepoRoot: "/opt/projectachilles", CADir: DefaultCADir,
				Admin: func(context.Context, config.Config) (clerkadmin.Result, error) {
					calls++
					return clerkadmin.Result{}, nil
				}}
			s := &shared{deps: deps, theme: newTheme(true), width: 100, height: 40,
				cfg: &config.Config{TLSMode: "acme-http", AchillesDomain: testHost, AdminEmail: "ops@example.com",
					AuthMode: "oidc", OIDCProviderName: tc.provider, OIDCRoleMap: tc.roleMap}}
			dn := newDone(s)
			if cmd := dn.Init(); cmd != nil {
				dn.Update(cmd())
			}
			txt := flatText(dn.plain())
			for _, w := range []string{"Register this redirect URI at the provider: " + oidcRedirect, tc.wantAdmin} {
				if !strings.Contains(txt, w) {
					t.Errorf("missing %q:\n%s", w, dn.plain())
				}
			}
			if calls != 0 || strings.Contains(txt, "Clerk") || strings.Contains(txt, "sign-up") {
				t.Errorf("admin calls = %d; text:\n%s", calls, dn.plain())
			}
		})
	}
}

// Every frame of the OIDC path, golden or not, shows no more of the client
// secret than mask does; the goldens pin the new frames. The first walk
// stops on Review (its paths are fixed for the golden); the second installs.
func TestFramesOIDC(t *testing.T) {
	var mu sync.Mutex
	next := []func() ([]byte, error){
		func() ([]byte, error) { return discoveryJSON("https://idp.example.org/realms/other", nil), nil },
		func() ([]byte, error) { return nil, fmt.Errorf("%w: dial tcp: i/o timeout", sysprobe.ErrUnreachable) },
		func() ([]byte, error) { return discoveryJSON(oidcIssuer, nil), nil },
	}
	fetch := func(context.Context, string, string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		f := next[0]
		if len(next) > 1 {
			next = next[1:]
		}
		return f()
	}
	deps := oidcDeps(t, fetch)
	deps.RepoRoot = "/opt/projectachilles" // shown on review; never written in this walk
	deps.ConfigPath = "/opt/projectachilles/deploy.config.env"
	d := start(t, deps, nil)
	d.forbid = secretParts(oidcSecret)

	checkGolden(t, "31-login-choice", d.toLoginChoice())
	d.down()
	d.enter()
	d.focus("Provider name")
	checkGolden(t, "32-login-oidc", d.waitFlat(oidcRedirect))
	d.fillOIDC("Example IdP", oidcIssuer, "achilles", oidcSecret)
	checkGolden(t, "33-login-oidc-blocked", d.waitFlat("does not match the issuer"))
	d.focus("Provider name")
	for range 6 {
		d.enter()
	}
	checkGolden(t, "34-login-oidc-unreachable", d.waitFlat(unreachableText))
	d.down()
	d.enter() // go back and change it
	d.focus("Provider name")
	for range 6 {
		d.enter()
	}
	d.passAnalyticsSelf()
	d.passOrg("Acme Corp", "")
	f := checkedGolden(t, d, "35-review-oidc", "Review", "Yes, install")
	flat := flatText(f)
	for _, want := range []string{"Example IdP", oidcIssuer, "client ID achilles", "client secret ••••" + oidcSecret[len(oidcSecret)-4:],
		"redirect URI to register at the provider: " + oidcRedirect} {
		if !strings.Contains(flat, want) {
			t.Errorf("review missing %q:\n%s", want, f)
		}
	}
	d.quit()

	// Install, then Done.
	post := discoveryJSON(oidcIssuer, map[string]any{"token_endpoint_auth_methods_supported": []string{"client_secret_post"}})
	deps = oidcDeps(t, answer(post, nil, nil))
	mkCA(t, deps, "corp.example.com", false)
	deps.RepoRoot = "/opt/projectachilles" // shown on done; never written: the engine is fake
	adminCalls := 0
	deps.Admin = func(context.Context, config.Config) (clerkadmin.Result, error) {
		adminCalls++
		return clerkadmin.Result{}, nil
	}
	eng := &fakeEngine{runs: []fakeRun{okRun()}}
	deps.Runner = eng.runner
	d = start(t, deps, nil)
	d.forbid = secretParts(oidcSecret)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("Example IdP", oidcIssuer, "achilles", oidcSecret)
	d.waitFlat(postNoteText)
	d.enter() // continue
	d.passAnalyticsSelf()
	d.passOrg("Acme Corp", "")
	d.waitText("Review", "Yes, install", "••••"+oidcSecret[len(oidcSecret)-4:])
	d.enter() // Yes, install
	d.waitText("Install complete")
	written, err := config.Load(deps.ConfigPath)
	if err != nil || written.AuthMode != "oidc" || written.OIDCClientSecret != oidcSecret || written.OIDCTokenAuthMethod != "post" {
		t.Fatalf("written: %v %+v", err, written)
	}
	if p := written.Validate(); len(p) != 0 {
		t.Errorf("written config does not validate: %v", p)
	}
	d.enter()
	d.waitText("ProjectAchilles is installed")
	for range 30 {
		d.down()
	}
	checkGolden(t, "36-done-oidc", d.waitFlat(`The first administrator is whoever holds the admin role value (admin) in the "roles" claim at Example IdP.`))
	d.enter()
	a := d.final()
	if adminCalls != 0 {
		t.Errorf("admin calls = %d in OIDC mode", adminCalls)
	}
	for _, part := range secretParts(oidcSecret) {
		if strings.Contains(a.Outcome().Summary, part) {
			t.Fatalf("summary shows the secret:\n%s", a.Outcome().Summary)
		}
	}
}

// checkedGolden waits for the texts and pins the frame.
func checkedGolden(t *testing.T, d *driver, name string, texts ...string) string {
	t.Helper()
	f := d.waitText(texts...)
	checkGolden(t, name, f)
	return f
}

// ---------------------------------------------------------------------------
// Login: answers of a mode the operator left, and the redirect URI whole
// ---------------------------------------------------------------------------

// fetchSeq answers each FetchJSON call with the next answer; the last one
// repeats.
func fetchSeq(answers ...[]byte) func(context.Context, string, string) ([]byte, error) {
	var mu sync.Mutex
	return func(context.Context, string, string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		b := answers[0]
		if len(answers) > 1 {
			answers = answers[1:]
		}
		return b, nil
	}
}

var (
	postOnlyDoc  = discoveryJSON(oidcIssuer, map[string]any{"token_endpoint_auth_methods_supported": []string{"client_secret_post"}})
	basicOnlyDoc = discoveryJSON(oidcIssuer, map[string]any{"token_endpoint_auth_methods_supported": []string{"client_secret_basic"}})
)

// A "post" from an earlier check goes once a later check no longer says so:
// back to the existing config's value, or blank on a new install.
func TestLoginOIDCLaterCheckUndoesPost(t *testing.T) {
	t.Run("new install", func(t *testing.T) {
		d := start(t, oidcDeps(t, fetchSeq(postOnlyDoc, basicOnlyDoc)), nil)
		d.toLoginChoice()
		d.chooseOIDC()
		d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
		d.waitFlat(postNoteText)
		d.enter() // continue
		d.waitText("Where should Elasticsearch run?")
		d.esc() // back to Login
		d.waitText("Login", "> "+oidcChoice)
		d.enter()
		for range 6 { // every answer kept (the secret is now stored)
			d.enter()
		}
		d.waitText("Where should Elasticsearch run?")
		if c := d.quit().cfg; c.OIDCTokenAuthMethod != "" {
			t.Fatalf("OIDC_TOKEN_AUTH_METHOD = %q after a basic-only provider", c.OIDCTokenAuthMethod)
		}
	})
	t.Run("existing value", func(t *testing.T) {
		d := startInstalled(t, oidcDeps(t, fetchSeq(postOnlyDoc, basicOnlyDoc)), existingOIDC()) // method "basic"
		d.reconfigureToOIDCForm()
		for range 6 {
			d.enter()
		}
		d.waitFlat(postNoteText)
		d.enter()
		d.waitText("Where should Elasticsearch run?")
		if c := d.cfgNow(); c.OIDCTokenAuthMethod != "post" {
			t.Fatalf("post not applied: %q", c.OIDCTokenAuthMethod)
		}
		d.esc()
		d.reopenOIDCForm()
		for range 6 {
			d.enter()
		}
		d.waitText("Where should Elasticsearch run?")
		if c := d.quit().cfg; c.OIDCTokenAuthMethod != "basic" {
			t.Fatalf("OIDC_TOKEN_AUTH_METHOD = %q, want the existing basic", c.OIDCTokenAuthMethod)
		}
	})
}

// cfgNow reads the answers applied so far without ending the wizard.
func (d *driver) cfgNow() config.Config {
	ch := make(chan config.Config, 1)
	d.tm.Send(probeMsg{fn: func(a *App) { ch <- a.cfg }})
	return <-ch
}

// writtenAfterReview confirms Review and returns the file it wrote.
func (d *driver) writtenAfterReview(path string) (config.Config, string) {
	d.t.Helper()
	d.waitText("Review", "Yes, install")
	d.enter()
	d.waitText("Installing")
	raw, err := os.ReadFile(path)
	if err != nil {
		d.t.Fatal(err)
	}
	c, err := config.Load(path)
	if err != nil {
		d.t.Fatal(err)
	}
	return c, string(raw)
}

// A new install that goes into one mode and then chooses the other writes
// nothing of the mode it left.
func TestLoginDetourWritesNothingOfTheLeftMode(t *testing.T) {
	t.Run("OIDC then Clerk", func(t *testing.T) {
		deps := oidcDeps(t, answer(discoveryJSON(oidcIssuer, nil), nil, nil))
		deps.Runner = (&fakeEngine{runs: []fakeRun{{hold: make(chan struct{})}}}).runner
		d := start(t, deps, nil)
		d.toLoginChoice()
		d.chooseOIDC()
		d.fillOIDC("Example IdP", oidcIssuer, "achilles", oidcSecret)
		d.waitText("Where should Elasticsearch run?")
		d.esc()
		d.waitText("Login", oidcChoice)
		d.up() // Clerk
		d.enter()
		d.focus("Clerk publishable key")
		d.typ(devPK)
		d.enter()
		d.focus("Clerk secret key")
		d.typ(testSK)
		d.enter()
		d.passAdmin()
		d.passAnalyticsSelf()
		d.passOrg("Acme Corp", "")
		c, raw := d.writtenAfterReview(deps.ConfigPath)
		if strings.Contains(raw, "OIDC_") || strings.Contains(raw, "AUTH_MODE") || strings.Contains(raw, oidcSecret) {
			t.Errorf("the file holds answers of the mode left:\n%s", raw)
		}
		if c.ClerkSecretKey != testSK {
			t.Errorf("Clerk answers missing: %+v", c)
		}
		d.quitRunning()
	})
	t.Run("Clerk then OIDC", func(t *testing.T) {
		deps := oidcDeps(t, answer(discoveryJSON(oidcIssuer, nil), nil, nil))
		deps.Runner = (&fakeEngine{runs: []fakeRun{{hold: make(chan struct{})}}}).runner
		d := start(t, deps, nil)
		d.toLoginChoice()
		d.enter() // Clerk
		d.focus("Clerk publishable key")
		d.typ(devPK)
		d.enter()
		d.focus("Clerk secret key")
		d.typ(testSK)
		d.enter()
		d.focus("First admin email (optional: invited as admin)")
		d.typ("ops@example.com")
		d.enter()
		d.waitText("Where should Elasticsearch run?")
		d.esc()
		d.waitText("Login", "> Clerk")
		d.chooseOIDC()
		d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
		d.passAnalyticsSelf()
		d.passOrg("Acme Corp", "")
		c, raw := d.writtenAfterReview(deps.ConfigPath)
		if c.ClerkPublishableKey != "" || c.ClerkSecretKey != "" || c.AdminEmail != "" || strings.Contains(raw, testSK) {
			t.Errorf("the file holds answers of the mode left:\n%s", raw)
		}
		if c.AuthMode != "oidc" || c.OIDCClientSecret != oidcSecret {
			t.Errorf("OIDC answers missing: %+v", c)
		}
		d.quitRunning()
	})
}

const longHost = "achilles-security-validation.eu-west-internal.corp.example.com"

var longRedirect = oidccheck.RedirectURI(longHost)

func longHostDeps(t *testing.T, fetch func(context.Context, string, string) ([]byte, error)) Deps {
	deps := oidcDeps(t, fetch)
	deps.Resolver = fakeResolver{ns: map[string]bool{"example.com": true}, hosts: map[string][]string{longHost: {testIP}}}
	return deps
}

// joinedURI finds the line where uri starts at the body's column 0 and
// joins the lines it continues on: a URI split at character boundaries
// with no indent joins back exactly.
func joinedURI(frame, uri string) string {
	lines := strings.Split(frame, "\n")
	body := func(l string) string { return strings.TrimRight(strings.TrimPrefix(l, " "), " ") }
	for i, l := range lines {
		s := body(l)
		if s == "" || !strings.HasPrefix(s, "https://") || !strings.HasPrefix(uri, s) {
			continue
		}
		for j := i + 1; j < len(lines) && len(s) < len(uri); j++ {
			s += body(lines[j])
		}
		return s
	}
	return ""
}

// The redirect URI is never cut, wrapped at a hyphen or indented: on Login,
// Review and Done it starts at column 0 and continues at character
// boundaries; the terminal summary has it whole on a line of its own.
func TestRedirectURIShownWhole(t *testing.T) {
	if len(longRedirect) <= 78 {
		t.Fatalf("the test needs a URI longer than the frame: %d", len(longRedirect))
	}
	deps := longHostDeps(t, answer(discoveryJSON(oidcIssuer, nil), nil, nil))
	mkCA(t, deps, "eu-west-internal.corp.example.com", false) // the zone the CA step proposes
	deps.RepoRoot = "/opt/projectachilles"                    // shown on done; never written: the engine is fake
	deps.Runner = (&fakeEngine{runs: []fakeRun{okRun()}}).runner
	d := start(t, deps, nil)
	d.forbid = secretParts(oidcSecret)
	d.passWelcome()
	d.passPreflight()
	d.waitText("Network", "ens18")
	d.enter()
	d.waitText("Server hostname")
	d.typ(longHost)
	d.waitText("public name servers")
	d.enter()
	d.waitFlat("resolves to " + testIP) // wrapped at this length
	d.enter()
	d.waitText("LAN subnets")
	d.enter()
	d.passCertsCA()
	d.chooseOIDC()
	f := d.waitText("Redirect URI to register at the provider:")
	checkGolden(t, "37-login-oidc-long-host", f)
	if got := joinedURI(f, longRedirect); got != longRedirect {
		t.Errorf("Login: URI lines join to %q:\n%s", got, f)
	}
	d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
	d.passAnalyticsSelf()
	d.passOrg("Acme Corp", "")
	f = d.waitText("Review", "Yes, install")
	if got := joinedURI(f, longRedirect); got != longRedirect {
		t.Errorf("Review: URI lines join to %q:\n%s", got, f)
	}
	d.enter()
	d.waitText("Install complete")
	d.enter()
	d.waitText("ProjectAchilles is installed")
	for range 30 {
		d.down()
	}
	f = d.waitFlat("Register this redirect URI at the provider:")
	checkGolden(t, "38-done-oidc-long-host", f)
	if got := joinedURI(f, longRedirect); got != longRedirect {
		t.Errorf("Done: URI lines join to %q:\n%s", got, f)
	}
	d.enter()
	sum := d.final().Outcome().Summary
	if !strings.Contains("\n"+sum+"\n", "\n"+longRedirect+"\n") {
		t.Errorf("summary does not hold the URI whole on a line of its own:\n%s", sum)
	}
}

// reconfigureToOIDCForm walks a Reconfigure of an OIDC install to its form.
func (d *driver) reconfigureToOIDCForm() {
	d.t.Helper()
	d.reconfigureToLogin()
	d.reopenOIDCForm()
}

// reopenOIDCForm waits for Login on an existing OIDC install: it opens on
// the OIDC form, with no choice.
func (d *driver) reopenOIDCForm() {
	d.t.Helper()
	d.waitText(loginHeader)
	d.focus("Provider name")
}

// squashed drops all whitespace and the form's focus bar: a text broken at
// any character still matches, a text cut with … does not.
func squashed(s string) string {
	return strings.Join(strings.Fields(strings.ReplaceAll(s, "┃", "")), "")
}

// longIssuer is an issuer as long as a problem message quotes whole (200
// characters), ending in tail.
func longIssuer(tail string) string {
	base := "https://idp.example.org/"
	return base + strings.Repeat("a", 200-len(base)-len(tail)) + tail
}

// The OIDC Reconfigure screen's worst case: the switch hint, a redirect URI
// over two lines and the longest problem (a mismatch quoting two 200-character
// issuers). The problem wins: the hint goes while it is shown, and no line of
// the problem is cut.
func TestLoginReconfigureOIDCLongProblemFits(t *testing.T) {
	configured, found := longIssuer("/one"), longIssuer("/two")
	want := oidccheck.Check(configured, discoveryJSON(found, nil)).Problems
	if len(want) != 1 {
		t.Fatalf("problems: %v", want)
	}
	existing := existingOIDC()
	existing.AchillesDomain, existing.OIDCIssuer = longHost, configured
	deps := fixedRoot(longHostDeps(t, answer(discoveryJSON(found, nil), nil, nil)))
	d := startInstalled(t, deps, existing)
	d.waitText("Reconfigure")
	d.enter()
	d.passPreflight()
	d.waitText("Network", "ens18")
	d.enter()
	d.waitText("Server hostname", longHost)
	d.enter()
	d.waitFlat("resolves to " + testIP)
	d.enter()
	d.waitText("LAN subnets")
	d.enter()
	d.passCertsCA()
	d.waitText(loginHeader)
	d.focus("Provider name")
	d.waitFlat(switchLine("clerk"))
	for range 6 { // every answer as stored
		d.enter()
	}
	f := d.waitFor("the whole problem", func(f string) bool { return strings.Contains(squashed(f), squashed(want[0])) })
	checkGolden(t, "41-login-reconfigure-oidc-long-problem", f)
	if got := joinedURI(f, longRedirect); got != longRedirect {
		t.Errorf("URI lines join to %q:\n%s", got, f)
	}
	if strings.Contains(f, "achilles-installer auth") {
		t.Errorf("the hint is shown with a problem:\n%s", f)
	}
	d.quit()
}

// A stored token method belongs to its issuer: it is kept only when the
// submitted issuer is the stored one; with another issuer only the fresh
// check can say post.
func TestLoginOIDCStoredPostFollowsIssuer(t *testing.T) {
	const otherIssuer = "https://login.example.net/tenant/v2.0"
	both := []string{"client_secret_basic", "client_secret_post"}
	for _, tc := range []struct {
		name, issuer string
		methods      []string
		want         string
	}{
		{"same issuer, both methods", oidcIssuer, both, "post"},
		{"other issuer, basic only", otherIssuer, []string{"client_secret_basic"}, ""},
		{"other issuer, post only", otherIssuer, []string{"client_secret_post"}, "post"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			existing := existingOIDC()
			existing.OIDCTokenAuthMethod = "post"
			doc := discoveryJSON(tc.issuer, map[string]any{"token_endpoint_auth_methods_supported": tc.methods})
			d := startInstalled(t, oidcDeps(t, answer(doc, nil, nil)), existing)
			d.reconfigureToOIDCForm()
			d.enter() // provider name as stored
			d.focus("Issuer URL")
			if tc.issuer != oidcIssuer {
				d.clearInput()
				d.typ(tc.issuer)
			}
			d.enter()
			for range 4 { // client ID, secret (kept), role map, CA file
				d.enter()
			}
			if tc.want == "post" && tc.issuer != oidcIssuer {
				d.waitFlat(postNoteText)
				d.enter()
			}
			d.waitText("Where should Elasticsearch run?")
			if c := d.quit().cfg; c.OIDCTokenAuthMethod != tc.want || c.OIDCIssuer != tc.issuer {
				t.Fatalf("issuer %q, OIDC_TOKEN_AUTH_METHOD %q; want %q", c.OIDCIssuer, c.OIDCTokenAuthMethod, tc.want)
			}
		})
	}
}
