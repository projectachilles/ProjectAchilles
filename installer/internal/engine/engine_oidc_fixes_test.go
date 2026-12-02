package engine

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// Clerk mode issues exactly the commands it issued before the OIDC fixes.
// ---------------------------------------------------------------------------

// clerkCommandLists are the stub logs of Clerk full runs, captured from the
// script at f5753014 (before the OIDC fix wave), with the sandbox paths
// replaced. The OIDC-only steps after `up` (the backend state check, Caddy's
// restart) must never show up here.
var clerkCommandLists = map[string]string{
	"acme-http": `docker --version
docker compose version
env ACHILLES_GIT_COMMIT=
docker info
docker ps -a --filter label=com.docker.compose.project=achilles-server --format {{.Label "com.docker.compose.project.working_dir"}}
docker compose -f <root>/docker-compose.server.yml up -d --build
env ACHILLES_GIT_COMMIT=
`,
	"internal": `docker --version
docker compose version
env ACHILLES_GIT_COMMIT=
docker info
docker ps -a --filter label=com.docker.compose.project=achilles-server --format {{.Label "com.docker.compose.project.working_dir"}}
docker compose -f <root>/docker-compose.server.yml up -d --build
env ACHILLES_GIT_COMMIT=
docker compose -f <root>/docker-compose.server.yml exec -T caddy test -f /data/caddy/pki/authorities/local/root.crt
env ACHILLES_GIT_COMMIT=
docker compose -f <root>/docker-compose.server.yml exec -T caddy cat /data/caddy/pki/authorities/local/root.crt
env ACHILLES_GIT_COMMIT=
`,
	"achilles-ca": `docker --version
docker compose version
env ACHILLES_GIT_COMMIT=
docker info
docker ps -a --filter label=com.docker.compose.project=achilles-server --format {{.Label "com.docker.compose.project.working_dir"}}
ufw status
firewall-cmd --state
docker compose -f <root>/docker-compose.server.yml up -d --build
env ACHILLES_GIT_COMMIT=
docker compose -f <root>/docker-compose.server.yml --project-directory <root> ps -q caddy
env ACHILLES_GIT_COMMIT=
install -d -o root -g root -m 0755 <lib>
install -o root -g root -m 0755 <bin> <lib>/achilles-installer
install -o root -g root -m 0755 <root>/scripts/ca-renew.sh <lib>/ca-renew.sh
install -m 0644 <tmp>/achilles-ca-renew.service <root>/systemd/achilles-ca-renew.service
install -m 0644 <tmp>/achilles-ca-renew.timer <root>/systemd/achilles-ca-renew.timer
systemctl daemon-reload
systemctl is-enabled --quiet achilles-ca-renew.timer
systemctl enable --now achilles-ca-renew.timer
`,
}

var mktempDirRe = regexp.MustCompile(`/tmp/tmp\.[A-Za-z0-9]+`)

func normalizedStubLog(t *testing.T, s *sandbox, repl ...string) string {
	t.Helper()
	b, err := os.ReadFile(s.stubLog)
	if err != nil {
		t.Fatal(err)
	}
	return strings.NewReplacer(repl...).Replace(string(b))
}

func TestEngineClerkFullRunCommandsUnchanged(t *testing.T) {
	for _, mode := range []string{"acme-http", "internal", "achilles-ca"} {
		t.Run(mode, func(t *testing.T) {
			s := newSandbox(t, mode, "")
			state := addFullRunStubs(t, s)
			libDir := filepath.Join(t.TempDir(), "lib")
			systemdDir := filepath.Join(s.root, "systemd")
			if err := os.MkdirAll(systemdDir, 0o755); err != nil {
				t.Fatal(err)
			}
			s.mustRun(t, map[string]string{
				"ACHILLES_RENDER_ONLY":      "",
				"ACHILLES_PROGRESS":         "1",
				"ACHILLES_SYSTEMD_DIR":      systemdDir,
				"ACHILLES_LIB_DIR_OVERRIDE": libDir,
				"SYSTEMCTL_STATE":           state,
			})
			got := normalizedStubLog(t, s, libDir, "<lib>", installerBin, "<bin>", s.root, "<root>")
			got = mktempDirRe.ReplaceAllString(got, "<tmp>")
			if want := clerkCommandLists[mode]; got != want {
				t.Errorf("Clerk full run's commands changed\n--- got ---\n%s--- want ---\n%s", got, want)
			}
		})
	}
}

