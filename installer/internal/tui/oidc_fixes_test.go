package tui

// Flow tests for the OIDC fix wave: the provider check's trust, the CA
// file, the installed sign-in mode and the texts an operator acts on.

import (
	"strings"
	"testing"

	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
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
