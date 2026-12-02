package cli

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/projectachilles/ProjectAchilles/installer/internal/clerkadmin"
	"github.com/projectachilles/ProjectAchilles/installer/internal/engine"
	"github.com/projectachilles/ProjectAchilles/installer/internal/oidccheck"
	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
	"github.com/projectachilles/ProjectAchilles/installer/internal/tui"
)

// toOIDC are the flags of a switch to OIDC with the secret piped in.
var toOIDC = []string{"auth", "set", "--mode", "oidc", "--issuer", goodIssuer, "--client-id", "achilles", "--secret-stdin", "--yes"}

func withArgs(base []string, more ...string) []string { return append(slices.Clone(base), more...) }

func ptr(s string) *string { return &s }

const (
	signOutLine  = "People signed in now will be signed out, and CLI sign-ins will have to be made again.\n"
	cliLoginLine = "CLI sign-ins from before the switch no longer work: run achilles login again.\n"
	apiKeysLine  = "Review the API keys in Settings: they keep the organization they were created with.\n"
	switchEnv    = "ACHILLES_SWITCH_AUTH_MODE=1"
)

// The docker calls of the report, exec form (the backend runs) and run form.
func reportCalls(repo string, running bool) []string {
	f := filepath.Join(repo, "docker-compose.server.yml")
	ps := "docker compose -f " + f + " ps --format json"
	if running {
		return []string{ps, "docker compose -f " + f + " exec -T backend node dist/scripts/orgReport.js"}
	}
	return []string{ps, "docker compose -f " + f + " config --images backend",
		"docker image inspect --format {{.Id}} -- " + backendImageName,
		"docker compose -f " + f + " run --rm --no-deps --pull never -T backend node dist/scripts/orgReport.js"}
}

// switched checks what every successful switch shares: the engine ran once
// on the new file with the switch variable, the .bak is the old file.
func switched(t *testing.T, repo, before string, res authResult) {
	t.Helper()
	if res.code != 0 {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	if res.engineRuns != 1 || res.engineCfg != readFileT(t, filepath.Join(repo, "deploy.config.env")) {
		t.Errorf("engine runs %d, saw:\n%s", res.engineRuns, res.engineCfg)
	}
	if !slices.Equal(res.engineEnv, []string{switchEnv}) || res.withEnv != 1 {
		t.Errorf("engine environment %q (%d WithEnv calls), want only %s", res.engineEnv, res.withEnv, switchEnv)
	}
	if got := readFileT(t, filepath.Join(repo, "deploy.config.env.bak")); got != before {
		t.Errorf(".bak is not the previous file:\n%s", got)
	}
}

func TestAuthSwitchToOIDCNoOrganizations(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: ptr(`{"ok":true,"organizations":[],"unscopedRows":5}`)}, toOIDC...)
	switched(t, repo, clerkCfg, res)
	c := cfgOf(t, repo)
	if c.AuthMode != "oidc" || c.OIDCIssuer != goodIssuer || c.OIDCClientID != "achilles" || c.OIDCClientSecret != newSecret || c.OIDCOrgID != "" {
		t.Fatalf("file: %+v", c)
	}
	// The Clerk keys stay for a later switch back.
	if c.ClerkPublishableKey != "pk_test_Y2xlcmsuY29ycC5leGFtcGxlLmNvbSQ=" || c.ClerkSecretKey != "sk_test_Zq81-not-for-output" {
		t.Fatal("the Clerk keys were not kept")
	}
	if !slices.Equal(res.calls, reportCalls(repo, true)) {
		t.Errorf("docker calls %q", res.calls)
	}
	if !strings.HasPrefix(res.out, "Changes to deploy.config.env:\n  sign-in: Clerk → OIDC\n  OIDC_ISSUER: (not set) → "+goodIssuer+"\n") ||
		!strings.Contains(res.out, "  client secret: changed\n") {
		t.Errorf("summary:\n%s", res.out)
	}
	if !strings.Contains(res.out, signOutLine) || strings.Contains(res.out, "organization:") || strings.Contains(res.all(), "stay hidden") {
		t.Errorf("output:\n%s", res.out)
	}
	steps := tui.OIDCSteps(&c)
	if want := steps[0] + "\n" + oidccheck.RedirectURI(c.AchillesDomain) + "\n" + steps[1] + "\n" + cliLoginLine + apiKeysLine + bakNote(repo, false); !strings.HasSuffix(res.out, want) {
		t.Errorf("output does not end with\n%s\ngot:\n%s", want, res.out)
	}
	if strings.Contains(res.all(), "sk_test") {
		t.Error("the Clerk secret key is in the output")
	}
}