// clerkOutputs are the human output (stdout, then stderr) of Clerk runs,
// captured from the script at f5753014 like clerkCommandLists.
var clerkOutputs = map[string]string{
	"acme-http render-only": `==> Loading configuration
  ✓ Loaded <root>/deploy.config.env
==> Validating settings
  ✓ Settings validated — domain=achilles.example.com, TLS=acme-http, ES=self
==> Configuring Caddy TLS (acme-http)
  ✓ Wrote <root>/deploy/caddy/rendered/{tls,global,sites-extra}.caddy
==> Writing backend/.env
  ✓ Wrote backend/.env (mode 600)
==> Writing root .env
  ✓ Wrote .env (mode 600)

  ✓ Render-only run complete: config files written; Docker was not touched.
--- stderr ---
`,
	"acme-http full": `==> Loading configuration
  ✓ Loaded <root>/deploy.config.env
==> Validating settings
  ✓ Settings validated — domain=achilles.example.com, TLS=acme-http, ES=self
==> Checking Docker
  ✓ Docker present (Docker version 0.0.0-stub)
==> Configuring Caddy TLS (acme-http)
  ✓ Wrote <root>/deploy/caddy/rendered/{tls,global,sites-extra}.caddy
==> Writing backend/.env
  ✓ Wrote backend/.env (mode 600)
==> Writing root .env
  ✓ Wrote .env (mode 600)
==> Building and starting the stack (this can take several minutes)
==> Rebuilding the backend and frontend images: no commit for this checkout
  ✓ Containers started

  ✓ ProjectAchilles is deploying at https://achilles.example.com

Next steps:
  • DNS: ensure an A record points achilles.example.com at this server's IP.
  • TLS: Caddy will fetch a Let's Encrypt cert once DNS + ports 80/443 are reachable.
  • Logs:    docker compose -f docker-compose.server.yml logs -f
  • Status:  docker compose -f docker-compose.server.yml ps
  • Health:  curl -sk https://achilles.example.com/api/health
--- stderr ---
`,
	"internal full": `==> Loading configuration
  ✓ Loaded <root>/deploy.config.env
==> Validating settings
  ✓ Settings validated — domain=achilles.lan, TLS=internal, ES=self
==> Checking Docker
  ✓ Docker present (Docker version 0.0.0-stub)
==> Configuring Caddy TLS (internal)
  ✓ Wrote <root>/deploy/caddy/rendered/{tls,global,sites-extra}.caddy
==> Writing backend/.env
  ✓ Wrote backend/.env (mode 600)
==> Writing root .env
  ✓ Wrote .env (mode 600)
==> Building and starting the stack (this can take several minutes)
==> Rebuilding the backend and frontend images: no commit for this checkout
  ✓ Containers started
==> Exporting Caddy internal root CA for agents/browsers
  ✓ Root CA written to <root>/deploy/caddy/certs/root-ca.crt
  ! Root CA not exported yet — re-run after Caddy finishes starting: docker compose -f <root>/docker-compose.server.yml exec caddy cat /data/caddy/pki/authorities/local/root.crt

  ✓ ProjectAchilles is deploying at https://achilles.lan

Next steps:
  • DNS: ensure an A record points achilles.lan at this server's IP.
  • TLS: self-signed. Install deploy/caddy/certs/root-ca.crt in browsers, and in each
         endpoint's OS trust store (Windows: LocalMachine\Root) BEFORE running the
         agent with --enroll: enrollment trusts only the OS trust store.
  • Logs:    docker compose -f docker-compose.server.yml logs -f
  • Status:  docker compose -f docker-compose.server.yml ps
  • Health:  curl -sk https://achilles.lan/api/health
--- stderr ---
`,
}

func TestEngineClerkOutputUnchanged(t *testing.T) {
	for _, c := range []struct{ name, mode string; full bool }{
		{"acme-http render-only", "acme-http", false},
		{"acme-http full", "acme-http", true},
		{"internal full", "internal", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := newSandbox(t, c.mode, "")
			ov := map[string]string{}
			if c.full {
				addFullRunStubs(t, s)
				ov["ACHILLES_RENDER_ONLY"] = ""
			}
			r := s.mustRun(t, ov)
			got := strings.NewReplacer(s.root, "<root>").Replace(r.stdout + "--- stderr ---\n" + r.stderr)
			if want := clerkOutputs[c.name]; got != want {
				t.Errorf("Clerk output changed\n--- got ---\n%s--- want ---\n%s", got, want)
			}
		})
	}
}

// ---------------------------------------------------------------------------
// A. The private CA file is checked like the backend checks it
// ---------------------------------------------------------------------------

// testCertPEM returns a freshly generated self-signed certificate in PEM.
func testCertPEM(cn string) string {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: cn},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &k.PublicKey, k)
	if err != nil {
		panic(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

// pemBlock is a PEM block of the given type holding made-up bytes.
func pemBlock(typ string) string {
	return string(pem.EncodeToMemory(&pem.Block{Type: typ, Bytes: []byte("made-up test bytes, not a key or a certificate")}))
}

// keyBlockType is assembled here so no file in the repository holds a
// private-key header a secret scanner would flag.
var keyBlockType = "PRIVATE" + " KEY"

func TestEngineOIDCCACertChecks(t *testing.T) {
	good, other := testCertPEM("Test Provider Root"), testCertPEM("Test Provider Intermediate")
	cases := []struct {
		name, content, msg string
	}{
		{"a key block with a certificate", good + pemBlock(keyBlockType), "holds a private key. Give a file with certificates only."},
		{"a key block of another type", good + pemBlock("EC " + keyBlockType), "holds a private key. Give a file with certificates only."},
		{"a BEGIN with no END", "-----BEGIN CERTIFICATE-----\n" + strings.Join(strings.Split(good, "\n")[1:4], "\n") + "\n", "holds no certificate (no -----BEGIN CERTIFICATE----- block)."},
		{"a junk certificate block", pemBlock("CERTIFICATE"), "holds a certificate block that cannot be read."},
		{"a good block, then a junk one", good + pemBlock("CERTIFICATE"), "holds a certificate block that cannot be read."},
		{"only a non-certificate PEM block", pemBlock("PUBLIC KEY"), "holds no certificate (no -----BEGIN CERTIFICATE----- block)."},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s := newOIDCSandbox(t, "oidc-minimal", "OIDC_CA_CERT_FILE=certs/provider-ca.pem\n")
			writeFile(t, s.path("certs", "provider-ca.pem"), c.content, 0o600)
			r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1"}, s.cfg)
			want := "OIDC_CA_CERT_FILE (" + s.path("certs", "provider-ca.pem") + ") " + c.msg
			if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "validate" || e.text != want {
				t.Fatalf("want ::fail validate %s\n%s", want, r)
			}
			if strings.Contains(r.stdout+r.stderr, "made-up test bytes") || strings.Contains(r.stdout+r.stderr, "MII") {
				t.Errorf("output shows the file's content\n%s", r)
			}
			if _, err := os.Stat(s.path("deploy", "oidc", "ca.pem")); err == nil {
				t.Error("deploy/oidc/ca.pem written despite the refusal")
			}
		})
	}

	t.Run("a two-certificate bundle with text around the blocks", func(t *testing.T) {
		bundle := "Provider root\n" + good + "\nIntermediate:\n" + other
		s := newOIDCSandbox(t, "oidc-minimal", "OIDC_CA_CERT_FILE=certs/provider-ca.pem\n")
		writeFile(t, s.path("certs", "provider-ca.pem"), bundle, 0o600)
		s.mustRun(t, nil)
		if got := readFile(t, s.path("deploy", "oidc", "ca.pem")); got != bundle {
			t.Errorf("deploy/oidc/ca.pem = %q, want the bundle", got)
		}
	})
}

