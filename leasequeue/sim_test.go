package leasequeue_test

import (
	"errors"
	"fmt"
	"hash/fnv"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"

	lq "github.com/Exalt24/autoflow-pro/leasequeue"
	"github.com/Exalt24/autoflow-pro/leasequeue/internal/check"
)

// The simulation runs many small worlds. Each world has its own seed, a fake clock and a random schedule of
// claims, pauses longer than the ttl, crashes, duplicate heartbeats and completes (replays of old leases), clock
// jumps forward and back, and duplicate enqueues. After every step the ledger of what the store told its callers
// is checked against the rows, and every call is also compared with a small model of the rules: a refused call
// must leave every row exactly as it was, and a claim must hand out the oldest eligible job with the next token.

type simStats struct {
	worlds, steps                                 int
	claims, reclaims, accepted, refusedStale      int
	heartbeatsOK, failsOK, dead, done, dupEnqueue int
	expiredDeadLettered, clockJumpsBack           int
}

func (s *simStats) add(o simStats) {
	s.worlds += o.worlds
	s.steps += o.steps
	s.claims += o.claims
	s.reclaims += o.reclaims
	s.accepted += o.accepted
	s.refusedStale += o.refusedStale
	s.heartbeatsOK += o.heartbeatsOK
	s.failsOK += o.failsOK
	s.dead += o.dead
	s.done += o.done
	s.dupEnqueue += o.dupEnqueue
	s.expiredDeadLettered += o.expiredDeadLettered
	s.clockJumpsBack += o.clockJumpsBack
}

type world struct {
	t       *testing.T
	seed    uint64
	rng     *rand.Rand
	clock   *lq.FakeClock
	store   *lq.Memory
	cfg     lq.Config
	ledger  *check.Ledger
	history []lq.Lease
	own     map[string][]lq.Lease
	downTil map[string]int
	step    int
	trace   *strings.Builder
	stats   simStats
	enq     int
	total   int
}

func (w *world) failf(format string, args ...any) {
	w.t.Helper()
	w.t.Fatalf("seed %d step %d: %s", w.seed, w.step, fmt.Sprintf(format, args...))
}

func (w *world) snapshot() []lq.Job {
	jobs, err := w.store.List(ctx)
	if err != nil {
		w.failf("List: %v", err)
	}
	return jobs
}

func sameJobs(a, b []lq.Job) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if !sameJob(a[i], b[i]) {
			return false
		}
	}
	return true
}

func (w *world) eligible(j lq.Job) bool {
	now := w.clock.Now()
	switch {
	case j.State == lq.StateQueued && !now.Before(j.AvailableAt):
		return true
	case j.State == lq.StateRunning && !now.Before(j.LeaseExpires) && j.Attempts < w.cfg.MaxAttempts:
		return true
	}
	return false
}

func (w *world) exhaustedExpired(j lq.Job) bool {
	return j.State == lq.StateRunning && !w.clock.Now().Before(j.LeaseExpires) && j.Attempts >= w.cfg.MaxAttempts
}

func (w *world) note(format string, args ...any) { fmt.Fprintf(w.trace, format+"\n", args...) }

func (w *world) enqueue() {
	jobs := w.snapshot()
	if len(jobs) > 0 && (w.enq >= w.total || w.rng.IntN(2) == 0) {
		// a duplicate key: same id back, nothing created, the stored job untouched
		dup := jobs[w.rng.IntN(len(jobs))]
		id, created, err := w.store.Enqueue(ctx, dup.Key, []byte("a different payload"))
		if err != nil || created || id != dup.ID {
			w.failf("duplicate enqueue of %q: id=%d created=%v err=%v, want id %d created=false", dup.Key, id, created, err, dup.ID)
		}
		if after := w.snapshot(); !sameJobs(jobs, after) {
			w.failf("a duplicate enqueue changed the store")
		}
		w.stats.dupEnqueue++
		w.note("dup %s", dup.Key)
		return
	}
	if w.enq >= w.total {
		return
	}
	key := fmt.Sprintf("job-%d", w.enq)
	payload := "work"
	if w.rng.IntN(5) == 0 {
		payload = "poison"
	}
	id, created, err := w.store.Enqueue(ctx, key, []byte(payload))
	if err != nil || !created || id != int64(w.enq+1) {
		w.failf("enqueue %s: id=%d created=%v err=%v", key, id, created, err)
	}
	w.enq++
	w.note("enqueue %s %s", key, payload)
}

func (w *world) pickWorker() (string, bool) {
	for try := 0; try < 8; try++ {
		name := fmt.Sprintf("w%d", w.rng.IntN(4))
		if w.downTil[name] <= w.step {
			return name, true
		}
	}
	return "", false
}

