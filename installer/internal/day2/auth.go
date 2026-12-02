package day2

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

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

// ErrOrgReportUnavailable: the report could not be run at all, because the
// command could not be started or the backend image predates the script.
var ErrOrgReportUnavailable = errors.New("the organization report could not be run")

// OrgReportError is a report that ran but gave no usable answer. Category is
// the report's own error category when it is a known one, else
// "unreadable answer".
type OrgReportError struct{ Category string }

func (e *OrgReportError) Error() string {
	return "the organization report gave no usable answer (" + e.Category + ")"
}

// orgReportCommand runs the report inside the backend image.
var orgReportCommand = []string{"backend", "node", "dist/scripts/orgReport.js"}

// ReadOrgReport asks the install which organizations it holds data for, by
// running the report inside the backend container: `exec -T` when the
// backend runs, else `run --rm --no-deps -T`. The report is read-only and
// runs no migration. Only standard output is read (d.Cmd must be a
// StdoutCmd).
func ReadOrgReport(ctx context.Context, d Deps) (OrgReport, error) {
	sc, ok := d.Cmd.(StdoutCmd)
	if !ok {
		return OrgReport{}, errors.New("this command runner cannot read a program's standard output alone")
	}
	compose := func(args ...string) ([]byte, error) {
		return sc.RunStdout(ctx, "docker", append([]string{"compose", "-f", d.composeFile()}, args...)...)
	}
	running := false
	if ps, err := compose("ps", "--format", "json"); err == nil {
		svcs, _ := parsePS(ps)
		for _, s := range svcs {
			if s.Service == "backend" && s.State == "running" {
				running = true
			}
		}
	}
	args := append([]string{"run", "--rm", "--no-deps", "-T"}, orgReportCommand...)
	if running {
		args = append([]string{"exec", "-T"}, orgReportCommand...)
	}
	out, err := compose(args...)
	if ctx.Err() != nil {
		return OrgReport{}, ctx.Err()
	}
	var exit interface{ ExitCode() int }
	switch {
	case err != nil && !errors.As(err, &exit): // could not be started
		return OrgReport{}, ErrOrgReportUnavailable
	case err != nil && strings.TrimSpace(string(out)) == "",
		bytes.Contains(out, []byte("Cannot find module")), bytes.Contains(out, []byte("ERR_MODULE_NOT_FOUND")):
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

// WriteAuthConfig keeps the file at path as path+".bak" (mode 0600, replacing
// an older one, never written through a link) and then writes c to path
// (atomically, mode 0600). Both hold the client secret.
func WriteAuthConfig(path string, c config.Config) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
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
	if err := os.Rename(tmp.Name(), path+".bak"); err != nil {
		return err
	}
	return c.Write(path)
}
