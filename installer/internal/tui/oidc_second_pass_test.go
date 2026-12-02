package tui

// Flow tests for the second pass: the provider check's store warning, the
// installed-OIDC stop on Welcome, and the smaller texts.

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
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

// A redirect on the discovery URL: the no-document sentence, naming where
// it points.
func TestLoginOIDCRedirectNamesTarget(t *testing.T) {
	err := fmt.Errorf("%w: %w", sysprobe.ErrBadAnswer, &sysprobe.StatusError{Status: 302, Redirect: `"login.example.net"`})
	d := start(t, oidcDeps(t, answer(nil, err, nil)), nil)
	d.toLoginChoice()
	d.chooseOIDC()
	d.fillOIDC("", oidcIssuer, "achilles", oidcSecret)
	want := "The provider did not answer with a discovery document at " + oidcIssuer +
		`/.well-known/openid-configuration (HTTP 302, a redirect to "login.example.net", which is not followed). ` +
		"Check the issuer URL: it must be the exact issuer, without /.well-known/… at the end."
	d.waitFor("the redirect text", func(f string) bool { return strings.Contains(squashed(f), squashed(want)) })
	d.quit()
}

// The role map breaks after a comma when a pair does not fit, never inside
// a pair (after the label when the first pair does not fit beside it); only
// a pair longer than the line is broken, where the line ends (never cut). The lines join back to
// the text exactly.
func TestBreakAfterCommas(t *testing.T) {
	long := "admin=" + strings.Repeat("g", 40)
	for _, tc := range []struct {
		value string
		width int
		want  []string
	}{
		{"admin=admin,operator=operator,analyst=analyst,explorer=explorer", 64,
			[]string{"role map admin=admin,operator=operator,analyst=analyst,", "explorer=explorer"}},
		{"admin=a,operator=o", 64, []string{"role map admin=a,operator=o"}},
		{"admin=pa-admins,operator=pa-ops", 22, []string{"role map ", "admin=pa-admins,", "operator=pa-ops"}},
		// Longer than a line: it goes on where the line is and breaks at its end.
		{"x=y," + long + ",z=w", 30, []string{("role map x=y," + long)[:30], ("role map x=y," + long + ",")[30:], "z=w"}},
	} {
		got := breakAfterCommas("role map ", tc.value, tc.width)
		if strings.Join(got, "\n") != strings.Join(tc.want, "\n") {
			t.Errorf("breakAfterCommas(%q, %d) =\n%q\nwant\n%q", tc.value, tc.width, got, tc.want)
		}
		if strings.Join(got, "") != "role map "+tc.value {
			t.Errorf("lines do not join back: %q", got)
		}
	}
}

// Review's role map row at 80x24: a pair is never split across lines.
func TestReviewRoleMapBreaksAfterComma(t *testing.T) {
	c := existingOIDC()
	c.OIDCRoleMap = "admin=admin,operator=operator,analyst=analyst,explorer=explorer"
	r := newReview(&shared{deps: testDeps(t), cfg: c, theme: newTheme(true), width: 78, height: 20})
	var lines []string
	for _, row := range r.rows() {
		lines = append(lines, strings.TrimSpace(ansi.Strip(row)))
	}
	all := strings.Join(lines, "\n")
	if !strings.Contains(all, "role map admin=admin,operator=operator,analyst=analyst,\nexplorer=explorer\n") {
		t.Errorf("role map rows:\n%s", all)
	}
}

const earlierRunText = "Settings from an earlier run were found (deploy.config.env); nothing is installed yet."

// A deploy.config.env with no install behind it (no backend/.env) is not an
// existing install: Welcome says what was found.
func TestWelcomeConfigWithoutInstall(t *testing.T) {
	d := start(t, testDeps(t), existingConfig())
	f := d.waitText("Reconfigure")
	if !strings.Contains(flatText(f), earlierRunText) || strings.Contains(f, "Existing install found") {
		t.Fatalf("welcome:\n%s", f)
	}
	d.quit()

	d = startInstalled(t, testDeps(t), existingConfig())
	f = d.waitText("Reconfigure", "Existing install found: "+testHost)
	if strings.Contains(flatText(f), "nothing is installed yet") {
		t.Fatalf("welcome over an install:\n%s", f)
	}
	d.quit()
}