func (w *world) claim(worker string, ttl time.Duration) {
	before := w.snapshot()
	var wantID int64
	var wantReaped []int64
	for _, j := range before {
		if w.exhaustedExpired(j) {
			wantReaped = append(wantReaped, j.ID)
		}
		if wantID == 0 && w.eligible(j) {
			wantID = j.ID
		}
	}
	l, ok, err := w.store.Claim(ctx, worker, ttl)
	if err != nil {
		w.failf("Claim: %v", err)
	}
	after := w.snapshot()
	// everything except the claimed job and the dead lettered ones must be unchanged
	for i := range before {
		id := before[i].ID
		switch {
		case ok && id == l.JobID:
		case slices.Contains(wantReaped, id):
			if after[i].State != lq.StateDead {
				w.failf("job %d expired with no attempts left but is %s, want dead", id, after[i].State)
			}
			w.stats.expiredDeadLettered++
		default:
			if !sameJob(before[i], after[i]) {
				w.failf("Claim changed job %d it did not claim: %+v -> %+v", id, before[i], after[i])
			}
		}
	}
	if !ok {
		if wantID != 0 {
			w.failf("Claim returned none but job %d was eligible", wantID)
		}
		w.note("claim %s none", worker)
		return
	}
	if l.JobID != wantID {
		w.failf("Claim handed out job %d, the oldest eligible job is %d (eligible means queued past its backoff, or expired with attempts left)", l.JobID, wantID)
	}
	prev := before[l.JobID-1]
	if l.Token != prev.Token+1 {
		w.failf("job %d: token %d after %d, want the next one", l.JobID, l.Token, prev.Token)
	}
	if !l.ExpiresAt.Equal(w.clock.Now().Add(ttl)) {
		w.failf("lease expires %v, want now+ttl %v", l.ExpiresAt, w.clock.Now().Add(ttl))
	}
	if j := after[l.JobID-1]; j.State != lq.StateRunning || j.LeaseOwner != worker || j.Token != l.Token {
		w.failf("claimed job row %+v does not match the lease %+v", j, l)
	}
	if err := w.ledger.RecordClaim(l); err != nil {
		w.failf("%v", err)
	}
	if prev.State == lq.StateRunning {
		w.stats.reclaims++
	}
	w.stats.claims++
	w.history = append(w.history, l)
	w.own[worker] = append(w.own[worker], l)
	w.note("claim %s job=%d token=%d", worker, l.JobID, l.Token)
}

// pickLease is mostly a lease the worker really holds and sometimes any lease ever issued, which is a replay.
func (w *world) pickLease(worker string) (lq.Lease, bool) {
	if mine := w.own[worker]; len(mine) > 0 && w.rng.IntN(10) < 6 {
		return mine[len(mine)-1-w.rng.IntN(min(2, len(mine)))], true
	}
	if len(w.history) == 0 {
		return lq.Lease{}, false
	}
	return w.history[w.rng.IntN(len(w.history))], true
}

// holds is the rule under test: the presented token is the job's current token and the job is running.
func holds(j lq.Job, l lq.Lease) bool { return j.State == lq.StateRunning && j.Token == l.Token }

func (w *world) refusedUnchanged(op string, before []lq.Job, err error) {
	if !errors.Is(err, lq.ErrStaleLease) {
		w.failf("%s with a lease that does not hold the job: err=%v, want ErrStaleLease", op, err)
	}
	if after := w.snapshot(); !sameJobs(before, after) {
		w.failf("a refused %s changed the store", op)
	}
	w.stats.refusedStale++
}

func (w *world) heartbeat(worker string) {
	l, ok := w.pickLease(worker)
	if !ok {
		return
	}
	ttl := time.Duration(1+w.rng.IntN(5)) * time.Second
	before := w.snapshot()
	got, err := w.store.Heartbeat(ctx, l, ttl)
	if !holds(before[l.JobID-1], l) {
		w.refusedUnchanged("Heartbeat", before, err)
		w.note("heartbeat job=%d token=%d refused", l.JobID, l.Token)
		return
	}
	if err != nil {
		w.failf("Heartbeat by the holder: %v", err)
	}
	want := w.clock.Now().Add(ttl)
	after := w.snapshot()
	if !got.ExpiresAt.Equal(want) || !after[l.JobID-1].LeaseExpires.Equal(want) {
		w.failf("Heartbeat: expiry %v (row %v), want %v", got.ExpiresAt, after[l.JobID-1].LeaseExpires, want)
	}
	exp := before[l.JobID-1]
	exp.LeaseExpires = want
	if !sameJob(exp, after[l.JobID-1]) {
		w.failf("Heartbeat changed more than the expiry: %+v -> %+v", exp, after[l.JobID-1])
	}
	w.stats.heartbeatsOK++
	w.note("heartbeat job=%d token=%d ok", l.JobID, l.Token)
}

