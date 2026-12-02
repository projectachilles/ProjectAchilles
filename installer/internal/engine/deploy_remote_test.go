package engine

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// scripts/deploy-remote.sh syncs the checkout to the server with rsync
// --delete. Its option set (SYNC_RSYNC_OPTS, read by sourcing the script with
// ACHILLES_SOURCE_ONLY=1) runs here between two local trees.
func remoteSync(t *testing.T, local, remote string) {
	t.Helper()
	if _, err := exec.LookPath("rsync"); err != nil {
		t.Skip("rsync not installed")
	}
	script := filepath.Join(repoRoot(t), "scripts", "deploy-remote.sh")
	cmd := exec.Command("bash", "-c",
		`ACHILLES_SOURCE_ONLY=1 source "$1" && [ "${#SYNC_RSYNC_OPTS[@]}" -gt 0 ] && rsync "${SYNC_RSYNC_OPTS[@]}" "$2/" "$3/"`,
		"_", script, local, remote)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sync: %v\n%s", err, out)
	}
}

func TestDeployRemoteSyncKeepsServerCA(t *testing.T) {
	const serverCA = "-----BEGIN CERTIFICATE-----\nserver copy\n-----END CERTIFICATE-----\n"

	t.Run("no local copy: the server's survives, other stale files go", func(t *testing.T) {
		local, remote := t.TempDir(), t.TempDir()
		writeFile(t, filepath.Join(local, "README.md"), "new readme\n", 0o644)
		writeFile(t, filepath.Join(local, "deploy", "oidc", ".gitkeep"), "", 0o644)
		writeFile(t, filepath.Join(remote, "README.md"), "old\n", 0o644)
		writeFile(t, filepath.Join(remote, "deploy", "oidc", ".gitkeep"), "", 0o644)
		writeFile(t, filepath.Join(remote, "deploy", "oidc", "ca.pem"), serverCA, 0o644)
		writeFile(t, filepath.Join(remote, "stale.txt"), "stale\n", 0o644)
		writeFile(t, filepath.Join(remote, "deploy", "caddy", "stale.caddy"), "stale\n", 0o644)
		// The rule is anchored at the repository root: a deploy/oidc deeper
		// in the tree is not protected.
		writeFile(t, filepath.Join(remote, "docs", "deploy", "oidc", "ca.pem"), "stale\n", 0o644)

		remoteSync(t, local, remote)

		if got := readFile(t, filepath.Join(remote, "deploy", "oidc", "ca.pem")); got != serverCA {
			t.Errorf("server's deploy/oidc/ca.pem = %q, want it kept", got)
		}
		for _, p := range []string{"stale.txt", "deploy/caddy/stale.caddy", "docs/deploy/oidc/ca.pem"} {
			if _, err := os.Stat(filepath.Join(remote, p)); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("stale %s not deleted (err=%v)", p, err)
			}
		}
		if got := readFile(t, filepath.Join(remote, "README.md")); got != "new readme\n" {
			t.Errorf("README.md not synced: %q", got)
		}
	})

	t.Run("a local copy replaces the server's", func(t *testing.T) {
		local, remote := t.TempDir(), t.TempDir()
		const localCA = "-----BEGIN CERTIFICATE-----\nthe operator's new local copy\n-----END CERTIFICATE-----\n"
		writeFile(t, filepath.Join(local, "deploy", "oidc", "ca.pem"), localCA, 0o644)
		writeFile(t, filepath.Join(remote, "deploy", "oidc", "ca.pem"), serverCA, 0o644)

		remoteSync(t, local, remote)

		if got := readFile(t, filepath.Join(remote, "deploy", "oidc", "ca.pem")); got != localCA {
			t.Errorf("server's deploy/oidc/ca.pem = %q, want the local copy", got)
		}
	})
}
