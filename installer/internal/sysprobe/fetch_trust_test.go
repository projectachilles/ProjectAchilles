package sysprobe

// The discovery check must pass only on trust the console has: the backend
// trusts Node's public roots plus OIDC_CA_CERT_FILE, never this host's
// certificate store, and it uses no proxy. Public roots are recognised as
// the certificates the distribution ships (shippedPlaces), never by where a
// root was found or by SSL_CERT_FILE / SSL_CERT_DIR.

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// hostTrust replaces this host's trust for one test: the system pool holds
// certs, and places are the shipped-set places. Not parallel-safe.
func hostTrust(t *testing.T, places []string, certs ...*x509.Certificate) {
	t.Helper()
	oldPlaces, oldRoots := shippedPlaces, systemRoots
	t.Cleanup(func() { shippedPlaces, systemRoots = oldPlaces, oldRoots })
	shippedPlaces = places
	systemRoots = func() (*x509.CertPool, error) {
		p := x509.NewCertPool()
		for _, c := range certs {
			p.AddCert(c)
		}
		return p, nil
	}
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

// testCert is a certificate made in the test, with its key.
type testCert struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

var serial atomic.Int64

func makeCert(t *testing.T, tmpl *x509.Certificate, parent *testCert) testCert {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl.SerialNumber = big.NewInt(serial.Add(1) + 100)
	tmpl.NotBefore, tmpl.NotAfter = time.Now().Add(-time.Hour), time.Now().Add(time.Hour)
	signer, signKey := tmpl, key
	if parent != nil {
		signer, signKey = parent.cert, parent.key
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, signer, &key.PublicKey, signKey)
	if err != nil {
		t.Fatal(err)
	}
	c, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return testCert{c, key}
}

// newRoot is a self-signed CA.
func newRoot(t *testing.T, name string) testCert {
	return makeCert(t, &x509.Certificate{Subject: pkix.Name{CommonName: name},
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}, nil)
}

// intermediate is a CA issued by parent.
func intermediate(t *testing.T, parent testCert, name string) testCert {
	return makeCert(t, &x509.Certificate{Subject: pkix.Name{CommonName: name},
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}, &parent)
}

// leafServer is a loopback TLS server whose certificate parent issued; it
// sends chain after its own certificate.
func leafServer(t *testing.T, parent testCert, chain ...*x509.Certificate) *httptest.Server {
	t.Helper()
	leaf := makeCert(t, &x509.Certificate{Subject: pkix.Name{CommonName: "idp.test"},
		DNSNames: []string{"localhost"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1"), net.IPv6loopback},
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}, &parent)
	raw := [][]byte{leaf.cert.Raw}
	for _, c := range chain {
		raw = append(raw, c.Raw)
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: raw, PrivateKey: leaf.key, Leaf: leaf.cert}}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

// p11kitFile writes a p11-kit trust file: text with PEM blocks among other
// lines, as the RHEL, Arch and openSUSE shipped sets are.
func p11kitFile(t *testing.T, p string, certs ...*x509.Certificate) string {
	t.Helper()
	var b strings.Builder
	b.WriteString("# This is a bundle of X.509 certificates of public Certificate\n# Authorities.  It was generated from the Mozilla root CA list.\n\n")
	for _, c := range certs {
		b.WriteString("[p11-kit-object-v1]\nlabel: \"Test Root\"\ntrusted: true\nnss-mozilla-ca-policy: true\nmodifiable: false\n")
		b.Write(certPEM(c))
		b.WriteString("\n")
	}
	return writeT(t, p, []byte(b.String()))
}

// caFileOf writes certs to a PEM file.
func caFileOf(t *testing.T, certs ...*x509.Certificate) string {
	t.Helper()
	var b []byte
	for _, c := range certs {
		b = append(b, certPEM(c)...)
	}
	return writeT(t, filepath.Join(t.TempDir(), "ca.pem"), b)
}

// knownStore is a shipped set holding only an unrelated public root, so
// the host-only test can be made.
func knownStore(t *testing.T, more ...*x509.Certificate) []string {
	t.Helper()
	certs := append([]*x509.Certificate{newRoot(t, "Unrelated Public Root").cert}, more...)
	return []string{p11kitFile(t, filepath.Join(t.TempDir(), "ca-bundle.trust.p11-kit"), certs...)}
}

func assertBody(t *testing.T, f Fetched, err error, wantUnknown bool) {
	t.Helper()
	if err != nil || string(f.Body) != `{"ok":true}` {
		t.Fatalf("body %q, err %v", f.Body, err)
	}
	if f.StoreUnknown != wantUnknown {
		t.Errorf("StoreUnknown = %v, want %v", f.StoreUnknown, wantUnknown)
	}
}

const hostOnlyText = "this server trusts the provider through a certificate authority installed on this server, which the console does not use"

func assertHostOnly(t *testing.T, f Fetched, err error) {
	t.Helper()
	if !errors.Is(err, ErrHostOnlyTrust) {
		t.Fatalf("want ErrHostOnlyTrust, got body %q, err %v", f.Body, err)
	}
	if f.Body != nil || f.StoreUnknown {
		t.Errorf("a result came with the refusal: %+v", f)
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

func fetchT(t *testing.T, url, caFile string) (Fetched, error) {
	t.Helper()
	return fetchDocument(context.Background(), url, caFile, testFetchTimeout)
}

// The reviewer's case: a public provider (its root in the distribution's
// shipped set) passes with no CA file, whatever SSL_CERT_FILE or
// SSL_CERT_DIR say: those variables replace the store, they add nothing.
func TestFetchJSONShippedRootPassesWhateverSSLCertFile(t *testing.T) {
	pub := newRoot(t, "Public Root R")
	srv := leafServer(t, pub)
	bundle := caFileOf(t, pub.cert, newRoot(t, "Another Public Root").cert)
	for _, tc := range []struct {
		name   string
		places func(t *testing.T) []string
	}{
		{"p11-kit trust file", func(t *testing.T) []string { return knownStore(t, pub.cert) }},
		{"Debian's mozilla folder", func(t *testing.T) []string {
			dir := t.TempDir()
			writeT(t, filepath.Join(dir, "Unrelated.crt"), certPEM(newRoot(t, "Unrelated").cert))
			writeT(t, filepath.Join(dir, "Public_Root_R.crt"), certPEM(pub.cert))
			return []string{filepath.Join(t.TempDir(), "missing.trust.p11-kit"), filepath.Join(dir, "*.crt")}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hostTrust(t, tc.places(t), pub.cert)
			t.Setenv("SSL_CERT_FILE", bundle)
			t.Setenv("SSL_CERT_DIR", filepath.Dir(bundle))
			f, err := fetchT(t, srv.URL, "")
			assertBody(t, f, err, false)
		})
	}
}

// A root this host trusts (its own store, or what SSL_CERT_FILE names) that
// the distribution does not ship: the console could not reach the provider.
func TestFetchJSONHostOnlyRootRefused(t *testing.T) {
	private := newRoot(t, "Corp Private Root")
	srv := leafServer(t, private)
	t.Run("in the host's store", func(t *testing.T) {
		hostTrust(t, knownStore(t), private.cert)
		f, err := fetchT(t, srv.URL, "")
		assertHostOnly(t, f, err)
	})
	t.Run("named by SSL_CERT_FILE and SSL_CERT_DIR", func(t *testing.T) {
		hostTrust(t, knownStore(t), private.cert) // what the variables make the store hold
		bundle := caFileOf(t, private.cert)
		t.Setenv("SSL_CERT_FILE", bundle)
		t.Setenv("SSL_CERT_DIR", filepath.Dir(bundle))
		f, err := fetchT(t, srv.URL, "")
		assertHostOnly(t, f, err)
	})
}

// The same root, also given as the CA file: the console has it too.
func TestFetchJSONHostRootAlsoInCAFilePasses(t *testing.T) {
	private := newRoot(t, "Corp Private Root")
	srv := leafServer(t, private)
	hostTrust(t, knownStore(t), private.cert)
	f, err := fetchT(t, srv.URL, caFileOf(t, private.cert))
	assertBody(t, f, err, false)
}

// Trusted only through the CA file: what the console does as well.
func TestFetchJSONTrustedOnlyThroughCAFilePasses(t *testing.T) {
	srv := okTLSServer(t)
	hostTrust(t, knownStore(t))
	f, err := fetchT(t, srv.URL, writeCA(t, srv))
	assertBody(t, f, err, false)
}

// The operator gave the issuing intermediate and not its root: Go accepts an
// intermediate as an anchor, the backend's TLS library does not.
func TestFetchJSONIntermediateOnlyInCAFile(t *testing.T) {
	root := newRoot(t, "Corp Root")
	inter := intermediate(t, root, "Corp Issuing CA")
	srv := leafServer(t, inter, inter.cert)
	for _, tc := range []struct {
		name   string
		places func(t *testing.T) []string
	}{
		{"known store", func(t *testing.T) []string { return knownStore(t) }},
		{"unknown store", func(*testing.T) []string { return nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hostTrust(t, tc.places(t))
			p := caFileOf(t, inter.cert)
			f, err := fetchT(t, srv.URL, p)
			if !errors.Is(err, ErrCAFile) || errors.Is(err, ErrHostOnlyTrust) {
				t.Fatalf("want ErrCAFile, got body %q, err %v", f.Body, err)
			}
			want := "the CA file cannot be used: " + p + " holds an intermediate certificate but not the root that issued it. Give the root certificate (the file may hold both)."
			if err.Error() != want {
				t.Errorf("text =\n%q\nwant\n%q", err.Error(), want)
			}
			if f.Body != nil || f.StoreUnknown {
				t.Errorf("a result came with the refusal: %+v", f)
			}
		})
	}
}

// Root and intermediate both in the file: one verified chain ends in the
// self-issued root, which the console has.
func TestFetchJSONRootAndIntermediateInCAFilePasses(t *testing.T) {
	root := newRoot(t, "Corp Root")
	inter := intermediate(t, root, "Corp Issuing CA")
	srv := leafServer(t, inter, inter.cert)
	hostTrust(t, knownStore(t))
	for _, order := range [][]*x509.Certificate{{inter.cert, root.cert}, {root.cert, inter.cert}} {
		f, err := fetchT(t, srv.URL, caFileOf(t, order...))
		assertBody(t, f, err, false)
	}
}

// Two verified chains, one ending in an anchor only this host has (an
// intermediate it added) and one in a shipped root: the console has the
// second path.
func TestFetchJSONTwoChainsOneShippedPasses(t *testing.T) {
	pub := newRoot(t, "Public Root R")
	inter := intermediate(t, pub, "Public Issuing CA")
	srv := leafServer(t, inter, inter.cert)
	hostTrust(t, knownStore(t, pub.cert), inter.cert, pub.cert)

	// The case really has two chains, one of them host-only.
	roots := x509.NewCertPool()
	roots.AddCert(inter.cert)
	roots.AddCert(pub.cert)
	ims := x509.NewCertPool()
	ims.AddCert(inter.cert)
	chains, err := srv.Certificate().Verify(x509.VerifyOptions{Roots: roots, Intermediates: ims, DNSName: "localhost"})
	if err != nil || len(chains) < 2 {
		t.Fatalf("setup: %d chains, %v", len(chains), err)
	}

	f, err := fetchT(t, srv.URL, "")
	assertBody(t, f, err, false)
}

// No shipped-set place yields a certificate (an unknown distribution, a
// minimal container): the host-only test cannot be made, so the fetch
// passes and says so.
func TestFetchJSONUnknownStorePassesWithFlag(t *testing.T) {
	private := newRoot(t, "Corp Private Root")
	srv := leafServer(t, private)
	dir := t.TempDir()
	places := []string{
		filepath.Join(dir, "missing.trust.p11-kit"),
		writeT(t, filepath.Join(dir, "junk.trust.p11-kit"), []byte("[p11-kit-object-v1]\nlabel: \"no certificate here\"\n")),
		writeT(t, filepath.Join(dir, "empty.trust.p11-kit"), nil),
		filepath.Join(dir, "mozilla", "*.crt"), // no such folder
		dir,                                    // a folder, not a file
	}
	hostTrust(t, places, private.cert)
	f, err := fetchT(t, srv.URL, "")
	assertBody(t, f, err, true)

	// Through a CA file's own root the test is made: no flag.
	f, err = fetchT(t, srv.URL, caFileOf(t, private.cert))
	assertBody(t, f, err, false)
}

// No TLS (http:// on loopback): nothing to judge, no flag.
func TestFetchJSONPlainHTTPHasNoTrustFlag(t *testing.T) {
	hostTrust(t, nil)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()
	f, err := fetchT(t, srv.URL, "")
	assertBody(t, f, err, false)
}

// A shipped-set file over 16 MiB is skipped: it contributes nothing.
func TestFetchJSONOversizedShippedFileSkipped(t *testing.T) {
	pub := newRoot(t, "Public Root R")
	srv := leafServer(t, pub)
	big := p11kitFile(t, filepath.Join(t.TempDir(), "big.trust.p11-kit"), pub.cert)
	if err := os.Truncate(big, 16<<20+1); err != nil { // sparse: cheap
		t.Fatal(err)
	}
	hostTrust(t, append([]string{big}, knownStore(t)...), pub.cert)
	f, err := fetchT(t, srv.URL, "")
	assertHostOnly(t, f, err)

	// At 16 MiB exactly it is read.
	if err := os.Truncate(big, 16<<20); err != nil {
		t.Fatal(err)
	}
	f, err = fetchT(t, srv.URL, "")
	assertBody(t, f, err, false)
}

// The real places: the four distributions' shipped sets, never the merged
// store.
func TestShippedPlaces(t *testing.T) {
	want := []string{
		"/usr/share/ca-certificates/mozilla/*.crt",
		"/usr/share/pki/ca-trust-source/ca-bundle.trust.p11-kit",
		"/usr/share/ca-certificates/trust-source/mozilla.trust.p11-kit",
		"/usr/share/pki/trust/ca-certificates-mozilla.trust.p11-kit",
	}
	if strings.Join(shippedPlaces, "\n") != strings.Join(want, "\n") {
		t.Errorf("shippedPlaces = %q", shippedPlaces)
	}
	for _, p := range shippedPlaces {
		if strings.HasPrefix(p, "/etc/") {
			t.Errorf("%s is a place where local anchors live", p)
		}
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
	hostTrust(t, knownStore(t))
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("https_proxy", "http://127.0.0.1:1")

	body, err := fetchJSON(context.Background(), srv.URL, writeCA(t, srv), testFetchTimeout)
	if err != nil || string(body) != `{"ok":true}` {
		t.Fatalf("body %q, err %v", body, err)
	}
}
