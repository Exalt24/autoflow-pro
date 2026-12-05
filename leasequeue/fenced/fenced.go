// Package fenced is a tiny key value store that shows what a fencing token is for.
//
// A lease alone cannot stop a worker that paused past its ttl from writing: the worker checks its lease, pauses,
// and writes after somebody else reclaimed the job. The check has to happen where the write lands. This resource
// remembers the highest token it has seen for each key and refuses a write that carries a lower one.
package fenced

import (
	"errors"
	"sync"
)

// ErrStaleToken means the write carried a token lower than one the resource already accepted for that key.
var ErrStaleToken = errors.New("fenced: write refused, a higher token was already accepted for this key")

// Resource is the store. With fencing off it accepts every write, which is the control the tests compare against.
type Resource struct {
	mu      sync.Mutex
	fencing bool
	values  map[string]string
	highest map[string]int64
	refused int
}

// New returns an empty resource.
func New(fencing bool) *Resource {
	return &Resource{fencing: fencing, values: map[string]string{}, highest: map[string]int64{}}
}

// Write stores value under key if token is at least the highest token seen for the key. Equal is accepted so one
// holder can write more than once.
func (r *Resource) Write(key, value string, token int64) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	// write: a token that went backwards is refused
	if r.fencing && token < r.highest[key] {
		r.refused++
		return ErrStaleToken
	}
	r.highest[key] = max(r.highest[key], token)
	r.values[key] = value
	return nil
}

// Read returns the value last accepted for key.
func (r *Resource) Read(key string) (value string, ok bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	value, ok = r.values[key]
	return value, ok
}

// HighestToken is the highest token accepted for key, 0 if none.
func (r *Resource) HighestToken(key string) int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.highest[key]
}

// Refused is how many writes were turned away.
func (r *Resource) Refused() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.refused
}