func (w *world) complete(worker string) {
	l, ok := w.pickLease(worker)
	if !ok {
		return
	}
	result := []byte(fmt.Sprintf("%s#%d", worker, l.Token))
	before := w.snapshot()
	err := w.store.Complete(ctx, l, result)
	if !holds(before[l.JobID-1], l) {
		w.refusedUnchanged("Complete", before, err)
		w.note("complete job=%d token=%d refused", l.JobID, l.Token)
		return
	}
	if err != nil {
		w.failf("Complete by the holder: %v", err)
	}
	w.ledger.RecordAccepted(l, result)
	if j := w.snapshot()[l.JobID-1]; j.State != lq.StateDone || string(j.Result) != string(result) {
		w.failf("after an accepted Complete the row is %+v", j)
	}
	w.stats.accepted++
	w.note("complete job=%d token=%d ok", l.JobID, l.Token)
}

func (w *world) fail(worker string) {
	l, ok := w.pickLease(worker)
	if !ok {
		return
	}
	before := w.snapshot()
	st, err := w.store.Fail(ctx, l, "simulated failure")
	cur := before[l.JobID-1]
	if !holds(cur, l) {
		w.refusedUnchanged("Fail", before, err)
		w.note("fail job=%d token=%d refused", l.JobID, l.Token)
		return
	}
	if err != nil {
		w.failf("Fail by the holder: %v", err)
	}
	after := w.snapshot()[l.JobID-1]
	if cur.Attempts >= w.cfg.MaxAttempts {
		if st != lq.StateDead || after.State != lq.StateDead {
			w.failf("attempt %d of %d failed: state %s, want dead", cur.Attempts, w.cfg.MaxAttempts, st)
		}
	} else {
		wantAvail := w.clock.Now().Add(w.cfg.Backoff(cur.Attempts))
		if st != lq.StateQueued || after.State != lq.StateQueued || !after.AvailableAt.Equal(wantAvail) {
			w.failf("attempt %d failed: state %s available %v, want queued at %v", cur.Attempts, after.State, after.AvailableAt, wantAvail)
		}
	}
	w.stats.failsOK++
	w.note("fail job=%d token=%d -> %s", l.JobID, l.Token, st)
}

func (w *world) crash(worker string) {
	w.own[worker] = nil
	w.downTil[worker] = w.step + 3 + w.rng.IntN(8)
	w.note("crash %s", worker)
}

func (w *world) advance() {
	d := time.Duration(w.rng.IntN(13)) * time.Second // longer than most ttls: the pause
	w.clock.Advance(d)
	w.note("advance %v", d)
}

func (w *world) jump() {
	if w.rng.IntN(2) == 0 {
		d := time.Duration(1+w.rng.IntN(120)) * time.Minute
		w.clock.Advance(d)
		w.note("jump forward %v", d)
		return
	}
	d := time.Duration(1+w.rng.IntN(4)) * time.Second
	w.clock.Advance(-d)
	w.stats.clockJumpsBack++
	w.note("jump back %v", d)
}

func (w *world) verify(drained bool) {
	if bad := w.ledger.Verify(w.snapshot(), w.cfg, drained); len(bad) > 0 {
		w.failf("invariants broken:\n  %s", strings.Join(bad, "\n  "))
	}
}

