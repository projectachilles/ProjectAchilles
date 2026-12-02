// Package config reads and writes deploy.config.env, the file that
// scripts/deploy-server.sh sources with `set -a; . file`. The writer is
// bash-safe (every value single-quoted); the reader is a small parser, never
// bash exec.
package config

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// Config mirrors every key in deploy.config.env.example plus the on-prem
// installer keys.
type Config struct {
	AchillesDomain   string
	ACMEEmail        string
	OrganizationName string

	TLSMode     string
	CaddyBindIP string
	LANSubnets  string // comma-separated CIDRs
	CAZone      string
	CAIncludeIP bool
	CARotate    bool // replace an existing CA whose constraints differ (endpoints must re-trust)
	HostsEntry  bool

	CaddyDNSProvider string
	CaddyDNSModule   string
	CaddyDNSToken    string

	ClerkPublishableKey string
	ClerkSecretKey      string
	AdminEmail          string // first admin: invited (or promoted) through the Clerk API

	// Sign-in mode. AuthMode is "", "clerk" or "oidc"; the OIDC fields are
	// written only when set, and kept (unvalidated) when the mode is Clerk.
	AuthMode               string
	OIDCIssuer             string
	OIDCClientID           string
	OIDCClientSecret       string
	OIDCProviderName       string
	OIDCScopes             string
	OIDCRoleClaim          string
	OIDCRoleMap            string
	OIDCOrgID              string
	OIDCSessionIdleMinutes string
	OIDCSessionMaxHours    string
	OIDCRevalidateMinutes  string
	OIDCLogout             string
	OIDCTokenAuthMethod    string
	OIDCCACertFile         string

	SessionSecret    string
	EncryptionSecret string
	CLIAuthSecret    string

	ESMode                    string
	ElasticsearchCloudID      string
	ElasticsearchAPIKey       string
	ElasticsearchIndexPattern string
	SeedES                    string

	TestsRepoURL    string
	TestsRepoBranch string
	AgentRepoURL    string
	AgentRepoBranch string
	GithubToken     string

	DOAPIToken          string
	DORegion            string
	DOSize              string
	DOImage             string
	DODropletName       string
	DOSSHKeyFingerprint string
	DOManageDNS         string

	SSHUser   string
	SSHHost   string
	SSHPort   string
	RemoteDir string

	extra     map[string]string // unknown keys, preserved on Write
	extraKeys []string          // their first-seen order
}

// Problem is a validation failure; Key is the env-var name.
type Problem struct{ Key, Message string }

// field is one row of the single key<->field mapping table. Exactly one of
// s / b is set.
type field struct {
	key string
	s   func(*Config) *string
	b   func(*Config) *bool
	// skipEmpty: an empty value writes no line (the sign-in keys, so a config
	// that never sets them is written byte for byte as before they existed).
	skipEmpty bool
}

func str(key string, f func(*Config) *string) field { return field{key: key, s: f} }
func opt(key string, f func(*Config) *string) field {
	return field{key: key, s: f, skipEmpty: true}
}
func boo(key string, f func(*Config) *bool) field { return field{key: key, b: f} }

