package leasequeue

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"time"
)

// Memory is the in-memory Store. One mutex makes every method one atomic step.
type Memory struct {
	mu     sync.Mutex
	clock  Clock
	cfg    Config
	jobs   map[int64]*Job
	byKey  map[string]int64
	order  []int64
	nextID int64
}

// NewMemory returns an empty store that reads time from clock.
func NewMemory(clock Clock, cfg Config) (*Memory, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &Memory{clock: clock, cfg: cfg, jobs: map[int64]*Job{}, byKey: map[string]int64{}}, nil
}

func (m *Memory) Enqueue(_ context.Context, key string, payload []byte) (int64, bool, error) {
	if key == "" {
		return 0, false, fmt.Errorf("%w: empty key", ErrBadArgument)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	// enqueue: a known key returns the job it already made
	if id, ok := m.byKey[key]; ok {
		return id, false, nil
	}
	m.nextID++
	j := &Job{ID: m.nextID, Key: key, Payload: slices.Clone(payload), State: StateQueued, AvailableAt: m.clock.Now()}
	m.jobs[j.ID] = j
	m.byKey[key] = j.ID
	m.order = append(m.order, j.ID)
	return j.ID, true, nil
}

func (m *Memory) Claim(_ context.Context, worker string, ttl time.Duration) (Lease, bool, error) {
	if err := checkTTL(ttl); err != nil {
		return Lease{}, false, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.clock.Now()
	// claim, first pass: a running job whose lease expired with no attempts left is dead lettered
	for _, id := range m.order {
		j := m.jobs[id]
		if j.State == StateRunning && !now.Before(j.LeaseExpires) && j.Attempts >= m.cfg.MaxAttempts {
			j.State = StateDead
			j.LastError = "lease expired after the last attempt"
			j.LeaseOwner = ""
			j.LeaseExpires = time.Time{}
		}
	}
	// claim, second pass: the oldest eligible job
	for _, id := range m.order {
		j := m.jobs[id]
		var eligible bool
		switch {
		case j.State == StateQueued && !now.Before(j.AvailableAt):
			eligible = true
		case j.State == StateRunning && !now.Before(j.LeaseExpires) && j.Attempts < m.cfg.MaxAttempts:
			eligible = true
		}
		if !eligible {
			continue
		}
		j.Token++
		j.Attempts++
		j.State = StateRunning
		j.LeaseOwner = worker
		j.LeaseExpires = now.Add(ttl)
		return Lease{JobID: j.ID, Token: j.Token, Worker: worker, ExpiresAt: j.LeaseExpires}, true, nil
	}
	return Lease{}, false, nil
}

func (m *Memory) Heartbeat(_ context.Context, l Lease, ttl time.Duration) (Lease, error) {
	if err := checkTTL(ttl); err != nil {
		return Lease{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[l.JobID]
	if !ok {
		return Lease{}, ErrNotFound
	}
	// heartbeat: only the holder of the current token
	if j.Token != l.Token || j.State != StateRunning {
		return Lease{}, ErrStaleLease
	}
	j.LeaseExpires = m.clock.Now().Add(ttl) // heartbeat extends the lease
	return Lease{JobID: j.ID, Token: j.Token, Worker: j.LeaseOwner, ExpiresAt: j.LeaseExpires}, nil
}

func (m *Memory) Complete(_ context.Context, l Lease, result []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[l.JobID]
	if !ok {
		return ErrNotFound
	}
	// complete: only the holder of the current token
	if j.State != StateRunning || j.Token != l.Token {
		return ErrStaleLease
	}
	j.State = StateDone
	j.Result = slices.Clone(result)
	j.LeaseOwner = ""
	j.LeaseExpires = time.Time{}
	return nil
}

func (m *Memory) Fail(_ context.Context, l Lease, reason string) (State, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[l.JobID]
	if !ok {
		return "", ErrNotFound
	}
	// fail: only the holder of the current token
	if l.Token != j.Token || j.State != StateRunning {
		return "", ErrStaleLease
	}
	if j.Attempts >= m.cfg.MaxAttempts {
		j.State = StateDead
	} else {
		j.State = StateQueued
		j.AvailableAt = m.clock.Now().Add(m.cfg.Backoff(j.Attempts)) // retry backoff
	}
	j.LastError = reason
	j.LeaseOwner = ""
	j.LeaseExpires = time.Time{}
	return j.State, nil
}

func (m *Memory) Get(_ context.Context, id int64) (Job, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[id]
	if !ok {
		return Job{}, ErrNotFound
	}
	return copyJob(j), nil
}

func (m *Memory) List(_ context.Context) ([]Job, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Job, 0, len(m.order))
	for _, id := range m.order {
		out = append(out, copyJob(m.jobs[id]))
	}
	return out, nil
}

func copyJob(j *Job) Job {
	c := *j
	c.Payload = slices.Clone(j.Payload)
	c.Result = slices.Clone(j.Result)
	return c
}

func checkTTL(ttl time.Duration) error {
	if ttl < time.Millisecond {
		return fmt.Errorf("%w: ttl %v, want at least 1ms", ErrBadArgument, ttl)
	}
	return nil
}