func TestAuthSwitchToOIDCOneOrganization(t *testing.T) {
	// No rows without an organization: chosen, and said so.
	repo := authRepo(t, "clerk", clerkCfg)
	rep := `{"ok":true,"organizations":[{"id":"org_2abc","rows":12,"settings":false}],"unscopedRows":0}`
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, toOIDC...)
	switched(t, repo, clerkCfg, res)
	if got := cfgOf(t, repo).OIDCOrgID; got != "org_2abc" {
		t.Fatalf("OIDC_ORG_ID = %q", got)
	}
	for _, want := range []string{"  OIDC_ORG_ID: (not set) → org_2abc\n", "  organization: org_2abc (the one this install holds data for)\n"} {
		if !strings.Contains(res.out, want) {
			t.Errorf("summary lacks %q:\n%s", want, res.out)
		}
	}
	if strings.Contains(res.out, "no organization") {
		t.Errorf("output:\n%s", res.out)
	}
}

// One organization beside rows that belong to none: the switch would take
// those rows out of everybody's view, so it is refused, --yes or not, until
// --org says so.
func TestAuthSwitchToOIDCOneOrganizationAndUnownedRows(t *testing.T) {
	for _, tc := range []struct{ settings, line string }{
		{"true", "  org_2abc  12 rows, settings\n"},
		{"false", "  org_2abc  12 rows\n"},
	} {
		repo := authRepo(t, "clerk", clerkCfg)
		rep := `{"ok":true,"organizations":[{"id":"org_2abc","rows":12,"settings":` + tc.settings + `}],"unscopedRows":3}`
		res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, toOIDC...)
		want := "achilles-installer auth set: This install holds data for one organization and data that belongs to no organization:\n" +
			tc.line + "  (no organization)  3 rows\n" +
			"People who sign in to Clerk without an active organization see the rows of no organization today. " +
			"After the switch every person signs in to org_2abc, so nobody will see those rows in the console, and schedules among them keep running.\n" +
			"To go ahead, add --org org_2abc. Nothing was changed.\n"
		if res.code != 1 || !strings.HasSuffix(res.err, want) {
			t.Fatalf("exit %d, stderr does not end with\n%s\ngot:\n%s", res.code, want, res.all())
		}
		unchanged(t, repo, clerkCfg, res)
	}
	// With --org: chosen, and the summary says what happens to those rows.
	repo := authRepo(t, "clerk", clerkCfg)
	rep := `{"ok":true,"organizations":[{"id":"org_2abc","rows":12,"settings":true}],"unscopedRows":3}`
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, withArgs(toOIDC, "--org", "org_2abc")...)
	switched(t, repo, clerkCfg, res)
	if cfgOf(t, repo).OIDCOrgID != "org_2abc" ||
		!strings.Contains(res.out, "  3 rows belong to no organization. After the switch nobody will see them in the console (every person signs in to org_2abc), and schedules among them keep running.\n") ||
		strings.Contains(res.out, "stay hidden") {
		t.Errorf("summary:\n%s", res.out)
	}
}

// The ids the backend would read otherwise than written (it trims
// OIDC_ORG_ID) or that hold a control character cannot be chosen.
func TestAuthSwitchToOIDCUntrimmedOrganizationIDs(t *testing.T) {
	for _, id := range []string{"org_a ", " org_a", "org\ta", "org_a\t"} {
		repo := authRepo(t, "clerk", clerkCfg)
		rep := `{"ok":true,"organizations":[{"id":"` + strings.ReplaceAll(id, "\t", `\t`) + `","rows":3,"settings":true}],"unscopedRows":0}`
		res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, withArgs(toOIDC, "--org", id)...)
		if res.code != 1 || !strings.Contains(res.err, "organization id the console cannot use") || strings.Contains(res.all(), "\t") {
			t.Errorf("%q: exit %d: %s", id, res.code, res.all())
		}
		unchanged(t, repo, clerkCfg, res)
	}
}

