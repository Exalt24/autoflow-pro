// Package leasequeue is a work queue whose claims are leases with fencing tokens.
//
// A worker claims a job and gets a Lease: the job id, an expiry and a Token. The token is a per-job counter that
// goes up in the same atomic step as every claim, a reclaim after expiry included, so two claims of one job never
// carry the same token and a later claim always carries a larger one. Heartbeat, Complete and Fail are accepted
// only when the presented token is the job's current token. A worker that paused past its ttl and woke up after
// someone else reclaimed the job holds an old token and is refused with ErrStaleLease. The same token travels to
// whatever the worker writes to, so that resource can refuse the stale write too (see package fenced).
//
// Time never comes from the wall clock inside the logic. The in-memory store reads an injected Clock and the
// Postgres store reads the database clock with now().
package leasequeue

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// State is where a job is in its life. done and dead are final.
type State string

const (
	StateQueued  State = "queued"
	StateRunning State = "running"
	StateDone    State = "done"
	StateDead    State = "dead"
)

// Job is the stored row. Attempts and Token both go up by one on every claim.
type Job struct {
	ID           int64
	Key          string
	Payload      []byte
	State        State
	Attempts     int
	Token        int64
	LeaseOwner   string
	LeaseExpires time.Time
	AvailableAt  time.Time
	Result       []byte
	LastError    string
}

// Lease is what Claim hands a worker and what the worker presents on every later call.
type Lease struct {
	JobID     int64
	Token     int64
	Worker    string
	ExpiresAt time.Time
}

var (
	// ErrStaleLease means the token presented is not the job's current token, or the job is no longer running.
	ErrStaleLease = errors.New("leasequeue: stale lease")
	// ErrNotFound means no job has that id.
	ErrNotFound = errors.New("leasequeue: job not found")
	// ErrBadArgument means an empty key, a ttl under one millisecond and the like.
	ErrBadArgument = errors.New("leasequeue: bad argument")
)

// Clock is the only source of time for the in-memory store.
type Clock interface {
	Now() time.Time
}

// Config is the retry policy. A failed or expired attempt number n (1 based) waits Backoff(n) before the next
// attempt; after MaxAttempts attempts the job is dead lettered.
type Config struct {
	MaxAttempts int
	BaseBackoff time.Duration
	MaxBackoff  time.Duration
}

// Validate keeps the numbers inside what both stores compute the same way (whole milliseconds, no overflow).
func (c Config) Validate() error {
	switch {
	case c.MaxAttempts < 1 || c.MaxAttempts > 30:
		return fmt.Errorf("%w: MaxAttempts %d, want 1 to 30", ErrBadArgument, c.MaxAttempts)
	case c.BaseBackoff < time.Millisecond || c.BaseBackoff > time.Hour || c.BaseBackoff%time.Millisecond != 0:
		return fmt.Errorf("%w: BaseBackoff %v, want whole milliseconds from 1ms to 1h", ErrBadArgument, c.BaseBackoff)
	case c.MaxBackoff < c.BaseBackoff || c.MaxBackoff%time.Millisecond != 0:
		return fmt.Errorf("%w: MaxBackoff %v, want whole milliseconds and at least BaseBackoff", ErrBadArgument, c.MaxBackoff)
	}
	return nil
}

// Backoff is BaseBackoff doubled for every attempt after the first, capped at MaxBackoff. There is no jitter, so
// a run is reproducible.
func (c Config) Backoff(attempts int) time.Duration {
	d := c.BaseBackoff
	for i := 1; i < attempts && d < c.MaxBackoff; i++ {
		d *= 2
	}
	if d > c.MaxBackoff {
		d = c.MaxBackoff
	}
	return d
}

// Store is the whole API. Each method is one atomic step in both implementations.
type Store interface {
	// Enqueue adds a job. A key that already exists returns the existing job's id with created false and leaves
	// the stored payload alone.
	Enqueue(ctx context.Context, key string, payload []byte) (id int64, created bool, err error)
	// Claim leases the oldest eligible job to worker for ttl: a queued job whose backoff has passed, or a running
	// job whose lease has expired and that still has attempts left. The bool is false when there is none.
	Claim(ctx context.Context, worker string, ttl time.Duration) (Lease, bool, error)
	// Heartbeat moves the lease expiry to now plus ttl. ErrStaleLease if the token is not the current one.
	Heartbeat(ctx context.Context, l Lease, ttl time.Duration) (Lease, error)
	// Complete finishes the job. ErrStaleLease if the token is not the current one or the job is not running.
	Complete(ctx context.Context, l Lease, result []byte) error
	// Fail ends this attempt. The job goes back to queued after the backoff, or to dead once MaxAttempts attempts
	// were made. It returns the new state. ErrStaleLease if the token is not the current one.
	Fail(ctx context.Context, l Lease, reason string) (State, error)
	// Get reads one job.
	Get(ctx context.Context, id int64) (Job, error)
	// List reads every job, ordered by id.
	List(ctx context.Context) ([]Job, error)
}

// FakeClock is a Clock a test moves by hand.
type FakeClock struct {
	now time.Time
}

// NewFakeClock starts at t.
func NewFakeClock(t time.Time) *FakeClock { return &FakeClock{now: t} }

// Now returns the fake time.
func (c *FakeClock) Now() time.Time { return c.now }

// Advance moves the clock by d. A negative d is a backward jump.
func (c *FakeClock) Advance(d time.Duration) { c.now = c.now.Add(d) }

// Set puts the clock at t.
func (c *FakeClock) Set(t time.Time) { c.now = t }
