package tui

// Flow tests for the second pass: the provider check's store warning, the
// installed-OIDC stop on Welcome, and the smaller texts.

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
)

const unknownStoreText = "This server's certificate store layout is not known to the installer, so it could not check that the console will trust the provider's certificate. If the provider uses a private certificate authority, give its certificate as the private CA file."

// With no shipped set to compare with, the check passes and the confirm
// step says what it could not check.
func TestLoginOIDCUnknownStoreWarns(t *testing.T) {
	deps := oidcDeps(t, nil)
	deps.System = fakeSys{storeUnknown: true, fetch: func(context.Context, string, string) ([]byte, error) {
		return discoveryJSON(oidcIssuer, nil), nil
	}}
	d := start(t, deps, nil)
	d.forbid = secretParts(oidcSecret)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
	f := d.waitFlat(unknownStoreText, "Continue", "Go back and change it")
	if strings.Contains(flatText(f), "Continue anyway") {
		t.Errorf("the warning reads as an unreachable provider:\n%s", f)
	}
	d.enter() // Continue
	d.waitText("Where should Elasticsearch run?")
	if c := d.quit().cfg; c.AuthMode != "oidc" || c.OIDCIssuer != oidcIssuer {
		t.Fatalf("applied: %+v", c)
	}
}

const installedOIDCText = "This install signs in with OIDC, but deploy.config.env does not say so. Add AUTH_MODE=oidc and the OIDC_* settings to it (the installed values are in backend/.env), then start again."

// An OIDC install whose deploy.config.env does not say OIDC (Clerk, or no
// file at all) stops the wizard on Welcome: the settings no screen asks for
// live only in backend/.env and would be lost. Nothing is written.
func TestWelcomeStopsOnOIDCInstallWithoutOIDCConfig(t *testing.T) {
	clerkSaid := existingConfig()
	clerkSaid.AuthMode = "clerk"
	for _, tc := range []struct {
		name     string
		existing *config.Config
	}{
		{"config without AUTH_MODE", existingConfig()},
		{"config says clerk", clerkSaid},
		{"no config", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			deps := testDeps(t)
			installAs(t, deps, "oidc")
			d := start(t, deps, tc.existing)
			f := d.waitFlat(installedOIDCText)
			for _, offer := range []string{"Reconfigure", "Fresh install", "Press enter to start"} {
				if strings.Contains(f, offer) {
					t.Fatalf("%q offered:\n%s", offer, f)
				}
			}
			if !strings.Contains(f, "ctrl+c quit") || strings.Contains(f, "enter") {
				t.Errorf("help line:\n%s", f)
			}
			d.enter()
			d.waitFlat(installedOIDCText)
			if a := d.quit(); a.Outcome().Action != ActionAbort {
				t.Fatalf("outcome %v", a.Outcome().Action)
			}
			if _, err := os.Stat(deps.ConfigPath); err == nil {
				t.Error("the config was written")
			}
		})
	}
}

// An OIDC install with an OIDC config goes on as before.
func TestWelcomeOIDCInstallWithOIDCConfigGoesOn(t *testing.T) {
	d := startInstalled(t, testDeps(t), existingOIDC())
	f := d.waitText("Reconfigure")
	if strings.Contains(flatText(f), "does not say so") {
		t.Fatalf("stopped:\n%s", f)
	}
	d.quit()
}
