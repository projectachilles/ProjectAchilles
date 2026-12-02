package tui

// Flow tests for the OIDC fix wave: the provider check's trust, the CA
// file, the installed sign-in mode and the texts an operator acts on.

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
)

const (
	modeMismatchOIDC  = "This install signs in with your identity provider (OIDC), but deploy.config.env says Clerk: this screen follows the install."
	modeMismatchClerk = "This install signs in with Clerk, but deploy.config.env says your identity provider (OIDC): this screen follows the install."
	oldScriptText     = "This checkout's deploy script does not support identity-provider sign-in yet: upgrade first (achilles-installer upgrade)."
)

const hostOnlyText = "This server trusts the provider through a certificate authority installed on this server, which the console does not use. Give that CA's certificate as the private CA file."

// A problem about the CA file reopens the form on the Private CA file
// field, in view at 80x24, and nothing is applied.
func TestLoginOIDCCAProblemFocusesCAField(t *testing.T) {
	deps := oidcDeps(t, answer(nil, sysprobe.ErrHostOnlyTrust, nil))
	deps.RepoRoot = "/opt/projectachilles" // shown nowhere on this screen
	d := start(t, deps, nil)
	d.forbid = secretParts(oidcSecret)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("Example IdP", oidcIssuer, "achilles", oidcSecret)
	d.waitFlat(hostOnlyText)
	d.focus("Private CA file")
	f := d.waitText("┃ Private CA file")
	checkGolden(t, "42-login-oidc-ca-focus", f)
	if strings.Contains(flatText(f), "below") {
		t.Errorf("the message points below:\n%s", f)
	}
	d.typ("/etc/ssl/corp-ca.pem")
	d.waitText("/etc/ssl/corp-ca.pem")
	if c := d.quit().cfg; c.AuthMode != "" || c.OIDCIssuer != "" || c.OIDCCACertFile != "" {
		t.Fatalf("applied: %+v", c)
	}
}

// The CA field says when it is needed.
func TestLoginOIDCCAFieldDescription(t *testing.T) {
	d := start(t, oidcDeps(t, answer(nil, sysprobe.ErrUnreachable, nil)), nil)
	d.toLoginChoice()
	d.chooseOIDC()
	for _, title := range []string{"Provider name", "Issuer URL", "Client ID", "Client secret", "Role map"} {
		d.focus(title)
		switch title {
		case "Issuer URL":
			d.typ(oidcIssuer)
		case "Client ID":
			d.typ("achilles")
		case "Client secret":
			d.typ(oidcSecret)
		}
		d.enter()
	}
	d.focus("Private CA file")
	d.waitFlat("a PEM file on this server, needed for any provider whose certificate authority is not a public one, even when this server already trusts it")
	d.quit()
}

// ---------------------------------------------------------------------------
// E: the installed sign-in mode is read from the install
// ---------------------------------------------------------------------------

// A deploy.config.env left by a first install that stopped before the
// engine ran is not an install: the choice is offered, defaulting to the
// config's mode.
func TestLoginChoiceOfferedWhenConfigButNoInstall(t *testing.T) {
	for _, tc := range []struct {
		name     string
		existing *config.Config
		selected string
	}{
		{"Clerk config", existingConfig(), "> Clerk"},
		{"OIDC config", existingOIDC(), "> " + oidcChoice},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := start(t, testDeps(t), tc.existing) // no backend/.env
			f := d.reconfigureToLogin()
			f = d.waitText(oidcChoice, tc.selected)
			if strings.Contains(f, "achilles-installer auth") {
				t.Errorf("a switch hint on a choice:\n%s", f)
			}
			d.quit()
		})
	}
}

