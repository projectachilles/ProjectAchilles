package sysprobe

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRealSystemFetchJSON(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"issuer":"x"}`))
	}))
	defer srv.Close()

	var s System = RealSystem{}
	f, err := s.FetchJSON(context.Background(), srv.URL, "")
	if err != nil || string(f.Body) != `{"issuer":"x"}` || f.StoreUnknown {
		t.Fatalf("FetchJSON = %+v, %v", f, err)
	}
}