// fields is the ONLY place keys map to struct fields. Order = the order of
// deploy.config.env.example, which is the order Write emits.
var fields = []field{
	str("ACHILLES_DOMAIN", func(c *Config) *string { return &c.AchillesDomain }),
	str("ACME_EMAIL", func(c *Config) *string { return &c.ACMEEmail }),
	str("ORGANIZATION_NAME", func(c *Config) *string { return &c.OrganizationName }),
	str("TLS_MODE", func(c *Config) *string { return &c.TLSMode }),
	str("CADDY_BIND_IP", func(c *Config) *string { return &c.CaddyBindIP }),
	str("LAN_SUBNETS", func(c *Config) *string { return &c.LANSubnets }),
	str("CA_ZONE", func(c *Config) *string { return &c.CAZone }),
	boo("CA_INCLUDE_IP", func(c *Config) *bool { return &c.CAIncludeIP }),
	boo("CA_ROTATE", func(c *Config) *bool { return &c.CARotate }),
	boo("HOSTS_ENTRY", func(c *Config) *bool { return &c.HostsEntry }),
	str("CADDY_DNS_PROVIDER", func(c *Config) *string { return &c.CaddyDNSProvider }),
	str("CADDY_DNS_MODULE", func(c *Config) *string { return &c.CaddyDNSModule }),
	str("CADDY_DNS_TOKEN", func(c *Config) *string { return &c.CaddyDNSToken }),
	str("CLERK_PUBLISHABLE_KEY", func(c *Config) *string { return &c.ClerkPublishableKey }),
	str("CLERK_SECRET_KEY", func(c *Config) *string { return &c.ClerkSecretKey }),
	str("ADMIN_EMAIL", func(c *Config) *string { return &c.AdminEmail }),
	opt("AUTH_MODE", func(c *Config) *string { return &c.AuthMode }),
	opt("OIDC_ISSUER", func(c *Config) *string { return &c.OIDCIssuer }),
	opt("OIDC_CLIENT_ID", func(c *Config) *string { return &c.OIDCClientID }),
	opt("OIDC_CLIENT_SECRET", func(c *Config) *string { return &c.OIDCClientSecret }),
	opt("OIDC_PROVIDER_NAME", func(c *Config) *string { return &c.OIDCProviderName }),
	opt("OIDC_SCOPES", func(c *Config) *string { return &c.OIDCScopes }),
	opt("OIDC_ROLE_CLAIM", func(c *Config) *string { return &c.OIDCRoleClaim }),
	opt("OIDC_ROLE_MAP", func(c *Config) *string { return &c.OIDCRoleMap }),
	opt("OIDC_ORG_ID", func(c *Config) *string { return &c.OIDCOrgID }),
	opt("OIDC_SESSION_IDLE_MINUTES", func(c *Config) *string { return &c.OIDCSessionIdleMinutes }),
	opt("OIDC_SESSION_MAX_HOURS", func(c *Config) *string { return &c.OIDCSessionMaxHours }),
	opt("OIDC_REVALIDATE_MINUTES", func(c *Config) *string { return &c.OIDCRevalidateMinutes }),
	opt("OIDC_LOGOUT", func(c *Config) *string { return &c.OIDCLogout }),
	opt("OIDC_TOKEN_AUTH_METHOD", func(c *Config) *string { return &c.OIDCTokenAuthMethod }),
	opt("OIDC_CA_CERT_FILE", func(c *Config) *string { return &c.OIDCCACertFile }),
	str("SESSION_SECRET", func(c *Config) *string { return &c.SessionSecret }),
	str("ENCRYPTION_SECRET", func(c *Config) *string { return &c.EncryptionSecret }),
	str("CLI_AUTH_SECRET", func(c *Config) *string { return &c.CLIAuthSecret }),
	str("ES_MODE", func(c *Config) *string { return &c.ESMode }),
	str("ELASTICSEARCH_CLOUD_ID", func(c *Config) *string { return &c.ElasticsearchCloudID }),
	str("ELASTICSEARCH_API_KEY", func(c *Config) *string { return &c.ElasticsearchAPIKey }),
	str("ELASTICSEARCH_INDEX_PATTERN", func(c *Config) *string { return &c.ElasticsearchIndexPattern }),
	str("SEED_ES", func(c *Config) *string { return &c.SeedES }),
	str("TESTS_REPO_URL", func(c *Config) *string { return &c.TestsRepoURL }),
	str("TESTS_REPO_BRANCH", func(c *Config) *string { return &c.TestsRepoBranch }),
	str("AGENT_REPO_URL", func(c *Config) *string { return &c.AgentRepoURL }),
	str("AGENT_REPO_BRANCH", func(c *Config) *string { return &c.AgentRepoBranch }),
	str("GITHUB_TOKEN", func(c *Config) *string { return &c.GithubToken }),
	str("DO_API_TOKEN", func(c *Config) *string { return &c.DOAPIToken }),
	str("DO_REGION", func(c *Config) *string { return &c.DORegion }),
	str("DO_SIZE", func(c *Config) *string { return &c.DOSize }),
	str("DO_IMAGE", func(c *Config) *string { return &c.DOImage }),
	str("DO_DROPLET_NAME", func(c *Config) *string { return &c.DODropletName }),
	str("DO_SSH_KEY_FINGERPRINT", func(c *Config) *string { return &c.DOSSHKeyFingerprint }),
	str("DO_MANAGE_DNS", func(c *Config) *string { return &c.DOManageDNS }),
	str("SSH_USER", func(c *Config) *string { return &c.SSHUser }),
	str("SSH_HOST", func(c *Config) *string { return &c.SSHHost }),
	str("SSH_PORT", func(c *Config) *string { return &c.SSHPort }),
	str("REMOTE_DIR", func(c *Config) *string { return &c.RemoteDir }),
}