// A config whose AUTH_MODE is neither clerk nor oidc stops the wizard on
// Welcome, the value shown escaped and capped; nothing is rewritten.
func TestWelcomeStopsOnUnknownAuthMode(t *testing.T) {
	for _, tc := range []struct{ value, shown string }{
		{"OIDC", "AUTH_MODE='OIDC'"},
		{"saml", "AUTH_MODE='saml'"},
		{"oidc ", "AUTH_MODE='oidc '"},
		{"oi\x1b[2Jdc", `AUTH_MODE='oi\x1b[2Jdc'`},
		{strings.Repeat("x", 100), "AUTH_MODE='" + strings.Repeat("x", 40) + "...'"},
	} {
		t.Run(tc.value, func(t *testing.T) {
			deps := testDeps(t)
			existing := existingConfig()
			existing.AuthMode = tc.value
			d := startInstalled(t, deps, existing)
			f := d.waitFlat(tc.shown + `, which is not "clerk" or "oidc". Fix that line and start again.`)
			if strings.Contains(f, "Reconfigure") {
				t.Fatalf("actions offered:\n%s", f)
			}
			d.enter()
			d.waitText(tc.shown)
			if a := d.quit(); a.Outcome().Action != ActionAbort {
				t.Fatalf("outcome %v", a.Outcome().Action)
			}
			if _, err := os.Stat(deps.ConfigPath); err == nil {
				t.Error("the config was written")
			}
		})
	}
}

// The config says Clerk (or nothing), the install says OIDC: the form is the
// install's, one line says so, and the answers applied say OIDC.
func TestLoginFollowsInstalledOIDCOverClerkConfig(t *testing.T) {
	deps := oidcDeps(t, answer(discoveryJSON(oidcIssuer, nil), nil, nil))
	installAs(t, deps, "oidc")
	existing := existingConfig() // AUTH_MODE unset
	d := start(t, deps, existing)
	d.forbid = secretParts(oidcSecret)
	d.reconfigureToLogin()
	d.focus("Provider name")
	d.waitFlat(modeMismatchOIDC)
	d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
	d.waitText("Where should Elasticsearch run?")
	if c := d.quit().cfg; c.AuthMode != "oidc" || c.OIDCClientSecret != oidcSecret {
		t.Fatalf("applied: %+v", c)
	}
}

// The reverse: the config says OIDC, the install is Clerk.
func TestLoginFollowsInstalledClerkOverOIDCConfig(t *testing.T) {
	deps := testDeps(t)
	installAs(t, deps, "clerk")
	d := start(t, deps, existingOIDC())
	d.reconfigureToLogin()
	d.focus("Clerk publishable key")
	d.waitFlat(modeMismatchClerk)
	d.enter() // the stored key
	d.focus("Clerk secret key")
	d.enter()
	d.passAdmin()
	d.waitText("Where should Elasticsearch run?")
	if c := d.quit().cfg; c.AuthMode != "clerk" || c.ClerkSecretKey != testSK {
		t.Fatalf("applied: %+v", c)
	}
}

// The preflight's Clerk check follows the install, not the config.
func TestPreflightClerkCheckFollowsInstall(t *testing.T) {
	deps := testDeps(t)
	installAs(t, deps, "oidc")
	d := start(t, deps, existingConfig()) // config says Clerk
	d.waitText("Reconfigure")
	d.enter()
	if f := d.waitText("Preflight", "0 failed"); strings.Contains(f, "Clerk API reachable") {
		t.Fatalf("Clerk check on an OIDC install:\n%s", f)
	}
	d.quit()

	d = start(t, testDeps(t), existingOIDC()) // an OIDC config, no install
	d.waitText("Reconfigure")
	d.enter()
	d.waitText("Preflight", "0 failed", "Clerk API reachable")
	d.quit()
}

