package oidccheck

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode"
)

const entraIssuer = "https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/v2.0"

// Shaped like Microsoft Entra ID's v2.0 discovery document.
const entraDoc = `{
  "token_endpoint": "https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/oauth2/v2.0/token",
  "token_endpoint_auth_methods_supported": ["client_secret_post", "private_key_jwt", "client_secret_basic"],
  "jwks_uri": "https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/discovery/v2.0/keys",
  "response_modes_supported": ["query", "fragment", "form_post"],
  "subject_types_supported": ["pairwise"],
  "id_token_signing_alg_values_supported": ["RS256"],
  "response_types_supported": ["code", "id_token", "code id_token", "id_token token"],
  "scopes_supported": ["openid", "profile", "email", "offline_access"],
  "issuer": "https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/v2.0",
  "request_uri_parameter_supported": false,
  "userinfo_endpoint": "https://graph.microsoft.com/oidc/userinfo",
  "authorization_endpoint": "https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/oauth2/v2.0/authorize",
  "end_session_endpoint": "https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/oauth2/v2.0/logout",
  "claims_supported": ["sub", "iss", "aud", "exp", "iat", "email", "name", "oid", "tid"],
  "tenant_region_scope": "EU"
}`

const keycloakIssuer = "https://kc.example/realms/main"

// Shaped like a Keycloak realm's discovery document.
const keycloakDoc = `{
  "issuer": "https://kc.example/realms/main",
  "authorization_endpoint": "https://kc.example/realms/main/protocol/openid-connect/auth",
  "token_endpoint": "https://kc.example/realms/main/protocol/openid-connect/token",
  "introspection_endpoint": "https://kc.example/realms/main/protocol/openid-connect/token/introspect",
  "userinfo_endpoint": "https://kc.example/realms/main/protocol/openid-connect/userinfo",
  "end_session_endpoint": "https://kc.example/realms/main/protocol/openid-connect/logout",
  "jwks_uri": "https://kc.example/realms/main/protocol/openid-connect/certs",
  "grant_types_supported": ["authorization_code", "implicit", "refresh_token", "password", "client_credentials"],
  "response_types_supported": ["code", "none", "id_token", "token", "id_token token", "code id_token", "code token", "code id_token token"],
  "subject_types_supported": ["public", "pairwise"],
  "id_token_signing_alg_values_supported": ["PS384", "ES384", "RS384", "HS256", "RS256"],
  "token_endpoint_auth_methods_supported": ["private_key_jwt", "client_secret_basic", "client_secret_post", "tls_client_auth", "client_secret_jwt"],
  "scopes_supported": ["openid", "microprofile-jwt", "roles", "web-origins", "email", "acr", "phone", "offline_access", "address", "profile"],
  "code_challenge_methods_supported": ["plain", "S256"],
  "backchannel_logout_supported": true
}`

