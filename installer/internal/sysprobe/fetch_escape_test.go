package sysprobe

// What a server sends must not reach FetchJSON's error text raw: the
// installer prints that text on the operator's terminal, as root, and a
// hostile issuer could otherwise send escape sequences or bidirectional
// overrides.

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
	"testing"
	"time"
	"unicode/utf8"
)

// assertPrintableASCII fails when s holds a byte outside printable ASCII.
func assertPrintableASCII(t *testing.T, s string) {
	t.Helper()
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < 0x20 || c > 0x7e {
			t.Fatalf("byte %#x at %d is not printable ASCII: %q", c, i, s)
		}
	}
}

func redirectingServer(t *testing.T, location string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header()["Location"] = []string{location}
		w.WriteHeader(http.StatusFound)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestFetchJSONRedirectHostEscaped(t *testing.T) {
	for _, tc := range []struct {
		name, location, shown string
	}{
		{"right-to-left override", "http://evil\u202e.example/x", `"evil\u202e.example"`},
		{"C1 CSI, percent-encoded", "http://%c2%9b31m.example/", `"\u009b31m.example"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := redirectingServer(t, tc.location)
			_, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
			if !errors.Is(err, ErrBadAnswer) {
				t.Fatalf("want ErrBadAnswer, got %v", err)
			}
			assertPrintableASCII(t, err.Error())
			if !strings.Contains(err.Error(), tc.shown) {
				t.Errorf("the host is not named as %s: %s", tc.shown, err)
			}
			// The target callers show, escaped the same way.
			var se *StatusError
			if !errors.As(err, &se) || se.Redirect != tc.shown {
				t.Errorf("StatusError.Redirect = %+v, want %s", se, tc.shown)
			}
		})
	}
}

func TestFetchJSONRedirectLongHostCappedByCharacter(t *testing.T) {
	host := strings.Repeat("\u00e9", 400) + ".example"
	srv := redirectingServer(t, "http://"+host+"/")

	_, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	if !errors.Is(err, ErrBadAnswer) {
		t.Fatalf("want ErrBadAnswer, got %v", err)
	}
	msg := err.Error()
	if !utf8.ValidString(msg) {
		t.Fatalf("the text is not valid UTF-8: %q", msg)
	}
	assertPrintableASCII(t, msg)
	n := strings.Count(msg, `\u00e9`)
	if n == 0 || n > maxShownHost {
		t.Errorf("the host shows %d of its 400 characters, want 1..%d: %s", n, maxShownHost, msg)
	}
	if strings.Contains(msg, ".example") {
		t.Errorf("the host was not capped: %s", msg)
	}
	if !strings.Contains(msg, "...") {
		t.Errorf("the cut is not marked: %s", msg)
	}
}

// A certificate's names are the server's text too: one whose name holds an
// escape sequence, trusted through a CA file but not valid for 127.0.0.1.
func TestFetchJSONCertificateNamesEscaped(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "evil\u202e\u009b.example"},
		DNSNames:              []string{"evil\x1b]0;owned\x07\x1b[2J.example"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{}`))
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	srv.StartTLS()
	defer srv.Close()

	// By name, so the error lists the certificate's names (for an IP
	// address it does not). localhost is this machine.
	u := strings.Replace(srv.URL, "127.0.0.1", "localhost", 1)
	_, err = fetchJSON(context.Background(), u, ca, testFetchTimeout)
	if !errors.Is(err, ErrUntrustedCertificate) || !errors.Is(err, ErrUnreachable) {
		t.Fatalf("want ErrUntrustedCertificate and ErrUnreachable, got %v", err)
	}
	assertPrintableASCII(t, err.Error())
	if !strings.Contains(err.Error(), `evil\u001b]0;owned\u0007\u001b[2J.example`) {
		t.Errorf("the certificate's name is not shown escaped: %s", err)
	}
}

// A malformed header line is quoted back in net/http's error.
func TestFetchJSONMalformedAnswerEscaped(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		_, _ = c.Read(make([]byte, 4096))
		_, _ = c.Write([]byte("HTTP/1.1 200 OK\r\nBad\x1b[2J\u202e\u009bline\r\n\r\n{}"))
	}()

	_, err = fetchJSON(context.Background(), "http://"+ln.Addr().String()+"/", "", testFetchTimeout)
	if err == nil {
		t.Fatal("a malformed answer was accepted")
	}
	assertPrintableASCII(t, err.Error())
}

func TestFetchJSONTransportTextCapped(t *testing.T) {
	long := strings.Repeat("\u202e", maxShownTransport+50)
	got := asciiOnly(long, maxShownTransport)
	assertPrintableASCII(t, got)
	if n := strings.Count(got, `\u202e`); n != maxShownTransport {
		t.Errorf("%d characters kept, want %d", n, maxShownTransport)
	}
	if !strings.HasSuffix(got, "...") {
		t.Errorf("the cut is not marked: %s", got)
	}
	if got := asciiOnly("ok \"x\" \xff\U0001F600", 100); got != `ok "x" \xff\U0001f600` {
		t.Errorf("asciiOnly = %s", got)
	}
}
