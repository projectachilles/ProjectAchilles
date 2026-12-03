package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// State represents the persisted agent state.
type State struct {
	AgentID                 string         `json:"agent_id"`
	LastTaskID              string         `json:"last_task_id,omitempty"`
	LastHeartbeat           *time.Time     `json:"last_heartbeat,omitempty"`
	Version                 string         `json:"version"`
	LastSuccessfulHeartbeat *time.Time     `json:"last_successful_heartbeat,omitempty"`
	LastAppliedUpdate       *AppliedUpdate `json:"last_applied_update,omitempty"`
}

// AppliedUpdate records the most recent self-update the agent installed, so
// that after the restart it can tell whether the binary it installed actually
// reports the version it was advertised as.
type AppliedUpdate struct {
	Version     string    `json:"version"`      // version the server advertised
	SHA256      string    `json:"sha256"`       // digest of the installed artifact
	FromVersion string    `json:"from_version"` // version running when it was installed
	AppliedAt   time.Time `json:"applied_at"`
}

// Store manages reading and writing agent state to disk.
type Store struct {
	path  string
	mu    sync.RWMutex
	state State
}

// New creates a Store backed by state.json inside the given directory.
// It creates the directory with mode 0700 and loads any existing state.
//
// A state.json that cannot be parsed is moved aside (state.json.corrupt-<unix
// time>) and the store starts empty, with a warning in the agent log. The file
// only caches heartbeat/task bookkeeping (identity and key live in the config),
// and a hard shutdown can leave it NUL-filled: failing here made the service
// exit before it reported to the service manager, so every start failed with
// error 1053 and the endpoint needed a visit.
func New(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, fmt.Errorf("create store dir %s: %w", dir, err)
	}

	p := filepath.Join(dir, "state.json")
	s := &Store{path: p}

	st, err := read(p)
	if err == nil {
		s.state = st
		return s, nil
	}
	if !errors.As(err, new(*json.SyntaxError)) && !errors.As(err, new(*json.UnmarshalTypeError)) &&
		!errors.Is(err, errEmptyState) {
		return nil, err // unreadable for another reason (permissions, I/O): don't hide it
	}
	backup := fmt.Sprintf("%s.corrupt-%d", p, time.Now().Unix())
	if rerr := os.Rename(p, backup); rerr != nil {
		return nil, fmt.Errorf("%w; moving it aside also failed: %v", err, rerr)
	}
	log.Printf("warning: %v; moved it to %s and starting with empty state", err, backup)
	return s, nil
}

// Read returns the persisted state without creating, moving or writing
// anything (for --status, which must not change a running agent's files). A
// missing file is the zero State; a corrupt one is an error.
func Read(dir string) (State, error) {
	return read(filepath.Join(dir, "state.json"))
}

var errEmptyState = errors.New("state file is empty")

func read(p string) (State, error) {
	var st State
	data, err := os.ReadFile(p)
	if errors.Is(err, fs.ErrNotExist) {
		return st, nil
	}
	if err != nil {
		return st, fmt.Errorf("read state %s: %w", p, err)
	}
	if len(data) == 0 {
		return st, fmt.Errorf("parse state %s: %w", p, errEmptyState)
	}
	if err := json.Unmarshal(data, &st); err != nil {
		return State{}, fmt.Errorf("parse state %s: %w", p, err)
	}
	return st, nil
}

// Get returns a copy of the current state.
func (s *Store) Get() State {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.state
}

// Update applies fn to the state, then persists it to disk.
func (s *Store) Update(fn func(*State)) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	fn(&s.state)

	data, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal state: %w", err)
	}

	return writeAtomic(s.path, data)
}

// writeAtomic replaces path with data via a synced temp file in the same
// directory and a rename. os.WriteFile truncates first, so a power loss could
// leave state.json NUL-filled or partial; with the rename the file is either
// the old or the new content. (Same pattern as config.Save.)
func writeAtomic(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".state-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp state in %s: %w", filepath.Dir(path), err)
	}
	tmpPath := tmp.Name()
	defer func() {
		if tmpPath != "" {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp state %s: %w", tmpPath, err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp state %s: %w", tmpPath, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp state %s: %w", tmpPath, err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("replace state %s: %w", path, err)
	}
	tmpPath = ""
	return nil
}
