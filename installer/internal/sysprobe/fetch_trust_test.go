package sysprobe

// The discovery check must pass only on trust the console has: the backend
// trusts Node's public roots plus OIDC_CA_CERT_FILE, never this host's
// certificate store, and it uses no proxy.

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// hostTrust replaces this host's trust for one test: the system pool holds
// certs, and dirs are the locally added anchor places. Not parallel-safe.
func hostTrust(t *testing.T, dirs []anchorDir, certs ...*x509.Certificate) {
	t.Helper()
	oldDirs, oldRoots := localAnchorDirs, systemRoots
	t.Cleanup(func() { localAnchorDirs, systemRoots = oldDirs, oldRoots })
	localAnchorDirs = dirs
	systemRoots = func() (*x509.CertPool, error) {
		p := x509.NewCertPool()
		for _, c := range certs {
			p.AddCert(c)
		}
		return p, nil
	}
	// No variable of the real host may add anchors behind the test's back.
	t.Setenv("SSL_CERT_FILE", "")
	t.Setenv("SSL_CERT_DIR", "")
}

func okTLSServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func certPEM(c *x509.Certificate) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Raw})
}

func writeT(t *testing.T, p string, b []byte) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

const hostOnlyText = "this server trusts the provider through a certificate authority installed on this server, which the console does not use"

func assertHostOnly(t *testing.T, body []byte, err error) {
	t.Helper()
	if !errors.Is(err, ErrHostOnlyTrust) {
		t.Fatalf("want ErrHostOnlyTrust, got body %q, err %v", body, err)
	}
	if body != nil {
		t.Errorf("a body was returned with the refusal: %q", body)
	}
	if err.Error() != hostOnlyText {
		t.Errorf("text = %q, want %q", err.Error(), hostOnlyText)
	}
	for _, other := range []error{ErrUntrustedCertificate, ErrUnreachable, ErrBadAnswer, ErrCAFile} {
		if errors.Is(err, other) {
			t.Errorf("ErrHostOnlyTrust also matches %v", other)
		}
	}
}

// The provider's CA sits in this host's store (as a managed enterprise Linux
// has it), and no CA file is given: the console could not reach it.
func TestFetchJSONHostOnlyTrustFromAnchorDirectory(t *testing.T) {
	srv := okTLSServer(t)
	dir := t.TempDir()
	writeT(t, filepath.Join(dir, "corp", "issuing-ca.crt"), certPEM(srv.Certificate()))
	hostTrust(t, []anchorDir{{path: dir, recursive: true, suffix: ".crt"}}, srv.Certificate())

	body, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	assertHostOnly(t, body, err)
}

// A DER file in a p11-kit anchors directory counts too.
func TestFetchJSONHostOnlyTrustFromDERAnchor(t *testing.T) {
	srv := okTLSServer(t)
	dir := t.TempDir()
	writeT(t, filepath.Join(dir, "corp.cer"), srv.Certificate().Raw)
	hostTrust(t, []anchorDir{{path: dir}}, srv.Certificate())

	body, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	assertHostOnly(t, body, err)
}

func TestFetchJSONHostOnlyTrustFromSSLCertFile(t *testing.T) {
	srv := okTLSServer(t)
	hostTrust(t, nil, srv.Certificate())
	t.Setenv("SSL_CERT_FILE", writeT(t, filepath.Join(t.TempDir(), "bundle.pem"), certPEM(srv.Certificate())))

	body, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	assertHostOnly(t, body, err)
}

func TestFetchJSONHostOnlyTrustFromSSLCertDir(t *testing.T) {
	srv := okTLSServer(t)
	hostTrust(t, nil, srv.Certificate())
	dir := t.TempDir()
	writeT(t, filepath.Join(dir, "corp.pem"), certPEM(srv.Certificate()))
	t.Setenv("SSL_CERT_DIR", filepath.Join(t.TempDir(), "missing")+":"+dir)

	body, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	assertHostOnly(t, body, err)
}

// The same anchor, also given as the CA file: the console has it too.
func TestFetchJSONHostAnchorAlsoInCAFilePasses(t *testing.T) {
	srv := okTLSServer(t)
	dir := t.TempDir()
	writeT(t, filepath.Join(dir, "corp.crt"), certPEM(srv.Certificate()))
	hostTrust(t, []anchorDir{{path: dir, recursive: true, suffix: ".crt"}}, srv.Certificate())

	body, err := fetchJSON(context.Background(), srv.URL, writeCA(t, srv), testFetchTimeout)
	if err != nil || string(body) != `{"ok":true}` {
		t.Fatalf("body %q, err %v", body, err)
	}
}

// Trusted only through the CA file: what the console does as well.
func TestFetchJSONTrustedOnlyThroughCAFilePasses(t *testing.T) {
	srv := okTLSServer(t)
	hostTrust(t, nil)

	body, err := fetchJSON(context.Background(), srv.URL, writeCA(t, srv), testFetchTimeout)
	if err != nil || string(body) != `{"ok":true}` {
		t.Fatalf("body %q, err %v", body, err)
	}
}

// An anchor directory that cannot be read, or holds junk, adds nothing and
// stops nothing.
func TestFetchJSONUnreadableAnchorPlacesIgnored(t *testing.T) {
	srv := okTLSServer(t)
	dir := t.TempDir()
	writeT(t, filepath.Join(dir, "junk.crt"), []byte("not a certificate"))
	hostTrust(t, []anchorDir{{path: filepath.Join(dir, "missing")}, {path: dir, recursive: true, suffix: ".crt"}}, srv.Certificate())
	t.Setenv("SSL_CERT_FILE", filepath.Join(dir, "no-such-bundle.pem"))

	body, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	if err != nil || string(body) != `{"ok":true}` {
		t.Fatalf("body %q, err %v", body, err)
	}
}

// The backend uses no proxy, so neither does the check.
func TestFetchTransportUsesNoProxy(t *testing.T) {
	tr, err := fetchTransport("")
	if err != nil {
		t.Fatal(err)
	}
	if tr.Proxy != nil {
		t.Fatal("the discovery check's transport follows the environment's proxy")
	}
}

// With HTTPS_PROXY pointing at a dead address, the check still reaches the
// server directly. Go never proxies a loopback address, so this case passes
// with or without the rule; a non-loopback server would need a request that
// leaves this machine, which no test makes. TestFetchTransportUsesNoProxy
// pins the rule itself.
func TestFetchJSONIgnoresHTTPSProxy(t *testing.T) {
	srv := okTLSServer(t)
	hostTrust(t, nil)
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("https_proxy", "http://127.0.0.1:1")

	body, err := fetchJSON(context.Background(), srv.URL, writeCA(t, srv), testFetchTimeout)
	if err != nil || string(body) != `{"ok":true}` {
		t.Fatalf("body %q, err %v", body, err)
	}
}
