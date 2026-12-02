package sysprobe

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

const (
	// fetchTimeout bounds a whole FetchJSON request, body included.
	fetchTimeout = 10 * time.Second
	// maxFetchBody is the largest body FetchJSON returns.
	maxFetchBody = 1 << 20
)

// FetchJSON errors. Every error it returns wraps exactly one of
// ErrURLNotAllowed, ErrCAFile, ErrUnreachable or ErrBadAnswer;
// ErrUntrustedCertificate comes on top of ErrUnreachable.
var (
	// ErrURLNotAllowed: the URL is not https:// (http:// only for
	// localhost, 127.0.0.1 or [::1]). Nothing was sent.
	ErrURLNotAllowed = errors.New("only an https:// address can be read (http:// only for localhost, 127.0.0.1 or [::1])")
	// ErrCAFile: the CA file could not be read or holds no certificate.
	// Nothing was sent.
	ErrCAFile = errors.New("the CA file cannot be used")
	// ErrUnreachable: no answer came back (name lookup, refused connection,
	// time limit, TLS failure).
	ErrUnreachable = errors.New("could not reach the server")
	// ErrUntrustedCertificate: the TLS handshake failed because the server's
	// certificate does not verify (unknown CA, wrong name, expired). It
	// always comes with ErrUnreachable; a CA file may fix it.
	ErrUntrustedCertificate = errors.New("the server's certificate is not trusted")
	// ErrBadAnswer: the server answered, but not with a usable document
	// (a status other than 200, a redirect, a body over 1 MiB).
	ErrBadAnswer = errors.New("the server's answer cannot be used")
)

// checkFetchURL applies the issuer's address rule: https://, or http:// on
// a loopback name.
func checkFetchURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		return ErrURLNotAllowed
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		switch strings.ToLower(u.Hostname()) {
		case "localhost", "127.0.0.1", "::1":
			return nil
		}
	}
	return ErrURLNotAllowed
}

// fetchTransport is the default transport (with the environment's proxy
// settings) with TLS 1.2 at least and, when caFile is set, the system roots
// plus that file's certificates.
func fetchTransport(caFile string) (*http.Transport, error) {
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if caFile != "" {
		pem, err := os.ReadFile(caFile)
		if err != nil {
			reason := "it could not be opened"
			var pe *fs.PathError
			if errors.As(err, &pe) {
				reason = pe.Err.Error() // the system's reason, never the content
			}
			return nil, fmt.Errorf("%w: %s could not be read (%s)", ErrCAFile, caFile, reason)
		}
		pool, err := x509.SystemCertPool() // a copy: adding to it changes no other pool
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("%w: %s holds no PEM certificate", ErrCAFile, caFile)
		}
		cfg.RootCAs = pool
	}
	var tr *http.Transport
	if d, ok := http.DefaultTransport.(*http.Transport); ok {
		tr = d.Clone()
	} else {
		tr = &http.Transport{Proxy: http.ProxyFromEnvironment}
	}
	tr.TLSClientConfig = cfg
	return tr, nil
}

// certificateRefused reports whether err is a failed certificate check.
func certificateRefused(err error) bool {
	var cve *tls.CertificateVerificationError
	var ua x509.UnknownAuthorityError
	var he x509.HostnameError
	var ci x509.CertificateInvalidError
	return errors.As(err, &cve) || errors.As(err, &ua) || errors.As(err, &he) || errors.As(err, &ci)
}

// unreachable wraps a transport error, adding ErrUntrustedCertificate when
// the certificate check failed.
func unreachable(err error) error {
	if certificateRefused(err) {
		return fmt.Errorf("%w: %w: %v", ErrUnreachable, ErrUntrustedCertificate, err)
	}
	return fmt.Errorf("%w: %v", ErrUnreachable, err)
}

// redirectTarget names the host a redirect points at, never its path or
// query.
func redirectTarget(resp *http.Response) string {
	loc := resp.Header.Get("Location")
	if loc == "" {
		return "no address"
	}
	u, err := resp.Request.URL.Parse(loc)
	if err != nil || u.Host == "" {
		return "an unreadable address"
	}
	h := u.Host
	if len(h) > 255 {
		h = h[:255] + "..."
	}
	return h
}

// fetchJSON GETs raw within timeout (body included) and returns at most
// maxFetchBody bytes. It follows no redirect and sends only Accept and a
// generic User-Agent. Errors never include the response body.
func fetchJSON(ctx context.Context, raw, caFile string, timeout time.Duration) ([]byte, error) {
	if err := checkFetchURL(raw); err != nil {
		return nil, err
	}
	tr, err := fetchTransport(caFile)
	if err != nil {
		return nil, err
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Transport: tr,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil {
		return nil, ErrURLNotAllowed
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "achilles-installer")

	resp, err := client.Do(req)
	if err != nil {
		return nil, unreachable(err)
	}
	defer resp.Body.Close()

	switch {
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return nil, fmt.Errorf("%w: it answered HTTP %d, a redirect to %s, which is not followed", ErrBadAnswer, resp.StatusCode, redirectTarget(resp))
	case resp.StatusCode != http.StatusOK:
		return nil, fmt.Errorf("%w: it answered HTTP %d %s", ErrBadAnswer, resp.StatusCode, http.StatusText(resp.StatusCode))
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxFetchBody+1))
	if err != nil {
		return nil, unreachable(err)
	}
	if len(body) > maxFetchBody {
		return nil, fmt.Errorf("%w: its answer is larger than 1 MiB", ErrBadAnswer)
	}
	return body, nil
}
