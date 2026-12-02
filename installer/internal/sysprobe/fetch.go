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
	// ErrCAFile: the CA file could not be read or holds no certificate
	// (nothing was sent), or it holds the provider's issuing intermediate
	// without the root that issued it (found once the handshake verified).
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
	// ErrHostOnlyTrust: the certificate verified, but no verified chain ends
	// in a root the console trusts (a certificate the distribution ships, or
	// a self-issued certificate of the CA file): this server trusts the
	// provider through something the console does not have. It stands
	// alone: callers test it first.
	ErrHostOnlyTrust = errors.New("this server trusts the provider through a certificate authority installed on this server, which the console does not use")
)

// StatusError is a non-200 answer's status; it comes with ErrBadAnswer.
// Redirect is set for a 3xx: where it points as the error shows it, already
// escaped and quoted (or "no address", "an unreadable address").
type StatusError struct {
	Status   int
	Redirect string
	text     string
}

func (e *StatusError) Error() string { return e.text }

// Fetched is FetchJSON's answer.
type Fetched struct {
	Body []byte
	// StoreUnknown: the provider's certificate verified, but no shipped-set
	// place gave a certificate (an unknown distribution, a minimal
	// container), so whether the console trusts it could not be checked.
	// Callers show one warning line.
	StoreUnknown bool
}

// shippedPlaces hold the public roots a distribution ships, which are what
// the console trusts (Node's bundled Mozilla roots); patterns for
// filepath.Glob, replaced in tests. The merged store
// (/etc/ssl/certs/ca-certificates.crt) is not one: it holds the roots an
// administrator added too. SSL_CERT_FILE and SSL_CERT_DIR are not read:
// they replace the store, they say nothing about what is public.
var shippedPlaces = []string{
	"/usr/share/ca-certificates/mozilla/*.crt",                      // Debian, Ubuntu
	"/usr/share/pki/ca-trust-source/ca-bundle.trust.p11-kit",        // RHEL, Fedora and relatives
	"/usr/share/ca-certificates/trust-source/mozilla.trust.p11-kit", // Arch
	"/usr/share/pki/trust/ca-certificates-mozilla.trust.p11-kit",    // openSUSE
}

// systemRoots is this host's certificate store (replaced in tests).
var systemRoots = x509.SystemCertPool

// maxShippedFile caps one shipped-set file; a larger one is skipped.
const maxShippedFile = 16 << 20

// readRegular returns a regular file's bytes (symlinks followed), or nil
// when it is not one, cannot be read or is larger than limit. Checked
// before opening, so a FIFO or a device never blocks the read.
func readRegular(p string, limit int64) []byte {
	fi, err := os.Stat(p)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > limit {
		return nil
	}
	f, err := os.Open(p)
	if err != nil {
		return nil
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(b)) > limit {
		return nil
	}
	return b
}

// pemCerts returns the DER bytes of every CERTIFICATE block in b, wherever
// they sit among other lines (a p11-kit trust file).
func pemCerts(b []byte) [][]byte {
	var out [][]byte
	for {
		var blk *pem.Block
		blk, b = pem.Decode(b)
		if blk == nil {
			return out
		}
		if blk.Type == "CERTIFICATE" {
			out = append(out, blk.Bytes)
		}
	}
}

// shippedSet is the distribution's shipped public roots, by raw bytes;
// empty when no place gives one.
func shippedSet() map[string]bool {
	set := map[string]bool{}
	for _, pat := range shippedPlaces {
		paths, _ := filepath.Glob(pat)
		for _, p := range paths {
			for _, der := range pemCerts(readRegular(p, maxShippedFile)) {
				set[string(der)] = true
			}
		}
	}
	return set
}

func holds(set [][]byte, raw []byte) bool {
	for _, c := range set {
		if bytes.Equal(c, raw) {
			return true
		}
	}
	return false
}

func selfIssued(c *x509.Certificate) bool { return bytes.Equal(c.RawSubject, c.RawIssuer) }

