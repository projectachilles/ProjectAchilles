package tui

// Flow tests for the OIDC fix wave: the provider check's trust, the CA
// file, the installed sign-in mode and the texts an operator acts on.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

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