// doc builds a document from a minimal good one with members replaced
// (a nil value removes the member).
func doc(t *testing.T, issuer string, changes map[string]any) []byte {
	t.Helper()
	m := map[string]any{
		"issuer":                 issuer,
		"authorization_endpoint": issuer + "/authorize",
		"token_endpoint":         issuer + "/token",
		"jwks_uri":               issuer + "/keys",
	}
	for k, v := range changes {
		if v == nil {
			delete(m, k)
		} else {
			m[k] = v
		}
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func joined(r Result) string {
	return strings.Join(r.Problems, "\n") + "\n" + strings.Join(r.Warnings, "\n")
}

func TestCheckEntra(t *testing.T) {
	r := Check(entraIssuer, []byte(entraDoc))
	if len(r.Problems) != 0 || len(r.Warnings) != 0 {
		t.Fatalf("problems %q, warnings %q", r.Problems, r.Warnings)
	}
	if r.TokenAuthMethod != "" {
		t.Errorf("TokenAuthMethod = %q, want empty (basic is listed)", r.TokenAuthMethod)
	}
}

func TestCheckKeycloak(t *testing.T) {
	r := Check(keycloakIssuer, []byte(keycloakDoc))
	if len(r.Problems) != 0 || len(r.Warnings) != 0 || r.TokenAuthMethod != "" {
		t.Fatalf("got %+v", r)
	}
}

func TestCheckIssuerMismatch(t *testing.T) {
	r := Check("https://kc.example/realms/other", []byte(keycloakDoc))
	if len(r.Problems) != 1 {
		t.Fatalf("problems %q", r.Problems)
	}
	p := r.Problems[0]
	if !strings.Contains(p, "https://kc.example/realms/other") || !strings.Contains(p, keycloakIssuer) {
		t.Errorf("the problem does not show both issuers: %s", p)
	}
	if strings.Contains(p, "trailing slash") {
		t.Errorf("not a trailing-slash case: %s", p)
	}
}

func TestCheckIssuerTrailingSlash(t *testing.T) {
	for _, tc := range []struct{ configured, found string }{
		{keycloakIssuer + "/", keycloakIssuer},
		{keycloakIssuer, keycloakIssuer + "/"},
	} {
		r := Check(tc.configured, doc(t, tc.found, nil))
		if len(r.Problems) != 1 {
			t.Fatalf("%q vs %q: problems %q", tc.configured, tc.found, r.Problems)
		}
		if !strings.Contains(r.Problems[0], "trailing slash") {
			t.Errorf("the problem does not mention the trailing slash: %s", r.Problems[0])
		}
	}
	// A slash the document has too is no problem.
	if r := Check("https://idp.example/", doc(t, "https://idp.example/", nil)); len(r.Problems) != 0 {
		t.Errorf("problems %q", r.Problems)
	}
}

func TestCheckIssuerAbsentOrWrongType(t *testing.T) {
	for name, v := range map[string]any{"absent": nil, "number": 42, "object": map[string]any{}} {
		r := Check(keycloakIssuer, doc(t, keycloakIssuer, map[string]any{"issuer": v}))
		if len(r.Problems) != 1 || !strings.Contains(r.Problems[0], "issuer") {
			t.Errorf("%s: problems %q", name, r.Problems)
		}
	}
}

func TestCheckMissingEndpoints(t *testing.T) {
	for _, m := range []string{"authorization_endpoint", "token_endpoint", "jwks_uri"} {
		for name, v := range map[string]any{"absent": nil, "empty": "", "number": 7, "list": []string{"x"}} {
			r := Check(keycloakIssuer, doc(t, keycloakIssuer, map[string]any{m: v}))
			if len(r.Problems) != 1 || !strings.Contains(r.Problems[0], m) {
				t.Errorf("%s %s: problems %q", m, name, r.Problems)
			}
		}
	}
	r := Check(keycloakIssuer, []byte(`{"issuer":"`+keycloakIssuer+`"}`))
	if len(r.Problems) != 3 {
		t.Errorf("all three endpoints missing: problems %q", r.Problems)
	}
}

func TestCheckWarnings(t *testing.T) {
	r := Check(keycloakIssuer, doc(t, keycloakIssuer, map[string]any{
		"scopes_supported":         []string{"openid", "email"},
		"response_types_supported": []string{"id_token", "code id_token"},
	}))
	if len(r.Problems) != 0 || len(r.Warnings) != 2 {
		t.Fatalf("problems %q, warnings %q", r.Problems, r.Warnings)
	}
	if !strings.Contains(r.Warnings[0], "offline_access") || !strings.Contains(r.Warnings[0], "OIDC_SESSION_MAX_HOURS") {
		t.Errorf("scopes warning: %s", r.Warnings[0])
	}
	if !strings.Contains(r.Warnings[1], "code") || !strings.Contains(r.Warnings[1], "response_types_supported") {
		t.Errorf("response types warning: %s", r.Warnings[1])
	}

	// Absent, or present with the wrong type: no warning.
	for _, v := range []any{nil, "openid offline_access", 3} {
		r := Check(keycloakIssuer, doc(t, keycloakIssuer, map[string]any{"scopes_supported": v, "response_types_supported": v}))
		if len(r.Warnings) != 0 || len(r.Problems) != 0 {
			t.Errorf("%v: got %+v", v, r)
		}
	}
}

func TestCheckTokenAuthMethod(t *testing.T) {
	for _, tc := range []struct {
		name    string
		methods any
		want    string
		problem bool
	}{
		{"absent", nil, "", false},
		{"post only", []string{"client_secret_post"}, "post", false},
		{"post and jwt", []string{"private_key_jwt", "client_secret_post"}, "post", false},
		{"basic only", []string{"client_secret_basic"}, "", false},
		{"both", []string{"client_secret_post", "client_secret_basic"}, "", false},
		{"private_key_jwt only", []string{"private_key_jwt"}, "", true},
		{"empty list", []string{}, "", true},
		{"wrong type", "client_secret_post", "", false},
	} {
		r := Check(keycloakIssuer, doc(t, keycloakIssuer, map[string]any{"token_endpoint_auth_methods_supported": tc.methods}))
		if r.TokenAuthMethod != tc.want {
			t.Errorf("%s: TokenAuthMethod = %q, want %q", tc.name, r.TokenAuthMethod, tc.want)
		}
		if got := len(r.Problems) == 1 && strings.Contains(r.Problems[0], "neither client-secret method the console supports"); got != tc.problem {
			t.Errorf("%s: problems %q", tc.name, r.Problems)
		}
		if !tc.problem && len(r.Problems) != 0 {
			t.Errorf("%s: problems %q", tc.name, r.Problems)
		}
	}
}

func TestCheckGarbage(t *testing.T) {
	for _, b := range []string{"", "not json", "<html>sign in</html>", `{"issuer":`, "{} {}"} {
		r := Check(keycloakIssuer, []byte(b))
		if len(r.Problems) != 1 || !strings.Contains(r.Problems[0], "JSON") {
			t.Errorf("%q: problems %q", b, r.Problems)
			continue
		}
		if strings.Contains(r.Problems[0], "sign in") {
			t.Errorf("%q: the problem shows the document: %s", b, r.Problems[0])
		}
	}
}

// Check never panics, whatever the document.
func TestCheckOddDocuments(t *testing.T) {
	odd := []string{
		`null`, `[]`, `"x"`, `{}`, `0`, `true`, `[{"issuer":"x"}]`,
		strings.Repeat("[", 200000) + strings.Repeat("]", 200000),
		`{"issuer":` + strings.Repeat(`{"a":`, 50000) + `1` + strings.Repeat(`}`, 50000) + `}`,
		`{"issuer":"` + strings.Repeat("a", 1<<20) + `"}`,
		`{"issuer":null,"authorization_endpoint":null,"scopes_supported":null,"token_endpoint_auth_methods_supported":null}`,
		`{"scopes_supported":[1,null,{},["offline_access"]],"response_types_supported":[false]}`,
		`{"token_endpoint_auth_methods_supported":[null,3,"client_secret_post"]}`,
		"\xff\xfe{}",
	}
	for i, b := range odd {
		r := Check(keycloakIssuer, []byte(b))
		if len(r.Problems) == 0 {
			t.Errorf("odd document %d: no problem", i)
		}
		for _, s := range append(append([]string{}, r.Problems...), r.Warnings...) {
			if len(s) > 2000 {
				t.Errorf("odd document %d: a %d-byte message", i, len(s))
			}
		}
	}
}

func FuzzCheck(f *testing.F) {
	for _, s := range []string{entraDoc, keycloakDoc, `null`, `[]`, `{}`, `{"issuer":1}`} {
		f.Add(keycloakIssuer, []byte(s))
	}
	f.Fuzz(func(t *testing.T, issuer string, body []byte) {
		r := Check(issuer, body)
		for _, s := range append(append([]string{}, r.Problems...), r.Warnings...) {
			assertPrintable(t, s)
		}
	})
}

func assertPrintable(t *testing.T, s string) {
	t.Helper()
	for _, c := range s {
		if !unicode.IsPrint(c) {
			t.Fatalf("message holds %U: %q", c, s)
		}
	}
}

func TestCheckDocumentTextIsSanitised(t *testing.T) {
	hostile := "https://evil.example/\x1b[2J\x1b]0;owned\x07\r\n‮\u0000" + strings.Repeat("x", 5000)
	r := Check(keycloakIssuer, doc(t, hostile, nil))
	if len(r.Problems) != 1 {
		t.Fatalf("problems %q", r.Problems)
	}
	p := r.Problems[0]
	assertPrintable(t, p)
	if strings.ContainsAny(p, "\x1b\x07\r\n‮\x00") {
		t.Errorf("a control character came through: %q", p)
	}
	if len(p) > 1000 {
		t.Errorf("the document's issuer was not capped: %d bytes", len(p))
	}
	if !strings.Contains(p, "https://evil.example/") {
		t.Errorf("the found issuer is not shown: %q", p)
	}
	// The configured issuer, which comes from the operator, is cleaned too.
	r = Check("https://idp.example/\x1b[31m", doc(t, "https://idp.example/", nil))
	assertPrintable(t, r.Problems[0])
}

func TestDiscoveryURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://kc.example/realms/main":    "https://kc.example/realms/main/.well-known/openid-configuration",
		"https://kc.example/realms/main/":   "https://kc.example/realms/main/.well-known/openid-configuration",
		entraIssuer:                         entraIssuer + "/.well-known/openid-configuration",
		"https://idp.example":               "https://idp.example/.well-known/openid-configuration",
		"https://idp.example/":              "https://idp.example/.well-known/openid-configuration",
		"http://localhost:8080/realms/dev":  "http://localhost:8080/realms/dev/.well-known/openid-configuration",
		"https://accounts.example/tenant//": "https://accounts.example/tenant//.well-known/openid-configuration",
	} {
		if got := DiscoveryURL(in); got != want {
			t.Errorf("DiscoveryURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRedirectURI(t *testing.T) {
	if got := RedirectURI("achilles.corp.example.com"); got != "https://achilles.corp.example.com/api/auth/oidc/callback" {
		t.Errorf("RedirectURI = %q", got)
	}
}
