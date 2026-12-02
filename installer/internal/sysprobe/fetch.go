package sysprobe

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// fetchTimeout bounds a whole FetchJSON request, body included.
	fetchTimeout = 10 * time.Second
	// maxFetchBody is the largest body FetchJSON returns.
	maxFetchBody = 1 << 20
	// maxShownHost and maxShownTransport cap, in characters, the server's
	// text an error shows: a redirect's host, a transport error.
	maxShownHost      = 255
	maxShownTransport = 512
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
	// ErrHostOnlyTrust: the certificate verified, but only through a CA
	// this host's administrators added to its store (see localAnchorDirs),
	// which the console does not use. It stands alone: callers test it first.
	ErrHostOnlyTrust = errors.New("this server trusts the provider through a certificate authority installed on this server, which the console does not use")
)

// StatusError is a non-200 answer's status; it comes with ErrBadAnswer.
type StatusError struct {
	Status int
	text   string
}

func (e *StatusError) Error() string { return e.text }

// anchorDir is a place where an administrator adds a CA to this host's
// store.
type anchorDir struct {
	path      string
	recursive bool   // read sub-directories too
	suffix    string // only files with this suffix ("" = every file)
}

// localAnchorDirs are where Debian/Ubuntu (update-ca-certificates),
// RHEL/Fedora, Arch and SUSE (p11-kit) keep the CAs an administrator added;
// SSL_CERT_FILE and SSL_CERT_DIR count too (localAnchors). A certificate
// that verifies only through one of these is trusted by this host and not by
// the console, whose backend trusts Node's public roots plus
// OIDC_CA_CERT_FILE. The list is short on purpose: the public roots a
// distribution ships live elsewhere, so a public provider is never refused.
// The accepted cost: on a host whose administrator also copied a public root
// into one of these places, a provider under that root is refused until its
// CA is given as the CA file.
var localAnchorDirs = []anchorDir{
	{path: "/usr/local/share/ca-certificates", recursive: true, suffix: ".crt"},
	{path: "/etc/pki/ca-trust/source/anchors"},
	{path: "/etc/ca-certificates/trust-source/anchors"},
	{path: "/usr/share/pki/trust/anchors"},
	{path: "/etc/pki/trust/anchors"},
}

// systemRoots is this host's certificate store (replaced in tests).
var systemRoots = x509.SystemCertPool

// maxAnchorFile caps how much of one anchor file is read.
const maxAnchorFile = 1 << 20

// certsIn returns the DER bytes of every certificate in a PEM file, or the
// whole file when it holds no PEM block (a DER certificate).
func certsIn(b []byte) [][]byte {
	var out [][]byte
	rest := b
	for {
		var blk *pem.Block
		blk, rest = pem.Decode(rest)
		if blk == nil {
			break
		}
		if blk.Type == "CERTIFICATE" {
			out = append(out, blk.Bytes)
		}
	}
	if len(out) == 0 && len(b) > 0 {
		out = append(out, b)
	}
	return out
}

