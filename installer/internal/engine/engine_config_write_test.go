package engine

import (
	"strings"
	"testing"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
)

// The installer's own writer through the real deploy script (render-only,
// in the sandbox): every value config.Write single-quotes arrives in
// backend/.env byte for byte, and none of them shows in the script's output.
// Values a shell would expand, cut at "#" or unquote are the point.
func TestEngineOIDCConfigWriteRoundTrip(t *testing.T) {
	const (
		secret   = "s3cr3t $HOME # \" \\ `id` $(id) ${PATH} tail"
		roleMap  = "admin=/Security Team,operator=ops"
		clientID = "#console-1"
		provider = "Contoso ID"
	)
	c := config.Config{
		AchillesDomain: "achilles.example.com", ACMEEmail: "admin@example.com", OrganizationName: "Acme Corp",
		TLSMode: "acme-http", ESMode: "self", ElasticsearchIndexPattern: "achilles-results-*", SeedES: "false",
		TestsRepoURL: "https://github.com/ubercylon8/f0_library.git", TestsRepoBranch: "main",
		AgentRepoURL: "https://github.com/projectachilles/ProjectAchilles.git", AgentRepoBranch: "main",
		SessionSecret: "golden-session-secret", EncryptionSecret: "golden-oidc-encryption-secret-0123456789",
		CLIAuthSecret: "golden-cli-auth-secret",
		AuthMode:      "oidc", OIDCIssuer: "https://login.example.com/realms/achilles",
		OIDCClientID: clientID, OIDCClientSecret: secret, OIDCRoleMap: roleMap, OIDCProviderName: provider,
	}
	if ps := c.Validate(); len(ps) != 0 {
		t.Fatalf("the config does not validate: %v", ps)
	}
	s := newSandbox(t, "acme-http", "")
	if err := c.Write(s.cfg); err != nil {
		t.Fatal(err)
	}
	r := s.mustRun(t, nil)

	backend := readFile(t, s.path("backend", ".env"))
	for key, want := range map[string]string{
		"OIDC_CLIENT_SECRET": secret, "OIDC_ROLE_MAP": roleMap, "OIDC_CLIENT_ID": clientID,
		"OIDC_PROVIDER_NAME": provider, "AUTH_MODE": "oidc",
	} {
		got, ok := envValue(backend, key)
		if !ok || got != "'"+want+"'" {
			t.Errorf("%s = %s (set: %v), want '%s'", key, got, ok, want)
		}
	}
	for _, v := range []string{secret, "s3cr3t", "$(id)", "Security Team", clientID} {
		if strings.Contains(r.stdout+r.stderr, v) {
			t.Errorf("the output shows %q\n%s", v, r)
		}
	}
}