func runWorld(t *testing.T, seed uint64) (simStats, string) {
	t.Helper()
	rng := rand.New(rand.NewPCG(seed, 0x6c65617365))
	clock := lq.NewFakeClock(epoch)
	cfg := lq.Config{
		MaxAttempts: 2 + rng.IntN(4),
		BaseBackoff: time.Duration(1+rng.IntN(3)) * time.Second,
		MaxBackoff:  20 * time.Second,
	}
	store, err := lq.NewMemory(clock, cfg)
	if err != nil {
		t.Fatal(err)
	}
	w := &world{
		t: t, seed: seed, rng: rng, clock: clock, store: store, cfg: cfg,
		ledger: check.NewLedger(true), own: map[string][]lq.Lease{}, downTil: map[string]int{},
		trace: &strings.Builder{}, total: 3 + rng.IntN(6),
	}
	for i := 0; i < 2; i++ {
		w.enqueue()
	}
	steps := 150 + rng.IntN(150)
	for w.step = 0; w.step < steps; w.step++ {
		switch p := rng.IntN(100); {
		case p < 6:
			w.enqueue()
		case p < 32:
			if worker, ok := w.pickWorker(); ok {
				w.claim(worker, time.Duration(1+rng.IntN(5))*time.Second)
			}
		case p < 46:
			worker, _ := w.pickWorker()
			w.heartbeat(worker)
		case p < 66:
			worker, _ := w.pickWorker()
			w.complete(worker)
		case p < 72:
			worker, _ := w.pickWorker()
			w.fail(worker)
		case p < 92:
			w.advance()
		case p < 96:
			w.jump()
		default:
			worker, _ := w.pickWorker()
			w.crash(worker)
		}
		w.verify(false)
	}
	for w.enq < w.total {
		w.enqueue()
	}
	// Drain: from here workers behave. Every round moves the clock past the longest backoff and the longest ttl,
	// then claims until nothing is eligible; poison jobs fail, the rest complete.
	for round := 0; ; round++ {
		if round > 200 {
			w.failf("the schedule did not drain in 200 rounds")
		}
		w.clock.Advance(40 * time.Second)
		for {
			w.step++
			l, ok, err := w.store.Claim(ctx, "drain", 10*time.Second)
			if err != nil {
				w.failf("drain Claim: %v", err)
			}
			if !ok {
				break
			}
			if err := w.ledger.RecordClaim(l); err != nil {
				w.failf("%v", err)
			}
			w.stats.claims++
			job, _ := store.Get(ctx, l.JobID)
			if string(job.Payload) == "poison" {
				if _, err := store.Fail(ctx, l, "poison"); err != nil {
					w.failf("drain Fail: %v", err)
				}
			} else {
				res := []byte(fmt.Sprintf("drain#%d", l.Token))
				if err := store.Complete(ctx, l, res); err != nil {
					w.failf("drain Complete: %v", err)
				}
				w.ledger.RecordAccepted(l, res)
				w.stats.accepted++
			}
			w.verify(false)
		}
		terminal := true
		for _, j := range w.snapshot() {
			if j.State != lq.StateDone && j.State != lq.StateDead {
				terminal = false
			}
		}
		if terminal {
			break
		}
	}
	w.verify(true)
	for _, j := range w.snapshot() {
		switch j.State {
		case lq.StateDone:
			w.stats.done++
		case lq.StateDead:
			w.stats.dead++
		}
	}
	if len(w.snapshot()) != w.total {
		w.failf("%d jobs, want %d", len(w.snapshot()), w.total)
	}
	w.stats.worlds = 1
	w.stats.steps = w.step
	h := fnv.New64a()
	h.Write([]byte(w.trace.String()))
	return w.stats, fmt.Sprintf("%016x", h.Sum64())
}

func TestSimulation(t *testing.T) {
	const worlds = 200
	var total simStats
	for seed := uint64(1); seed <= worlds; seed++ {
		s, _ := runWorld(t, seed)
		total.add(s)
	}
	t.Logf("simulation: %d worlds, %d steps, %d claims (%d reclaims after expiry), %d accepted completions, %d stale calls refused",
		total.worlds, total.steps, total.claims, total.reclaims, total.accepted, total.refusedStale)
	t.Logf("simulation: %d heartbeats accepted, %d fails accepted, %d jobs ended done, %d dead lettered, %d expired jobs dead lettered by Claim, %d duplicate enqueues, %d clock jumps back",
		total.heartbeatsOK, total.failsOK, total.done, total.dead, total.expiredDeadLettered, total.dupEnqueue, total.clockJumpsBack)
	if total.worlds != worlds {
		t.Fatalf("ran %d worlds, want %d", total.worlds, worlds)
	}
	// A run that never produced these would pass without testing the rules, so each one must have happened.
	for name, n := range map[string]int{
		"reclaims after expiry":      total.reclaims,
		"accepted completions":       total.accepted,
		"stale calls refused":        total.refusedStale,
		"heartbeats accepted":        total.heartbeatsOK,
		"fails accepted":             total.failsOK,
		"done jobs":                  total.done,
		"dead lettered jobs":         total.dead,
		"expired jobs dead lettered": total.expiredDeadLettered,
		"duplicate enqueues":         total.dupEnqueue,
		"backward clock jumps":       total.clockJumpsBack,
	} {
		if n == 0 {
			t.Errorf("the simulation never produced %s, so it did not exercise that rule", name)
		}
	}
}

func TestSimulationIsDeterministic(t *testing.T) {
	for _, seed := range []uint64{1, 7, 42, 199} {
		s1, h1 := runWorld(t, seed)
		s2, h2 := runWorld(t, seed)
		if h1 != h2 || s1 != s2 {
			t.Fatalf("seed %d gave two different runs: %s vs %s", seed, h1, h2)
		}
	}
	_, a := runWorld(t, 3)
	_, b := runWorld(t, 4)
	if a == b {
		t.Fatal("two seeds gave the same trace")
	}
}
