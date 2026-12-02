package config

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
)

// InstalledMode is the sign-in mode of the install in repoRoot, read from
// the backend/.env an earlier run of the deploy script wrote: "oidc" when its
// AUTH_MODE is oidc (quoted or not), else "clerk". installed is false when
// the file is absent or cannot be read: no install has run there.
//
// The file holds the install's secrets, so it is read line by line and only
// a line whose key is AUTH_MODE is looked at; no other line's content is
// kept, returned or put in an error.
func InstalledMode(repoRoot string) (mode string, installed bool) {
	f, err := os.Open(filepath.Join(repoRoot, "backend", ".env"))
	if err != nil {
		return "", false
	}
	defer f.Close()
	oidc := false
	r := bufio.NewReaderSize(f, 4096)
	for {
		line, err := r.ReadSlice('\n')
		long := errors.Is(err, bufio.ErrBufferFull)
		if isKey, isOIDC := authModeLine(line); isKey {
			// Last line wins; an AUTH_MODE line longer than the buffer is
			// not "oidc" either.
			oidc = isOIDC && !long
		}
		for errors.Is(err, bufio.ErrBufferFull) { // the rest of a long line
			_, err = r.ReadSlice('\n')
		}
		switch {
		case err == nil:
		case errors.Is(err, io.EOF):
			if oidc {
				return "oidc", true
			}
			return "clerk", true
		default:
			return "", false // unreadable
		}
	}
}

// authModeLine reports whether line (one line of an env file, possibly cut)
// sets AUTH_MODE and, if so, whether to oidc: the deploy script's reading,
// plus a leading export, spaces around "=" and a trailing " #comment".
func authModeLine(line []byte) (isKey, oidc bool) {
	s := bytes.TrimRight(line, "\r\n")
	s = bytes.TrimLeft(s, " \t")
	if rest, ok := bytes.CutPrefix(s, []byte("export")); ok && len(rest) > 0 && (rest[0] == ' ' || rest[0] == '\t') {
		s = bytes.TrimLeft(rest, " \t")
	}
	rest, ok := bytes.CutPrefix(s, []byte("AUTH_MODE"))
	if !ok {
		return false, false
	}
	rest = bytes.TrimLeft(rest, " \t")
	val, ok := bytes.CutPrefix(rest, []byte("="))
	if !ok {
		return false, false // another key (AUTH_MODE_X=) or no assignment
	}
	for i := 1; i < len(val); i++ {
		if val[i] == '#' && (val[i-1] == ' ' || val[i-1] == '\t') {
			val = val[:i]
			break
		}
	}
	// Like the script: every quote and blank dropped.
	var b [8]byte
	n := 0
	for _, c := range val {
		switch c {
		case '"', '\'', ' ', '\t', '\r':
			continue
		}
		if n == len(b) {
			return true, false // longer than "oidc"
		}
		b[n] = c
		n++
	}
	return true, string(b[:n]) == "oidc"
}

// oidcScriptMarker is in every deploy script that can set up OIDC sign-in.
var oidcScriptMarker = []byte("OIDC_KEYS=(")

// ScriptSupportsOIDC reports whether repoRoot's scripts/deploy-server.sh can
// set up identity-provider sign-in (a checkout older than that cannot).
func ScriptSupportsOIDC(repoRoot string) bool {
	b, err := os.ReadFile(filepath.Join(repoRoot, "scripts", "deploy-server.sh"))
	return err == nil && bytes.Contains(b, oidcScriptMarker)
}
