package oidccheck

import (
	"strings"
	"testing"
)

// The backend sends the lower-cased origin, and providers compare the
// redirect URI exactly.
func TestRedirectURILowerCasesTheHost(t *testing.T) {
	if got := RedirectURI("Achilles.Example.com"); got != "https://achilles.example.com/api/auth/oidc/callback" {
		t.Errorf("RedirectURI = %q", got)
	}
}

// Which client-secret methods the document lists: both false when the
// member is absent.
func TestCheckListsSecretMethods(t *testing.T) {
	for _, tc := range []struct {
		name        string
		methods     any // nil = member absent
		basic, post bool
		method      string
	}{
		{"both", []string{"client_secret_basic", "client_secret_post"}, true, true, ""},
		{"basic only", []string{"client_secret_basic", "private_key_jwt"}, true, false, ""},
		{"post only", []string{"client_secret_post"}, false, true, "post"},
		{"absent", nil, false, false, ""},
		{"not a list", "client_secret_post", false, false, ""},
	} {
		r := Check("https://idp.example", doc(t, "https://idp.example", map[string]any{"token_endpoint_auth_methods_supported": tc.methods}))
		if r.ListsBasic != tc.basic || r.ListsPost != tc.post || r.TokenAuthMethod != tc.method {
			t.Errorf("%s: ListsBasic %v ListsPost %v TokenAuthMethod %q; want %v %v %q",
				tc.name, r.ListsBasic, r.ListsPost, r.TokenAuthMethod, tc.basic, tc.post, tc.method)
		}
	}
}

// A non-200 answer on the discovery URL says what to do, the URL escaped.
func TestNoDocument(t *testing.T) {
	got := NoDocument("https://idp.example/realms/main/.well-known/openid-configuration", 404, "")
	want := "The provider did not answer with a discovery document at https://idp.example/realms/main/.well-known/openid-configuration (HTTP 404). Check the issuer URL: it must be the exact issuer, without /.well-known/… at the end."
	if got != want {
		t.Errorf("NoDocument =\n%q\nwant\n%q", got, want)
	}
	if got := NoDocument("https://idp.example/\x1b[2J\u202e/.well-known/openid-configuration", 500, ""); strings.ContainsAny(got, "\x1b\u202e") ||
		!strings.Contains(got, `https://idp.example/\x1b[2J\u202e/.well-known/openid-configuration (HTTP 500)`) {
		t.Errorf("not escaped: %q", got)
	}
}

// A redirect names where it points: the target as the fetch error shows it
// (sysprobe.StatusError.Redirect, already escaped and quoted).
func TestNoDocumentRedirect(t *testing.T) {
	got := NoDocument("https://idp.example/realms/main/.well-known/openid-configuration", 302, `"login.example.net"`)
	want := `The provider did not answer with a discovery document at https://idp.example/realms/main/.well-known/openid-configuration (HTTP 302, a redirect to "login.example.net", which is not followed). Check the issuer URL: it must be the exact issuer, without /.well-known/… at the end.`
	if got != want {
		t.Errorf("NoDocument =\n%q\nwant\n%q", got, want)
	}
}
