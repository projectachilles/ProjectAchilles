package engine

import (
	"context"
	"slices"
	"testing"
)

// WithEnv gives one run extra variables and leaves the Runner it was called
// on as it was.
func TestRunnerWithEnvAddsVariablesToOneRun(t *testing.T) {
	root := fakeRepo(t, `#!/usr/bin/env bash
echo "s=${ACHILLES_SWITCH_AUTH_MODE:-unset} x=${EXTRA:-unset}"
`)
	base := Runner{RepoRoot: root, ConfigPath: "cfg.env", InstallerBin: "/bin/true", Env: make([]string, 1, 4)}
	base.Env[0] = "EXTRA=1"
	var es EnvStarter = base
	run := func(s Starter) string {
		t.Helper()
		ch, wait, err := s.Start(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		got := collect(t, ch)
		if err := wait(); err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 {
			t.Fatalf("events %+v", got)
		}
		return got[0].Text
	}
	t.Setenv("ACHILLES_SWITCH_AUTH_MODE", "")
	if got := run(es.WithEnv("ACHILLES_SWITCH_AUTH_MODE=1")); got != "s=1 x=1" {
		t.Fatalf("with the variable: %q", got)
	}
	if !slices.Equal(base.Env, []string{"EXTRA=1"}) || cap(base.Env) != 4 || base.Env[:2][1] != "" {
		t.Fatalf("the base runner changed: %q", base.Env[:2])
	}
	if got := run(base); got != "s=unset x=1" {
		t.Fatalf("without: %q", got)
	}
}

// An ACHILLES_SWITCH_AUTH_MODE already in the installer's own environment
// never reaches a run: only WithEnv gives it, once.
func TestRunnerDropsAnInheritedSwitchVariable(t *testing.T) {
	root := fakeRepo(t, `#!/usr/bin/env bash
echo "n=$(env | grep -c '^ACHILLES_SWITCH_AUTH_MODE=') v=${ACHILLES_SWITCH_AUTH_MODE:-unset} other=${ACHILLES_SWITCH_AUTH_MODE_X:-unset}"
`)
	t.Setenv("ACHILLES_SWITCH_AUTH_MODE", "1")
	t.Setenv("ACHILLES_SWITCH_AUTH_MODE_X", "kept")
	run := func(s Starter) string {
		t.Helper()
		ch, wait, err := s.Start(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		got := collect(t, ch)
		if err := wait(); err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 {
			t.Fatalf("events %+v", got)
		}
		return got[0].Text
	}
	base := Runner{RepoRoot: root, ConfigPath: "cfg.env", InstallerBin: "/bin/true"}
	if got := run(base); got != "n=0 v=unset other=kept" {
		t.Fatalf("ordinary run: %q", got)
	}
	if got := run(base.WithEnv("ACHILLES_SWITCH_AUTH_MODE=1")); got != "n=1 v=1 other=kept" {
		t.Fatalf("switch run: %q", got)
	}
}
