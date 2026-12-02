package day2

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
)

func TestAuthChangesListsEveryChangedSettingInFileOrder(t *testing.T) {
	old := config.Config{AuthMode: "oidc", OIDCIssuer: "https://a.example.com", OIDCClientID: "x", OIDCClientSecret: "one",
		OIDCScopes: "openid", OIDCCACertFile: "ca.pem", AchillesDomain: "d.example.com"}
	nw := old
	nw.OIDCIssuer = "https://b.example.com"
	nw.OIDCClientSecret = "two"
	nw.OIDCScopes = ""
	nw.OIDCRoleMap = "admin=x"
	nw.AchillesDomain = "other.example.com" // not a sign-in setting
	got := AuthChanges(old, nw)
	want := []AuthChange{
		{Key: "OIDC_ISSUER", Old: "https://a.example.com", New: "https://b.example.com"},
		{Key: "OIDC_CLIENT_SECRET", Old: "one", New: "two"},
		{Key: "OIDC_SCOPES", Old: "openid", New: ""},
		{Key: "OIDC_ROLE_MAP", Old: "", New: "admin=x"},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("changes = %+v\nwant %+v", got, want)
	}
	if len(AuthChanges(old, old)) != 0 {
		t.Fatal("no change must give no lines")
	}
}

// Every setting has a field, a show label, and a flag unless it is the
// secret, which no flag takes.
func TestAuthSettingsTable(t *testing.T) {
	keys := map[string]bool{}
	for _, s := range AuthSettings {
		if s.Field == nil || s.Label == "" || !strings.HasPrefix(s.Key, "OIDC_") {
			t.Errorf("incomplete row %+v", s)
		}
		if (s.Flag == "") != (s.Key == "OIDC_CLIENT_SECRET") {
			t.Errorf("%s: flag %q (only the secret has none)", s.Key, s.Flag)
		}
		keys[s.Key] = true
	}
	if len(keys) != 14 {
		t.Fatalf("%d settings, want the 14 OIDC_* keys", len(keys))
	}
}

func TestWriteAuthConfigKeepsTheOldFileAsBak(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "deploy.config.env")
	const before = "# hand-written\nACHILLES_DOMAIN='d.example.com'\nAUTH_MODE='oidc'\n"
	if err := os.WriteFile(p, []byte(before), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p+".bak", []byte("older backup\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	c, err := config.Load(p)
	if err != nil {
		t.Fatal(err)
	}
	c.OIDCIssuer = "https://b.example.com"
	if err := WriteAuthConfig(p, c); err != nil {
		t.Fatal(err)
	}
	bak, err := os.ReadFile(p + ".bak")
	if err != nil || string(bak) != before {
		t.Fatalf(".bak = %q, %v; want the previous file", bak, err)
	}
	for _, f := range []string{p, p + ".bak"} {
		fi, err := os.Stat(f)
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v %v, want mode 0600", f, fi.Mode(), err)
		}
	}
	got, _ := config.Load(p)
	if got.OIDCIssuer != "https://b.example.com" || got.AchillesDomain != "d.example.com" {
		t.Fatalf("new file: %+v", got)
	}
	// No temporary file is left beside it.
	ents, _ := os.ReadDir(dir)
	if len(ents) != 2 {
		t.Fatalf("files: %v", ents)
	}
}

// A .bak that is a symlink is replaced, never written through.
func TestWriteAuthConfigReplacesASymlinkedBak(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "deploy.config.env")
	target := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.WriteFile(target, []byte("untouched\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("AUTH_MODE='oidc'\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, p+".bak"); err != nil {
		t.Fatal(err)
	}
	if err := WriteAuthConfig(p, config.Config{AuthMode: "oidc"}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(target); string(b) != "untouched\n" {
		t.Fatalf("written through the link: %q", b)
	}
	if fi, err := os.Lstat(p + ".bak"); err != nil || !fi.Mode().IsRegular() {
		t.Fatalf(".bak is not a regular file: %v %v", fi, err)
	}
}
