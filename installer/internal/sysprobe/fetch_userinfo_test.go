package sysprobe

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// A URL with user info would make Go send an Authorization: Basic header:
// refused before any connection, as the backend refuses such an issuer.
func TestFetchJSONRefusesUserInfo(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { hits.Add(1) }))
	defer srv.Close()
	hostPort := strings.TrimPrefix(srv.URL, "http://")
	for _, u := range []string{
		"http://user:pass@" + hostPort + "/",
		"http://user@" + hostPort + "/",
		"https://user:pass@127.0.0.1:1/realms/main", // loopback: no name lookup
	} {
		if _, err := fetchJSON(context.Background(), u, "", testFetchTimeout); !errors.Is(err, ErrURLNotAllowed) {
			t.Errorf("%q: want ErrURLNotAllowed, got %v", u, err)
		}
	}
	if hits.Load() != 0 {
		t.Errorf("a URL with user info was fetched (%d requests)", hits.Load())
	}
}
