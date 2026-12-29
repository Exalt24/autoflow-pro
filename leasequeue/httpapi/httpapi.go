// Package httpapi puts the queue behind HTTP for workers that are not written in Go.
//
// Every request carries a bearer token, and each token has one role: a producer adds jobs, a worker claims and
// finishes them, and both may read one job. The fencing rule stays in the store: a stale token answers 409.
package httpapi

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/Exalt24/autoflow-pro/leasequeue"
)

// Role is what a token may do.
type Role string

const (
	Producer Role = "producer"
	Worker   Role = "worker"
)

const maxBody = 64 << 10

type api struct {
	store  leasequeue.Store
	tokens map[[32]byte]Role
	log    *slog.Logger
}

// New returns the routes. tokens maps a bearer token to its role; an empty token is ignored.
func New(store leasequeue.Store, tokens map[string]Role, log *slog.Logger) http.Handler {
	a := &api{store: store, tokens: map[[32]byte]Role{}, log: log}
	for token, role := range tokens {
		if token != "" {
			a.tokens[sha256.Sum256([]byte(token))] = role
		}
	}
	mux := http.NewServeMux()
	mux.Handle("POST /jobs", a.allow(a.enqueue, Producer))
	mux.Handle("GET /jobs/{id}", a.allow(a.get, Producer, Worker))
	mux.Handle("POST /claims", a.allow(a.claim, Worker))
	mux.Handle("POST /jobs/{id}/heartbeat", a.allow(a.heartbeat, Worker))
	mux.Handle("POST /jobs/{id}/complete", a.allow(a.complete, Worker))
	mux.Handle("POST /jobs/{id}/fail", a.allow(a.fail, Worker))
	return a.logged(mux)
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(status int) {
	w.status = status
	w.ResponseWriter.WriteHeader(status)
}

// logged writes one line per request. The token is never logged.
func (a *api) logged(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(sw, r)
		a.log.Info("request", "method", r.Method, "path", r.URL.Path, "status", sw.status,
			"ms", time.Since(start).Milliseconds())
	})
}

// allow answers 401 for no or an unknown token and 403 for a known token with the wrong role.
func (a *api) allow(next http.HandlerFunc, roles ...Role) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		sum := sha256.Sum256([]byte(token))
		var role Role
		for known, candidate := range a.tokens {
			if subtle.ConstantTimeCompare(known[:], sum[:]) == 1 {
				role = candidate
			}
		}
		if !ok || role == "" {
			problem(w, http.StatusUnauthorized, "a valid bearer token is required")
			return
		}
		for _, allowed := range roles {
			if role == allowed {
				next(w, r)
				return
			}
		}
		problem(w, http.StatusForbidden, "this token cannot do that")
	})
}

func reply(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func problem(w http.ResponseWriter, status int, message string) {
	reply(w, status, map[string]string{"error": message})
}

func (a *api) failed(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, leasequeue.ErrStaleLease):
		problem(w, http.StatusConflict, "stale lease")
	case errors.Is(err, leasequeue.ErrNotFound):
		problem(w, http.StatusNotFound, "job not found")
	case errors.Is(err, leasequeue.ErrBadArgument):
		problem(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, context.Canceled):
		problem(w, http.StatusRequestTimeout, "request canceled")
	default:
		a.log.Error("store", "err", err)
		problem(w, http.StatusInternalServerError, "internal error")
	}
}

// decode reads one JSON object and refuses unknown fields, so a misspelt name is not silently dropped.
func decode(w http.ResponseWriter, r *http.Request, into any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		problem(w, http.StatusBadRequest, "body must be one JSON object with known fields")
		return false
	}
	if _, err := dec.Token(); err != io.EOF {
		problem(w, http.StatusBadRequest, "body must be one JSON object with known fields")
		return false
	}
	return true
}

type leaseBody struct {
	Token      int64           `json:"token"`
	Worker     string          `json:"worker"`
	TTLSeconds int             `json:"ttlSeconds,omitempty"`
	Result     json.RawMessage `json:"result,omitempty"`
	Reason     string          `json:"reason,omitempty"`
}

func lease(w http.ResponseWriter, r *http.Request, body *leaseBody) (leasequeue.Lease, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		problem(w, http.StatusBadRequest, "job id must be a number")
		return leasequeue.Lease{}, false
	}
	if !decode(w, r, body) {
		return leasequeue.Lease{}, false
	}
	return leasequeue.Lease{JobID: id, Token: body.Token, Worker: body.Worker}, true
}

func (a *api) enqueue(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Key     string          `json:"key"`
		Payload json.RawMessage `json:"payload"`
	}
	if !decode(w, r, &body) {
		return
	}
	id, created, err := a.store.Enqueue(r.Context(), body.Key, body.Payload)
	if err != nil {
		a.failed(w, err)
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	reply(w, status, map[string]any{"id": id, "created": created})
}

func (a *api) claim(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Worker     string `json:"worker"`
		TTLSeconds int    `json:"ttlSeconds"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Worker == "" {
		problem(w, http.StatusBadRequest, "worker is required")
		return
	}
	l, found, err := a.store.Claim(r.Context(), body.Worker, time.Duration(body.TTLSeconds)*time.Second)
	if err != nil {
		a.failed(w, err)
		return
	}
	if !found {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	job, err := a.store.Get(r.Context(), l.JobID)
	if err != nil {
		a.failed(w, err)
		return
	}
	reply(w, http.StatusOK, map[string]any{"id": l.JobID, "token": l.Token, "expiresAt": l.ExpiresAt,
		"payload": json.RawMessage(job.Payload)})
}

func (a *api) heartbeat(w http.ResponseWriter, r *http.Request) {
	var body leaseBody
	l, ok := lease(w, r, &body)
	if !ok {
		return
	}
	renewed, err := a.store.Heartbeat(r.Context(), l, time.Duration(body.TTLSeconds)*time.Second)
	if err != nil {
		a.failed(w, err)
		return
	}
	reply(w, http.StatusOK, map[string]any{"expiresAt": renewed.ExpiresAt})
}

func (a *api) complete(w http.ResponseWriter, r *http.Request) {
	var body leaseBody
	l, ok := lease(w, r, &body)
	if !ok {
		return
	}
	if err := a.store.Complete(r.Context(), l, body.Result); err != nil {
		a.failed(w, err)
		return
	}
	reply(w, http.StatusOK, map[string]any{"state": leasequeue.StateDone})
}

func (a *api) fail(w http.ResponseWriter, r *http.Request) {
	var body leaseBody
	l, ok := lease(w, r, &body)
	if !ok {
		return
	}
	state, err := a.store.Fail(r.Context(), l, body.Reason)
	if err != nil {
		a.failed(w, err)
		return
	}
	reply(w, http.StatusOK, map[string]any{"state": state})
}

func (a *api) get(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		problem(w, http.StatusBadRequest, "job id must be a number")
		return
	}
	job, err := a.store.Get(r.Context(), id)
	if err != nil {
		a.failed(w, err)
		return
	}
	reply(w, http.StatusOK, map[string]any{"id": job.ID, "key": job.Key, "state": job.State,
		"attempts": job.Attempts, "lastError": job.LastError})
}
