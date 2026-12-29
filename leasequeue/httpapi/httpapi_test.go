package httpapi_test

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Exalt24/autoflow-pro/leasequeue"
	"github.com/Exalt24/autoflow-pro/leasequeue/httpapi"
)

type client struct {
	t   *testing.T
	url string
}

func (c client) do(method, path, token, body string) (int, map[string]any) {
	c.t.Helper()
	req, err := http.NewRequest(method, c.url+path, strings.NewReader(body))
	if err != nil {
		c.t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	out := map[string]any{}
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

func serve(t *testing.T) (client, *leasequeue.FakeClock) {
	t.Helper()
	clock := leasequeue.NewFakeClock(time.Date(2026, 1, 5, 8, 0, 0, 0, time.UTC))
	store, err := leasequeue.NewMemory(clock, leasequeue.Config{MaxAttempts: 3, BaseBackoff: time.Second, MaxBackoff: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	tokens := map[string]httpapi.Role{"make": httpapi.Producer, "work": httpapi.Worker, "": httpapi.Worker}
	server := httptest.NewServer(httpapi.New(store, tokens, log))
	t.Cleanup(server.Close)
	return client{t, server.URL}, clock
}

func TestEveryRouteNeedsATokenWithTheRightRole(t *testing.T) {
	c, _ := serve(t)
	for _, tc := range []struct {
		method, path, token string
		want                int
	}{
		{"POST", "/jobs", "", http.StatusUnauthorized},
		{"POST", "/jobs", "wrong", http.StatusUnauthorized},
		{"POST", "/jobs", "work", http.StatusForbidden},
		{"POST", "/claims", "make", http.StatusForbidden},
		{"POST", "/jobs/1/heartbeat", "make", http.StatusForbidden},
		{"POST", "/jobs/1/complete", "make", http.StatusForbidden},
		{"POST", "/jobs/1/fail", "make", http.StatusForbidden},
		{"GET", "/jobs/1", "", http.StatusUnauthorized},
	} {
		if got, _ := c.do(tc.method, tc.path, tc.token, `{}`); got != tc.want {
			t.Errorf("%s %s with %q: got %d, want %d", tc.method, tc.path, tc.token, got, tc.want)
		}
	}
}

func TestAStaleWorkerGets409AndChangesNothing(t *testing.T) {
	c, clock := serve(t)
	if status, _ := c.do("POST", "/jobs", "make", `{"key":"invoice-7","payload":{"total":12}}`); status != http.StatusCreated {
		t.Fatalf("enqueue: %d", status)
	}
	if status, body := c.do("POST", "/jobs", "make", `{"key":"invoice-7","payload":{}}`); status != http.StatusOK || body["created"] != false {
		t.Fatalf("second enqueue: %d %v", status, body)
	}
	_, first := c.do("POST", "/claims", "work", `{"worker":"a","ttlSeconds":30}`)
	if first["payload"].(map[string]any)["total"] != float64(12) {
		t.Fatalf("payload: %v", first)
	}
	clock.Advance(31 * time.Second)
	_, second := c.do("POST", "/claims", "work", `{"worker":"b","ttlSeconds":30}`)
	if second["token"].(float64) <= first["token"].(float64) {
		t.Fatalf("token did not rise: %v then %v", first, second)
	}

	if status, _ := c.do("POST", "/jobs/1/complete", "work", `{"worker":"a","token":1}`); status != http.StatusConflict {
		t.Fatalf("stale complete: %d", status)
	}
	if _, job := c.do("GET", "/jobs/1", "make", ""); job["state"] != "running" {
		t.Fatalf("stale call changed the job: %v", job)
	}
	if status, _ := c.do("POST", "/jobs/1/complete", "work", `{"worker":"b","token":2}`); status != http.StatusOK {
		t.Fatalf("current complete: %d", status)
	}
}

func TestBadInputIsRefused(t *testing.T) {
	c, _ := serve(t)
	for _, tc := range []struct {
		path, token, body string
		want              int
	}{
		{"/jobs", "make", `{"key":""}`, http.StatusBadRequest},
		{"/jobs", "make", `{"kye":"a"}`, http.StatusBadRequest},
		{"/jobs", "make", `{"key":"a"}{"key":"b"}`, http.StatusBadRequest},
		{"/jobs", "make", `{"key":"a","payload":"` + strings.Repeat("x", 70<<10) + `"}`, http.StatusBadRequest},
		{"/claims", "work", `{"worker":"a"}`, http.StatusBadRequest},
		{"/claims", "work", `{"ttlSeconds":30}`, http.StatusBadRequest},
		{"/claims", "work", `{"worker":"a","ttlSeconds":30}`, http.StatusNoContent},
		{"/jobs/x/complete", "work", `{}`, http.StatusBadRequest},
		{"/jobs/99/complete", "work", `{"worker":"a","token":1}`, http.StatusNotFound},
	} {
		if got, body := c.do("POST", tc.path, tc.token, tc.body); got != tc.want {
			t.Errorf("%s %.40s: got %d %v, want %d", tc.path, tc.body, got, body, tc.want)
		}
	}
}
