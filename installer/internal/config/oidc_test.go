package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func oidcBase() Config {
	c := Config{AchillesDomain: "achilles.example.org", ACMEEmail: "ops@example.org", AuthMode: "oidc",
		OIDCIssuer: "https://idp.example.org/realms/main", OIDCClientID: "achilles", OIDCClientSecret: "s3cret"}
	return c
}

func msgOf(ps []Problem, key string) string {
	for _, p := range ps {
		if p.Key == key {
			return p.Message
		}
	}
	return ""
}

func TestWriteUnchangedWhenNewFieldsEmpty(t *testing.T) {
	c := Config{AchillesDomain: "achilles.example.org", ACMEEmail: "ops@example.org", OrganizationName: "Example's \"Org\"",
		TLSMode: "achilles-ca", CaddyBindIP: "10.0.0.5", CAZone: "lan.example", CAIncludeIP: true, HostsEntry: true,
		ClerkPublishableKey: "pk_test_abc", ClerkSecretKey: "sk_test_a$b#c", AdminEmail: "a@example.org", ESMode: "self", TestsRepoBranch: "main"}
	c.SetExtra("MY_EXTRA", "it's fine")
	p := filepath.Join(t.TempDir(), "c.env")
	if err := c.Write(p); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(p)
	want, err := os.ReadFile("testdata/before_oidc.env")
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatalf("bytes differ from the file written before the change:\n%s", got)
	}
}

func TestWriteOIDCFieldsOnlyWhenSet(t *testing.T) {
	c := oidcBase()
	c.OIDCRoleMap = "admin=a b,operator=ops"
	p := filepath.Join(t.TempDir(), "c.env")
	if err := c.Write(p); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(p)
	s := string(b)
	for _, want := range []string{"AUTH_MODE='oidc'\n", "OIDC_ISSUER='https://idp.example.org/realms/main'\n", "OIDC_ROLE_MAP='admin=a b,operator=ops'\n"} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %q in\n%s", want, s)
		}
	}
	for _, not := range []string{"OIDC_SCOPES", "OIDC_ORG_ID", "OIDC_LOGOUT", "OIDC_CA_CERT_FILE"} {
		if strings.Contains(s, not) {
			t.Errorf("empty field %s was written", not)
		}
	}
	if strings.Index(s, "AUTH_MODE=") < strings.Index(s, "ADMIN_EMAIL=") {
		t.Error("AUTH_MODE must come after the Clerk keys")
	}
}