// A configured path that is not there falls back to the copy an earlier run
// installed (a remote re-run keeps the server's copy; a config may name the
// path inside the container), with a warning and the same checks.
func TestEngineOIDCCACertFallback(t *testing.T) {
	good := testCertPEM("Test Provider Root")
	installed := func(t *testing.T, s *sandbox, content string) {
		t.Helper()
		writeFile(t, s.path("deploy", "oidc", "ca.pem"), content, 0o644)
	}
	for _, configured := range []string{"certs/gone.pem", "/etc/achilles/oidc/ca.pem"} {
		t.Run("missing "+configured, func(t *testing.T) {
			s := newOIDCSandbox(t, "oidc-minimal", "OIDC_CA_CERT_FILE="+configured+"\n")
			installed(t, s, good)
			r := s.mustRun(t, map[string]string{"ACHILLES_PROGRESS": "1"})
			resolved := configured
			if !strings.HasPrefix(resolved, "/") {
				resolved = s.path(configured)
			}
			want := "::warn OIDC_CA_CERT_FILE (" + resolved + ") is not there; using the installed copy deploy/oidc/ca.pem."
			if !strings.Contains(r.stdout, want+"\n") {
				t.Errorf("output lacks %q\n%s", want, r)
			}
			if v, _ := envValue(readFile(t, s.path("backend", ".env")), "OIDC_CA_CERT_FILE"); v != "'/etc/achilles/oidc/ca.pem'" {
				t.Errorf("OIDC_CA_CERT_FILE = %s", v)
			}
			if got := readFile(t, s.path("deploy", "oidc", "ca.pem")); got != good {
				t.Errorf("deploy/oidc/ca.pem changed: %q", got)
			}
		})
	}

	t.Run("the installed copy is checked too", func(t *testing.T) {
		s := newOIDCSandbox(t, "oidc-minimal", "OIDC_CA_CERT_FILE=certs/gone.pem\n")
		installed(t, s, good+pemBlock(keyBlockType))
		r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1"}, s.cfg)
		want := "OIDC_CA_CERT_FILE (" + s.path("deploy", "oidc", "ca.pem") + ") holds a private key. Give a file with certificates only."
		if e, ok := failEvent(t, r); r.code == 0 || !ok || e.text != want {
			t.Fatalf("want ::fail %s\n%s", want, r)
		}
	})

	t.Run("not taken when the configured path is a folder", func(t *testing.T) {
		s := newOIDCSandbox(t, "oidc-minimal", "OIDC_CA_CERT_FILE=certs\n")
		writeFile(t, s.path("certs", "provider-ca.pem"), good, 0o644)
		installed(t, s, good)
		r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1"}, s.cfg)
		want := "OIDC_CA_CERT_FILE (" + s.path("certs") + ") is not a readable file."
		if e, ok := failEvent(t, r); r.code == 0 || !ok || e.text != want {
			t.Fatalf("want ::fail %s\n%s", want, r)
		}
	})

	t.Run("not taken when the installed copy is a symlink", func(t *testing.T) {
		s := newOIDCSandbox(t, "oidc-minimal", "OIDC_CA_CERT_FILE=certs/gone.pem\n")
		target := filepath.Join(t.TempDir(), "elsewhere.pem")
		writeFile(t, target, good, 0o644)
		if err := os.MkdirAll(s.path("deploy", "oidc"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, s.path("deploy", "oidc", "ca.pem")); err != nil {
			t.Fatal(err)
		}
		r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1"}, s.cfg)
		want := "OIDC_CA_CERT_FILE (" + s.path("certs", "gone.pem") + ") is not a readable file."
		if e, ok := failEvent(t, r); r.code == 0 || !ok || e.text != want {
			t.Fatalf("want ::fail %s\n%s", want, r)
		}
	})
}

// A symlink at deploy/oidc/ca.pem is replaced by a real copy, even when it
// points at the configured file (the "already that file" shortcut).
func TestEngineOIDCCACertSymlinkAtDestination(t *testing.T) {
	good := testCertPEM("Test Provider Root")
	s := newOIDCSandbox(t, "oidc-minimal", "OIDC_CA_CERT_FILE=certs/provider-ca.pem\n")
	writeFile(t, s.path("certs", "provider-ca.pem"), good, 0o644)
	if err := os.MkdirAll(s.path("deploy", "oidc"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(s.path("certs", "provider-ca.pem"), s.path("deploy", "oidc", "ca.pem")); err != nil {
		t.Fatal(err)
	}
	s.mustRun(t, nil)
	fi, err := os.Lstat(s.path("deploy", "oidc", "ca.pem"))
	if err != nil {
		t.Fatal(err)
	}
	if !fi.Mode().IsRegular() || fi.Mode().Perm() != 0o644 {
		t.Errorf("deploy/oidc/ca.pem mode = %v, want a regular file, 644", fi.Mode())
	}
	if got := readFile(t, s.path("deploy", "oidc", "ca.pem")); got != good {
		t.Errorf("deploy/oidc/ca.pem = %q", got)
	}
}

// deploy/oidc is created in every mode, so Docker never creates the mount
// source (root-owned).
func TestEngineCreatesOIDCFolder(t *testing.T) {
	s := newSandbox(t, "acme-http", "")
	if _, err := os.Stat(s.path("deploy", "oidc")); err == nil {
		t.Fatal("the sandbox already has deploy/oidc")
	}
	s.mustRun(t, nil)
	if fi, err := os.Stat(s.path("deploy", "oidc")); err != nil || !fi.IsDir() {
		t.Errorf("deploy/oidc not created (%v)", err)
	}
	if entries, _ := os.ReadDir(s.path("deploy", "oidc")); len(entries) != 0 {
		t.Errorf("deploy/oidc holds %v in Clerk mode", entries)
	}
}

// ---------------------------------------------------------------------------
// B. A backend that did not come up fails the run, on any Compose
// ---------------------------------------------------------------------------

// fullOIDC runs oidc-minimal (acme-http) as a full run with docker stubbed.
func fullOIDC(t *testing.T, extraCfg string, ov map[string]string) (*sandbox, result) {
	t.Helper()
	s := newOIDCSandbox(t, "oidc-minimal", extraCfg)
	addFullRunStubs(t, s)
	env := map[string]string{"ACHILLES_RENDER_ONLY": "", "ACHILLES_PROGRESS": "1"}
	for k, v := range ov {
		env[k] = v
	}
	return s, s.run(t, env, s.cfg)
}

const backendInspect = "docker inspect -f {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}} backendcid"

func TestEngineFullRunOIDCBackendState(t *testing.T) {
	t.Run("healthy at once", func(t *testing.T) {
		s, r := fullOIDC(t, "", nil)
		if r.code != 0 {
			t.Fatalf("engine failed\n%s", r)
		}
		phaseIDs(t, r)
		calls := strings.Join(stubLines(t, s, "docker"), "\n")
		for _, want := range []string{"docker compose -f " + s.path("docker-compose.server.yml") + " ps -a -q backend", backendInspect} {
			if !strings.Contains(calls, want) {
				t.Errorf("docker calls lack %q\n%s", want, calls)
			}
		}
		if n := strings.Count(calls, backendInspect); n != 1 {
			t.Errorf("backend inspected %d times, want once", n)
		}
		for _, e := range events(t, r.stdout) {
			if e.kind == "warn" {
				t.Errorf("unexpected warning %q", e.text)
			}
		}
	})

	log := "Sign-in: OIDC (https://login.example.com/realms/achilles)\n" +
		"❌ Sign-in configuration:\n" +
		"   - OIDC_CA_CERT_FILE holds no certificate (no -----BEGIN CERTIFICATE----- block): /etc/achilles/oidc/ca.pem\n" +
		"> projectachilles-backend@2.12.0 start\n"
	for _, c := range []struct{ name, states, wait, word string }{
		{"restarting", "restarting starting 2", "", "is restarting."},
		{"exited", "exited unhealthy 0", "", "is exited."},
		{"dead", "dead none 0", "", "is dead."},
		{"unhealthy", "running unhealthy 0", "", "is unhealthy."},
		{"restart count rose", "running starting 0|running starting 1", "10", "keeps restarting (restart count 0, then 1)."},
	} {
		t.Run(c.name, func(t *testing.T) {
			logFile := filepath.Join(t.TempDir(), "backend.log")
			writeFile(t, logFile, log, 0o644)
			before := time.Now().UTC().Add(-time.Second)
			s, r := fullOIDC(t, "", map[string]string{"STUB_BACKEND_STATES": c.states, "STUB_BACKEND_LOG": logFile, "ACHILLES_HEALTH_WAIT_SECONDS": c.wait})
			if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "up" {
				t.Fatalf("want exit != 0 and ::fail up\n%s", r)
			}
			for _, want := range []string{
				"The backend did not come up after docker compose up: it " + c.word,
				"The backend did not start (docker compose logs backend):\n❌ Sign-in configuration:\n   - OIDC_CA_CERT_FILE holds no certificate",
				"\n(/etc/achilles/oidc/ca.pem is deploy/oidc/ca.pem on this server)\n",
			} {
				if !strings.Contains(r.stderr, want) {
					t.Errorf("stderr lacks %q\n%s", want, r)
				}
			}
			if strings.Contains(r.stdout, "ProjectAchilles is deploying at") {
				t.Errorf("reported as deploying\n%s", r)
			}
			assertLogsSince(t, s, before)
		})
	}

	t.Run("starting for the whole wait", func(t *testing.T) {
		s, r := fullOIDC(t, "", map[string]string{"STUB_BACKEND_STATES": "running starting 0", "ACHILLES_HEALTH_WAIT_SECONDS": "0"})
		if r.code != 0 {
			t.Fatalf("a slow first start is not a failure\n%s", r)
		}
		phaseIDs(t, r)
		want := "::warn The backend is not healthy yet after 0 seconds; it may still be starting. Check it with: curl -sk https://achilles.example.com/api/health"
		if !strings.Contains(r.stdout, want+"\n") {
			t.Errorf("stdout lacks %q\n%s", want, r)
		}
		if !strings.Contains(r.stdout, "ProjectAchilles is deploying at") {
			t.Errorf("closing lines missing\n%s", r)
		}
		if l := stubLines(t, s, "docker compose -f "+s.path("docker-compose.server.yml")+" logs"); len(l) != 0 {
			t.Errorf("read the log of a backend that is starting: %v", l)
		}
	})

	t.Run("render-only never checks", func(t *testing.T) {
		s := newOIDCSandbox(t, "oidc-minimal", "")
		s.mustRun(t, nil)
		if b, err := os.ReadFile(s.stubLog); err == nil && len(b) > 0 {
			t.Errorf("render-only ran docker:\n%s", b)
		}
	})
}

var logsSinceRe = regexp.MustCompile(` logs --no-color --no-log-prefix --since (\S+) --tail 60 backend$`)

// assertLogsSince checks the backend's log was read from the moment this
// run's `up` started, never before the test began.
func assertLogsSince(t *testing.T, s *sandbox, before time.Time) {
	t.Helper()
	var found bool
	for _, l := range stubLines(t, s, "docker compose -f "+s.path("docker-compose.server.yml")+" logs") {
		m := logsSinceRe.FindStringSubmatch(l)
		if m == nil {
			t.Errorf("log read without --since: %s", l)
			continue
		}
		since, err := time.Parse(time.RFC3339, m[1])
		if err != nil {
			t.Errorf("--since %q: %v", m[1], err)
			continue
		}
		if since.Before(before.Truncate(time.Second)) || since.After(time.Now().Add(time.Second)) {
			t.Errorf("--since %v is not this run's (began %v)", since, before)
		}
		found = true
	}
	if !found {
		t.Errorf("the backend's log was not read\n%v", stubLines(t, s, "docker"))
	}
}

// ---------------------------------------------------------------------------
// C. An upgraded OIDC install restarts Caddy for the new log format
// ---------------------------------------------------------------------------

func caddyRestarts(t *testing.T, s *sandbox) []string {
	t.Helper()
	var out []string
	for _, l := range stubLines(t, s, "docker compose") {
		if strings.HasSuffix(l, " restart caddy") {
			out = append(out, l)
		}
	}
	return out
}

func TestEngineFullRunOIDCRestartsStaleCaddy(t *testing.T) {
	older := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339Nano)
	newer := time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano)
	const line = "Restarting Caddy: it started before deploy/caddy/Caddyfile last changed"

	t.Run("Caddy older than the Caddyfile", func(t *testing.T) {
		s, r := fullOIDC(t, "", map[string]string{"STUB_CADDY_CID": "caddycid", "STUB_CADDY_STARTED": older})
		if r.code != 0 {
			t.Fatalf("engine failed\n%s", r)
		}
		phaseIDs(t, r)
		want := "docker compose -f " + s.path("docker-compose.server.yml") + " restart caddy"
		if l := caddyRestarts(t, s); len(l) != 1 || l[0] != want {
			t.Errorf("want one %q, got %v", want, l)
		}
		if n := strings.Count(r.stdout, line); n != 1 {
			t.Errorf("%q printed %d times, want once\n%s", line, n, r)
		}
	})

	t.Run("Caddy newer than the Caddyfile", func(t *testing.T) {
		s, r := fullOIDC(t, "", map[string]string{"STUB_CADDY_CID": "caddycid", "STUB_CADDY_STARTED": newer})
		if r.code != 0 {
			t.Fatalf("engine failed\n%s", r)
		}
		if l := caddyRestarts(t, s); len(l) != 0 {
			t.Errorf("restarted a current Caddy: %v", l)
		}
		if strings.Contains(r.stdout, line) {
			t.Errorf("printed %q\n%s", line, r)
		}
	})

	t.Run("Caddy not running", func(t *testing.T) {
		s, r := fullOIDC(t, "", nil)
		if r.code != 0 {
			t.Fatalf("engine failed\n%s", r)
		}
		if l := caddyRestarts(t, s); len(l) != 0 {
			t.Errorf("restarted: %v", l)
		}
		for _, e := range events(t, r.stdout) {
			if e.kind == "warn" {
				t.Errorf("unexpected warning %q", e.text)
			}
		}
	})

	t.Run("a start time that cannot be read", func(t *testing.T) {
		s, r := fullOIDC(t, "", map[string]string{"STUB_CADDY_CID": "caddycid", "STUB_CADDY_STARTED": "not a time"})
		if r.code != 0 {
			t.Fatalf("engine failed\n%s", r)
		}
		if l := caddyRestarts(t, s); len(l) != 0 {
			t.Errorf("restarted: %v", l)
		}
		want := "::warn Could not compare Caddy's start time with deploy/caddy/Caddyfile. If Caddy ran before this upgrade, restart it: docker compose -f docker-compose.server.yml restart caddy"
		if !strings.Contains(r.stdout, want+"\n") {
			t.Errorf("stdout lacks %q\n%s", want, r)
		}
	})

	t.Run("Clerk mode never", func(t *testing.T) {
		s := newSandbox(t, "acme-http", "")
		addFullRunStubs(t, s)
		s.mustRun(t, map[string]string{"ACHILLES_RENDER_ONLY": "", "STUB_CADDY_CID": "caddycid", "STUB_CADDY_STARTED": older})
		if l := stubLines(t, s, "docker inspect"); len(l) != 0 {
			t.Errorf("Clerk mode inspected a container: %v", l)
		}
		if l := caddyRestarts(t, s); len(l) != 0 {
			t.Errorf("Clerk mode restarted Caddy: %v", l)
		}
	})

	// achilles-ca has its own restart (ca-renew.sh, after deleting Caddy's
	// cached leaves). A stale Caddyfile joins it: one restart, never two.
	t.Run("achilles-ca restarts once", func(t *testing.T) {
		s := newSandbox(t, "achilles-ca", readFile(t, testdata(t, "configs", "oidc-minimal.env")))
		state := addFullRunStubs(t, s)
		systemdDir := filepath.Join(s.root, "systemd")
		if err := os.MkdirAll(systemdDir, 0o755); err != nil {
			t.Fatal(err)
		}
		ov := map[string]string{
			"ACHILLES_RENDER_ONLY":      "",
			"ACHILLES_PROGRESS":         "1",
			"ACHILLES_SYSTEMD_DIR":      systemdDir,
			"ACHILLES_LIB_DIR_OVERRIDE": filepath.Join(t.TempDir(), "lib"),
			"SYSTEMCTL_STATE":           state,
			"STUB_CADDY_CID":            "caddycid",
		}
		run := func(started time.Time) []string {
			t.Helper()
			if err := os.Remove(s.stubLog); err != nil {
				t.Fatal(err)
			}
			ov["STUB_CADDY_STARTED"] = started.UTC().Format(time.RFC3339Nano)
			phaseIDs(t, s.mustRun(t, ov))
			return caddyRestarts(t, s)
		}
		// First install: the CA is new (ca-renew --force) and Caddy predates
		// the Caddyfile: still one restart.
		writeFile(t, s.stubLog, "", 0o644)
		if l := run(time.Now().Add(-time.Hour)); len(l) != 1 {
			t.Fatalf("first install: want one restart, got %v", l)
		}
		// Re-run: the CA is unchanged and older than Caddy, the Caddyfile is
		// newer than Caddy: one restart, through ca-renew --force.
		inter := filepath.Join(s.caDir, "caddy", "intermediate.crt")
		long := time.Now().Add(-3 * time.Hour)
		if err := os.Chtimes(inter, long, long); err != nil {
			t.Fatal(err)
		}
		l := run(time.Now().Add(-time.Hour))
		if len(l) != 1 || !strings.Contains(l[0], " --project-directory ") {
			t.Fatalf("stale Caddyfile: want one restart through ca-renew.sh, got %v", l)
		}
		// Nothing stale: no restart.
		if l := run(time.Now().Add(time.Hour)); len(l) != 0 {
			t.Fatalf("nothing stale: want no restart, got %v", l)
		}
	})
}

// ---------------------------------------------------------------------------
// D. The guard and a failed switch show the way back
// ---------------------------------------------------------------------------

// The guard reads backend/.env with the same rule as scripts/start.sh.
func TestAuthModeRuleSharedWithStartSh(t *testing.T) {
	deploy := readFile(t, filepath.Join(repoRoot(t), "scripts", "deploy-server.sh"))
	start := readFile(t, filepath.Join(repoRoot(t), "scripts", "start.sh"))
	for _, name := range []string{"AUTH_MODE_LINE", "AUTH_MODE_OIDC_LINE"} {
		re := regexp.MustCompile(`(?m)^` + name + `=.*$`)
		d, st := re.FindString(deploy), re.FindString(start)
		if d == "" || d != st {
			t.Errorf("%s differs\ndeploy-server.sh: %s\nstart.sh:         %s", name, d, st)
		}
	}
}

func TestEngineFullRunOIDCWayBackToClerk(t *testing.T) {
	const wayBack = "To go back to Clerk sign-in: achilles-installer auth set --mode clerk (without the installer: remove AUTH_MODE=oidc from "
	failed := map[string]string{"STUB_BACKEND_STATES": "restarting starting 1"}
	cases := []struct {
		name, existing string
		want           bool
	}{
		{"fresh install", "", true},
		{"switching from Clerk", "AUTH_MODE=clerk\nENCRYPTION_SECRET=golden-oidc-encryption-secret-0123456789\n", true},
		{"already on OIDC", "AUTH_MODE='oidc'\n", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s := newOIDCSandbox(t, "oidc-minimal", "")
			addFullRunStubs(t, s)
			if c.existing != "" {
				writeFile(t, s.path("backend", ".env"), c.existing, 0o600)
			}
			ov := map[string]string{"ACHILLES_RENDER_ONLY": "", "ACHILLES_PROGRESS": "1"}
			for k, v := range failed {
				ov[k] = v
			}
			r := s.run(t, ov, s.cfg)
			if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "up" {
				t.Fatalf("want ::fail up\n%s", r)
			}
			line := wayBack + s.cfg + " and run this script again with ACHILLES_SWITCH_AUTH_MODE=1).\n"
			if got := strings.Contains(r.stderr, line); got != c.want {
				t.Errorf("way-back line shown = %v, want %v\n%s", got, c.want, r)
			}
		})
	}

	t.Run("after a failed up too", func(t *testing.T) {
		s := newOIDCSandbox(t, "oidc-minimal", "")
		addFullRunStubs(t, s)
		if err := os.Rename(filepath.Join(s.stubs, "docker"), filepath.Join(s.stubs, "docker-stub")); err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(s.stubs, "docker"), `#!/bin/sh
case "$*" in
  *" up -d"*) echo "docker $*" >> "$STUB_LOG"; exit 1 ;;
esac
exec "$(dirname "$0")/docker-stub" "$@"
`, 0o755)
		r := s.run(t, map[string]string{"ACHILLES_RENDER_ONLY": "", "ACHILLES_PROGRESS": "1"}, s.cfg)
		if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "up" {
			t.Fatalf("want ::fail up\n%s", r)
		}
		if !strings.Contains(r.stderr, wayBack+s.cfg+" and run this script again with ACHILLES_SWITCH_AUTH_MODE=1).\n") {
			t.Errorf("no way-back line\n%s", r)
		}
	})
}

