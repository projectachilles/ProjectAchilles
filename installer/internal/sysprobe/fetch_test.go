package sysprobe

import (
	"bytes"
	"context"
	"encoding/pem"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const testFetchTimeout = 5 * time.Second

// fetchJSON is fetchDocument's body, for the tests about everything but the
// trust flag.
func fetchJSON(ctx context.Context, raw, caFile string, timeout time.Duration) ([]byte, error) {
	f, err := fetchDocument(ctx, raw, caFile, timeout)
	return f.Body, err
}

func TestFetchJSONPlain(t *testing.T) {
	var got http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"issuer":"x"}`))
	}))
	defer srv.Close()

	body, err := fetchJSON(context.Background(), srv.URL+"/.well-known/openid-configuration", "", testFetchTimeout)
	if err != nil {
		t.Fatalf("fetch: %v", err)
	}
	if string(body) != `{"issuer":"x"}` {
		t.Errorf("body = %q", body)
	}
	if got.Get("Accept") != "application/json" {
		t.Errorf("Accept = %q", got.Get("Accept"))
	}
	if got.Get("User-Agent") != "achilles-installer" {
		t.Errorf("User-Agent = %q", got.Get("User-Agent"))
	}
	for _, h := range []string{"Cookie", "Authorization"} {
		if got.Get(h) != "" {
			t.Errorf("%s sent: %q", h, got.Get(h))
		}
	}
}

// writeCA writes the test server's certificate to a PEM file.
func writeCA(t *testing.T, srv *httptest.Server) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "ca.pem")
	b := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	if err := os.WriteFile(p, b, 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestFetchJSONTLSWithCAFile(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	body, err := fetchJSON(context.Background(), srv.URL, writeCA(t, srv), testFetchTimeout)
	if err != nil {
		t.Fatalf("fetch with the CA file: %v", err)
	}
	if string(body) != `{"ok":true}` {
		t.Errorf("body = %q", body)
	}
}

func TestFetchJSONTLSWithoutCAFileIsUntrusted(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	_, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	if err == nil {
		t.Fatal("a server signed by an unknown CA was trusted")
	}
	if !errors.Is(err, ErrUntrustedCertificate) {
		t.Errorf("want ErrUntrustedCertificate, got %v", err)
	}
	if !errors.Is(err, ErrUnreachable) {
		t.Errorf("a TLS failure should also be ErrUnreachable, got %v", err)
	}
	if errors.Is(err, ErrBadAnswer) {
		t.Errorf("a TLS failure is not a bad answer: %v", err)
	}
}

func TestFetchJSONCAFileErrors(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
	}))
	defer srv.Close()

	dir := t.TempDir()
	notPEM := filepath.Join(dir, "secret-material.pem")
	if err := os.WriteFile(notPEM, []byte("TOPSECRETCONTENT not a certificate"), 0o600); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(dir, "missing.pem")

	for _, p := range []string{notPEM, missing} {
		_, err := fetchJSON(context.Background(), srv.URL, p, testFetchTimeout)
		if !errors.Is(err, ErrCAFile) {
			t.Errorf("%s: want ErrCAFile, got %v", p, err)
			continue
		}
		if !strings.Contains(err.Error(), p) {
			t.Errorf("%s: the error does not name the path: %v", p, err)
		}
		if strings.Contains(err.Error(), "TOPSECRETCONTENT") {
			t.Errorf("the error shows the file's content: %v", err)
		}
	}
	if hits.Load() != 0 {
		t.Errorf("a connection was made with a bad CA file (%d requests)", hits.Load())
	}
}

func TestFetchJSONBodyLimit(t *testing.T) {
	size := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(bytes.Repeat([]byte("a"), size))
	}))
	defer srv.Close()

	size = 1 << 20
	body, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	if err != nil || len(body) != 1<<20 {
		t.Fatalf("a body of exactly 1 MiB: len %d, err %v", len(body), err)
	}

	size = 2 << 20
	body, err = fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	if err == nil {
		t.Fatalf("a 2 MiB body was accepted (len %d)", len(body))
	}
	if body != nil {
		t.Errorf("a truncated body was returned (len %d)", len(body))
	}
	if !errors.Is(err, ErrBadAnswer) || errors.Is(err, ErrUnreachable) {
		t.Errorf("want ErrBadAnswer only, got %v", err)
	}
}

func TestFetchJSONRedirectNotFollowed(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetHits.Add(1)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer target.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/elsewhere?token=QUERYSECRET", http.StatusFound)
	}))
	defer srv.Close()

	_, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	if err == nil {
		t.Fatal("a redirect was followed")
	}
	if targetHits.Load() != 0 {
		t.Error("the redirect target was contacted")
	}
	if !errors.Is(err, ErrBadAnswer) || errors.Is(err, ErrUnreachable) {
		t.Errorf("want ErrBadAnswer only, got %v", err)
	}
	msg := err.Error()
	if !strings.Contains(msg, "302") {
		t.Errorf("the status is not named: %v", msg)
	}
	if !strings.Contains(msg, strings.TrimPrefix(target.URL, "http://")) {
		t.Errorf("the Location host is not named: %v", msg)
	}
	if strings.Contains(msg, "QUERYSECRET") || strings.Contains(msg, "elsewhere") {
		t.Errorf("the error shows more of the Location than its host: %v", msg)
	}
}

func TestFetchJSONNon200NamesStatusNotBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("BODYTEXT"))
	}))
	defer srv.Close()

	_, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
	if !errors.Is(err, ErrBadAnswer) || errors.Is(err, ErrUnreachable) {
		t.Fatalf("want ErrBadAnswer only, got %v", err)
	}
	if !strings.Contains(err.Error(), "404") {
		t.Errorf("the status is not named: %v", err)
	}
	if strings.Contains(err.Error(), "BODYTEXT") {
		t.Errorf("the error shows the body: %v", err)
	}
}

func TestFetchJSONHangTimesOut(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Headers and part of the body, then nothing.
		_, _ = w.Write([]byte(`{"issuer":`))
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer srv.Close()
	defer close(release)

	start := time.Now()
	_, err := fetchJSON(context.Background(), srv.URL, "", 300*time.Millisecond)
	if err == nil {
		t.Fatal("a stalled body was accepted")
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Errorf("the time limit did not cover the body: took %v", d)
	}
	if !errors.Is(err, ErrUnreachable) || errors.Is(err, ErrBadAnswer) {
		t.Errorf("want ErrUnreachable only, got %v", err)
	}
}

func TestFetchJSONConnectionRefused(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	u := srv.URL
	srv.Close() // nothing listens there now

	_, err := fetchJSON(context.Background(), u, "", testFetchTimeout)
	if !errors.Is(err, ErrUnreachable) || errors.Is(err, ErrBadAnswer) || errors.Is(err, ErrUntrustedCertificate) {
		t.Errorf("want ErrUnreachable only, got %v", err)
	}
}

func TestFetchJSONURLRule(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()
	port := srv.URL[strings.LastIndex(srv.URL, ":")+1:]

	// Refused before any connection: 127.0.0.2 is loopback, so even a
	// broken rule would not leave this machine.
	for _, u := range []string{
		"http://127.0.0.2:" + port + "/",
		"ftp://127.0.0.1:" + port + "/",
		"file:///etc/hostname",
		"https://",
		"127.0.0.1:" + port,
		"",
	} {
		_, err := fetchJSON(context.Background(), u, "", testFetchTimeout)
		if !errors.Is(err, ErrURLNotAllowed) {
			t.Errorf("%q: want ErrURLNotAllowed, got %v", u, err)
		}
	}
	if hits.Load() != 0 {
		t.Errorf("a refused URL was fetched (%d requests)", hits.Load())
	}

	for _, u := range []string{
		"https://idp.example/realms/main",
		"http://localhost:8080/realms/main",
		"http://LOCALHOST/",
		"http://127.0.0.1:" + port,
		"http://[::1]:8080/",
	} {
		if err := checkFetchURL(u); err != nil {
			t.Errorf("%q: refused: %v", u, err)
		}
	}
	if _, err := fetchJSON(context.Background(), "http://127.0.0.1:"+port, "", testFetchTimeout); err != nil {
		t.Errorf("http on 127.0.0.1: %v", err)
	}
}

func TestFetchTimeoutIsTenSeconds(t *testing.T) {
	if fetchTimeout != 10*time.Second {
		t.Errorf("fetchTimeout = %v", fetchTimeout)
	}
	if maxFetchBody != 1<<20 {
		t.Errorf("maxFetchBody = %d", maxFetchBody)
	}
}

// No code in the installer may turn certificate verification off: there is
// no option, flag, prompt or setting that skips it.
func TestNoCodeSkipsCertificateVerification(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("module root not found at %s: %v", root, err)
	}
	scanned := 0
	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		scanned++
		// A custom verifier can accept what the standard check refuses.
		for _, name := range []string{"InsecureSkipVerify", "VerifyPeerCertificate", "VerifyConnection"} {
			if bytes.Contains(b, []byte(name)) {
				rel, _ := filepath.Rel(root, p)
				t.Errorf("%s names %s", rel, name)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if scanned < 20 {
		t.Fatalf("only %d Go files scanned under %s", scanned, root)
	}
}

// A non-200 answer carries its status, for a message that says what to do.
func TestFetchJSONStatusError(t *testing.T) {
	for _, code := range []int{http.StatusNotFound, http.StatusInternalServerError, http.StatusFound} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if code == http.StatusFound {
				http.Redirect(w, r, "/elsewhere", code)
				return
			}
			w.WriteHeader(code)
		}))
		_, err := fetchJSON(context.Background(), srv.URL, "", testFetchTimeout)
		host := strings.TrimPrefix(srv.URL, "http://")
		srv.Close()
		var se *StatusError
		if !errors.Is(err, ErrBadAnswer) || !errors.As(err, &se) || se.Status != code {
			t.Errorf("%d: want ErrBadAnswer with a StatusError, got %v", code, err)
			continue
		}
		// A redirect carries where it points, quoted: what the error says.
		want := ""
		if code == http.StatusFound {
			want = `"` + host + `"`
		}
		if se.Redirect != want {
			t.Errorf("%d: Redirect = %q, want %q", code, se.Redirect, want)
		}
	}
}