func TestAuthSwitchToOIDCSeveralOrganizations(t *testing.T) {
	rep := `{"ok":true,"organizations":[{"id":"org_a","rows":12,"settings":true},{"id":"org_b","rows":0,"settings":false},{"id":"x\u001b[31m","rows":4,"settings":false}],"unscopedRows":7}`
	repo := authRepo(t, "clerk", clerkCfg)
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, toOIDC...)
	want := "  org_a   12 rows, settings\n  org_b   0 rows, no settings\n  x\\x1b[31m   4 rows, no settings   (the console cannot use this id)\n  (no organization)  7 rows\n" +
		"achilles-installer auth set: This install holds data for more than one organization. Choose the one people will sign in to with --org <id>. The others' data stays in place and out of reach.\n"
	if res.code != 1 || !strings.HasSuffix(res.err, want) {
		t.Fatalf("exit %d, stderr does not end with\n%s\ngot:\n%s", res.code, want, res.all())
	}
	if strings.Contains(res.all(), "\x1b") {
		t.Error("an id was shown unescaped")
	}
	unchanged(t, repo, clerkCfg, res)
	if !slices.Equal(res.calls, reportCalls(repo, true)) {
		t.Errorf("docker calls %q", res.calls)
	}

	// --org names one of them.
	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, withArgs(toOIDC, "--org", "org_b")...)
	switched(t, repo, clerkCfg, res)
	if got := cfgOf(t, repo).OIDCOrgID; got != "org_b" {
		t.Fatalf("OIDC_ORG_ID = %q", got)
	}
	if !strings.Contains(res.out, "  7 rows belong to no organization. After the switch nobody will see them in the console (every person signs in to org_b), and schedules among them keep running.\n") ||
		strings.Contains(res.out, "(the one this install holds data for)") {
		t.Errorf("summary:\n%s", res.out)
	}

	// --org names none of them: refused, listing them.
	repo = authRepo(t, "clerk", clerkCfg)
	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, withArgs(toOIDC, "--org", "org_c")...)
	if res.code != 1 || !strings.Contains(res.err, "  org_a   12 rows, settings\n") ||
		!strings.Contains(res.err, "--org names no organization this install holds data for. Choose one of those listed above. Nothing was changed.") {
		t.Fatalf("unknown --org: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)
	// An id is matched exactly.
	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, withArgs(toOIDC, "--org", "ORG_A")...)
	if res.code != 1 || !strings.Contains(res.err, "--org names no organization") {
		t.Fatalf("--org ORG_A: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)
}

func TestAuthSwitchToOIDCOrgWithoutOrganizations(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n"}, withArgs(toOIDC, "--org", "org_a")...)
	if res.code != 1 || !strings.Contains(res.err, "This install holds no data under an organization, so --org is not needed. Leave it out.") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)
}

// "" and "default" cannot be OIDC_ORG_ID: listed, never chosen.
func TestAuthSwitchToOIDCUnusableOrganizationIDs(t *testing.T) {
	for _, id := range []string{"", "default"} {
		repo := authRepo(t, "clerk", clerkCfg)
		rep := `{"ok":true,"organizations":[{"id":"` + id + `","rows":3,"settings":true}],"unscopedRows":0}`
		for _, args := range [][]string{toOIDC, withArgs(toOIDC, "--org", id)} {
			res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, args...)
			want := `This install holds data under an organization id the console cannot use ("` + id + `"). Nothing was changed.`
			if res.code != 1 || !strings.Contains(res.err, want) {
				t.Fatalf("id %q, %v: exit %d: %s", id, args, res.code, res.all())
			}
			unchanged(t, repo, clerkCfg, res)
		}
	}
	// Beside a usable one: listed and marked, and refused by --org.
	rep := `{"ok":true,"organizations":[{"id":"default","rows":3,"settings":true},{"id":"org_a","rows":1,"settings":false}],"unscopedRows":0}`
	repo := authRepo(t, "clerk", clerkCfg)
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, toOIDC...)
	if res.code != 1 || !strings.Contains(res.err, "  default   3 rows, settings   (the console cannot use this id)\n") ||
		!strings.Contains(res.err, "  org_a   1 rows, no settings\n") || !strings.Contains(res.err, "more than one organization") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)
	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, withArgs(toOIDC, "--org", "default")...)
	if res.code != 1 || !strings.Contains(res.err, `organization id the console cannot use ("default")`) {
		t.Fatalf("--org default: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)
	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: &rep}, withArgs(toOIDC, "--org", "org_a")...)
	switched(t, repo, clerkCfg, res)
	if cfgOf(t, repo).OIDCOrgID != "org_a" {
		t.Fatal("org_a not written")
	}
}

// The backend is not running: the report runs in a one-off container.
func TestAuthSwitchToOIDCBackendDown(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", ps: ptr(`[{"Service":"caddy","State":"running"},{"Service":"backend","State":"restarting"}]`)}, toOIDC...)
	switched(t, repo, clerkCfg, res)
	if !slices.Equal(res.calls, reportCalls(repo, false)) {
		t.Errorf("docker calls %q", res.calls)
	}
}