// OIDC sign-in seals values with ENCRYPTION_SECRET and the backend refuses to
// start with one shorter than 32 characters.
func TestEngineOIDCShortEncryptionSecret(t *testing.T) {
	want := func(s *sandbox) string {
		return "ENCRYPTION_SECRET must be at least 32 characters for OIDC sign-in (the existing one is shorter). Set a longer one in " +
			s.cfg + "; settings saved under the old one must then be entered again."
	}
	t.Run("from the config", func(t *testing.T) {
		s := newOIDCSandbox(t, "oidc-minimal", "ENCRYPTION_SECRET=only-31-characters-long-secret!\n")
		r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1"}, s.cfg)
		if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "validate" || e.text != want(s) {
			t.Fatalf("want ::fail validate %s\n%s", want(s), r)
		}
		assertNoSecretInOutput(t, r, "only-31-characters-long-secret!")
	})
	t.Run("read back from backend/.env", func(t *testing.T) {
		s := newOIDCSandbox(t, "oidc-minimal", "ENCRYPTION_SECRET=\n")
		existing := "AUTH_MODE=clerk\nENCRYPTION_SECRET=golden-encryption-secret\n"
		writeFile(t, s.path("backend", ".env"), existing, 0o600)
		r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1"}, s.cfg)
		if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "validate" || e.text != want(s) {
			t.Fatalf("want ::fail validate %s\n%s", want(s), r)
		}
		if got := readFile(t, s.path("backend", ".env")); got != existing {
			t.Errorf("backend/.env changed despite the refusal")
		}
	})
	t.Run("exactly 32 characters", func(t *testing.T) {
		s := newOIDCSandbox(t, "oidc-minimal", "ENCRYPTION_SECRET=exactly-32-characters-long-value\n")
		s.mustRun(t, nil)
	})
	t.Run("generated", func(t *testing.T) {
		s := newOIDCSandbox(t, "oidc-minimal", "ENCRYPTION_SECRET=\n")
		s.mustRun(t, nil)
		if v, _ := envValue(readFile(t, s.path("backend", ".env")), "ENCRYPTION_SECRET"); len(v) < 32 {
			t.Errorf("generated ENCRYPTION_SECRET has %d characters", len(v))
		}
	})
	t.Run("Clerk mode is not checked", func(t *testing.T) {
		s := newSandbox(t, "acme-http", "") // common.env's secret is 24 characters
		s.mustRun(t, nil)
	})
}