// readAnchorFile returns the certificates of one anchor file; a file that
// cannot be read, or is too large, contributes nothing.
func readAnchorFile(p string) [][]byte {
	fi, err := os.Stat(p)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > maxAnchorFile {
		return nil
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	return certsIn(b)
}

// readAnchorDir returns the certificates of the files in d; read errors are
// ignored.
func readAnchorDir(d anchorDir) [][]byte {
	var out [][]byte
	ents, err := os.ReadDir(d.path)
	if err != nil {
		return nil
	}
	for _, e := range ents {
		p := filepath.Join(d.path, e.Name())
		isDir := e.IsDir()
		if e.Type()&fs.ModeSymlink != 0 { // ca-certificates links certs in
			if fi, err := os.Stat(p); err == nil {
				isDir = fi.IsDir()
			}
		}
		switch {
		case isDir && d.recursive:
			out = append(out, readAnchorDir(anchorDir{path: p, recursive: true, suffix: d.suffix})...)
		case isDir:
		case d.suffix == "" || strings.HasSuffix(e.Name(), d.suffix):
			out = append(out, readAnchorFile(p)...)
		}
	}
	return out
}

// localAnchors are the certificates an administrator added to this host's
// store (localAnchorDirs, SSL_CERT_FILE, SSL_CERT_DIR).
func localAnchors() [][]byte {
	var out [][]byte
	for _, d := range localAnchorDirs {
		out = append(out, readAnchorDir(d)...)
	}
	if f := os.Getenv("SSL_CERT_FILE"); f != "" {
		out = append(out, readAnchorFile(f)...)
	}
	if ds := os.Getenv("SSL_CERT_DIR"); ds != "" {
		for _, d := range filepath.SplitList(ds) {
			if d != "" {
				out = append(out, readAnchorDir(anchorDir{path: d})...)
			}
		}
	}
	return out
}

func holds(set [][]byte, raw []byte) bool {
	for _, c := range set {
		if bytes.Equal(c, raw) {
			return true
		}
	}
	return false
}

// hostOnlyTrust reports whether every chain the handshake verified ends in a
// local anchor of this host that the CA file does not hold: a path the
// console cannot take. Certificates are compared by their raw bytes.
func hostOnlyTrust(cs *tls.ConnectionState, caCerts [][]byte) bool {
	if cs == nil || len(cs.VerifiedChains) == 0 {
		return false
	}
	anchors := localAnchors()
	for _, chain := range cs.VerifiedChains {
		if len(chain) == 0 {
			return false
		}
		root := chain[len(chain)-1].Raw
		if holds(caCerts, root) || !holds(anchors, root) {
			return false // the console has this path
		}
	}
	return true
}

// userInfo is the backend's test for user info in the raw text (issuerHasExtras).
var userInfo = regexp.MustCompile(`^[^/]*//[^/]*@`)

// checkFetchURL applies the issuer's address rule: https://, or http:// on
// a loopback name, and no user info.
func checkFetchURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		return ErrURLNotAllowed
	}
	// User info would be sent as an Authorization: Basic header; the backend
	// refuses an issuer that has any.
	if u.User != nil || userInfo.MatchString(raw) {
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

// fetchTransport is the default transport with no proxy (the backend uses
// none), TLS 1.2 at least, and the system roots plus, when caFile is set,
// that file's certificates.
func fetchTransport(caFile string) (*http.Transport, error) {
	tr, _, err := transportFor(caFile)
	return tr, err
}

// transportFor is fetchTransport, also returning the DER bytes of the CA
// file's certificates.
func transportFor(caFile string) (*http.Transport, [][]byte, error) {
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	pool, err := systemRoots() // a copy: adding to it changes no other pool
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	var caCerts [][]byte
	if caFile != "" {
		if caCerts, err = readCAFile(caFile); err != nil {
			return nil, nil, err
		}
		for _, der := range caCerts {
			c, _ := x509.ParseCertificate(der) // readCAFile parsed each one
			pool.AddCert(c)
		}
	}
	cfg.RootCAs = pool
	var tr *http.Transport
	if d, ok := http.DefaultTransport.(*http.Transport); ok {
		tr = d.Clone()
	} else {
		tr = &http.Transport{}
	}
	tr.Proxy = nil // the backend reaches the provider directly
	tr.TLSClientConfig = cfg
	return tr, caCerts, nil
}

// certificateBlock is the backend's CERTIFICATE_BLOCK.
var certificateBlock = regexp.MustCompile(`(?s)-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----`)

// readCAFile reads a CA file and returns its certificates' DER bytes.
func readCAFile(caFile string) ([][]byte, error) {
	b, err := os.ReadFile(caFile)
	if err != nil {
		reason := "it could not be opened"
		var pe *fs.PathError
		if errors.As(err, &pe) {
			reason = pe.Err.Error() // the system's reason, never the content
		}
		return nil, fmt.Errorf("%w: %s could not be read (%s)", ErrCAFile, caFile, reason)
	}
	// The backend's rules (caCertProblem in providerFetch.ts): a file it
	// refuses would stop the install after the build.
	if bytes.Contains(b, []byte("PRIVATE KEY")) {
		return nil, fmt.Errorf("%w: %s holds a private key: it must hold the CA certificate only", ErrCAFile, caFile)
	}
	blocks := certificateBlock.FindAll(b, -1)
	if len(blocks) == 0 {
		return nil, fmt.Errorf("%w: %s holds no certificate (no -----BEGIN CERTIFICATE----- block)", ErrCAFile, caFile)
	}
	var out [][]byte
	for _, blk := range blocks {
		p, _ := pem.Decode(blk)
		if p == nil {
			return nil, fmt.Errorf("%w: %s holds a certificate block that is not a valid certificate", ErrCAFile, caFile)
		}
		if _, err := x509.ParseCertificate(p.Bytes); err != nil {
			return nil, fmt.Errorf("%w: %s holds a certificate block that is not a valid certificate", ErrCAFile, caFile)
		}
		out = append(out, p.Bytes)
	}
	return out, nil
}

// certificateRefused reports whether err is a failed certificate check.
func certificateRefused(err error) bool {
	var cve *tls.CertificateVerificationError
	var ua x509.UnknownAuthorityError
	var he x509.HostnameError
	var ci x509.CertificateInvalidError
	return errors.As(err, &cve) || errors.As(err, &ua) || errors.As(err, &he) || errors.As(err, &ci)
}

// capRunes cuts s after max characters, never inside one (an invalid byte
// counts as one), and reports whether it cut.
func capRunes(s string, max int) (string, bool) {
	i := 0
	for n := 0; i < len(s); n++ {
		if n == max {
			return s[:i], true
		}
		_, w := utf8.DecodeRuneInString(s[i:])
		i += w
	}
	return s, false
}

// asciiOnly makes server-controlled text safe to print on a terminal: capped
// at max characters, and every character outside printable ASCII written as
// a Go escape (\x1b, \u202e, \U0001f600; an invalid byte as \xff). Unlike
// strconv.QuoteToASCII it adds no quotes and leaves " and \ alone, so a
// whole error message stays readable.
func asciiOnly(s string, max int) string {
	s, cut := capRunes(s, max)
	var b strings.Builder
	for len(s) > 0 {
		r, w := utf8.DecodeRuneInString(s)
		switch {
		case r == utf8.RuneError && w == 1:
			fmt.Fprintf(&b, `\x%02x`, s[0])
		case r >= 0x20 && r < 0x7f:
			b.WriteRune(r)
		case r < 0x10000:
			fmt.Fprintf(&b, `\u%04x`, r)
		default:
			fmt.Fprintf(&b, `\U%08x`, r)
		}
		s = s[w:]
	}
	if cut {
		b.WriteString("...")
	}
	return b.String()
}

// unreachable wraps a transport error, adding ErrUntrustedCertificate when
// the certificate check failed. The transport's text can quote the server
// (a certificate's names, a malformed header line), so it goes through
// asciiOnly; the sentinels stay testable with errors.Is.
func unreachable(err error) error {
	text := asciiOnly(err.Error(), maxShownTransport)
	if certificateRefused(err) {
		return fmt.Errorf("%w: %w: %s", ErrUnreachable, ErrUntrustedCertificate, text)
	}
	return fmt.Errorf("%w: %s", ErrUnreachable, text)
}

// redirectTarget names the host a redirect points at, never its path or
// query. The host is the server's text (url.Parse refuses only ASCII
// control bytes in it, and decodes percent-escapes), so it is capped by
// characters and quoted with every non-ASCII character escaped.
func redirectTarget(resp *http.Response) string {
	loc := resp.Header.Get("Location")
	if loc == "" {
		return "no address"
	}
	u, err := resp.Request.URL.Parse(loc)
	if err != nil || u.Host == "" {
		return "an unreadable address"
	}
	h, cut := capRunes(u.Host, maxShownHost)
	q := strconv.QuoteToASCII(h)
	if cut {
		q += "..."
	}
	return q
}

// fetchJSON GETs raw within timeout (body included) and returns at most
// maxFetchBody bytes. It follows no redirect and sends only Accept and a
// generic User-Agent. Errors never include the response body.
func fetchJSON(ctx context.Context, raw, caFile string, timeout time.Duration) ([]byte, error) {
	if err := checkFetchURL(raw); err != nil {
		return nil, err
	}
	tr, caCerts, err := transportFor(caFile)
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
	// Trust first: an answer over a path the console cannot take proves
	// nothing. (http:// on loopback has no TLS state.)
	if hostOnlyTrust(resp.TLS, caCerts) {
		return nil, ErrHostOnlyTrust
	}

	switch {
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return nil, fmt.Errorf("%w: %w", ErrBadAnswer, &StatusError{resp.StatusCode,
			fmt.Sprintf("it answered HTTP %d, a redirect to %s, which is not followed", resp.StatusCode, redirectTarget(resp))})
	case resp.StatusCode != http.StatusOK:
		return nil, fmt.Errorf("%w: %w", ErrBadAnswer, &StatusError{resp.StatusCode,
			fmt.Sprintf("it answered HTTP %d %s", resp.StatusCode, http.StatusText(resp.StatusCode))})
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

// installedCAFile is where the deploy script copies OIDC_CA_CERT_FILE, under
// the repository root; a backup restores it there.
const installedCAFile = "deploy/oidc/ca.pem"

// ResolveCAFile is the one rule for where OIDC_CA_CERT_FILE is read from, for
// the wizard, the unattended install and the deploy script alike: empty
// stays empty; a relative path is read from the repository root (never the
// working directory); when that file does not exist and the installed copy
// deploy/oidc/ca.pem does (a restore on another server), the copy is used and
// usedCopy is true. Neither: an ErrCAFile naming the configured path.
func ResolveCAFile(repoRoot, configured string) (path string, usedCopy bool, err error) {
	if configured == "" {
		return "", false, nil
	}
	path = configured
	if !filepath.IsAbs(path) {
		path = filepath.Join(repoRoot, path)
	}
	if _, err := os.Stat(path); err == nil || !errors.Is(err, fs.ErrNotExist) {
		return path, false, nil // there (or unreadable: the read says why)
	}
	cp := filepath.Join(repoRoot, filepath.FromSlash(installedCAFile))
	if _, err := os.Stat(cp); err == nil {
		return cp, true, nil
	}
	return "", false, fmt.Errorf("%w: %s does not exist (a relative path is read from %s)", ErrCAFile, configured, repoRoot)
}