// A checkout whose deploy script predates OIDC support: no choice, the Clerk
// form, and why.
func TestLoginOldScriptOffersNoOIDC(t *testing.T) {
	deps := testDeps(t)
	writeTestFile(t, filepath.Join(deps.CheckoutDir, "scripts", "deploy-server.sh"), "#!/usr/bin/env bash\n# before OIDC\n")
	d := start(t, deps, nil)
	d.toCerts(testHost)
	d.passCertsCA()
	d.focus("Clerk publishable key")
	f := d.waitFlat(oldScriptText)
	if strings.Contains(f, oidcChoice) {
		t.Fatalf("OIDC offered:\n%s", f)
	}
	d.esc() // no choice to go back to
	d.waitText("Certificates")
	d.quit()
}

// ---------------------------------------------------------------------------
// B: a reinstall keeps the OIDC settings the wizard does not show
// ---------------------------------------------------------------------------

// existingOIDCFull is an OIDC install's config with every setting the form
// does not ask for.
func existingOIDCFull() *config.Config {
	c := existingOIDC()
	c.OIDCOrgID, c.OIDCRoleClaim, c.OIDCScopes = "org-7", "groups", "openid profile email offline_access groups"
	c.OIDCLogout, c.OIDCSessionIdleMinutes, c.OIDCSessionMaxHours, c.OIDCRevalidateMinutes = "provider", "60", "8", "30"
	c.OIDCTokenAuthMethod = "post"
	return c
}

// carriedLines are the Review lines of existingOIDCFull's carried settings.
var carriedLines = []string{
	"token auth method post (secret in the request body)",
	"role map admin=pa-admins,operator=pa-ops",
	"organization id org-7",
	"role claim groups",
	"scopes openid profile email offline_access groups",
	"logout provider",
	"session idle minutes 60",
	"session max hours 8",
	"revalidate minutes 30",
}

// Fresh install over an OIDC install blanks the answers, but the settings no
// screen asks for are carried from the existing config: without
// OIDC_ORG_ID the backend would refuse to start, without OIDC_ROLE_CLAIM
// nobody would map to a role. Review shows them.
func TestFreshOverOIDCKeepsSettingsTheFormDoesNotShow(t *testing.T) {
	both := discoveryJSON(oidcIssuer, map[string]any{"token_endpoint_auth_methods_supported": []string{"client_secret_basic", "client_secret_post"}})
	deps := oidcDeps(t, answer(both, nil, nil))
	deps.RepoRoot = "/opt/projectachilles" // shown on Review; nothing is written in this walk
	deps.ConfigPath = "/opt/projectachilles/deploy.config.env"
	d := startInstalled(t, deps, existingOIDCFull())
	d.forbid = secretParts(oidcSecret)
	d.waitText("Fresh install")
	d.down()
	d.down()
	d.down()
	d.enter()
	d.waitText("Type " + testHost)
	d.typ(testHost)
	d.enter()
	d.passPreflight()
	d.passNetwork(testHost, 0)
	d.passCertsCA()
	d.focus("Provider name")
	d.waitText(loginHeader)
	d.typ("Example IdP")
	d.enter()
	d.focus("Issuer URL")
	d.typ(oidcIssuer)
	d.enter()
	d.focus("Client ID")
	d.typ("achilles")
	d.enter()
	d.focus("Client secret")
	d.typ(oidcSecret)
	d.enter()
	d.focus("Role map")
	d.clearInput()
	d.typ("admin=pa-admins,operator=pa-ops")
	d.enter()
	d.focus("Private CA file")
	d.enter()
	d.passAnalyticsSelf()
	d.passOrg("Acme Corp", "")
	d.waitText("Review", "Yes, install")
	for range 9 { // the role map at the top: every carried line in view
		d.down()
	}
	f := d.waitText("role map admin=pa-admins,operator=pa-ops", "revalidate minutes 30")
	checkGolden(t, "43-review-oidc-carried", f)
	c := d.quit().cfg

	// The file config.Write produces holds each one.
	p := filepath.Join(t.TempDir(), "deploy.config.env")
	if err := c.Write(p); err != nil {
		t.Fatal(err)
	}
	w, err := config.Load(p)
	if err != nil {
		t.Fatal(err)
	}
	want := existingOIDCFull()
	for _, kv := range [][3]string{
		{"OIDC_ORG_ID", w.OIDCOrgID, want.OIDCOrgID},
		{"OIDC_ROLE_CLAIM", w.OIDCRoleClaim, want.OIDCRoleClaim},
		{"OIDC_SCOPES", w.OIDCScopes, want.OIDCScopes},
		{"OIDC_LOGOUT", w.OIDCLogout, want.OIDCLogout},
		{"OIDC_SESSION_IDLE_MINUTES", w.OIDCSessionIdleMinutes, want.OIDCSessionIdleMinutes},
		{"OIDC_SESSION_MAX_HOURS", w.OIDCSessionMaxHours, want.OIDCSessionMaxHours},
		{"OIDC_REVALIDATE_MINUTES", w.OIDCRevalidateMinutes, want.OIDCRevalidateMinutes},
		{"OIDC_TOKEN_AUTH_METHOD", w.OIDCTokenAuthMethod, want.OIDCTokenAuthMethod},
		{"AUTH_MODE", w.AuthMode, "oidc"},
		{"OIDC_CLIENT_SECRET", w.OIDCClientSecret, oidcSecret},
	} {
		if kv[1] != kv[2] {
			t.Errorf("%s = %q, want %q", kv[0], kv[1], kv[2])
		}
	}
	if ps := w.Validate(); len(ps) != 0 {
		t.Errorf("the written config does not validate: %v", ps)
	}
}