// judgeTrust passes when at least one chain the handshake verified ends in a
// root the console trusts: a self-issued certificate of the CA file, or a
// certificate of the distribution's shipped set. Otherwise: ErrCAFile when a
// chain ends in a CA-file certificate that is not self-issued (an
// intermediate: Go takes it as an anchor, the backend's TLS library does
// not), else ErrHostOnlyTrust. With no shipped set to compare with, it
// passes with storeUnknown, unless every chain ends in such an
// intermediate. No TLS state (http:// on loopback): nothing to judge.
func judgeTrust(cs *tls.ConnectionState, caFile string, caCerts [][]byte) (storeUnknown bool, err error) {
	if cs == nil {
		return false, nil
	}
	var roots []*x509.Certificate
	for _, chain := range cs.VerifiedChains {
		if len(chain) > 0 {
			roots = append(roots, chain[len(chain)-1])
		}
	}
	if len(roots) == 0 {
		return false, nil
	}
	caIntermediate := func(c *x509.Certificate) bool { return holds(caCerts, c.Raw) && !selfIssued(c) }
	for _, r := range roots {
		if holds(caCerts, r.Raw) && selfIssued(r) {
			return false, nil
		}
	}
	shipped := shippedSet()
	for _, r := range roots {
		switch {
		case len(shipped) == 0 && !caIntermediate(r):
			return true, nil
		case shipped[string(r.Raw)]:
			return false, nil
		}
	}
	for _, r := range roots {
		if caIntermediate(r) {
			return false, fmt.Errorf("%w: %s holds an intermediate certificate but not the root that issued it. Give the root certificate (the file may hold both).", ErrCAFile, caFile)
		}
	}
	return false, ErrHostOnlyTrust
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

// maxCAFile caps the CA file.
const maxCAFile = 1 << 20

// readCAFile reads a CA file and returns its certificates' DER bytes. It
// must be a regular file (symlinks followed) of at most 1 MiB, checked
// before opening, so a FIFO or a device (/dev/zero) never hangs the check.
func readCAFile(caFile string) ([][]byte, error) {
	unreadable := func(err error) error {
		reason := "it could not be opened"
		var pe *fs.PathError
		if errors.As(err, &pe) {
			reason = pe.Err.Error() // the system's reason, never the content
		}
		return fmt.Errorf("%w: %s could not be read (%s)", ErrCAFile, caFile, reason)
	}
	notRegular := fmt.Errorf("%w: %s is not a regular file", ErrCAFile, caFile)
	tooLarge := fmt.Errorf("%w: %s is larger than 1 MiB", ErrCAFile, caFile)
	fi, err := os.Stat(caFile)
	switch {
	case err != nil:
		return nil, unreadable(err)
	case !fi.Mode().IsRegular():
		return nil, notRegular
	case fi.Size() > maxCAFile:
		return nil, tooLarge
	}
	f, err := os.Open(caFile)
	if err != nil {
		return nil, unreadable(err)
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() { // the path changed after the check
		return nil, notRegular
	}
	b, err := io.ReadAll(io.LimitReader(f, maxCAFile+1))
	switch {
	case err != nil:
		return nil, unreadable(err)
	case len(b) > maxCAFile:
		return nil, tooLarge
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

// fetchDocument GETs raw within timeout (body included) and returns at most
// maxFetchBody bytes. It follows no redirect and sends only Accept and a
// generic User-Agent. Errors never include the response body.
func fetchDocument(ctx context.Context, raw, caFile string, timeout time.Duration) (Fetched, error) {
	if err := checkFetchURL(raw); err != nil {
		return Fetched{}, err
	}
	tr, caCerts, err := transportFor(caFile)
	if err != nil {
		return Fetched{}, err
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
		return Fetched{}, ErrURLNotAllowed
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "achilles-installer")

	resp, err := client.Do(req)
	if err != nil {
		return Fetched{}, unreachable(err)
	}
	defer resp.Body.Close()
	// Trust first: an answer over a path the console cannot take proves
	// nothing.
	storeUnknown, err := judgeTrust(resp.TLS, caFile, caCerts)
	if err != nil {
		return Fetched{}, err
	}

	switch {
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		to := redirectTarget(resp)
		return Fetched{}, fmt.Errorf("%w: %w", ErrBadAnswer, &StatusError{Status: resp.StatusCode, Redirect: to,
			text: fmt.Sprintf("it answered HTTP %d, a redirect to %s, which is not followed", resp.StatusCode, to)})
	case resp.StatusCode != http.StatusOK:
		return Fetched{}, fmt.Errorf("%w: %w", ErrBadAnswer, &StatusError{Status: resp.StatusCode,
			text: fmt.Sprintf("it answered HTTP %d %s", resp.StatusCode, http.StatusText(resp.StatusCode))})
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxFetchBody+1))
	if err != nil {
		return Fetched{}, unreachable(err)
	}
	if len(body) > maxFetchBody {
		return Fetched{}, fmt.Errorf("%w: its answer is larger than 1 MiB", ErrBadAnswer)
	}
	return Fetched{Body: body, StoreUnknown: storeUnknown}, nil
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
