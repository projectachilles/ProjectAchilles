package config

import (
	"strings"
	"testing"
)

// Four inputs the backend refuses at start (authConfig.ts), refused here
// first.

func TestValidateOrgIDDefault(t *testing.T) {
	for _, v := range []string{"default", " default "} {
		c := oidcBase()
		c.OIDCOrgID = v
		if m := msgOf(c.Validate(), "OIDC_ORG_ID"); m != `OIDC_ORG_ID cannot be "default"` {
			t.Errorf("%q: message %q", v, m)
		}
	}
	for _, v := range []string{"", "org-7", "Default", "defaults"} {
		c := oidcBase()
		c.OIDCOrgID = v
		if m := msgOf(c.Validate(), "OIDC_ORG_ID"); m != "" {
			t.Errorf("%q refused: %s", v, m)
		}
	}
}

func TestValidateScopesNeedOpenID(t *testing.T) {
	for _, v := range []string{"profile email", "openid-connect profile", "openidprofile", "OPENID profile"} {
		c := oidcBase()
		c.OIDCScopes = v
		if m := msgOf(c.Validate(), "OIDC_SCOPES"); m != "OIDC_SCOPES must include openid" {
			t.Errorf("%q: message %q", v, m)
		}
	}
	for _, v := range []string{"", "  ", "openid", "profile openid", "openid\tprofile email offline_access", " openid "} {
		c := oidcBase()
		c.OIDCScopes = v
		if m := msgOf(c.Validate(), "OIDC_SCOPES"); m != "" {
			t.Errorf("%q refused: %s", v, m)
		}
	}
}

func TestValidateIssuerPort(t *testing.T) {
	for _, iss := range []string{"https://idp.example.org:65536/realms/a", "https://idp.example.org:99999", "http://localhost:70000"} {
		c := oidcBase()
		c.OIDCIssuer = iss
		if m := msgOf(c.Validate(), "OIDC_ISSUER"); !strings.Contains(m, "port") {
			t.Errorf("%q: message %q", iss, m)
		}
	}
	for _, iss := range []string{"https://idp.example.org:65535/realms/a", "https://idp.example.org:8443", "http://localhost:1"} {
		c := oidcBase()
		c.OIDCIssuer = iss
		if m := msgOf(c.Validate(), "OIDC_ISSUER"); m != "" {
			t.Errorf("%q refused: %s", iss, m)
		}
	}
}