func lookup(key string) (field, bool) {
	for _, f := range fields {
		if f.key == key {
			return f, true
		}
	}
	return field{}, false
}

// SetExtra records a key not in the mapping table; it is written after the
// known keys.
func (c *Config) SetExtra(key, val string) {
	if c.extra == nil {
		c.extra = map[string]string{}
	}
	if _, ok := c.extra[key]; !ok {
		c.extraKeys = append(c.extraKeys, key)
	}
	c.extra[key] = val
}

// Extra returns a preserved unknown key's value ("" if absent).
func (c Config) Extra(key string) string { return c.extra[key] }

// Load parses a deploy.config.env (quoted or the unquoted example format).
func Load(path string) (Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	pairs, err := parse(string(data))
	if err != nil {
		return Config{}, fmt.Errorf("%s: %w", path, err)
	}
	var c Config
	for _, p := range pairs {
		f, ok := lookup(p[0])
		switch {
		case !ok:
			c.SetExtra(p[0], p[1])
		case f.s != nil:
			*f.s(&c) = p[1]
		default:
			*f.b(&c) = strings.EqualFold(strings.TrimSpace(p[1]), "true")
		}
	}
	return c, nil
}

// Write atomically writes the file (mode 0600): Render's bytes.
func (c Config) Write(path string) error {
	b := c.Render()
	tmp, err := os.CreateTemp(filepath.Dir(path), ".deploy.config.env.*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // no-op after successful rename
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
	return os.Rename(tmp.Name(), path)
}

// Render is the file Write writes: known keys in example order, each
// single-quoted, then preserved unknown keys.
func (c Config) Render() []byte {
	var sb strings.Builder
	sb.WriteString("# Generated by achilles-installer. Sourced by bash (set -a; . file). Contains secrets.\n")
	for _, f := range fields {
		var v string
		if f.s != nil {
			v = *f.s(&c)
		} else if *f.b(&c) {
			v = "true"
		} else {
			v = "false"
		}
		if f.skipEmpty && v == "" {
			continue
		}
		sb.WriteString(f.key + "=" + shQuote(v) + "\n")
	}
	for _, k := range c.extraKeys {
		sb.WriteString(k + "=" + shQuote(c.extra[k]) + "\n")
	}
	return []byte(sb.String())
}

func shQuote(v string) string { return "'" + strings.ReplaceAll(v, "'", `'\''`) + "'" }

// parse handles KEY=value, KEY='...', KEY="...", concatenated segments,
// optional `export`, and # comments (full-line and trailing after whitespace).
func parse(s string) ([][2]string, error) {
	var out [][2]string
	i, n := 0, len(s)
	for i < n {
		// skip leading blanks / blank lines
		for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') {
			i++
		}
		if i >= n {
			break
		}
		if s[i] == '#' {
			for i < n && s[i] != '\n' {
				i++
			}
			continue
		}
		lineStart := i
		start := i
		for i < n && isKeyChar(s[i], i == start) {
			i++
		}
		key := s[start:i]
		if key == "export" && i < n && (s[i] == ' ' || s[i] == '\t') {
			for i < n && (s[i] == ' ' || s[i] == '\t') {
				i++
			}
			start = i
			for i < n && isKeyChar(s[i], i == start) {
				i++
			}
			key = s[start:i]
		}
		if key == "" || i >= n || s[i] != '=' {
			return nil, fmt.Errorf("line %d: expected KEY=value", 1+strings.Count(s[:lineStart], "\n"))
		}
		i++ // '='
		var val strings.Builder
	value:
		for i < n {
			switch ch := s[i]; {
			case ch == '\'':
				j := strings.IndexByte(s[i+1:], '\'')
				if j < 0 {
					return nil, fmt.Errorf("key %s: unterminated single quote", key)
				}
				val.WriteString(s[i+1 : i+1+j])
				i += j + 2
			case ch == '"':
				i++
				closed := false
				for i < n {
					if s[i] == '"' {
						i++
						closed = true
						break
					}
					if s[i] == '\\' && i+1 < n && strings.IndexByte("\"\\$`\n", s[i+1]) >= 0 {
						if s[i+1] != '\n' {
							val.WriteByte(s[i+1])
						}
						i += 2
						continue
					}
					val.WriteByte(s[i])
					i++
				}
				if !closed {
					return nil, fmt.Errorf("key %s: unterminated double quote", key)
				}
			case ch == '\\' && i+1 < n:
				if s[i+1] != '\n' {
					val.WriteByte(s[i+1])
				}
				i += 2
			case ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r':
				break value
			default:
				val.WriteByte(ch)
				i++
			}
		}
		// rest of line: only whitespace or a # comment is legal
		for i < n && s[i] != '\n' {
			if s[i] == '#' {
				for i < n && s[i] != '\n' {
					i++
				}
				break
			}
			if s[i] != ' ' && s[i] != '\t' && s[i] != '\r' {
				return nil, fmt.Errorf("key %s: unexpected text after value", key)
			}
			i++
		}
		out = append(out, [2]string{key, val.String()})
	}
	return out, nil
}