// reviewOf builds Review for cfg at 80x24 and returns its whole text: every
// row, then the part below them.
func reviewOf(t *testing.T, cfg *config.Config) (rows, fixed string) {
	t.Helper()
	s := &shared{deps: Deps{RepoRoot: "/opt/projectachilles", ConfigPath: "/opt/projectachilles/deploy.config.env"},
		cfg: cfg, theme: newTheme(true), keymap: keymap(), width: 78, height: 20}
	r := newReview(s)
	r.Init()
	return flatText(ansiStrip(strings.Join(r.rows(), "\n"))), flatText(ansiStrip(r.fixed()))
}

// Review lists every carried setting that is set, and the role map whole.
func TestReviewShowsOIDCSettingsTheFormDoesNotShow(t *testing.T) {
	rows, _ := reviewOf(t, existingOIDCFull())
	for _, l := range carriedLines {
		if !strings.Contains(rows, l) {
			t.Errorf("Review lacks %q:\n%s", l, rows)
		}
	}
	// Not set: not shown.
	c := existingOIDC()
	c.OIDCTokenAuthMethod = ""
	rows, _ = reviewOf(t, c)
	for _, l := range []string{"organization id", "role claim", "scopes", "logout", "session idle", "session max", "revalidate", "token auth method"} {
		if strings.Contains(rows, l) {
			t.Errorf("Review shows an unset %q:\n%s", l, rows)
		}
	}
	// A long role map is broken, never cut.
	c = existingOIDC()
	c.OIDCRoleMap = "admin=" + strings.Repeat("security-team-", 10) + "admins,operator=ops"
	s := &shared{deps: Deps{RepoRoot: "/r", ConfigPath: "/r/deploy.config.env"}, cfg: c, theme: newTheme(true), keymap: keymap(), width: 78, height: 20}
	r := newReview(s)
	r.Init()
	rowsText := make([]string, len(r.rows()))
	for i, l := range r.rows() {
		rowsText[i] = ansiStrip(l)
		if n := len([]rune(rowsText[i])); n > 78 {
			t.Errorf("row wider than the frame (%d): %q", n, rowsText[i])
		}
	}
	joined := ""
	for i, l := range rowsText {
		v, ok := strings.CutPrefix(strings.TrimSpace(l), "role map ")
		if !ok {
			continue
		}
		joined = v
		// Continuation lines: the value column only, no label, no space.
		for _, n := range rowsText[i+1:] {
			if strings.TrimSpace(n[:min(14, len(n))]) != "" || strings.Contains(strings.TrimSpace(n), " ") {
				break
			}
			joined += strings.TrimSpace(n)
		}
	}
	if joined != c.OIDCRoleMap {
		t.Errorf("role map lines join to %q, want %q:\n%s", joined, c.OIDCRoleMap, strings.Join(rowsText, "\n"))
	}
}

