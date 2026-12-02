package config

import (
	"os"
	"path/filepath"
	"testing"
)

// repoWith is a temp checkout holding backend/.env with content (none when
// content is nil).
func repoWith(t *testing.T, content *string) string {
	t.Helper()
	root := t.TempDir()
	if content != nil {
		if err := os.MkdirAll(filepath.Join(root, "backend"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "backend", ".env"), []byte(*content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func ptr(s string) *string { return &s }

func TestInstalledMode(t *testing.T) {
	for _, tc := range []struct {
		name      string
		env       *string
		mode      string
		installed bool
	}{
		{"no backend/.env", nil, "", false},
		{"empty", ptr(""), "clerk", true},
		{"no AUTH_MODE line (Clerk)", ptr("NODE_ENV=production\nCLERK_SECRET_KEY=sk_test_x\n"), "clerk", true},
		{"plain", ptr("NODE_ENV=production\nAUTH_MODE=oidc\n"), "oidc", true},
		{"single-quoted (as the script writes it)", ptr("AUTH_MODE='oidc'\n"), "oidc", true},
		{"double-quoted", ptr(`AUTH_MODE="oidc"` + "\n"), "oidc", true},
		{"export and spaces", ptr("  export AUTH_MODE = 'oidc'\n"), "oidc", true},
		{"trailing comment", ptr("AUTH_MODE=oidc # set by the installer\n"), "oidc", true},
		{"CRLF", ptr("NODE_ENV=production\r\nAUTH_MODE='oidc'\r\n"), "oidc", true},
		{"no final newline", ptr("AUTH_MODE=oidc"), "oidc", true},
		{"last line wins: clerk", ptr("AUTH_MODE=oidc\nAUTH_MODE=clerk\n"), "clerk", true},
		{"last line wins: oidc", ptr("AUTH_MODE=clerk\nAUTH_MODE='oidc'\n"), "oidc", true},
		{"upper case is not oidc", ptr("AUTH_MODE=OIDC\n"), "clerk", true},
		{"another key ending in AUTH_MODE", ptr("X_AUTH_MODE=oidc\n"), "clerk", true},
		{"commented out", ptr("# AUTH_MODE=oidc\n"), "clerk", true},
		{"a very long line before it", ptr("SECRET=" + string(make([]byte, 200000)) + "\nAUTH_MODE=oidc\n"), "oidc", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mode, installed := InstalledMode(repoWith(t, tc.env))
			if mode != tc.mode || installed != tc.installed {
				t.Errorf("InstalledMode = %q, %v; want %q, %v", mode, installed, tc.mode, tc.installed)
			}
		})
	}
}

func TestInstalledModeUnreadable(t *testing.T) {
	root := t.TempDir()
	// A directory where the file should be cannot be read as one.
	if err := os.MkdirAll(filepath.Join(root, "backend", ".env"), 0o755); err != nil {
		t.Fatal(err)
	}
	if mode, installed := InstalledMode(root); installed || mode != "" {
		t.Errorf("InstalledMode = %q, %v for an unreadable file", mode, installed)
	}
}

func TestScriptSupportsOIDC(t *testing.T) {
	root := t.TempDir()
	if ScriptSupportsOIDC(root) {
		t.Error("no script, yet OIDC is supported")
	}
	p := filepath.Join(root, "scripts", "deploy-server.sh")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("#!/usr/bin/env bash\nCLERK_KEYS=(A B)\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if ScriptSupportsOIDC(root) {
		t.Error("a script without the marker supports OIDC")
	}
	if err := os.WriteFile(p, []byte("#!/usr/bin/env bash\nOIDC_KEYS=(OIDC_ISSUER OIDC_CLIENT_ID)\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !ScriptSupportsOIDC(root) {
		t.Error("a script with the marker does not support OIDC")
	}
	// The real script on this branch has it.
	if !ScriptSupportsOIDC(filepath.Join("..", "..", "..")) {
		t.Error("this checkout's deploy script lacks OIDC_KEYS=(")
	}
}
