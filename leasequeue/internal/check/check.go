// Package check holds the invariants every store run is judged by. The simulation over the in-memory store and
// the concurrent test over Postgres both record what the store told each caller into a Ledger and then ask it to
// Verify the final rows.
package check

import (
	"fmt"
	"slices"
	"sync"

	"github.com/Exalt24/autoflow-pro/leasequeue"
)

// Accepted is one Complete the store said yes to.
type Accepted struct {
	Token  int64
	Result string
}

// Ledger is what callers were told. It is safe for concurrent use.
type Ledger struct {
	mu       sync.Mutex
	claims   map[int64][]int64
	accepted map[int64][]Accepted
	// Sequential says calls arrive one at a time, so tokens must also arrive in increasing order.
	Sequential bool
}

// NewLedger returns an empty ledger.
func NewLedger(sequential bool) *Ledger {
	return &Ledger{claims: map[int64][]int64{}, accepted: map[int64][]Accepted{}, Sequential: sequential}
}

// RecordClaim notes a lease the store handed out. In sequential mode it returns an error when the token did not
// go up from the last one handed out for that job.
func (l *Ledger) RecordClaim(lease leasequeue.Lease) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	seen := l.claims[lease.JobID]
	if l.Sequential && len(seen) > 0 && lease.Token <= seen[len(seen)-1] {
		return fmt.Errorf("job %d: token %d issued after token %d, tokens must strictly increase", lease.JobID, lease.Token, seen[len(seen)-1])
	}
	l.claims[lease.JobID] = append(seen, lease.Token)
	return nil
}

// RecordAccepted notes a Complete the store accepted.
func (l *Ledger) RecordAccepted(lease leasequeue.Lease, result []byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.accepted[lease.JobID] = append(l.accepted[lease.JobID], Accepted{Token: lease.Token, Result: string(result)})
}

// Verify checks the final rows against what the callers were told. With drained true every job must also be
// done or dead. It returns every violation it found, not just the first.
func (l *Ledger) Verify(jobs []leasequeue.Job, cfg leasequeue.Config, drained bool) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var bad []string
	add := func(format string, args ...any) { bad = append(bad, fmt.Sprintf(format, args...)) }
	known := map[int64]bool{}
	for _, j := range jobs {
		known[j.ID] = true
		tokens := slices.Clone(l.claims[j.ID])
		slices.Sort(tokens)
		for i, tok := range tokens {
			if tok != int64(i+1) {
				add("job %d: tokens issued %v, want exactly 1..%d with none reused or skipped", j.ID, tokens, len(tokens))
				break
			}
		}
		if int64(len(tokens)) != j.Token {
			add("job %d: row token is %d but %d claims were handed out", j.ID, j.Token, len(tokens))
		}
		if int64(j.Attempts) != j.Token {
			add("job %d: attempts %d differs from token %d", j.ID, j.Attempts, j.Token)
		}
		if j.Attempts > cfg.MaxAttempts {
			add("job %d: %d attempts, more than MaxAttempts %d", j.ID, j.Attempts, cfg.MaxAttempts)
		}
		acc := l.accepted[j.ID]
		if len(acc) > 1 {
			add("job %d: %d accepted completions %v, want at most one", j.ID, len(acc), acc)
		}
		switch j.State {
		case leasequeue.StateDone:
			switch {
			case len(acc) != 1:
				add("job %d: done with %d accepted completions", j.ID, len(acc))
			case acc[0].Token != j.Token:
				add("job %d: accepted completion carries token %d but the highest token issued is %d", j.ID, acc[0].Token, j.Token)
			case acc[0].Result != string(j.Result):
				add("job %d: stored result %q is not the accepted completion's %q", j.ID, j.Result, acc[0].Result)
			}
		default:
			if len(acc) != 0 {
				add("job %d: state %s but a completion was accepted", j.ID, j.State)
			}
		}
		if drained && j.State != leasequeue.StateDone && j.State != leasequeue.StateDead {
			add("job %d: still %s after the schedule drained", j.ID, j.State)
		}
	}
	for id := range l.claims {
		if !known[id] {
			add("job %d: lease handed out for a job the store does not list", id)
		}
	}
	return bad
}
