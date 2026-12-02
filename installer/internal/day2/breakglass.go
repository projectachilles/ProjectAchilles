package day2

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// BreakGlass is a one-time link that opens a break-glass administrator
// session (dist/scripts/breakGlass.js). The URL holds the credential: it is
// printed on standard output and nowhere else, and no error carries it.
type BreakGlass struct {
	URL            string
	ExpiresAt      time.Time // when the link stops working
	SessionMinutes int       // how long the session it opens lasts
}

// EndResult is what ending the break-glass sessions did.
type EndResult struct {
	Ended          int // open sessions ended
	LinksCancelled int // unused links cancelled
}

// ErrBackendNotRunning: the backend does not run. The script needs the
// running console (a link is no use without it), so nothing else is asked and
// nothing is started: `run` would start a container beside a stopped stack.
var ErrBackendNotRunning = errors.New("the backend is not running")

// ErrBreakGlassUnavailable: the script could not be run at all after Docker
// answered: the command could not be started, or it failed with no output (an
// image older than the script).
var ErrBreakGlassUnavailable = errors.New("the break-glass script could not be run")

// ErrBreakGlassTimeout: the docker calls did not finish within their shared
// deadline.
var ErrBreakGlassTimeout = errors.New("the break-glass script did not finish in time")

// BreakGlassError is a script that ran but gave no usable answer. Category is
// the script's own error category when it is a known one, else "unreadable
// answer". It never holds the script's output.
type BreakGlassError struct{ Category string }

func (e *BreakGlassError) Error() string {
	return "the break-glass script gave no usable answer (" + e.Category + ")"
}

var unreadableBreakGlass = &BreakGlassError{Category: "unreadable answer"}

// breakGlassScript runs inside the running backend container.
var breakGlassScript = []string{"backend", "node", "dist/scripts/breakGlass.js"}

// breakGlassTimeout is the deadline the docker calls share.
func breakGlassTimeout(d Deps) time.Duration {
	if d.BreakGlassTimeout > 0 {
		return d.BreakGlassTimeout
	}
	return time.Minute
}

// BreakGlassLink asks the running backend for a one-time break-glass link
// (`compose exec -T backend node dist/scripts/breakGlass.js`). The link is
// checked to be this install's: https, d.Host lower-cased, the break-glass
// path and a 43-character token.
func BreakGlassLink(ctx context.Context, d Deps) (BreakGlass, error) {
	out, failed, err := runBreakGlass(ctx, d)
	if err != nil {
		return BreakGlass{}, err
	}
	return parseBreakGlassLink(out, failed, d.Host)
}

// EndBreakGlass ends every open break-glass session and cancels the unused
// links (`… breakGlass.js --end`), through the running backend.
func EndBreakGlass(ctx context.Context, d Deps) (EndResult, error) {
	out, failed, err := runBreakGlass(ctx, d, "--end")
	if err != nil {
		return EndResult{}, err
	}
	return parseEndResult(out, failed)
}

// runBreakGlass runs the script with extra in the running backend. Only
// standard output is read. failed is whether the script exited non-zero.
func runBreakGlass(ctx context.Context, d Deps, extra ...string) (out []byte, failed bool, err error) {
	cs, err := newComposeSession(ctx, d, breakGlassTimeout(d), ErrBreakGlassTimeout)
	if err != nil {
		return nil, false, err
	}
	defer cs.cancel()
	running, err := cs.backendRunning()
	if err != nil {
		return nil, false, err
	}
	if !running {
		return nil, false, ErrBackendNotRunning
	}
	args := append([]string{"exec", "-T"}, breakGlassScript...)
	out, err = cs.compose(append(args, extra...)...)
	if e := cs.ended(); e != nil {
		return nil, false, e
	}
	var exit interface{ ExitCode() int }
	switch {
	case err != nil && !errors.As(err, &exit): // could not be started
		return nil, false, ErrBreakGlassUnavailable
	case err != nil && strings.TrimSpace(string(out)) == "":
		return nil, false, ErrBreakGlassUnavailable
	}
	return out, err != nil, nil
}

// breakGlassObject is the script's one line, every field optional so the
// parsers can tell what is missing.
type breakGlassObject struct {
	OK             *bool   `json:"ok"`
	Error          *string `json:"error"`
	URL            *string `json:"url"`
	ExpiresAt      *string `json:"expiresAt"`
	SessionMinutes *int64  `json:"sessionMinutes"`
	Ended          *int64  `json:"ended"`
	LinksCancelled *int64  `json:"linksCancelled"`
}

// readBreakGlass reads the script's one line of JSON. A failure answer (ok
// not true) returns the script's own category when it is a known one, else
// "unreadable answer". An ok-true answer from a script that exited non-zero
// is not trusted.
func readBreakGlass(out []byte, failed bool) (breakGlassObject, error) {
	var raw breakGlassObject
	s := strings.TrimSuffix(strings.TrimSuffix(string(out), "\n"), "\r")
	if strings.TrimSpace(s) == "" || strings.ContainsAny(s, "\r\n") {
		return raw, unreadableBreakGlass
	}
	if err := json.Unmarshal([]byte(s), &raw); err != nil {
		return raw, unreadableBreakGlass
	}
	if raw.OK == nil || !*raw.OK {
		if raw.Error != nil {
			switch *raw.Error {
			case "not_oidc", "not_ready", "database_unreadable", "unexpected":
				return raw, &BreakGlassError{Category: *raw.Error}
			}
		}
		return raw, unreadableBreakGlass
	}
	if failed {
		return raw, unreadableBreakGlass
	}
	return raw, nil
}

// tokenLength is the length of a break-glass token (32 bytes, base64url).
const tokenLength = 43

func parseBreakGlassLink(out []byte, failed bool, host string) (BreakGlass, error) {
	raw, err := readBreakGlass(out, failed)
	if err != nil {
		return BreakGlass{}, err
	}
	if raw.URL == nil || raw.ExpiresAt == nil || raw.SessionMinutes == nil || *raw.SessionMinutes <= 0 ||
		!thisInstallsLink(*raw.URL, host) {
		return BreakGlass{}, unreadableBreakGlass
	}
	at, perr := time.Parse(time.RFC3339Nano, *raw.ExpiresAt)
	if perr != nil {
		return BreakGlass{}, unreadableBreakGlass
	}
	return BreakGlass{URL: *raw.URL, ExpiresAt: at, SessionMinutes: int(*raw.SessionMinutes)}, nil
}

func parseEndResult(out []byte, failed bool) (EndResult, error) {
	raw, err := readBreakGlass(out, failed)
	if err != nil {
		return EndResult{}, err
	}
	if raw.Ended == nil || raw.LinksCancelled == nil || *raw.Ended < 0 || *raw.LinksCancelled < 0 {
		return EndResult{}, unreadableBreakGlass
	}
	return EndResult{Ended: int(*raw.Ended), LinksCancelled: int(*raw.LinksCancelled)}, nil
}

// thisInstallsLink reports whether url is exactly
// https://<host, lower-cased>/api/auth/break-glass?t=<43 base64url characters>.
func thisInstallsLink(url, host string) bool {
	if strings.TrimSpace(host) == "" {
		return false
	}
	prefix := "https://" + strings.ToLower(host) + "/api/auth/break-glass?t="
	tok, ok := strings.CutPrefix(url, prefix)
	if !ok || len(tok) != tokenLength {
		return false
	}
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}