func TestAuthSwitchToOIDCReportFailures(t *testing.T) {
	upgrade := reRunSentence
	could := func(cat string) string {
		return "The install could not report which organizations it holds data for (" + cat + "). Nothing was changed."
	}
	for name, tc := range map[string]struct {
		out  string
		err  error
		want func(repo string) string
	}{
		"module not found":    {"", exitCode(1), upgrade},
		"cannot start":        {"", errors.New(`exec: "docker": executable file not found in $PATH`), upgrade},
		"database_unreadable": {`{"ok":false,"error":"database_unreadable"}` + "\n", exitCode(1), func(string) string { return could("database_unreadable") }},
		"settings_unreadable": {`{"ok":false,"error":"settings_unreadable"}` + "\n", exitCode(1), func(string) string { return could("settings_unreadable") }},
		"unexpected":          {`{"ok":false,"error":"unexpected"}` + "\n", exitCode(1), func(string) string { return could("unexpected") }},
		"unknown category":    {`{"ok":false,"error":"\u001b[2Jwiped"}`, exitCode(1), func(string) string { return could("unreadable answer") }},
		"empty, exit 0":       {"", nil, func(string) string { return could("unreadable answer") }},
		"two lines":           {noOrgsReport + noOrgsReport, nil, func(string) string { return could("unreadable answer") }},
		"not JSON":            {"ready\n", nil, func(string) string { return could("unreadable answer") }},
		"wrong types":         {`{"ok":true,"organizations":[{"id":1,"rows":"2","settings":0}],"unscopedRows":0}`, nil, func(string) string { return could("unreadable answer") }},
	} {
		repo := authRepo(t, "clerk", clerkCfg)
		res := runAuth(t, repo, authOpts{stdin: newSecret + "\n", report: ptr(tc.out), reportErr: tc.err}, toOIDC...)
		if want := tc.want(repo); res.code != 1 || !strings.Contains(res.err, want) {
			t.Errorf("%s: exit %d, stderr lacks %q:\n%s", name, res.code, want, res.all())
		}
		unchanged(t, repo, clerkCfg, res)
		if strings.Contains(res.all(), "\x1b") || strings.Contains(res.all(), "wiped") {
			t.Errorf("%s: the report's text reached the output:\n%s", name, res.all())
		}
		// Nothing but ps and the report ran before refusing.
		if !slices.Equal(res.calls, reportCalls(repo, true)) {
			t.Errorf("%s: docker calls %q", name, res.calls)
		}
	}
}