func isKeyChar(b byte, first bool) bool {
	return b == '_' || (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (!first && b >= '0' && b <= '9')
}

// Validate mirrors scripts/deploy-server.sh section 2. Empty TLS_MODE / ES_MODE
// take the engine defaults (acme-http / self). byo cert-file checks are the
// engine's job.
func (c Config) Validate() []Problem {
	var ps []Problem
	req := func(key, val, what string) {
		if strings.TrimSpace(val) == "" {
			ps = append(ps, Problem{key, what + " is required"})
		}
	}
	req("ACHILLES_DOMAIN", c.AchillesDomain, "Public domain")
	switch c.AuthMode {
	case "", "clerk", "oidc":
	default:
		ps = append(ps, Problem{"AUTH_MODE", `AUTH_MODE must be "clerk" or "oidc"`})
	}
	if c.IsOIDC() {
		ps = append(ps, c.validateOIDC()...)
	} else {
		req("CLERK_PUBLISHABLE_KEY", c.ClerkPublishableKey, "Clerk publishable key")
		req("CLERK_SECRET_KEY", c.ClerkSecretKey, "Clerk secret key")
	}
	if e := strings.TrimSpace(c.AdminEmail); e != "" && !strings.Contains(e, "@") {
		ps = append(ps, Problem{"ADMIN_EMAIL", fmt.Sprintf("ADMIN_EMAIL %q is not an email address", e)})
	}

	switch tls := orDefault(c.TLSMode, "acme-http"); tls {
	case "acme-http":
		req("ACME_EMAIL", c.ACMEEmail, "Email for Let's Encrypt")
	case "acme-dns":
		req("ACME_EMAIL", c.ACMEEmail, "Email for Let's Encrypt")
		req("CADDY_DNS_PROVIDER", c.CaddyDNSProvider, "Caddy DNS provider")
		req("CADDY_DNS_TOKEN", c.CaddyDNSToken, "DNS provider API token")
	case "internal", "byo":
	case "achilles-ca":
		req("CADDY_BIND_IP", c.CaddyBindIP, "LAN bind IP")
		req("CA_ZONE", c.CAZone, "CA DNS zone")
	default:
		ps = append(ps, Problem{"TLS_MODE", fmt.Sprintf("invalid TLS_MODE %q (expected: acme-http | acme-dns | internal | byo | achilles-ca)", tls)})
	}

	switch es := orDefault(c.ESMode, "self"); es {
	case "self":
	case "cloud":
		req("ELASTICSEARCH_CLOUD_ID", c.ElasticsearchCloudID, "Elastic Cloud ID")
		req("ELASTICSEARCH_API_KEY", c.ElasticsearchAPIKey, "Elastic Cloud API key")
	default:
		ps = append(ps, Problem{"ES_MODE", fmt.Sprintf("invalid ES_MODE %q (expected: self | cloud)", es)})
	}

	if n := len([]rune(c.OrganizationName)); n > 56 {
		ps = append(ps, Problem{"ORGANIZATION_NAME", fmt.Sprintf("must be at most 56 characters (got %d)", n)})
	}
	return ps
}

func orDefault(v, d string) string {
	if v == "" {
		return d
	}
	return v
}

// DefaultOIDCRoleMap is the backend's role map when OIDC_ROLE_MAP is unset:
// each Achilles role is the provider value of the same name.
const DefaultOIDCRoleMap = "admin=admin,operator=operator,analyst=analyst,explorer=explorer"

// OIDCFieldProblem is Validate's verdict on one OIDC setting on its own
// ("" = fine), so a form can check a field by the same rules. key is the
// env-var name; settings that are judged together (the lifetimes) are only
// checked one by one here.
func OIDCFieldProblem(key, value string) string {
	f, ok := lookup(key)
	if !ok || f.s == nil || !strings.HasPrefix(key, "OIDC_") {
		return ""
	}
	c := Config{AuthMode: "oidc"}
	*f.s(&c) = value
	for _, p := range c.validateOIDC() {
		if p.Key == key {
			return p.Message
		}
	}
	return ""
}

// IsOIDC reports whether this install signs in with OIDC.
func (c Config) IsOIDC() bool { return c.AuthMode == "oidc" }

// unquotableRule is deploy-server.sh's UNQUOTABLE_RULE.
const unquotableRule = "must not contain a single quote or a line break, or end in a backslash."

// unquotable mirrors deploy-server.sh: such a value can't be written as
// KEY='value' for Docker Compose's env-file parser.
func unquotable(v string) bool {
	return strings.ContainsAny(v, "'\n\r") || strings.HasSuffix(v, `\`)
}

// validateOIDC mirrors the OIDC part of deploy-server.sh section 2 (cheap
// checks; the backend checks every setting when it starts) plus the ranges the
// backend enforces. Messages never contain a value: one may be the secret.
func (c Config) validateOIDC() []Problem {
	var ps []Problem
	add := func(key, msg string) { ps = append(ps, Problem{key, msg}) }
	vals := []struct{ key, val string }{
		{"OIDC_ISSUER", c.OIDCIssuer}, {"OIDC_CLIENT_ID", c.OIDCClientID}, {"OIDC_CLIENT_SECRET", c.OIDCClientSecret},
		{"OIDC_PROVIDER_NAME", c.OIDCProviderName}, {"OIDC_SCOPES", c.OIDCScopes}, {"OIDC_ROLE_CLAIM", c.OIDCRoleClaim},
		{"OIDC_ROLE_MAP", c.OIDCRoleMap}, {"OIDC_ORG_ID", c.OIDCOrgID}, {"OIDC_SESSION_IDLE_MINUTES", c.OIDCSessionIdleMinutes},
		{"OIDC_SESSION_MAX_HOURS", c.OIDCSessionMaxHours}, {"OIDC_REVALIDATE_MINUTES", c.OIDCRevalidateMinutes},
		{"OIDC_LOGOUT", c.OIDCLogout}, {"OIDC_TOKEN_AUTH_METHOD", c.OIDCTokenAuthMethod}, {"OIDC_CA_CERT_FILE", c.OIDCCACertFile},
	}
	bad := map[string]bool{}
	for _, v := range vals {
		if unquotable(v.val) {
			add(v.key, v.key+" "+unquotableRule)
			bad[v.key] = true
		}
	}
	if strings.TrimSpace(c.OIDCIssuer) == "" {
		add("OIDC_ISSUER", "OIDC issuer URL is required")
	} else if !bad["OIDC_ISSUER"] {
		if m := issuerProblem(c.OIDCIssuer); m != "" {
			add("OIDC_ISSUER", m)
		}
	}
	if strings.TrimSpace(c.OIDCClientID) == "" {
		add("OIDC_CLIENT_ID", "OIDC client ID is required")
	}
	if strings.TrimSpace(c.OIDCClientSecret) == "" {
		add("OIDC_CLIENT_SECRET", "OIDC client secret is required")
	}
	switch c.OIDCLogout {
	case "", "local", "provider":
	default:
		add("OIDC_LOGOUT", "Invalid OIDC_LOGOUT (expected: local | provider)")
	}
	switch c.OIDCTokenAuthMethod {
	case "", "basic", "post":
	default:
		add("OIDC_TOKEN_AUTH_METHOD", "Invalid OIDC_TOKEN_AUTH_METHOD (expected: basic | post)")
	}
	// The backend's rules (authConfig.ts), on the value as it reads it (trimmed).
	if strings.TrimSpace(c.OIDCOrgID) == "default" {
		add("OIDC_ORG_ID", `OIDC_ORG_ID cannot be "default"`)
	}
	if sc := strings.TrimSpace(c.OIDCScopes); sc != "" && !slices.Contains(strings.Fields(sc), "openid") {
		add("OIDC_SCOPES", "OIDC_SCOPES must include openid")
	}
	if strings.TrimSpace(c.OIDCRoleMap) != "" && !bad["OIDC_ROLE_MAP"] {
		if _, err := ParseRoleMap(c.OIDCRoleMap); err != nil {
			add("OIDC_ROLE_MAP", "OIDC_ROLE_MAP: "+err.Error())
		}
	}
	idle, idleOK := wholeIn(&ps, "OIDC_SESSION_IDLE_MINUTES", c.OIDCSessionIdleMinutes, 120, 43200)
	hours, hoursOK := wholeIn(&ps, "OIDC_SESSION_MAX_HOURS", c.OIDCSessionMaxHours, 12, 720)
	wholeIn(&ps, "OIDC_REVALIDATE_MINUTES", c.OIDCRevalidateMinutes, 60, 1440)
	if idleOK && hoursOK && idle > hours*60 {
		add("OIDC_SESSION_IDLE_MINUTES", "OIDC_SESSION_IDLE_MINUTES must not exceed OIDC_SESSION_MAX_HOURS times 60")
	}
	return ps
}

// wholeIn checks one lifetime (empty = the backend's default) and returns its
// effective value; ok is false when it was refused.
func wholeIn(ps *[]Problem, key, raw string, def, max int) (int, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return def, true
	}
	n, err := strconv.Atoi(raw)
	for _, r := range raw {
		if r < '0' || r > '9' {
			err = fmt.Errorf("not a whole number")
		}
	}
	if err != nil || n < 1 || n > max {
		*ps = append(*ps, Problem{key, fmt.Sprintf("%s must be a whole number from 1 to %d", key, max)})
		return def, false
	}
	return n, true
}

// issuerProblem mirrors the backend's OIDC_ISSUER rules ("" = fine).
func issuerProblem(raw string) string {
	const needHTTPS = "OIDC_ISSUER must be an https:// URL (http:// only for localhost, 127.0.0.1 or [::1])."
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		return needHTTPS
	}
	// The backend's URL parser refuses a port above 65535.
	if p := u.Port(); p != "" {
		if n, err := strconv.Atoi(p); err != nil || n > 65535 {
			return "OIDC_ISSUER must be a URL: its port is above 65535."
		}
	}
	host := strings.ToLower(u.Hostname())
	switch u.Scheme {
	case "https":
	case "http":
		if host != "localhost" && host != "127.0.0.1" && host != "::1" {
			return needHTTPS
		}
	default:
		return needHTTPS
	}
	if u.User != nil || strings.ContainsAny(raw, "?#") || strings.Contains(strings.SplitN(strings.TrimPrefix(strings.TrimPrefix(raw, "https://"), "http://"), "/", 2)[0], "@") {
		return "OIDC_ISSUER must not contain user info, a query string or a fragment."
	}
	if host == "login.microsoftonline.com" {
		first := strings.ToLower(strings.SplitN(strings.TrimLeft(u.Path, "/"), "/", 2)[0])
		switch first {
		case "common", "organizations", "consumers":
			return fmt.Sprintf("OIDC_ISSUER needs a tenant id: %q accepts accounts from any tenant.", first)
		}
	}
	return ""
}

// ParseRoleMap parses OIDC_ROLE_MAP as the backend does: comma-separated
// role=value pairs split on the first "=", each role one of admin, operator,
// analyst or explorer; a role may list several values, a value maps to one
// role. The result is keyed by the provider's value.
func ParseRoleMap(s string) (map[string]string, error) {
	if strings.TrimSpace(s) == "" {
		return nil, fmt.Errorf("the role map is empty")
	}
	m := map[string]string{}
	for _, raw := range strings.Split(s, ",") {
		pair := strings.TrimSpace(raw)
		role, value := pair, ""
		if i := strings.Index(pair, "="); i >= 0 {
			role, value = strings.TrimSpace(pair[:i]), strings.TrimSpace(pair[i+1:])
		}
		switch role {
		case "admin", "operator", "analyst", "explorer":
		default:
			return nil, fmt.Errorf("%q is not an Achilles role (use admin, operator, analyst or explorer)", role)
		}
		if value == "" {
			return nil, fmt.Errorf("the role %s has no provider value", role)
		}
		if prev, ok := m[value]; ok && prev != role {
			return nil, fmt.Errorf("the provider value %q is mapped to two roles", value)
		}
		m[value] = role
	}
	return m, nil
}
