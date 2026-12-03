package day2

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
)

// AuthSetting is one OIDC sign-in setting that achilles-installer auth shows
// and auth set changes, all in deploy.config.env.
type AuthSetting struct {
	Key   string // the key in deploy.config.env
	Label string // auth show's name for it
	// Flag is auth set's flag; empty for the client secret, which no flag
	// takes (it is read with no echo, or from standard input).
	Flag string
	Arg  string // the flag's value in the help
	Help string
	// Default is the backend's value when the setting is not set ("" = none).
	Default string
	// Required settings cannot be emptied.
	Required bool
	Field    func(*config.Config) *string
}

// AuthSettings are the sign-in settings in deploy.config.env's order.
var AuthSettings = []AuthSetting{
	{Key: "OIDC_ISSUER", Label: "issuer", Flag: "issuer", Arg: "URL", Required: true,
		Help: "the provider's issuer URL", Field: func(c *config.Config) *string { return &c.OIDCIssuer }},
	{Key: "OIDC_CLIENT_ID", Label: "client id", Flag: "client-id", Arg: "ID", Required: true,
		Help: "the client id registered at the provider", Field: func(c *config.Config) *string { return &c.OIDCClientID }},
	{Key: "OIDC_CLIENT_SECRET", Label: "client secret", Required: true,
		Field: func(c *config.Config) *string { return &c.OIDCClientSecret }},
	{Key: "OIDC_PROVIDER_NAME", Label: "provider name", Flag: "provider-name", Arg: "NAME", Default: "your organization",
		Help: "the name on the sign-in button", Field: func(c *config.Config) *string { return &c.OIDCProviderName }},
	{Key: "OIDC_SCOPES", Label: "scopes", Flag: "scopes", Arg: "LIST", Default: "openid profile email offline_access",
		Help: "space-separated scopes, openid among them", Field: func(c *config.Config) *string { return &c.OIDCScopes }},
	{Key: "OIDC_ROLE_CLAIM", Label: "role claim", Flag: "role-claim", Arg: "CLAIM", Default: "roles",
		Help: "the ID token claim that holds the roles", Field: func(c *config.Config) *string { return &c.OIDCRoleClaim }},
	{Key: "OIDC_ROLE_MAP", Label: "role map", Flag: "role-map", Arg: "MAP", Default: config.DefaultOIDCRoleMap,
		Help: "role=value pairs, comma-separated", Field: func(c *config.Config) *string { return &c.OIDCRoleMap }},
	{Key: "OIDC_ORG_ID", Label: "organization id", Flag: "org", Arg: "ID",
		Help: "the organization every user belongs to", Field: func(c *config.Config) *string { return &c.OIDCOrgID }},
	{Key: "OIDC_SESSION_IDLE_MINUTES", Label: "session idle minutes", Flag: "idle-minutes", Arg: "N", Default: "120",
		Help: "minutes without activity before a session ends", Field: func(c *config.Config) *string { return &c.OIDCSessionIdleMinutes }},
	{Key: "OIDC_SESSION_MAX_HOURS", Label: "session max hours", Flag: "max-hours", Arg: "N", Default: "12",
		Help: "hours a session lasts at most", Field: func(c *config.Config) *string { return &c.OIDCSessionMaxHours }},
	{Key: "OIDC_REVALIDATE_MINUTES", Label: "revalidate minutes", Flag: "revalidate-minutes", Arg: "N", Default: "60",
		Help: "minutes between re-checks of a user with the provider", Field: func(c *config.Config) *string { return &c.OIDCRevalidateMinutes }},
	{Key: "OIDC_LOGOUT", Label: "logout", Flag: "logout", Arg: "local|provider", Default: "local",
		Help: "whether sign-out also signs out at the provider", Field: func(c *config.Config) *string { return &c.OIDCLogout }},
	{Key: "OIDC_TOKEN_AUTH_METHOD", Label: "token auth method", Flag: "token-auth-method", Arg: "basic|post", Default: "basic",
		Help: "how the client secret is sent to the token endpoint", Field: func(c *config.Config) *string { return &c.OIDCTokenAuthMethod }},
	{Key: "OIDC_CA_CERT_FILE", Label: "CA file", Flag: "ca-file", Arg: "PATH",
		Help: "PEM file of the provider's private CA (\"\" removes it)", Field: func(c *config.Config) *string { return &c.OIDCCACertFile }},
}

// AuthChange is one sign-in setting whose value differs.
type AuthChange struct{ Key, Old, New string }

// AuthChanges lists the sign-in settings that differ between old and new,
// in the file's order.
func AuthChanges(old, new config.Config) []AuthChange {
	var out []AuthChange
	for _, s := range AuthSettings {
		if o, n := *s.Field(&old), *s.Field(&new); o != n {
			out = append(out, AuthChange{Key: s.Key, Old: o, New: n})
		}
	}
	return out
}

// OrgEntry is one organization id the install holds data for: rows in the
// database written under it, and whether integrations.json has a section
// for it. ID is data from the install, shown escaped, never interpreted.
type OrgEntry struct {
	ID       string
	Rows     int64
	Settings bool
}