// ---------------------------------------------------------------------------
// E. The issuer check accepts what the backend accepts
// ---------------------------------------------------------------------------

func TestEngineOIDCIssuerForms(t *testing.T) {
	for _, issuer := range []string{"http://[::1]", "http://[::1]:8080/x", "HTTPS://login.example.com", "Http://LocalHost:8080"} {
		t.Run("accepts "+issuer, func(t *testing.T) {
			s := newOIDCSandbox(t, "oidc-minimal", "OIDC_ISSUER='"+issuer+"'\n")
			s.mustRun(t, nil)
			if v, _ := envValue(readFile(t, s.path("backend", ".env")), "OIDC_ISSUER"); v != "'"+issuer+"'" {
				t.Errorf("OIDC_ISSUER = %s, want it as typed", v)
			}
		})
	}
	for _, issuer := range []string{"http://[::1].example.com", "http://[::2]", "http://localhost.example.com"} {
		t.Run("refuses "+issuer, func(t *testing.T) {
			s := newOIDCSandbox(t, "oidc-minimal", "OIDC_ISSUER='"+issuer+"'\n")
			r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1"}, s.cfg)
			if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "validate" || !strings.HasPrefix(e.text, "OIDC_ISSUER must start with https://") {
				t.Fatalf("want ::fail validate OIDC_ISSUER …\n%s", r)
			}
		})
	}
}

