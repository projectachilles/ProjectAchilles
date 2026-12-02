package sysprobe

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// readCAFileWithin fails the test when readCAFile does not return in time
// (a FIFO or a device must never hang the check).
func readCAFileWithin(t *testing.T, p string) ([][]byte, error) {
	t.Helper()
	type res struct {
		certs [][]byte
		err   error
	}
	ch := make(chan res, 1)
	go func() {
		c, err := readCAFile(p)
		ch <- res{c, err}
	}()
	select {
	case r := <-ch:
		return r.certs, r.err
	case <-time.After(5 * time.Second):
		t.Fatalf("readCAFile(%s) did not return", p)
		return nil, nil
	}
}

func assertCAFileRefused(t *testing.T, p, rule string) {
	t.Helper()
	_, err := readCAFileWithin(t, p)
	if !errors.Is(err, ErrCAFile) || !strings.Contains(err.Error(), p) || !strings.Contains(err.Error(), rule) {
		t.Errorf("%s: want ErrCAFile naming the path and %q, got %v", p, rule, err)
	}
}

// The CA file must be a regular file (after following symlinks) of at most
// 1 MiB: /dev/zero or a FIFO must not hang the check.
func TestReadCAFileRegularAndBounded(t *testing.T) {
	dir := t.TempDir()

	fifo := filepath.Join(dir, "ca.fifo")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { // unblock a reader a broken rule left waiting
		if f, err := os.OpenFile(fifo, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			f.Close()
		}
	})
	assertCAFileRefused(t, fifo, "is not a regular file")
	assertCAFileRefused(t, "/dev/zero", "is not a regular file")
	assertCAFileRefused(t, dir, "is not a regular file")

	pemText := certPEM(newRoot(t, "Corp Root").cert)
	big := writeT(t, filepath.Join(dir, "big.pem"), append(pemText, make([]byte, 1<<20)...))
	assertCAFileRefused(t, big, "is larger than 1 MiB")

	// At 1 MiB exactly it is read.
	exact := writeT(t, filepath.Join(dir, "exact.pem"), append(pemText, make([]byte, 1<<20-len(pemText))...))
	if certs, err := readCAFileWithin(t, exact); err != nil || len(certs) != 1 {
		t.Errorf("a 1 MiB file: %d certificates, %v", len(certs), err)
	}

	// A symlink to a good file is followed.
	good := writeT(t, filepath.Join(dir, "good.pem"), pemText)
	link := filepath.Join(dir, "link.pem")
	if err := os.Symlink(good, link); err != nil {
		t.Fatal(err)
	}
	if certs, err := readCAFileWithin(t, link); err != nil || len(certs) != 1 {
		t.Errorf("a symlink: %d certificates, %v", len(certs), err)
	}
	// A symlink to a FIFO is not.
	fifoLink := filepath.Join(dir, "fifo-link.pem")
	if err := os.Symlink(fifo, fifoLink); err != nil {
		t.Fatal(err)
	}
	assertCAFileRefused(t, fifoLink, "is not a regular file")
}

// A shipped-set place that is a FIFO is skipped, without hanging.
func TestShippedPlaceFIFOSkipped(t *testing.T) {
	fifo := filepath.Join(t.TempDir(), "mozilla.trust.p11-kit")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	hostTrust(t, []string{fifo})
	done := make(chan int, 1)
	go func() { done <- len(shippedSet()) }()
	select {
	case n := <-done:
		if n != 0 {
			t.Errorf("a FIFO gave %d certificates", n)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("reading a FIFO place did not return")
	}
}
