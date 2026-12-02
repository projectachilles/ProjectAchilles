package cli

import (
	"fmt"
	"strings"
	"testing"

	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
)

const unknownStoreText = "This server's certificate store layout is not known to the installer, so it could not check that the console will trust the provider's certificate. If the provider uses a private certificate authority, give its certificate as the private CA file."

// With no shipped set to compare with, the check passes and the unattended
// install says what it could not check, as one Warning: line.
func TestUnattendedOIDCUnknownStoreWarns(t *testing.T) {
	o := runOIDCStore(t, oidcConfig(t, nil), oidcRepo(t, ""), answer(discovery(`["client_secret_basic"]`)), true)
	if o.code != 0 {
		t.Fatalf("exit %d: %s", o.code, o.all())
	}
	if want := "Warning: " + unknownStoreText + "\n"; strings.Count(o.bufs.err.String(), want) != 1 {
		t.Errorf("stderr lacks the one warning line %q:\n%s", want, o.bufs.err.String())
	}
	if len(*o.calls) != 1 {
		t.Errorf("engine calls %d, want 1", len(*o.calls))
	}

	// A known store: no such line.
	o = runOIDC(t, oidcConfig(t, nil), oidcRepo(t, ""), answer(discovery(`["client_secret_basic"]`)))
	if strings.Contains(o.all(), "store layout") {
		t.Errorf("a warning without the flag:\n%s", o.all())
	}
}

// The CA file holds the issuing intermediate but not its root: the
// sentence is printed once, ending in one period.
func TestUnattendedOIDCIntermediateCAFileStops(t *testing.T) {
	err := fmt.Errorf("%w: /etc/ssl/corp-issuing.pem holds an intermediate certificate but not the root that issued it. Give the root certificate (the file may hold both).", sysprobe.ErrCAFile)
	o := runOIDC(t, oidcConfig(t, nil), oidcRepo(t, ""), fail(err))
	want := "/etc/ssl/corp-issuing.pem holds an intermediate certificate but not the root that issued it. Give the root certificate (the file may hold both). Nothing was changed."
	if o.code != 1 || !strings.Contains(o.bufs.err.String(), want) {
		t.Fatalf("exit %d, stderr lacks %q:\n%s", o.code, want, o.all())
	}
	if len(*o.calls) != 0 {
		t.Errorf("the engine ran")
	}
}

// A redirect on the discovery URL: the no-document sentence, naming where
// it points.
func TestUnattendedOIDCRedirectNamesTarget(t *testing.T) {
	err := fmt.Errorf("%w: %w", sysprobe.ErrBadAnswer, &sysprobe.StatusError{Status: 302, Redirect: `"login.example.net"`})
	o := runOIDC(t, oidcConfig(t, nil), oidcRepo(t, ""), fail(err))
	want := "The provider did not answer with a discovery document at " + goodIssuer +
		`/.well-known/openid-configuration (HTTP 302, a redirect to "login.example.net", which is not followed). ` +
		"Check the issuer URL: it must be the exact issuer, without /.well-known/… at the end. Nothing was changed."
	if o.code != 1 || !strings.Contains(o.bufs.err.String(), want) {
		t.Fatalf("exit %d, stderr lacks %q:\n%s", o.code, want, o.all())
	}
}
