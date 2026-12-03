package store

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeState(t *testing.T, dir string, data []byte) string {
	t.Helper()
	p := filepath.Join(dir, "state.json")
	if err := os.WriteFile(p, data, 0600); err != nil {
		t.Fatal(err)
	}
	return p
}

func names(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

func TestNewMissingFileStartsEmpty(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if s.Get() != (State{}) {
		t.Errorf("state = %+v, want zero", s.Get())
	}
}

func TestNewLoadsValidState(t *testing.T) {
	dir := t.TempDir()
	writeState(t, dir, []byte(`{"agent_id":"a1","version":"0.7.6","last_task_id":"t9"}`))
	s, err := New(dir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if got := s.Get(); got.AgentID != "a1" || got.LastTaskID != "t9" || got.Version != "0.7.6" {
		t.Errorf("state = %+v", got)
	}
}

// A hard shutdown can leave state.json at its full size but NUL-filled (seen
// on Windows laptops). The agent must start with empty state, not exit: under
// the service manager it would otherwise fail every start with error 1053.
func TestNewRecoversNulFilledState(t *testing.T) {
	for name, data := range map[string][]byte{
		"nul-filled": bytes.Repeat([]byte{0}, 220),
		"truncated":  []byte(`{"agent_id":"a1","ver`),
		"empty":      {},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeState(t, dir, data)
			s, err := New(dir)
			if err != nil {
				t.Fatalf("New: %v, want recovery", err)
			}
			if s.Get() != (State{}) {
				t.Errorf("state = %+v, want zero", s.Get())
			}
			got := names(t, dir)
			if len(got) != 1 || !strings.HasPrefix(got[0], "state.json.corrupt-") {
				t.Fatalf("dir = %v, want only the state.json.corrupt-* backup", got)
			}
			kept, err := os.ReadFile(filepath.Join(dir, got[0]))
			if err != nil || !bytes.Equal(kept, data) {
				t.Errorf("backup content changed (err %v)", err)
			}
			// The recovered store must persist normally afterwards.
			if err := s.Update(func(st *State) { st.AgentID = "a2" }); err != nil {
				t.Fatalf("Update after recovery: %v", err)
			}
			if again, err := New(dir); err != nil || again.Get().AgentID != "a2" {
				t.Errorf("reload after recovery: %+v, %v", again, err)
			}
		})
	}
}

func TestUpdateWritesValidJSONAndLeavesNoTempFiles(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	for i := 0; i < 3; i++ {
		if err := s.Update(func(st *State) {
			st.AgentID = "a1"
			st.LastHeartbeat = &now
		}); err != nil {
			t.Fatalf("Update %d: %v", i, err)
		}
	}
	if got := names(t, dir); len(got) != 1 || got[0] != "state.json" {
		t.Fatalf("dir = %v, want only state.json", got)
	}
	data, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	var st State
	if err := json.Unmarshal(data, &st); err != nil {
		t.Fatalf("state.json not valid JSON: %v", err)
	}
	if st.AgentID != "a1" || st.LastHeartbeat == nil || !st.LastHeartbeat.Equal(now) {
		t.Errorf("persisted = %+v", st)
	}
}

func TestUpdateFailureKeepsPreviousFile(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Update(func(st *State) { st.AgentID = "a1" }); err != nil {
		t.Fatal(err)
	}
	// A write that cannot complete (here: the temp file can't be created
	// because the directory is gone) must leave the existing file untouched.
	before, _ := os.ReadFile(filepath.Join(dir, "state.json"))
	broken := &Store{path: filepath.Join(dir, "missing", "state.json")}
	if err := broken.Update(func(st *State) { st.AgentID = "x" }); err == nil {
		t.Fatal("Update into a missing directory succeeded")
	}
	after, _ := os.ReadFile(filepath.Join(dir, "state.json"))
	if !bytes.Equal(before, after) {
		t.Error("previous state.json changed after a failed update")
	}
}

func TestReadIsReadOnly(t *testing.T) {
	dir := t.TempDir()
	p := writeState(t, dir, bytes.Repeat([]byte{0}, 64))
	if _, err := Read(dir); err == nil {
		t.Error("Read of a corrupt state returned no error")
	}
	if got := names(t, dir); len(got) != 1 || got[0] != "state.json" {
		t.Errorf("Read changed the directory: %v", got)
	}
	writeState(t, dir, []byte(`{"agent_id":"a1","version":"1"}`))
	st, err := Read(dir)
	if err != nil || st.AgentID != "a1" {
		t.Errorf("Read = %+v, %v", st, err)
	}
	if _, err := os.Stat(p); err != nil {
		t.Errorf("state.json gone after Read: %v", err)
	}
	if _, err := Read(t.TempDir()); err != nil {
		t.Errorf("Read of a missing state: %v, want zero state and no error", err)
	}
}