// OrgReport is the backend's organization report (dist/scripts/orgReport.js).
type OrgReport struct {
	Organizations []OrgEntry
	UnscopedRows  int64 // rows written without an organization
}

// ErrOrgReportUnavailable: the report could not be run at all after Docker
// answered: the command could not be started, or it failed with no output
// (an image older than the script; Node's "Cannot find module" goes to
// standard error, which is not read).
var ErrOrgReportUnavailable = errors.New("the organization report could not be run")

// ErrDockerNotAnswering: `docker compose ps` itself failed, so nothing else
// was asked.
var ErrDockerNotAnswering = errors.New("docker compose ps failed")

// ErrBackendImageMissing: the backend is not running and its image is not on
// this server (or Compose could not name it). The report is not run: Compose
// would build the image.
var ErrBackendImageMissing = errors.New("the backend image is not on this server")

// ErrOrgReportTimeout: the report's docker calls did not finish within their
// shared deadline.
var ErrOrgReportTimeout = errors.New("the organization report did not finish in time")

// OrgReportError is a report that ran but gave no usable answer. Category is
// the report's own error category when it is a known one, else
// "unreadable answer".
type OrgReportError struct{ Category string }

func (e *OrgReportError) Error() string {
	return "the organization report gave no usable answer (" + e.Category + ")"
}

// orgReportCommand runs the report inside the backend image.
var orgReportCommand = []string{"backend", "node", "dist/scripts/orgReport.js"}

// orgReportTimeout is the deadline the report's docker calls share.
func orgReportTimeout(d Deps) time.Duration {
	if d.OrgReportTimeout > 0 {
		return d.OrgReportTimeout
	}
	return 2 * time.Minute
}

// composeSession is the part of reading a script's answer from the backend
// that ReadOrgReport and the break-glass commands share: standard output
// alone, one deadline over all the docker calls, and the question whether the
// backend runs.
type composeSession struct {
	ctx        context.Context // the caller's
	rctx       context.Context // the caller's, with the deadline
	cancel     context.CancelFunc
	sc         StdoutCmd
	file       string
	timeoutErr error
}

// newComposeSession starts the deadline. Its error is the runner's, when it
// cannot read standard output alone. The caller defers cs.cancel().
func newComposeSession(ctx context.Context, d Deps, limit time.Duration, timeoutErr error) (*composeSession, error) {
	sc, ok := d.Cmd.(StdoutCmd)
	if !ok {
		return nil, errors.New("this command runner cannot read a program's standard output alone")
	}
	rctx, cancel := context.WithTimeout(ctx, limit)
	return &composeSession{ctx: ctx, rctx: rctx, cancel: cancel, sc: sc, file: d.composeFile(), timeoutErr: timeoutErr}, nil
}

func (s *composeSession) docker(args ...string) ([]byte, error) {
	return s.sc.RunStdout(s.rctx, "docker", args...)
}

func (s *composeSession) compose(args ...string) ([]byte, error) {
	return s.docker(append([]string{"compose", "-f", s.file}, args...)...)
}

// ended is the caller's cancel or the deadline, whichever ended the call.
func (s *composeSession) ended() error {
	switch {
	case s.ctx.Err() != nil:
		return s.ctx.Err()
	case s.rctx.Err() != nil:
		return s.timeoutErr
	}
	return nil
}

// backendRunning asks `compose ps` whether the backend service runs. A failed
// ps is ErrDockerNotAnswering; a cancel or the deadline is returned as such.
func (s *composeSession) backendRunning() (bool, error) {
	ps, err := s.compose("ps", "--format", "json")
	if e := s.ended(); e != nil {
		return false, e
	}
	if err != nil {
		return false, ErrDockerNotAnswering
	}
	svcs, _ := parsePS(ps)
	for _, sv := range svcs {
		if sv.Service == "backend" && sv.State == "running" {
			return true, nil
		}
	}
	return false, nil
}

// requireBackendImage looks for the backend image on this server without
// asking Compose to make it (Compose's run has no --no-build): a failing
// `config --images` (a broken compose or env file) cannot be told apart
// cheaply from an install that never built its image, so both are
// ErrBackendImageMissing, and install or upgrade mends both.
func (s *composeSession) requireBackendImage() error {
	names, err := s.compose("config", "--images", "backend")
	if e := s.ended(); e != nil {
		return e
	}
	image := strings.TrimSpace(string(names))
	if err != nil || image == "" || strings.ContainsAny(image, "\r\n") {
		return ErrBackendImageMissing
	}
	_, err = s.docker("image", "inspect", "--format", "{{.Id}}", "--", image)
	if e := s.ended(); e != nil {
		return e
	}
	if err != nil {
		return ErrBackendImageMissing
	}
	return nil
}