// A problem in a key no screen asks for says how to fix it, in place of
// "go back and fix them".
func TestReviewOffScreenProblemSaysHowToFix(t *testing.T) {
	const how = "This setting is not on any screen: edit deploy.config.env, or after installing use achilles-installer auth set."
	c := existingOIDCFull()
	c.OIDCLogout = "everywhere"
	_, fixed := reviewOf(t, c)
	if !strings.Contains(fixed, how) || !strings.Contains(fixed, "OIDC_LOGOUT") {
		t.Errorf("Review:\n%s", fixed)
	}
	if strings.Contains(fixed, "go back (esc) and fix them") {
		t.Errorf("an off-screen key is sent back:\n%s", fixed)
	}
	// A key on a screen keeps the old text; both together show both.
	c.OIDCClientID = ""
	_, fixed = reviewOf(t, c)
	if !strings.Contains(fixed, "go back (esc) and fix them: OIDC_CLIENT_ID") || !strings.Contains(fixed, how+" OIDC_LOGOUT") {
		t.Errorf("Review:\n%s", fixed)
	}
}

func ansiStrip(s string) string { return ansi.Strip(s) }

// The OIDC client secret shows its last 4 characters only when it is at
// least 20 long; the Clerk key keeps mask's rule (12).
func TestOIDCSecretMask(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"", "••••"},
		{"short-secret-1234", "••••"},        // 17
		{"nineteen-chars-1234", "••••"},      // 19
		{"twenty-characters-12", "••••s-12"}, // 20
	} {
		if got := maskOIDCSecret(tc.in); got != tc.want {
			t.Errorf("maskOIDCSecret(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
	if got := mask("sk_test_abcd1234"); got != "••••1234" {
		t.Errorf("mask changed: %q", got)
	}
	c := existingOIDC()
	c.OIDCClientSecret = "nineteen-chars-1234"
	rows, _ := reviewOf(t, c)
	if !strings.Contains(rows, "client secret •••• ") || strings.Contains(rows, "1234") {
		t.Errorf("Review shows the tail of a short secret:\n%s", rows)
	}
}

// ---------------------------------------------------------------------------
// D: one rule for where the CA file is read from
// ---------------------------------------------------------------------------

// fillOIDCWithCA is fillOIDC with a CA file typed in its field.
func (d *driver) fillOIDCWithCA(ca string) {
	d.t.Helper()
	d.focus("Provider name")
	d.enter()
	d.focus("Issuer URL")
	d.typ(oidcIssuer)
	d.enter()
	d.focus("Client ID")
	d.typ("achilles")
	d.enter()
	d.focus("Client secret")
	d.typ(oidcSecret)
	d.enter()
	d.focus("Role map")
	d.enter()
	d.focus("Private CA file")
	d.typ(ca)
	d.enter()
}

const copyNote = "The configured CA file %s is not there; using the installed copy deploy/oidc/ca.pem."

// The path the operator types is the one the check reads: an absolute path
// as typed, a relative one from the repository root (never the working
// directory), and the installed copy when the configured file is gone.
func TestLoginOIDCCAFileReadWhereTheScriptReadsIt(t *testing.T) {
	for _, tc := range []struct {
		name, typed string
		files       []string // relative to the checkout; "ABS" = the typed absolute path
		want        string   // relative to the checkout, or "ABS"
		copyNote    bool
	}{
		{"absolute", "ABS", []string{"ABS"}, "ABS", false},
		{"relative", "certs/idp-ca.pem", []string{"certs/idp-ca.pem"}, "certs/idp-ca.pem", false},
		{"installed copy", "/etc/ssl/moved-away.pem", []string{"deploy/oidc/ca.pem"}, "deploy/oidc/ca.pem", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := &fetchRecord{}
			deps := oidcDeps(t, answer(discoveryJSON(oidcIssuer, nil), nil, rec))
			abs := filepath.Join(t.TempDir(), "idp-ca.pem")
			at := func(p string) string {
				if p == "ABS" {
					return abs
				}
				return filepath.Join(deps.CheckoutDir, p)
			}
			for _, f := range tc.files {
				writeTestFile(t, at(f), "placeholder (the fetch is faked)\n")
			}
			typed := tc.typed
			if typed == "ABS" {
				typed = abs
			}
			t.Chdir(t.TempDir()) // the working directory plays no part
			d := start(t, deps, nil)
			d.forbid = secretParts(oidcSecret)
			d.toLoginChoice()
			d.chooseOIDC()
			d.fillOIDCWithCA(typed)
			if tc.copyNote {
				d.waitFlat(strings.ReplaceAll(copyNote, "%s", typed), "Continue")
				d.enter()
			}
			d.waitText("Where should Elasticsearch run?")
			if c := d.quit().cfg; c.OIDCCACertFile != typed {
				t.Errorf("OIDC_CA_CERT_FILE = %q, want what was typed, %q", c.OIDCCACertFile, typed)
			}
			_, cas := rec.calls()
			if len(cas) != 1 || cas[0] != at(tc.want) {
				t.Errorf("FetchJSON read the CA file %v, want %q", cas, at(tc.want))
			}
		})
	}
}

// Neither the file nor the installed copy: a CA file problem, no fetch.
func TestLoginOIDCCAFileMissingBlocks(t *testing.T) {
	rec := &fetchRecord{}
	d := start(t, oidcDeps(t, answer(discoveryJSON(oidcIssuer, nil), nil, rec)), nil)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDCWithCA("certs/missing.pem")
	d.waitFlat("certs/missing.pem does not exist")
	d.focus("Private CA file")
	if urls, _ := rec.calls(); len(urls) != 0 {
		t.Errorf("fetched: %v", urls)
	}
	d.quit()
}

// ---------------------------------------------------------------------------
// I: texts an operator acts on
// ---------------------------------------------------------------------------

const postClearedText = "This provider does not accept the client secret in the request body; the installer removed OIDC_TOKEN_AUTH_METHOD=post."

// A basic-only provider clears a stored post (same issuer) and says so in
// one line; both methods listed, or none, keep it.
func TestLoginOIDCBasicOnlyClearsStoredPost(t *testing.T) {
	for _, tc := range []struct {
		name    string
		methods any
		want    string
		note    bool
	}{
		{"basic only", []string{"client_secret_basic"}, "", true},
		{"both", []string{"client_secret_basic", "client_secret_post"}, "post", false},
		{"absent", nil, "post", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			existing := existingOIDC()
			existing.OIDCTokenAuthMethod = "post"
			doc := discoveryJSON(oidcIssuer, map[string]any{"token_endpoint_auth_methods_supported": tc.methods})
			d := startInstalled(t, oidcDeps(t, answer(doc, nil, nil)), existing)
			d.reconfigureToOIDCForm()
			for range 6 { // every answer as stored
				d.enter()
			}
			if tc.note {
				d.waitFlat(postClearedText, "Continue")
				d.enter()
			}
			f := d.waitText("Where should Elasticsearch run?")
			if !tc.note && strings.Contains(flatText(f), "removed OIDC_TOKEN_AUTH_METHOD") {
				t.Errorf("note shown:\n%s", f)
			}
			if c := d.quit().cfg; c.OIDCTokenAuthMethod != tc.want {
				t.Fatalf("OIDC_TOKEN_AUTH_METHOD = %q, want %q", c.OIDCTokenAuthMethod, tc.want)
			}
		})
	}
}

