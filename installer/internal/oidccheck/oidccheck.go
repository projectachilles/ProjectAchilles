// Package oidccheck judges an identity provider's OpenID Connect discovery
// document before the installer writes an OIDC configuration: a wrong
// issuer gives an install nobody can sign in to. It is pure; fetching the
// document is sysprobe.System.FetchJSON's job.
package oidccheck

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

// Result is what Check found.
type Result struct {
	// Problems make the configuration unusable: nobody could sign in.
	Problems []string
	// Warnings are worth telling the operator but do not stop sign-in.
	Warnings []string
	// TokenAuthMethod is "post" when the provider accepts only
	// client_secret_post of the two client-secret methods (OIDC_TOKEN_AUTH
	// must then say so), otherwise empty (client_secret_basic, the default).
	TokenAuthMethod string
	// ListsBasic and ListsPost report which of the two client-secret methods
	// token_endpoint_auth_methods_supported lists; both are false when the
	// member is absent (or not a list).
	ListsBasic, ListsPost bool
}

// maxShown caps how much of a document string a message shows, in runes.
const maxShown = 200

const checkIssuer = "check that the issuer is the provider's OpenID Connect issuer URL"

// shown makes a string from the document (or the configuration) safe to
// print on a terminal: capped at maxShown runes and quoted, so control
// characters, bidirectional overrides and invalid UTF-8 come out as escapes.
func shown(s string) string {
	n := 0
	for i := range s {
		if n == maxShown {
			return fmt.Sprintf("%q...", s[:i])
		}
		n++
	}
	return fmt.Sprintf("%q", s)
}

// str returns a member that is a string; any other type counts as absent.
func str(doc map[string]any, key string) (string, bool) {
	s, ok := doc[key].(string)
	return s, ok
}

// list returns the string items of a member that is an array; any other
// type counts as absent. Items that are not strings are skipped.
func list(doc map[string]any, key string) ([]string, bool) {
	a, ok := doc[key].([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(a))
	for _, v := range a {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out, true
}

func has(items []string, want string) bool {
	for _, s := range items {
		if s == want {
			return true
		}
	}
	return false
}

// Check judges a discovery document against the configured issuer.
func Check(issuer string, body []byte) Result {
	var r Result
	var v any
	if err := json.Unmarshal(body, &v); err != nil {
		r.Problems = append(r.Problems, "The provider's discovery document could not be read as JSON: "+checkIssuer+".")
		return r
	}
	doc, ok := v.(map[string]any)
	if !ok {
		r.Problems = append(r.Problems, "The provider's discovery document is not a JSON object: "+checkIssuer+".")
		return r
	}

	found, ok := str(doc, "issuer")
	switch {
	case !ok:
		r.Problems = append(r.Problems, "The provider's discovery document has no issuer: "+checkIssuer+".")
	case found != issuer:
		slash := ""
		if strings.TrimSuffix(found, "/") == strings.TrimSuffix(issuer, "/") {
			slash = "; they differ only by a trailing slash"
		}
		r.Problems = append(r.Problems, fmt.Sprintf(
			"The configured issuer %s does not match the issuer in the provider's discovery document, %s%s. Set the issuer to exactly the provider's value, or nobody can sign in.",
			shown(issuer), shown(found), slash))
	}

	for _, m := range []string{"authorization_endpoint", "token_endpoint", "jwks_uri"} {
		if s, ok := str(doc, m); !ok || s == "" {
			r.Problems = append(r.Problems, fmt.Sprintf(
				"The provider's discovery document has no %s: the console cannot sign anyone in through this provider.", m))
		}
	}

	if methods, ok := list(doc, "token_endpoint_auth_methods_supported"); ok {
		post, basic := has(methods, "client_secret_post"), has(methods, "client_secret_basic")
		r.ListsBasic, r.ListsPost = basic, post
		switch {
		case post && !basic:
			r.TokenAuthMethod = "post"
		case !post && !basic:
			r.Problems = append(r.Problems,
				"This provider accepts neither client-secret method the console supports (client_secret_basic or client_secret_post) at its token endpoint, so the console cannot sign anyone in through it.")
		}
	}

	if scopes, ok := list(doc, "scopes_supported"); ok && !has(scopes, "offline_access") {
		r.Warnings = append(r.Warnings,
			"The provider does not list offline_access in scopes_supported, so it may not issue refresh tokens: people will have to sign in again every OIDC_SESSION_MAX_HOURS.")
	}
	if types, ok := list(doc, "response_types_supported"); ok && !has(types, "code") {
		r.Warnings = append(r.Warnings,
			"The provider does not list code in response_types_supported: the console signs people in with the authorization code flow, which this provider may refuse.")
	}
	return r
}

// DiscoveryURL is where an issuer publishes its discovery document: the
// issuer, one trailing slash removed, followed by the well-known path
// (OpenID Connect Discovery 1.0, section 4), so an issuer with a path keeps it.
func DiscoveryURL(issuer string) string {
	return strings.TrimSuffix(issuer, "/") + "/.well-known/openid-configuration"
}

// RedirectURI is the console's sign-in callback for an install's domain,
// the address to register with the provider. The host is lower-cased: the
// backend sends the lower-cased origin, and providers compare exactly.
func RedirectURI(domain string) string {
	return "https://" + strings.ToLower(domain) + "/api/auth/oidc/callback"
}

// NoDocument says what to do when the discovery URL answers with a status
// other than 200: the issuer is usually not the exact issuer. redirect, for
// a 3xx, is where it points as sysprobe.StatusError.Redirect gives it
// (already escaped and quoted); "" otherwise.
func NoDocument(discoveryURL string, status int, redirect string) string {
	answer := fmt.Sprintf("HTTP %d", status)
	if redirect != "" {
		answer += ", a redirect to " + redirect + ", which is not followed"
	}
	return fmt.Sprintf("The provider did not answer with a discovery document at %s (%s). "+
		"Check the issuer URL: it must be the exact issuer, without /.well-known/… at the end.", escaped(discoveryURL), answer)
}

// escaped is shown without the quotes: capped at maxShown runes, every
// character outside printable ASCII written as a Go escape.
func escaped(s string) string {
	r, cut := []rune(s), false
	if len(r) > maxShown {
		r, cut = r[:maxShown], true
	}
	q := strconv.QuoteToASCII(string(r))
	q = q[1 : len(q)-1]
	if cut {
		q += "..."
	}
	return q
}