// ReadOrgReport asks the install which organizations it holds data for, by
// running the report inside the backend container: `exec -T` when the
// backend runs, else `run --rm --no-deps --pull never -T`, and only once
// `config --images` and `docker image inspect` have found the backend image
// on this server (Compose's run has no --no-build: it would build a missing
// image). The report is read-only and runs no migration. Only standard
// output is read (d.Cmd must be a StdoutCmd). All the calls share one
// deadline (orgReportTimeout); a cancel of ctx is returned as ctx's error.
func ReadOrgReport(ctx context.Context, d Deps) (OrgReport, error) {
	cs, err := newComposeSession(ctx, d, orgReportTimeout(d), ErrOrgReportTimeout)
	if err != nil {
		return OrgReport{}, err
	}
	defer cs.cancel()
	compose, ended := cs.compose, cs.ended

	running, err := cs.backendRunning()
	if err != nil {
		return OrgReport{}, err
	}
	args := append([]string{"exec", "-T"}, orgReportCommand...)
	if !running {
		if err := cs.requireBackendImage(); err != nil {
			return OrgReport{}, err
		}
		args = append([]string{"run", "--rm", "--no-deps", "--pull", "never", "-T"}, orgReportCommand...)
	}
	out, err := compose(args...)
	if e := ended(); e != nil {
		return OrgReport{}, e
	}
	var exit interface{ ExitCode() int }
	switch {
	case err != nil && !errors.As(err, &exit): // could not be started
		return OrgReport{}, ErrOrgReportUnavailable
	case err != nil && strings.TrimSpace(string(out)) == "":
		return OrgReport{}, ErrOrgReportUnavailable
	}
	rep, perr := ParseOrgReport(out)
	if perr == nil && err != nil {
		// A usable answer from a report that failed: not trusted.
		return OrgReport{}, &OrgReportError{Category: "unreadable answer"}
	}
	return rep, perr
}

// ParseOrgReport reads the report's one line of JSON. Anything else (no
// line, two lines, another shape, wrong types, a negative or fractional
// count, ok not exactly true) is an *OrgReportError.
func ParseOrgReport(out []byte) (OrgReport, error) {
	unreadable := &OrgReportError{Category: "unreadable answer"}
	s := strings.TrimSuffix(strings.TrimSuffix(string(out), "\n"), "\r")
	if strings.TrimSpace(s) == "" || strings.ContainsAny(s, "\r\n") {
		return OrgReport{}, unreadable
	}
	var raw struct {
		OK            *bool   `json:"ok"`
		Error         *string `json:"error"`
		Organizations *[]struct {
			ID       *string `json:"id"`
			Rows     *int64  `json:"rows"`
			Settings *bool   `json:"settings"`
		} `json:"organizations"`
		UnscopedRows *int64 `json:"unscopedRows"`
	}
	if err := json.Unmarshal([]byte(s), &raw); err != nil {
		return OrgReport{}, unreadable
	}
	if raw.OK == nil || !*raw.OK {
		if raw.Error != nil {
			switch *raw.Error {
			case "database_unreadable", "settings_unreadable", "unexpected":
				return OrgReport{}, &OrgReportError{Category: *raw.Error}
			}
		}
		return OrgReport{}, unreadable
	}
	if raw.Organizations == nil || raw.UnscopedRows == nil || *raw.UnscopedRows < 0 {
		return OrgReport{}, unreadable
	}
	rep := OrgReport{Organizations: []OrgEntry{}, UnscopedRows: *raw.UnscopedRows}
	for _, o := range *raw.Organizations {
		if o.ID == nil || o.Rows == nil || o.Settings == nil || *o.Rows < 0 {
			return OrgReport{}, unreadable
		}
		rep.Organizations = append(rep.Organizations, OrgEntry{ID: *o.ID, Rows: *o.Rows, Settings: *o.Settings})
	}
	return rep, nil
}

// WriteResult is what WriteAuthConfig did.
type WriteResult struct {
	Wrote  bool // the file was replaced
	Backup bool // path+".bak" was written from the previous file
}

// WriteAuthConfig writes c to path (atomically, mode 0600). Content byte for
// byte the file's own writes nothing. With backup, the previous file is
// first kept as path+".bak" (mode 0600, replacing an older one, never
// written through a link): the .bak means "the settings the install last
// ran with", so the caller passes backup only when the file's sign-in mode
// is the installed one; otherwise an existing .bak is left as it is. Both
// files hold the client secret.
func WriteAuthConfig(path string, c config.Config, backup bool) (WriteResult, error) {
	var r WriteResult
	b, err := os.ReadFile(path)
	if err != nil {
		return r, err
	}
	if bytes.Equal(b, c.Render()) {
		return r, nil
	}
	if backup {
		if err := writeBackup(path, b); err != nil {
			return r, err
		}
		r.Backup = true
	}
	if err := c.Write(path); err != nil {
		return r, err
	}
	r.Wrote = true
	return r, nil
}

// writeBackup writes b to path+".bak" through a temporary file and a rename.
func writeBackup(path string, b []byte) error {
	// The temporary name matches .gitignore's .deploy.config.env.* pattern.
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".bak-")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // no-op after the rename
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path+".bak")
}