func TestExistingOIDCLinesLandInFieldsAndRoundTrip(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.env")
	secret := `a$b#c "d" \e`
	roleMap := "admin=Ops Admins,analyst=sec team"
	in := "AUTH_MODE=oidc\nOIDC_ISSUER=https://idp.example.org\nOIDC_CLIENT_ID=x\nOIDC_CLIENT_SECRET='" + secret + "'\nOIDC_ROLE_MAP='" + roleMap + "'\nOIDC_LOGOUT=provider\n"
	if err := os.WriteFile(p, []byte(in), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	if c.AuthMode != "oidc" || !c.IsOIDC() || c.OIDCClientSecret != secret || c.OIDCRoleMap != roleMap || c.OIDCLogout != "provider" {
		t.Fatalf("not in fields: %+v", c)
	}
	if c.Extra("AUTH_MODE") != "" || c.Extra("OIDC_ISSUER") != "" {
		t.Fatal("still in extra")
	}
	q := filepath.Join(t.TempDir(), "d.env")
	if err := c.Write(q); err != nil {
		t.Fatal(err)
	}
	d, err := Load(q)
	if err != nil {
		t.Fatal(err)
	}
	if d.OIDCClientSecret != secret || d.OIDCRoleMap != roleMap || d.OIDCIssuer != "https://idp.example.org" || d.OIDCLogout != "provider" {
		t.Fatalf("round trip lost a value: %+v", d)
	}
}

func TestIsOIDC(t *testing.T) {
	for mode, want := range map[string]bool{"": false, "clerk": false, "oidc": true} {
		if got := (Config{AuthMode: mode}).IsOIDC(); got != want {
			t.Errorf("%q: %v", mode, got)
		}
	}
}

func TestValidateOIDCOK(t *testing.T) {
	if ps := oidcBase().Validate(); len(ps) != 0 {
		t.Fatalf("unexpected: %v", ps)
	}
}

func TestValidateAuthModeValues(t *testing.T) {
	c := oidcBase()
	c.AuthMode = "saml"
	if got := keys(c.Validate()); !strings.Contains(got, "AUTH_MODE") {
		t.Fatalf("got %q", got)
	}
}

func TestValidateClerkKeysOnlyInClerkMode(t *testing.T) {
	c := oidcBase() // no Clerk keys
	for _, p := range c.Validate() {
		if strings.HasPrefix(p.Key, "CLERK_") {
			t.Fatalf("Clerk key required in OIDC mode: %v", p)
		}
	}
	c.AuthMode = "clerk"
	if got := keys(c.Validate()); got != "CLERK_PUBLISHABLE_KEY,CLERK_SECRET_KEY" {
		t.Fatalf("got %q", got)
	}
	// leftover OIDC values in Clerk mode are not validated
	c.ClerkPublishableKey, c.ClerkSecretKey = "pk", "sk"
	c.OIDCIssuer, c.OIDCLogout, c.OIDCClientSecret = "ftp://x", "nope", "it's"
	if ps := c.Validate(); len(ps) != 0 {
		t.Fatalf("leftovers validated: %v", ps)
	}
}

func TestValidateOIDCRequiredKeys(t *testing.T) {
	c := Config{AchillesDomain: "achilles.example.org", ACMEEmail: "ops@example.org", AuthMode: "oidc"}
	if got := keys(c.Validate()); got != "OIDC_ISSUER,OIDC_CLIENT_ID,OIDC_CLIENT_SECRET" {
		t.Fatalf("got %q", got)
	}
}

func TestValidateIssuer(t *testing.T) {
	bad := map[string]string{
		"ftp://idp.example.org":                                "https://",
		"idp.example.org":                                      "https://",
		"https://":                                             "https://",
		"http://idp.example.org":                               "https://",
		"http://localhost.example.com":                         "https://",
		"https://u:p@idp.example.org":                          "user info",
		"https://u@idp.example.org":                            "user info",
		"https://idp.example.org/x?a=b":                        "query",
		"https://idp.example.org/x#f":                          "fragment",
		"https://idp.example.org/x?":                           "query",
		"https://login.microsoftonline.com/common/v2.0":        "tenant id",
		"https://login.microsoftonline.com/Organizations/v2.0": "tenant id",
		"https://login.microsoftonline.com/consumers":          "tenant id",
	}
	for iss, frag := range bad {
		c := oidcBase()
		c.OIDCIssuer = iss
		m := msgOf(c.Validate(), "OIDC_ISSUER")
		if m == "" || !strings.Contains(m, frag) {
			t.Errorf("%q: message %q lacks %q", iss, m, frag)
		}
	}
	for _, iss := range []string{"https://idp.example.org", "http://localhost", "http://localhost:8080/realms/a", "http://127.0.0.1:9000",
		"http://[::1]:9000/x", "https://login.microsoftonline.com/0123-tenant/v2.0"} {
		c := oidcBase()
		c.OIDCIssuer = iss
		if m := msgOf(c.Validate(), "OIDC_ISSUER"); m != "" {
			t.Errorf("%q refused: %s", iss, m)
		}
	}
}

func TestValidateEnums(t *testing.T) {
	c := oidcBase()
	c.OIDCLogout, c.OIDCTokenAuthMethod = "provider", "post"
	if ps := c.Validate(); len(ps) != 0 {
		t.Fatalf("%v", ps)
	}
	c.OIDCLogout, c.OIDCTokenAuthMethod = "both", "jwt"
	if got := keys(c.Validate()); got != "OIDC_LOGOUT,OIDC_TOKEN_AUTH_METHOD" {
		t.Fatalf("got %q", got)
	}
}

func TestValidateUnquotable(t *testing.T) {
	for _, v := range []string{"a'b", "a\nb", "a\rb", `ends\`, `ends\\`} {
		c := oidcBase()
		c.OIDCClientSecret = v
		m := msgOf(c.Validate(), "OIDC_CLIENT_SECRET")
		if m == "" {
			t.Errorf("%q accepted", v)
		}
		if strings.Contains(m, v) && v != "" {
			t.Errorf("message echoes the value: %q", m)
		}
	}
	c := oidcBase()
	c.OIDCClientSecret = `a$b#c "d" \e`
	if m := msgOf(c.Validate(), "OIDC_CLIENT_SECRET"); m != "" {
		t.Errorf("refused: %s", m)
	}
	c = oidcBase()
	c.OIDCProviderName = "Acme's"
	if msgOf(c.Validate(), "OIDC_PROVIDER_NAME") == "" {
		t.Error("provider name with quote accepted")
	}
}

func TestValidateLifetimes(t *testing.T) {
	cases := []struct {
		idle, max, rev string
		bad            string
	}{
		{"", "", "", ""},
		{"1", "1", "1", ""},
		{"43200", "720", "1440", ""},
		{"0", "", "", "OIDC_SESSION_IDLE_MINUTES"},
		{"43201", "720", "", "OIDC_SESSION_IDLE_MINUTES"},
		{"", "721", "", "OIDC_SESSION_MAX_HOURS"},
		{"", "0", "", "OIDC_SESSION_MAX_HOURS"},
		{"", "", "1441", "OIDC_REVALIDATE_MINUTES"},
		{"", "", "1.5", "OIDC_REVALIDATE_MINUTES"},
		{"", "", "-3", "OIDC_REVALIDATE_MINUTES"},
		{"", "", "abc", "OIDC_REVALIDATE_MINUTES"},
		{"121", "2", "", "OIDC_SESSION_IDLE_MINUTES"}, // 121 > 2*60
		{"120", "2", "", ""},
		{"721", "", "", "OIDC_SESSION_IDLE_MINUTES"}, // default max 12 h = 720
	}
	for _, tc := range cases {
		c := oidcBase()
		c.OIDCSessionIdleMinutes, c.OIDCSessionMaxHours, c.OIDCRevalidateMinutes = tc.idle, tc.max, tc.rev
		ps := c.Validate()
		if tc.bad == "" && len(ps) != 0 {
			t.Errorf("%+v refused: %v", tc, ps)
		}
		if tc.bad != "" && msgOf(ps, tc.bad) == "" {
			t.Errorf("%+v: no problem for %s: %v", tc, tc.bad, ps)
		}
	}
}

func TestParseRoleMap(t *testing.T) {
	m, err := ParseRoleMap("admin=Ops Admins, operator=ops,analyst=a=b,explorer=e")
	if err != nil {
		t.Fatal(err)
	}
	if m["Ops Admins"] != "admin" || m["ops"] != "operator" || m["a=b"] != "analyst" || m["e"] != "explorer" || len(m) != 4 {
		t.Fatalf("%v", m)
	}
	if _, err := ParseRoleMap("admin=x,admin=x,admin=y"); err != nil {
		t.Fatalf("a role may have several values: %v", err)
	}
	for _, bad := range []string{"", "  ", "admin", "admin=", "root=x", "admin=x,operator=x", "=x", "admin=x,,operator=y"} {
		if _, err := ParseRoleMap(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	c := oidcBase()
	c.OIDCRoleMap = "root=x"
	if msgOf(c.Validate(), "OIDC_ROLE_MAP") == "" {
		t.Error("Validate skips the role map")
	}
}

// OIDCFieldProblem is Validate's verdict on one setting alone, so the
// wizard checks each field by the same rules without copying them.
func TestOIDCFieldProblem(t *testing.T) {
	for _, tc := range []struct{ key, val, want string }{
		{"OIDC_ISSUER", "", "OIDC issuer URL is required"},
		{"OIDC_ISSUER", "http://idp.example.org", "OIDC_ISSUER must be an https:// URL"},
		{"OIDC_ISSUER", "https://login.microsoftonline.com/common/v2.0", "needs a tenant id"},
		{"OIDC_ISSUER", "https://idp.example.org/it's", "must not contain a single quote"},
		{"OIDC_ISSUER", "https://idp.example.org/realms/main", ""},
		{"OIDC_CLIENT_ID", "", "OIDC client ID is required"},
		{"OIDC_CLIENT_ID", "achilles", ""},
		{"OIDC_CLIENT_SECRET", "", "OIDC client secret is required"},
		{"OIDC_CLIENT_SECRET", `abc\`, "must not contain a single quote"},
		{"OIDC_CLIENT_SECRET", "s3cret", ""},
		{"OIDC_PROVIDER_NAME", "", ""},
		{"OIDC_PROVIDER_NAME", "Bob's IdP", "must not contain a single quote"},
		{"OIDC_ROLE_MAP", "", ""},
		{"OIDC_ROLE_MAP", "boss=admin", `"boss" is not an Achilles role`},
		{"OIDC_ROLE_MAP", "admin=admin,operator=operator", ""},
		{"OIDC_CA_CERT_FILE", "", ""},
		{"OIDC_CA_CERT_FILE", "/etc/ssl/ca.pem", ""},
		{"OIDC_CA_CERT_FILE", "C:\\ca\\", "must not contain a single quote"},
	} {
		got := OIDCFieldProblem(tc.key, tc.val)
		if (tc.want == "") != (got == "") || !strings.Contains(got, tc.want) {
			t.Errorf("%s=%q: got %q, want %q", tc.key, tc.val, got, tc.want)
		}
	}
	// A message never carries the value: it may be the secret.
	if got := OIDCFieldProblem("OIDC_CLIENT_SECRET", "topsecret'x"); strings.Contains(got, "topsecret") {
		t.Errorf("message shows the value: %q", got)
	}
}

func TestDefaultOIDCRoleMapParses(t *testing.T) {
	m, err := ParseRoleMap(DefaultOIDCRoleMap)
	if err != nil || m["admin"] != "admin" || len(m) != 4 {
		t.Fatalf("%v %v", m, err)
	}
}