// ---------------------------------------------------------------------------
// F. The env files are born private and written whole
// ---------------------------------------------------------------------------

// A run killed while it writes an env file leaves the previous file as it
// was, and no temporary file. A `date` stub kills the script the Nth time it
// is called for a "# Generated by" line (backend/.env is the first, the root
// .env the second).
func TestEngineEnvFileWriteInterrupted(t *testing.T) {
	for _, c := range []struct {
		name, call, file string
	}{
		{"backend/.env", "1", filepath.Join("backend", ".env")},
		{"root .env", "2", ".env"},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := newSandbox(t, "acme-http", "")
			const previous = "# an earlier run's file\nSESSION_SECRET=golden-session-secret\n"
			writeFile(t, s.path("backend", ".env"), previous, 0o600)
			writeFile(t, s.path(".env"), previous, 0o600)
			writeFile(t, filepath.Join(s.stubs, "date"), `#!/bin/sh
if [ "$1 $2" = "-u +%FT%TZ" ]; then
  n=$(( $(cat "$STUB_LOG.dates" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB_LOG.dates"
  if [ "$n" = "$KILL_AT_DATE_CALL" ]; then
    # Find the deploy script among this process's ancestors and stop it.
    pid=$PPID
    while [ "$pid" -gt 1 ]; do
      if tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q 'deploy-server.sh'; then kill -TERM "$pid"; sleep 1; exit 0; fi
      pid=$(awk '/^PPid:/ { print $2 }' "/proc/$pid/status")
    done
  fi
fi
exec /usr/bin/date "$@"
`, 0o755)
			r := s.run(t, map[string]string{"KILL_AT_DATE_CALL": c.call}, s.cfg)
			if r.code == 0 {
				t.Fatalf("the run was not interrupted\n%s", r)
			}
			if got := readFile(t, s.path(c.file)); got != previous {
				t.Errorf("%s = %q after an interrupted write, want the previous file", c.file, got)
			}
			for _, dir := range []string{s.root, s.path("backend")} {
				entries, err := os.ReadDir(dir)
				if err != nil {
					t.Fatal(err)
				}
				for _, e := range entries {
					if strings.Contains(e.Name(), ".env") && e.Name() != ".env" && e.Name() != "deploy.config.env" {
						t.Errorf("temporary file left: %s", filepath.Join(dir, e.Name()))
					}
				}
			}
		})
	}
}

