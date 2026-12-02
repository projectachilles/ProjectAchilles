package sysprobe

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// otherCA is a CA certificate in PEM form, unrelated to any test server.
func otherCA(t *testing.T) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(7), Subject: pkix.Name{CommonName: "Other Test CA"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

// The backend's caCertProblem refuses a file holding a private key, a file
// with no certificate block, and a file with a block that is not a valid
// certificate: so does the check, before any connection, naming the path and
// the rule and never the content.
func TestFetchJSONCAFileBackendRules(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { hits.Add(1) }))
	defer srv.Close()
	good := string(certPEM(srv.Certificate()))
	junk := "-----BEGIN CERTIFICATE-----\nSECRETJUNKbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n"
	key := "-----BEGIN PRIVATE KEY-----\nSECRETKEYMATERIALAAAA\n-----END PRIVATE KEY-----\n"
	for _, tc := range []struct{ name, content, rule string }{
		{"a private key and a certificate", key + good, "holds a private key: it must hold the CA certificate only"},
		{"an RSA private key after the certificate", good + strings.ReplaceAll(key, "PRIVATE KEY", "RSA PRIVATE KEY"), "holds a private key"},
		{"one good and one junk certificate block", good + junk, "holds a certificate block that is not a valid certificate"},
		{"no certificate block", "SECRETNOTES only text\n", "holds no certificate (no -----BEGIN CERTIFICATE----- block)"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := writeT(t, filepath.Join(t.TempDir(), "ca.pem"), []byte(tc.content))
			_, err := fetchJSON(context.Background(), srv.URL, p, testFetchTimeout)
			if !errors.Is(err, ErrCAFile) {
				t.Fatalf("want ErrCAFile, got %v", err)
			}
			if !strings.Contains(err.Error(), p) || !strings.Contains(err.Error(), tc.rule) {
				t.Errorf("the error does not name the path and the rule %q: %v", tc.rule, err)
			}
			if strings.Contains(err.Error(), "SECRET") {
				t.Errorf("the error shows the file's content: %v", err)
			}
		})
	}
	if hits.Load() != 0 {
		t.Errorf("a refused CA file was used (%d requests)", hits.Load())
	}
}

// A bundle of several good certificates is fine, whichever one vouches.
func TestFetchJSONCAFileBundle(t *testing.T) {
	srv := okTLSServer(t)
	hostTrust(t, nil)
	p := writeT(t, filepath.Join(t.TempDir(), "bundle.pem"), append(otherCA(t), certPEM(srv.Certificate())...))
	body, err := fetchJSON(context.Background(), srv.URL, p, testFetchTimeout)
	if err != nil || string(body) != `{"ok":true}` {
		t.Fatalf("body %q, err %v", body, err)
	}
}

func TestResolveCAFile(t *testing.T) {
	root := t.TempDir()
	copyPath := filepath.Join(root, "deploy", "oidc", "ca.pem")

	if p, used, err := ResolveCAFile(root, ""); p != "" || used || err != nil {
		t.Errorf("empty: %q %v %v", p, used, err)
	}

	// Relative: read from the repository root, wherever the installer runs.
	writeT(t, filepath.Join(root, "certs", "idp.pem"), []byte("x"))
	t.Chdir(t.TempDir())
	if p, used, err := ResolveCAFile(root, "certs/idp.pem"); p != filepath.Join(root, "certs", "idp.pem") || used || err != nil {
		t.Errorf("relative: %q %v %v", p, used, err)
	}
	abs := writeT(t, filepath.Join(t.TempDir(), "abs.pem"), []byte("x"))
	if p, used, err := ResolveCAFile(root, abs); p != abs || used || err != nil {
		t.Errorf("absolute: %q %v %v", p, used, err)
	}

	// Neither the file nor the installed copy: an error naming the path.
	_, _, err := ResolveCAFile(root, "/etc/ssl/gone.pem")
	if !errors.Is(err, ErrCAFile) || !strings.Contains(err.Error(), "/etc/ssl/gone.pem") {
		t.Errorf("neither: %v", err)
	}

	// The configured file is gone, the installed copy is there (a restore
	// on another server): the copy, and usedCopy.
	writeT(t, copyPath, []byte("x"))
	if p, used, err := ResolveCAFile(root, "/etc/ssl/gone.pem"); p != copyPath || !used || err != nil {
		t.Errorf("fallback: %q %v %v", p, used, err)
	}
	if p, used, err := ResolveCAFile(root, "certs/idp.pem"); p != filepath.Join(root, "certs", "idp.pem") || used || err != nil {
		t.Errorf("a file that exists is used, not the copy: %q %v %v", p, used, err)
	}
	if p, used, err := ResolveCAFile(root, "deploy/oidc/ca.pem"); p != copyPath || used || err != nil {
		t.Errorf("the copy itself configured: %q %v %v", p, used, err)
	}
}
