package day2

import (
	"os"
	"path/filepath"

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