// A discovery URL that answers 404 says what to check.
func TestLoginOIDCNoDocumentSaysWhatToCheck(t *testing.T) {
	err := fmt.Errorf("%w: %w", sysprobe.ErrBadAnswer, &sysprobe.StatusError{Status: 404})
	d := start(t, oidcDeps(t, answer(nil, err, nil)), nil)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
	want := "The provider did not answer with a discovery document at " + oidcIssuer +
		"/.well-known/openid-configuration (HTTP 404). Check the issuer URL: it must be the exact issuer, without /.well-known/… at the end."
	// Word wrap may break it after a hyphen: compared without whitespace.
	d.waitFor("the no-document text", func(f string) bool { return strings.Contains(squashed(f), squashed(want)) })
	d.quit()
}

// After Continue anyway, Done and the terminal summary say that nobody can
// sign in until the server reaches the provider.
func TestDoneSaysProviderWasUnreachable(t *testing.T) {
	deps := oidcDeps(t, answer(nil, fmt.Errorf("%w: dial tcp: i/o timeout", sysprobe.ErrUnreachable), nil))
	mkCA(t, deps, "corp.example.com", false)
	deps.Runner = (&fakeEngine{runs: []fakeRun{okRun()}}).runner
	d := start(t, deps, nil)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
	d.waitFlat(unreachableText)
	d.enter() // Continue anyway
	d.passAnalyticsSelf()
	d.passOrg("Acme Corp", "")
	d.waitText("Review", "Yes, install")
	d.enter()
	d.waitText("Install complete")
	d.enter()
	const line = "During the install this server could not reach the provider. Nobody can sign in until it can reach " + oidcIssuer + "."
	d.waitFlat(line)
	d.enter()
	if sum := flatText(d.final().Outcome().Summary); !strings.Contains(sum, line) {
		t.Errorf("summary lacks the line:\n%s", sum)
	}
}

