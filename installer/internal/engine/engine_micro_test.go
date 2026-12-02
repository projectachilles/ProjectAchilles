package engine

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Leftovers of a run killed before its rename (SIGKILL, power loss) are named
// `<file>.tmp-XXXXXX`: git-ignored, so they never make the tree dirty, and
// swept by the next run, because they hold secrets.
func TestEngineTempEnvFilesAreSweptAndIgnored(t *testing.T) {
	s := newSandbox(t, "acme-http", "")
	stale := []string{
		s.path("backend", ".env.tmp-Ab12Cd"),
		s.path(".env.tmp-Ab12Cd"),
	}
	for _, p := range stale {
		writeFile(t, p, "ENCRYPTION_SECRET=left-by-a-killed-run\n", 0o600)
	}
	// Not ours: must stay.
	keep := s.path("backend", ".env.production")
	writeFile(t, keep, "KEEP=1\n", 0o600)
	s.mustRun(t, nil)
	for _, p := range stale {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("leftover %s survived a run", p)
		}
	}
	if _, err := os.Stat(keep); err != nil {
		t.Errorf("an unrelated file was removed: %v", err)
	}
	entries, _ := os.ReadDir(s.path("backend"))
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp-") {
			t.Errorf("temporary file left after a run: %s", e.Name())
		}
	}
}

func TestTempEnvNamesAreGitignored(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	repo := repoRoot(t)
	for _, p := range []string{"backend/.env.tmp-Ab12Cd", ".env.tmp-Ab12Cd"} {
		if err := exec.Command("git", "-C", repo, "check-ignore", "-q", "--no-index", p).Run(); err != nil {
			t.Errorf("%s is not gitignored (git check-ignore: %v)", p, err)
		}
	}
}

// An exited backend is not listed by `compose ps -q backend` (no -a): the
// script must ask with -a, or it waits the whole time and ends in success.
func TestEngineFullRunOIDCExitedBackendFailsRun(t *testing.T) {
	s, r := fullOIDC(t, "", map[string]string{"STUB_BACKEND_STATES": "exited unhealthy 0", "ACHILLES_HEALTH_WAIT_SECONDS": "6"})
	if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "up" {
		t.Fatalf("want exit != 0 and ::fail up\n%s", r)
	}
	if !strings.Contains(r.stderr, "The backend did not come up after docker compose up: it is exited.") {
		t.Errorf("failed-start path not taken\n%s", r)
	}
	calls := strings.Join(stubLines(t, s, "docker"), "\n")
	if !strings.Contains(calls, " ps -a -q backend") {
		t.Errorf("backend not listed with -a\n%s", calls)
	}
}

// A PATH with every tool the script uses except openssl.
func pathWithoutOpenssl(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	for _, d := range []string{"/usr/bin", "/bin"} {
		entries, err := os.ReadDir(d)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.Name() == "openssl" {
				continue
			}
			l := filepath.Join(dir, e.Name())
			if _, err := os.Lstat(l); err == nil {
				continue
			}
			_ = os.Symlink(filepath.Join(d, e.Name()), l)
		}
	}
	return dir
}

func TestEngineOIDCCACertNeedsOpenssl(t *testing.T) {
	s := newOIDCSandbox(t, "oidc-minimal", "OIDC_CA_CERT_FILE=certs/provider-ca.pem\n")
	writeFile(t, s.path("certs", "provider-ca.pem"), testProviderCA, 0o600)
	bin := pathWithoutOpenssl(t)
	if _, err := os.Stat(filepath.Join(bin, "openssl")); err == nil {
		t.Fatal("openssl is on the test PATH")
	}
	r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1", "PATH": s.stubs + ":" + bin}, s.cfg)
	want := "openssl is needed to check OIDC_CA_CERT_FILE and was not found. Install it and run again."
	if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "validate" || e.text != want {
		t.Fatalf("want ::fail validate %s\n%s", want, r)
	}
	// With openssl on the PATH the same file is accepted.
	s.mustRun(t, nil)
}

func TestEngineFullRunOIDCWaitingLine(t *testing.T) {
	line := "Waiting for the backend to report healthy (up to 5 s)…"
	t.Run("not healthy at the first look", func(t *testing.T) {
		_, r := fullOIDC(t, "", map[string]string{"STUB_BACKEND_STATES": "running starting 0|running healthy 0", "ACHILLES_HEALTH_WAIT_SECONDS": "5"})
		if r.code != 0 {
			t.Fatalf("engine failed\n%s", r)
		}
		if n := strings.Count(r.stdout, line); n != 1 {
			t.Errorf("waiting line printed %d times, want once\n%s", n, r)
		}
	})
	t.Run("healthy at the first look", func(t *testing.T) {
		_, r := fullOIDC(t, "", map[string]string{"ACHILLES_HEALTH_WAIT_SECONDS": "5"})
		if r.code != 0 {
			t.Fatalf("engine failed\n%s", r)
		}
		if strings.Contains(r.stdout+r.stderr, "Waiting for the backend") {
			t.Errorf("waiting line printed for a healthy backend\n%s", r)
		}
	})
}

func TestEngineOIDCIssuerWithUserInfo(t *testing.T) {
	for _, issuer := range []string{"http://localhost:@evil.example", "https://user:pw@login.example.com"} {
		t.Run(issuer, func(t *testing.T) {
			s := newOIDCSandbox(t, "oidc-minimal", "OIDC_ISSUER='"+issuer+"'\n")
			r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1"}, s.cfg)
			want := "OIDC_ISSUER cannot hold a user name or password."
			if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "validate" || e.text != want {
				t.Fatalf("want ::fail validate %s\n%s", want, r)
			}
			if strings.Contains(r.stdout+r.stderr, "user:pw@") {
				t.Errorf("output shows the value\n%s", r)
			}
		})
	}
}
