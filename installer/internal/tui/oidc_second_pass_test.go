package tui

// Flow tests for the second pass: the provider check's store warning, the
// installed-OIDC stop on Welcome, and the smaller texts.

import (
	"context"
	"strings"
	"testing"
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