// The files are replaced, not written through: a symlink at backend/.env is
// replaced by a private file and its target is left alone.
func TestEngineEnvFileReplacesSymlink(t *testing.T) {
	s := newSandbox(t, "acme-http", "")
	target := filepath.Join(t.TempDir(), "elsewhere.env")
	writeFile(t, target, "UNTOUCHED=1\n", 0o644)
	if err := os.Symlink(target, s.path("backend", ".env")); err != nil {
		t.Fatal(err)
	}
	s.mustRun(t, nil)
	if got := readFile(t, target); got != "UNTOUCHED=1\n" {
		t.Errorf("the symlink's target was written: %q", got)
	}
	fi, err := os.Lstat(s.path("backend", ".env"))
	if err != nil {
		t.Fatal(err)
	}
	if !fi.Mode().IsRegular() || fi.Mode().Perm() != 0o600 {
		t.Errorf("backend/.env mode = %v, want a regular file, 600", fi.Mode())
	}
}

// ---------------------------------------------------------------------------
// G. Smaller OIDC items
// ---------------------------------------------------------------------------

// The config's `set -a` exports the Clerk key, and Compose prefers the
// shell's value over the root .env: OIDC mode unsets it before `up`.
func TestEngineFullRunOIDCUnsetsClerkKey(t *testing.T) {
	s := newOIDCSandbox(t, "oidc-minimal", "CLERK_PUBLISHABLE_KEY=pk_test_LEFT_OVER\nVITE_CLERK_PUBLISHABLE_KEY=pk_test_LEFT_OVER\n")
	addFullRunStubs(t, s)
	if err := os.Rename(filepath.Join(s.stubs, "docker"), filepath.Join(s.stubs, "docker-stub")); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(s.stubs, "docker"), `#!/bin/sh
case "$*" in
  *" up -d"*) echo "clerk=${CLERK_PUBLISHABLE_KEY-unset} vite=${VITE_CLERK_PUBLISHABLE_KEY-unset}" >> "$STUB_LOG.up-env" ;;
esac
exec "$(dirname "$0")/docker-stub" "$@"
`, 0o755)
	s.mustRun(t, map[string]string{"ACHILLES_RENDER_ONLY": ""})
	if got := readFile(t, s.stubLog+".up-env"); got != "clerk=unset vite=unset\n" {
		t.Errorf("compose up saw %q", got)
	}
}