// A reachable provider: no such line.
func TestDoneNoUnreachableLineWhenReached(t *testing.T) {
	s := &shared{deps: Deps{RepoRoot: "/opt/projectachilles", CADir: DefaultCADir}, theme: newTheme(true), width: 100, height: 40,
		cfg: &config.Config{TLSMode: "acme-http", AchillesDomain: testHost, AuthMode: "oidc", OIDCIssuer: oidcIssuer}}
	dn := newDone(s)
	dn.Init()
	if strings.Contains(dn.plain(), "could not reach the provider") {
		t.Errorf("Done:\n%s", dn.plain())
	}
}

// The switch hint is a command that pastes as it is: sudo and the binary's
// path, like Review's unattended equivalent.
func TestLoginSwitchHintIsPasteable(t *testing.T) {
	deps := testDeps(t)
	deps.RepoRoot = "/opt/projectachilles"
	d := startInstalled(t, deps, existingOIDC())
	d.reconfigureToLogin()
	d.focus("Provider name")
	d.waitText("To change how people sign in on this install, run:", "  sudo /opt/projectachilles/achilles-installer auth set --mode clerk")
	d.quit()
}

// Going back to the choice clears the form's problems.
func TestLoginBackToChoiceClearsProblems(t *testing.T) {
	d := start(t, oidcDeps(t, answer(discoveryJSON("https://idp.example.org/realms/other", nil), nil, nil)), nil)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
	d.waitFlat("does not match the issuer")
	d.esc()
	d.waitText("Login", oidcChoice)
	d.enter() // OIDC again
	d.focus("Provider name")
	if f := d.waitText("Provider name"); strings.Contains(flatText(f), "does not match") {
		t.Fatalf("an old problem is shown:\n%s", f)
	}
	d.quit()
}