// Validation and the provider come before the report: a refusal there runs nothing.
func TestAuthSwitchToOIDCChecksBeforeTheReport(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n"}, "auth", "set", "--mode", "oidc", "--client-id", "achilles", "--secret-stdin", "--yes")
	if res.code != 1 || !strings.Contains(res.err, "OIDC_ISSUER: OIDC issuer URL is required") {
		t.Fatalf("no issuer: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)
	if len(res.calls) != 0 || res.fetches != 0 {
		t.Errorf("calls %q, fetches %d", res.calls, res.fetches)
	}
	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", fetch: fail(sysprobe.ErrUnreachable)}, toOIDC...)
	if res.code != 1 || !strings.Contains(res.err, "could not reach the provider") {
		t.Fatalf("unreachable: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)
	if len(res.calls) != 0 {
		t.Errorf("docker calls %q", res.calls)
	}
	// --no-issuer-check goes on without the provider.
	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", fetch: fail(sysprobe.ErrUnreachable)}, withArgs(toOIDC, "--no-issuer-check")...)
	switched(t, repo, clerkCfg, res)
	if res.fetches != 0 {
		t.Error("the provider was asked")
	}
}

// The secret: asked on the terminal when the config holds none, refused
// without one, kept when the config holds one from an earlier switch.
func TestAuthSwitchToOIDCSecret(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	args := []string{"auth", "set", "--mode", "oidc", "--issuer", goodIssuer, "--client-id", "achilles"}
	res := runAuth(t, repo, authOpts{stdinTTY: true, passwords: []string{newSecret, newSecret}, stdin: "y\n"}, args...)
	switched(t, repo, clerkCfg, res)
	if cfgOf(t, repo).OIDCClientSecret != newSecret || !strings.Contains(res.err, "New client secret: ") {
		t.Fatalf("not asked or not written: %s", res.all())
	}
	if !strings.Contains(res.out, signOutLine+authConfirmPrompt) {
		t.Errorf("the sign-out line is not just before the prompt:\n%s", res.out)
	}

	repo = authRepo(t, "clerk", clerkCfg)
	res = runAuth(t, repo, authOpts{}, withArgs(args, "--yes")...)
	if res.code != 1 || !strings.Contains(res.err, "The client secret is needed: pipe it with --secret-stdin.") {
		t.Fatalf("no terminal: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)
	if len(res.calls) != 0 || res.fetches != 0 {
		t.Errorf("calls %q, fetches %d", res.calls, res.fetches)
	}

	// An earlier switch back left the OIDC settings: used as they are, the
	// flags given now over them.
	stored := clerkCfg + "AUTH_MODE='clerk'\nOIDC_ISSUER='" + goodIssuer + "'\nOIDC_CLIENT_ID='old-id'\nOIDC_CLIENT_SECRET='" + testSecret + "'\nOIDC_PROVIDER_NAME='Corp SSO'\n"
	repo = authRepo(t, "clerk", stored)
	res = runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "oidc", "--client-id", "achilles", "--yes")
	switched(t, repo, stored, res)
	c := cfgOf(t, repo)
	if c.AuthMode != "oidc" || c.OIDCClientID != "achilles" || c.OIDCClientSecret != testSecret || c.OIDCProviderName != "Corp SSO" {
		t.Fatalf("file: %+v", c)
	}
	if !strings.Contains(res.out, "  sign-in: Clerk → OIDC\n  OIDC_CLIENT_ID: old-id → achilles\n") || strings.Contains(res.out, "client secret: changed") {
		t.Errorf("summary:\n%s", res.out)
	}
}

func TestAuthSwitchToOIDCPromptAndEngineFailure(t *testing.T) {
	repo := authRepo(t, "clerk", clerkCfg)
	res := runAuth(t, repo, authOpts{stdinTTY: true, passwords: []string{newSecret, newSecret}, stdin: "n\n"},
		"auth", "set", "--mode", "oidc", "--issuer", goodIssuer, "--client-id", "achilles")
	if res.code != 0 || !strings.HasSuffix(res.out, signOutLine+authConfirmPrompt+"Nothing was changed.\n") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)

	res = runAuth(t, repo, authOpts{stdin: newSecret + "\n", engineErr: exitCode(3)}, toOIDC...)
	cfg := filepath.Join(repo, "deploy.config.env")
	// backend/.env was not rewritten: the install still signs in with Clerk.
	want := "The deploy script failed. " + stillOldRoute(repo, "Clerk", "oidc", true)
	if res.code != 1 || !strings.Contains(res.err, want) {
		t.Fatalf("exit %d, stderr lacks %q:\n%s", res.code, want, res.all())
	}
	if res.engineRuns != 1 || !slices.Equal(res.engineEnv, []string{switchEnv}) || cfgOf(t, repo).AuthMode != "oidc" || readFileT(t, cfg+".bak") != clerkCfg {
		t.Fatal("the new file and the backup must stay")
	}
}

const oidcWithClerkCfg = authOIDCCfg + "CLERK_PUBLISHABLE_KEY='pk_test_Y2xlcmsuY29ycC5leGFtcGxlLmNvbSQ='\nCLERK_SECRET_KEY='sk_test_Zq81-not-for-output'\n"

func TestAuthSwitchToClerk(t *testing.T) {
	repo := authRepo(t, "oidc", oidcWithClerkCfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "clerk", "--yes")
	switched(t, repo, oidcWithClerkCfg, res)
	c := cfgOf(t, repo)
	if c.AuthMode != "clerk" || c.OIDCIssuer != goodIssuer || c.OIDCClientSecret != testSecret || c.OIDCProviderName != "Corp SSO" || c.OIDCRevalidateMinutes != "90" {
		t.Fatalf("file: %+v", c)
	}
	done := clerkDone("achilles.corp.example.com")
	if !strings.HasPrefix(res.out, "Changes to deploy.config.env:\n  sign-in: OIDC → Clerk\n"+signOutLine) || !strings.HasSuffix(res.out, done+bakNote(repo, true)) {
		t.Errorf("output:\n%s", res.out)
	}
	if res.fetches != 0 || len(res.calls) != 0 {
		t.Errorf("the provider or docker was asked: %d %q", res.fetches, res.calls)
	}
	if strings.Contains(res.all(), "sk_test") {
		t.Error("the Clerk secret key is in the output")
	}
}

func TestAuthSwitchToClerkRefusals(t *testing.T) {
	// No Clerk keys.
	for _, cfg := range []string{authOIDCCfg, authOIDCCfg + "CLERK_PUBLISHABLE_KEY='pk_test_Y2xlcmsuY29ycC5leGFtcGxlLmNvbSQ='\n"} {
		repo := authRepo(t, "oidc", cfg)
		res := runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "clerk", "--yes")
		if res.code != 1 || !strings.Contains(res.err, "Switching to Clerk needs CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY. Add them to "+
			filepath.Join(repo, "deploy.config.env")+", then run this again. Nothing was changed.") {
			t.Fatalf("exit %d: %s", res.code, res.all())
		}
		unchanged(t, repo, cfg, res)
	}
	// OIDC flags with --mode clerk.
	repo := authRepo(t, "oidc", oidcWithClerkCfg)
	res := runAuth(t, repo, authOpts{stdin: newSecret + "\n"}, "auth", "set", "--mode", "clerk", "--issuer", goodIssuer, "--org", "x", "--secret-stdin", "--yes")
	if res.code != 1 || !strings.Contains(res.err, "--mode clerk takes no OIDC settings: leave out --issuer, --org, --secret-stdin. Nothing was changed.") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, oidcWithClerkCfg, res)
	// The prompt.
	res = runAuth(t, repo, authOpts{stdinTTY: true, stdin: "\n"}, "auth", "set", "--mode", "clerk")
	if res.code != 0 || !strings.HasSuffix(res.out, signOutLine+authConfirmPrompt+"Nothing was changed.\n") {
		t.Fatalf("exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, oidcWithClerkCfg, res)
}

func TestAuthSetModeValues(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	for _, v := range []string{"saml", "", "OIDC"} {
		res := runAuth(t, repo, authOpts{}, "auth", "set", "--mode", v, "--yes")
		if res.code != 2 || !strings.Contains(res.err, "Usage: achilles-installer auth set") {
			t.Fatalf("--mode %q: exit %d: %s", v, res.code, res.all())
		}
		unchanged(t, repo, authOIDCCfg, res)
	}
	// --mode equal to the install's mode is ignored: a plain auth set, no
	// switch variable.
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--mode", "oidc", "--client-id", "x2", "--yes")
	if res.code != 0 || cfgOf(t, repo).OIDCClientID != "x2" || res.engineRuns != 1 || res.withEnv != 0 || len(res.calls) != 0 {
		t.Fatalf("exit %d, withEnv %d, calls %q: %s", res.code, res.withEnv, res.calls, res.all())
	}
	if strings.Contains(res.out, "sign-in:") || strings.Contains(res.out, "signed out") {
		t.Errorf("output:\n%s", res.out)
	}
}

func TestAuthSetModeWithNothingInstalled(t *testing.T) {
	for _, cfg := range []string{clerkCfg, authOIDCCfg} {
		for _, mode := range []string{"oidc", "clerk"} {
			repo := authRepo(t, "", cfg)
			res := runAuth(t, repo, authOpts{stdin: newSecret + "\n"}, "auth", "set", "--mode", mode, "--issuer", goodIssuer, "--client-id", "achilles", "--secret-stdin", "--yes")
			want := "Nothing is installed yet. Run the install and choose how people sign in there:\n  sudo " + filepath.Join(repo, "achilles-installer") + " install\n"
			if res.code != 1 || !strings.Contains(res.err, want) {
				t.Fatalf("--mode %s: exit %d: %s", mode, res.code, res.all())
			}
			unchanged(t, repo, cfg, res)
		}
	}
}

// A plain auth set carries no switch variable (TestAuthSetEachFlagLandsInTheFile's run).
func TestAuthSetWithoutModeHasNoSwitchVariable(t *testing.T) {
	repo := authRepo(t, "oidc", authOIDCCfg)
	res := runAuth(t, repo, authOpts{}, "auth", "set", "--client-id", "x2", "--yes")
	if res.code != 0 || res.engineRuns != 1 || res.withEnv != 0 || len(res.engineEnv) != 0 || len(res.calls) != 0 {
		t.Fatalf("exit %d, env %q, calls %q", res.code, res.engineEnv, res.calls)
	}
}

// upgrade's engine run carries no switch variable.
func TestUpgradeHasNoSwitchVariable(t *testing.T) {
	var out, errb bytes.Buffer
	repo := t.TempDir()
	if err := os.WriteFile(filepath.Join(repo, "deploy.config.env"), []byte(oidcCfgText), 0o600); err != nil {
		t.Fatal(err)
	}
	var res authResult
	r := NewRegistry("v2.4.0")
	registerDay2(r, day2IO{
		stdin: strings.NewReader(""), stdout: &out, stderr: &errb, cmd: releaseGit{},
		newRunner: func(string, string, string) (engine.Starter, error) {
			res.engineRuns++
			return envRun{scripted{}, &res}, nil
		},
	})
	if code := r.Run([]string{"upgrade", "--repo", repo, "--yes"}, &out, &errb); code != 0 {
		t.Fatalf("exit %d: %s\n%s", code, out.String(), errb.String())
	}
	if res.engineRuns != 1 || res.withEnv != 0 || len(res.engineEnv) != 0 {
		t.Fatalf("engine runs %d, environment %q", res.engineRuns, res.engineEnv)
	}
}

// Docker not answering, the backend image missing, a report that hangs and
// a Ctrl-C during the report: each stops before anything is written, with
// its own sentence, and nothing runs after the call that failed.
func TestAuthSwitchToOIDCReportStops(t *testing.T) {
	down := `[{"Service":"backend","State":"exited"}]`
	for name, tc := range map[string]struct {
		o     authOpts
		want  func(repo string) string
		calls int // docker calls made
		code  int
	}{
		"docker down":           {authOpts{psErr: exitCode(1)}, dockerSentence, 1, 1},
		"docker cannot start":   {authOpts{psErr: errors.New(`exec: "docker": executable file not found in $PATH`)}, dockerSentence, 1, 1},
		"image missing":         {authOpts{ps: &down, imageMissing: true}, imageSentence, 3, 1},
		"report hangs (exec)":   {authOpts{block: "exec", reportTimeout: 30 * time.Millisecond}, timeoutSentence, 2, 1},
		"ps hangs":              {authOpts{block: "ps", reportTimeout: 30 * time.Millisecond}, timeoutSentence, 1, 1},
		"run hangs":             {authOpts{ps: &down, block: "run", reportTimeout: 30 * time.Millisecond}, timeoutSentence, 4, 1},
		"empty output after ps": {authOpts{report: ptr(""), reportErr: exitCode(1)}, reRunSentence, 2, 1},
	} {
		repo := authRepo(t, "clerk", clerkCfg)
		o := tc.o
		o.stdin = newSecret + "\n"
		res := runAuth(t, repo, o, toOIDC...)
		if want := tc.want(repo); res.code != tc.code || !strings.Contains(res.err, want) {
			t.Errorf("%s: exit %d, stderr lacks %q:\n%s", name, res.code, want, res.all())
		}
		unchanged(t, repo, clerkCfg, res)
		if len(res.calls) != tc.calls {
			t.Errorf("%s: docker calls %q, want %d", name, res.calls, tc.calls)
		}
		for _, c := range res.calls {
			if strings.Contains(c, " run ") && name != "run hangs" {
				t.Errorf("%s: run was called: %q", name, c)
			}
		}
	}

	// Ctrl-C while the report runs: an interrupt, not a timeout.
	repo := authRepo(t, "clerk", clerkCfg)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { time.Sleep(30 * time.Millisecond); cancel() }()
	res := runAuth(t, repo, authOpts{ctx: ctx, stdin: newSecret + "\n", block: "exec"}, toOIDC...)
	if res.code != 130 || !strings.Contains(res.err, "Interrupted. Nothing was changed.") {
		t.Fatalf("interrupt: exit %d: %s", res.code, res.all())
	}
	unchanged(t, repo, clerkCfg, res)
}

func timeoutSentence(string) string {
	return "The install did not answer in time when asked which organizations it holds data for. Nothing was changed."
}

// Every problem that does not concern the secret refuses before the secret
// is asked for: nobody types it twice to be told the issuer is missing.
func TestAuthSwitchToOIDCAsksForTheSecretLast(t *testing.T) {
	for _, args := range [][]string{
		{"auth", "set", "--mode", "oidc", "--client-id", "achilles"},
		{"auth", "set", "--mode", "oidc", "--issuer", goodIssuer},
		{"auth", "set", "--mode", "oidc", "--issuer", goodIssuer, "--client-id", "achilles", "--role-map", "boss=x"},
	} {
		repo := authRepo(t, "clerk", clerkCfg)
		asked := 0
		res := runAuth(t, repo, authOpts{stdinTTY: true, stdin: "y\n", passwords: []string{newSecret, newSecret}, onPassword: func() { asked++ }}, args...)
		if res.code != 1 || asked != 0 || !strings.Contains(res.err, "Nothing was changed") {
			t.Errorf("%v: exit %d, secret asked %d times: %s", args, res.code, asked, res.all())
		}
		if strings.Contains(res.err, "OIDC_CLIENT_SECRET") {
			t.Errorf("%v: the missing secret is reported:\n%s", args, res.err)
		}
		unchanged(t, repo, clerkCfg, res)
		if res.fetches != 0 || len(res.calls) != 0 {
			t.Errorf("%v: fetches %d, calls %q", args, res.fetches, res.calls)
		}
	}
	// Nothing else is wrong: asked, then the switch goes on.
	repo := authRepo(t, "clerk", clerkCfg)
	asked := 0
	res := runAuth(t, repo, authOpts{stdinTTY: true, stdin: "y\n", passwords: []string{newSecret, newSecret}, onPassword: func() { asked++ }},
		"auth", "set", "--mode", "oidc", "--issuer", goodIssuer, "--client-id", "achilles")
	if res.code != 0 || asked != 2 {
		t.Fatalf("exit %d, asked %d: %s", res.code, asked, res.all())
	}
}

// Several organizations and a file that names one from an earlier switch:
// the refusal says how to keep it. Not for an id the install does not hold.
func TestAuthSwitchToOIDCSeveralOrganizationsNamesTheStoredOne(t *testing.T) {
	rep := `{"ok":true,"organizations":[{"id":"org_a","rows":12,"settings":true},{"id":"org_b","rows":2,"settings":false}],"unscopedRows":0}`
	stored := clerkCfg + "AUTH_MODE='clerk'\nOIDC_ISSUER='" + goodIssuer + "'\nOIDC_CLIENT_ID='achilles'\nOIDC_CLIENT_SECRET='" + testSecret + "'\nOIDC_ORG_ID='org_b'\n"
	repo := authRepo(t, "clerk", stored)
	res := runAuth(t, repo, authOpts{report: &rep}, "auth", "set", "--mode", "oidc", "--yes")
	want := "The others' data stays in place and out of reach.\n" + cfgIn(repo) + " names org_b from an earlier switch: add --org org_b to keep it.\n"
	if res.code != 1 || !strings.HasSuffix(res.err, want) || strings.Contains(res.err, "(no organization)") {
		t.Fatalf("exit %d, stderr does not end with\n%s\ngot:\n%s", res.code, want, res.all())
	}
	unchanged(t, repo, stored, res)

	other := strings.Replace(stored, "OIDC_ORG_ID='org_b'", "OIDC_ORG_ID='org_z'", 1)
	repo = authRepo(t, "clerk", other)
	res = runAuth(t, repo, authOpts{report: &rep}, "auth", "set", "--mode", "oidc", "--yes")
	if res.code != 1 || strings.Contains(res.err, "from an earlier switch") {
		t.Fatalf("unreported stored id: exit %d: %s", res.code, res.all())
	}
}

// The provider check and the organization report come before the secret:
// each refusal they can make happens with the secret reader never called.
func TestAuthSecretIsAskedAfterTheProviderAndTheReport(t *testing.T) {
	several := `{"ok":true,"organizations":[{"id":"org_a","rows":1,"settings":false},{"id":"org_b","rows":1,"settings":false}],"unscopedRows":0}`
	args := []string{"auth", "set", "--mode", "oidc", "--issuer", goodIssuer, "--client-id", "achilles"}
	for name, o := range map[string]authOpts{
		"provider unreachable":      {fetch: fail(sysprobe.ErrUnreachable)},
		"post-only provider, basic": {fetch: answer(discovery(`["client_secret_post"]`))},
		"Docker stopped":            {psErr: exitCode(1)},
		"several organizations":     {report: &several},
		"report not readable":       {report: ptr("not json")},
	} {
		repo := authRepo(t, "clerk", clerkCfg)
		asked := 0
		o.stdinTTY, o.stdin, o.passwords, o.onPassword = true, "y\n", []string{newSecret, newSecret}, func() { asked++ }
		a := args
		if name == "post-only provider, basic" {
			a = withArgs(args, "--token-auth-method", "basic")
		}
		res := runAuth(t, repo, o, a...)
		if res.code != 1 || asked != 0 {
			t.Errorf("%s: exit %d, secret asked %d times: %s", name, res.code, asked, res.all())
		}
		unchanged(t, repo, clerkCfg, res)
	}
	// A plain auth set --rotate-secret: the provider first too.
	repo := authRepo(t, "oidc", authOIDCCfg)
	asked := 0
	res := runAuth(t, repo, authOpts{stdinTTY: true, passwords: []string{newSecret, newSecret}, onPassword: func() { asked++ }, fetch: fail(sysprobe.ErrUnreachable)},
		"auth", "set", "--rotate-secret", "--yes")
	if res.code != 1 || asked != 0 {
		t.Errorf("plain: exit %d, secret asked %d times: %s", res.code, asked, res.all())
	}
	unchanged(t, repo, authOIDCCfg, res)
	// --secret-stdin is read after them as well: a refusal leaves the pipe unread.
	repo = authRepo(t, "clerk", clerkCfg)
	stdin := &countingReader{data: newSecret + "\n"}
	res = runAuth(t, repo, authOpts{stdinReader: stdin, psErr: exitCode(1)}, toOIDC...)
	if res.code != 1 || stdin.reads != 0 {
		t.Errorf("stdin: exit %d, %d reads: %s", res.code, stdin.reads, res.all())
	}
}

// countingReader counts the reads of standard input.
type countingReader struct {
	data  string
	reads int
}

func (c *countingReader) Read(p []byte) (int, error) {
	c.reads++
	if c.data == "" {
		return 0, io.EOF
	}
	n := copy(p, c.data)
	c.data = c.data[n:]
	return n, nil
}

func dockerSentence(string) string {
	return "docker compose ps failed, so the install could not be asked which organizations it holds data for. " +
		"Check that Docker is running and that this install's files can be read, then run this again. Nothing was changed."
}

func reRunSentence(repo string) string {
	return "This install's backend could not report which organizations it holds data for; it may be older than this command. " +
		"Re-run the install, then run this again:\n  sudo " + binOf(repo) + " install --config " + cfgIn(repo) + " --yes\nNothing was changed."
}

func imageSentence(repo string) string {
	return "The console's backend image is not on this server, so the install could not be asked which organizations it holds data for. " +
		"Re-run the install, then run this again:\n  sudo " + binOf(repo) + " install --config " + cfgIn(repo) + " --yes\nNothing was changed."
}

// clerkDone is a successful switch to Clerk's closing text (before the
// backup note).
func clerkDone(domain string) string {
	return "The install signs in with Clerk. The OIDC settings are kept in deploy.config.env for a later switch.\n" +
		"If nobody has the admin role in Clerk yet:\n" + clerkadmin.ManualSteps(domain) + "\n"
}