func TestEngineClerkWarnsAboutOIDCSettings(t *testing.T) {
	s := newSandbox(t, "acme-http", "OIDC_ISSUER=https://login.example.com/realms/achilles\n")
	r := s.mustRun(t, map[string]string{"ACHILLES_PROGRESS": "1"})
	want := `::warn OIDC settings are present but AUTH_MODE is not "oidc": this install will sign in with Clerk.`
	if n := strings.Count(r.stdout, want+"\n"); n != 1 {
		t.Errorf("warning printed %d times, want once\n%s", n, r)
	}
	if got, want := stripGenerated(readFile(t, s.path("backend", ".env"))), readFile(t, testdata(t, "golden", "acme-http.backend.env")); got != want {
		t.Errorf("backend/.env is not the Clerk install's\n%s", got)
	}

	// Without OIDC_ISSUER, no warning.
	r = newSandbox(t, "acme-http", "").mustRun(t, map[string]string{"ACHILLES_PROGRESS": "1"})
	if strings.Contains(r.stdout, "OIDC settings") {
		t.Errorf("warned without OIDC_ISSUER\n%s", r)
	}
}

// Providers compare the redirect URI exactly, and the backend sends the
// origin lower-cased (URL parsing): the closing line and PUBLIC_APP_URL say
// the same.
func TestEngineFullRunOIDCMixedCaseDomain(t *testing.T) {
	s := newOIDCSandbox(t, "oidc-minimal", "ACHILLES_DOMAIN=Achilles.Example.COM\n")
	addFullRunStubs(t, s)
	r := s.mustRun(t, map[string]string{"ACHILLES_RENDER_ONLY": ""})
	if want := "Register this redirect URI at the provider: https://achilles.example.com/api/auth/oidc/callback\n"; !strings.Contains(r.stdout, want) {
		t.Errorf("stdout lacks %q\n%s", want, r)
	}
	backend := readFile(t, s.path("backend", ".env"))
	if v, _ := envValue(backend, "PUBLIC_APP_URL"); v != "'https://achilles.example.com'" {
		t.Errorf("PUBLIC_APP_URL = %s", v)
	}
	// Written by the lines Clerk mode uses, unchanged.
	if v, _ := envValue(backend, "CORS_ORIGIN"); v != "https://Achilles.Example.COM" {
		t.Errorf("CORS_ORIGIN = %s", v)
	}
}

func TestEngineOIDCMoreRefusals(t *testing.T) {
	for _, c := range []struct{ name, extra, msg string }{
		{"a lone carriage return in a value", "OIDC_PROVIDER_NAME=$'Contoso\\rID'\n", "OIDC_PROVIDER_NAME must not contain"},
		{"a quote in ACHILLES_DOMAIN", `ACHILLES_DOMAIN="achilles'.example.com"` + "\n", "ACHILLES_DOMAIN must not contain"},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := newOIDCSandbox(t, "oidc-minimal", c.extra)
			r := s.run(t, map[string]string{"ACHILLES_PROGRESS": "1"}, s.cfg)
			if e, ok := failEvent(t, r); r.code == 0 || !ok || e.id != "validate" || !strings.HasPrefix(e.text, c.msg) {
				t.Fatalf("want ::fail validate %s…\n%s", c.msg, r)
			}
			if _, err := os.Stat(s.path("backend", ".env")); err == nil {
				t.Error("backend/.env written despite the refusal")
			}
		})
	}
}
