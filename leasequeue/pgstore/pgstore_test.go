package pgstore_test

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	lq "github.com/Exalt24/autoflow-pro/leasequeue"
	"github.com/Exalt24/autoflow-pro/leasequeue/fenced"
	"github.com/Exalt24/autoflow-pro/leasequeue/internal/check"
	"github.com/Exalt24/autoflow-pro/leasequeue/pgstore"
)

// These tests need a real Postgres. They are skipped unless DATABASE_URL is set, so a plain `go test ./...`
// passes without a database. Each test works in its own schema and drops it afterwards.

var ctx = context.Background()

func newStore(t *testing.T, cfg lq.Config) (*pgstore.Store, *pgxpool.Pool) {
	t.Helper()
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		t.Skip("DATABASE_URL is not set, skipping the Postgres tests")
	}
	admin, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	schema := fmt.Sprintf("lqtest_%d_%d", time.Now().UnixNano()%1_000_000_000, rand.IntN(1000))
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	pc, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	pc.ConnConfig.RuntimeParams["search_path"] = schema
	pc.MaxConns = 24
	pool, err := pgxpool.NewWithConfig(ctx, pc)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pool.Close()
		_, _ = admin.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE")
		admin.Close()
	})
	s, err := pgstore.New(pool, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("a second Migrate failed: %v", err)
	}
	return s, pool
}

var cfgFast = lq.Config{MaxAttempts: 3, BaseBackoff: 150 * time.Millisecond, MaxBackoff: 600 * time.Millisecond}

func claim(t *testing.T, s *pgstore.Store, worker string, ttl time.Duration) lq.Lease {
	t.Helper()
	l, ok, err := s.Claim(ctx, worker, ttl)
	if err != nil || !ok {
		t.Fatalf("claim by %s: ok=%v err=%v", worker, ok, err)
	}
	return l
}

func TestPostgresOperations(t *testing.T) {
	s, _ := newStore(t, cfgFast)

	id, created, err := s.Enqueue(ctx, "order-1", []byte("first"))
	if err != nil || !created {
		t.Fatalf("enqueue: id=%d created=%v err=%v", id, created, err)
	}
	id2, created, err := s.Enqueue(ctx, "order-1", []byte("second"))
	if err != nil || created || id2 != id {
		t.Fatalf("duplicate key: id=%d created=%v err=%v", id2, created, err)
	}
	if j, _ := s.Get(ctx, id); string(j.Payload) != "first" {
		t.Fatalf("payload %q was replaced by the duplicate", j.Payload)
	}
	if _, _, err := s.Enqueue(ctx, "", nil); !errors.Is(err, lq.ErrBadArgument) {
		t.Fatalf("empty key: %v", err)
	}
	if _, ok, _ := s.Claim(ctx, "w", 0); ok {
		t.Fatal("claimed with ttl 0")
	}

	a := claim(t, s, "a", 300*time.Millisecond)
	if a.Token != 1 || a.JobID != id {
		t.Fatalf("first lease %+v", a)
	}
	if _, ok, _ := s.Claim(ctx, "b", time.Second); ok {
		t.Fatal("claimed a job with a live lease")
	}
	// heartbeat extends: 200ms in, extend by 500ms, so it is still held at 450ms
	time.Sleep(200 * time.Millisecond)
	if _, err := s.Heartbeat(ctx, a, 500*time.Millisecond); err != nil {
		t.Fatalf("heartbeat: %v", err)
	}
	time.Sleep(250 * time.Millisecond)
	if _, ok, _ := s.Claim(ctx, "b", time.Second); ok {
		t.Fatal("the job was claimable after 450ms although the heartbeat extended the lease to 700ms")
	}
	time.Sleep(350 * time.Millisecond)
	b := claim(t, s, "b", 5*time.Second)
	if b.Token != 2 || b.JobID != id {
		t.Fatalf("reclaim %+v, want token 2", b)
	}

	before, _ := s.Get(ctx, id)
	if _, err := s.Heartbeat(ctx, a, time.Hour); !errors.Is(err, lq.ErrStaleLease) {
		t.Fatalf("stale heartbeat: %v", err)
	}
	if err := s.Complete(ctx, a, []byte("from a")); !errors.Is(err, lq.ErrStaleLease) {
		t.Fatalf("stale complete: %v", err)
	}
	if _, err := s.Fail(ctx, a, "from a"); !errors.Is(err, lq.ErrStaleLease) {
		t.Fatalf("stale fail: %v", err)
	}
	after, _ := s.Get(ctx, id)
	if before.State != after.State || before.Token != after.Token || !before.LeaseExpires.Equal(after.LeaseExpires) ||
		before.LeaseOwner != after.LeaseOwner || before.Attempts != after.Attempts || string(before.Result) != string(after.Result) || before.LastError != after.LastError {
		t.Fatalf("refused calls changed the job: %+v -> %+v", before, after)
	}
	if err := s.Complete(ctx, b, []byte("from b")); err != nil {
		t.Fatalf("complete by the holder: %v", err)
	}
	if err := s.Complete(ctx, b, []byte("again")); !errors.Is(err, lq.ErrStaleLease) {
		t.Fatalf("second complete: %v", err)
	}
	if j, _ := s.Get(ctx, id); j.State != lq.StateDone || string(j.Result) != "from b" {
		t.Fatalf("job %+v", j)
	}
	if err := s.Complete(ctx, lq.Lease{JobID: 9999, Token: 1}, nil); !errors.Is(err, lq.ErrNotFound) {
		t.Fatalf("unknown job: %v", err)
	}
}

func TestPostgresFailBackoffAndDeadLetter(t *testing.T) {
	s, _ := newStore(t, cfgFast)
	id, _, _ := s.Enqueue(ctx, "k", []byte("x"))
	for attempt := 1; attempt <= 3; attempt++ {
		l := claim(t, s, "w", 5*time.Second)
		st, err := s.Fail(ctx, l, fmt.Sprintf("boom %d", attempt))
		if err != nil {
			t.Fatal(err)
		}
		if attempt < 3 {
			if st != lq.StateQueued {
				t.Fatalf("attempt %d: state %s", attempt, st)
			}
			if _, ok, _ := s.Claim(ctx, "w", time.Second); ok {
				t.Fatalf("attempt %d: claimed before the backoff passed", attempt)
			}
			time.Sleep(cfgFast.Backoff(attempt) + 100*time.Millisecond)
		} else if st != lq.StateDead {
			t.Fatalf("attempt 3: state %s, want dead", st)
		}
	}
	j, _ := s.Get(ctx, id)
	if j.State != lq.StateDead || j.Attempts != 3 || j.Token != 3 || j.LastError != "boom 3" {
		t.Fatalf("job %+v", j)
	}
	time.Sleep(700 * time.Millisecond)
	if _, ok, _ := s.Claim(ctx, "w", time.Second); ok {
		t.Fatal("a dead job was claimed")
	}
}

func TestPostgresExpiredWithNoAttemptsLeftIsDeadLettered(t *testing.T) {
	s, _ := newStore(t, lq.Config{MaxAttempts: 2, BaseBackoff: 100 * time.Millisecond, MaxBackoff: 100 * time.Millisecond})
	id, _, _ := s.Enqueue(ctx, "k", nil)
	claim(t, s, "a", 150*time.Millisecond)
	time.Sleep(250 * time.Millisecond)
	claim(t, s, "b", 150*time.Millisecond)
	time.Sleep(250 * time.Millisecond)
	if _, ok, err := s.Claim(ctx, "c", time.Second); ok || err != nil {
		t.Fatalf("a third attempt was handed out: ok=%v err=%v", ok, err)
	}
	if j, _ := s.Get(ctx, id); j.State != lq.StateDead || j.Attempts != 2 {
		t.Fatalf("job %+v, want dead after 2 attempts", j)
	}
}

// The same story as the fenced package's scenario test, on the real database with real time: A claims and
// pauses past its ttl, B reclaims and writes, A wakes up and is refused by the resource and by Complete.
func TestPostgresFencedScenario(t *testing.T) {
	s, _ := newStore(t, cfgFast)
	res := fenced.New(true)
	_, _, _ = s.Enqueue(ctx, "invoice-17", []byte("pay it"))
	a := claim(t, s, "worker-a", 250*time.Millisecond)
	time.Sleep(400 * time.Millisecond) // A's pause
	b := claim(t, s, "worker-b", 5*time.Second)
	if b.Token <= a.Token {
		t.Fatalf("B's token %d is not higher than A's %d", b.Token, a.Token)
	}
	if err := res.Write("invoice-17", "paid by B", b.Token); err != nil {
		t.Fatal(err)
	}
	if err := res.Write("invoice-17", "paid by A", a.Token); !errors.Is(err, fenced.ErrStaleToken) {
		t.Fatalf("the resource accepted A's stale write: %v", err)
	}
	if err := s.Complete(ctx, a, []byte("A")); !errors.Is(err, lq.ErrStaleLease) {
		t.Fatalf("Complete by A: %v", err)
	}
	if err := s.Complete(ctx, b, []byte("B")); err != nil {
		t.Fatal(err)
	}
	if v, _ := res.Read("invoice-17"); v != "paid by B" {
		t.Fatalf("resource holds %q", v)
	}
}

// Many goroutines claim at once. No job is handed to two workers, and none is skipped.
func TestPostgresSkipLockedGivesEachWorkerADifferentJob(t *testing.T) {
	s, _ := newStore(t, lq.Config{MaxAttempts: 3, BaseBackoff: 100 * time.Millisecond, MaxBackoff: time.Second})
	const jobs, workers = 60, 12
	for i := 0; i < jobs; i++ {
		if _, _, err := s.Enqueue(ctx, fmt.Sprintf("job-%d", i), nil); err != nil {
			t.Fatal(err)
		}
	}
	var mu sync.Mutex
	got := map[int64][]int64{}
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				l, ok, err := s.Claim(ctx, fmt.Sprintf("w%d", w), time.Minute)
				if err != nil {
					t.Error(err)
					return
				}
				if !ok {
					return
				}
				mu.Lock()
				got[l.JobID] = append(got[l.JobID], l.Token)
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if len(got) != jobs {
		t.Fatalf("%d jobs were claimed, want %d", len(got), jobs)
	}
	for id, toks := range got {
		if len(toks) != 1 || toks[0] != 1 {
			t.Fatalf("job %d was claimed %d times with tokens %v while every lease was live", id, len(toks), toks)
		}
	}
}

// The concurrent run (the workers stop between operations, never in the middle of one): workers on their own goroutines, each with its own connection from the pool, claim, work,
// stall past the ttl, crash, heartbeat and complete against one table. Behaviour is chosen by a seeded generator
// per worker, but goroutine scheduling and the database clock are real, so two runs do not interleave the same way.
func TestPostgresConcurrentWorkersKeepTheInvariants(t *testing.T) {
	cfg := lq.Config{MaxAttempts: 5, BaseBackoff: 20 * time.Millisecond, MaxBackoff: 160 * time.Millisecond}
	s, _ := newStore(t, cfg)
	const jobs, workers = 50, 8
	const ttl = 150 * time.Millisecond
	for i := 0; i < jobs; i++ {
		payload := "work"
		if i%7 == 3 {
			payload = "poison"
		}
		if _, _, err := s.Enqueue(ctx, fmt.Sprintf("job-%02d", i), []byte(payload)); err != nil {
			t.Fatal(err)
		}
	}
	ledger := check.NewLedger(false)
	res := fenced.New(true)
	var staleRefusals, resourceRefusals, crashes, stalls atomic.Int64

	runCtx, stop := context.WithTimeout(ctx, 90*time.Second)
	defer stop()
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			name := fmt.Sprintf("w%d", w)
			rng := rand.New(rand.NewPCG(uint64(w)+1, 0x706721))
			for runCtx.Err() == nil {
				l, ok, err := s.Claim(ctx, name, ttl)
				if err != nil {
					if runCtx.Err() == nil {
						t.Errorf("%s Claim: %v", name, err)
					}
					return
				}
				if !ok {
					time.Sleep(5 * time.Millisecond)
					continue
				}
				if err := ledger.RecordClaim(l); err != nil {
					t.Errorf("%v", err)
					return
				}
				job, err := s.Get(ctx, l.JobID)
				if err != nil {
					t.Errorf("%s Get: %v", name, err)
					return
				}
				switch roll := rng.IntN(100); {
				case roll < 12: // crash: walk away, the lease will expire
					crashes.Add(1)
					continue
				case string(job.Payload) == "poison":
					if _, err := s.Fail(ctx, l, "poison"); err != nil && !errors.Is(err, lq.ErrStaleLease) {
						t.Errorf("%s Fail: %v", name, err)
					}
					continue
				case roll < 32: // stall past the ttl before doing anything
					stalls.Add(1)
					time.Sleep(ttl + time.Duration(rng.IntN(100))*time.Millisecond)
				case roll < 52: // a heartbeat in the middle of the work
					time.Sleep(time.Duration(rng.IntN(60)) * time.Millisecond)
					if _, err := s.Heartbeat(ctx, l, ttl); err != nil {
						if !errors.Is(err, lq.ErrStaleLease) {
							t.Errorf("%s Heartbeat: %v", name, err)
						}
						staleRefusals.Add(1)
						continue
					}
				}
				// the effect: write to the fenced resource with the token, then complete
				if err := res.Write(job.Key, name, l.Token); err != nil {
					resourceRefusals.Add(1)
				}
				result := []byte(fmt.Sprintf("%s#%d", name, l.Token))
				switch err := s.Complete(ctx, l, result); {
				case err == nil:
					ledger.RecordAccepted(l, result)
				case errors.Is(err, lq.ErrStaleLease):
					staleRefusals.Add(1)
				default:
					t.Errorf("%s Complete: %v", name, err)
				}
			}
		}()
	}
	deadline := time.Now().Add(80 * time.Second)
	for {
		list, err := s.List(ctx)
		if err != nil {
			t.Fatal(err)
		}
		terminal := 0
		for _, j := range list {
			if j.State == lq.StateDone || j.State == lq.StateDead {
				terminal++
			}
		}
		if terminal == jobs {
			break
		}
		if time.Now().After(deadline) {
			stop()
			wg.Wait()
			t.Fatalf("only %d of %d jobs reached done or dead within 80s", terminal, jobs)
		}
		time.Sleep(50 * time.Millisecond)
	}
	stop()
	wg.Wait()

	list, err := s.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != jobs {
		t.Fatalf("%d jobs listed, want %d", len(list), jobs)
	}
	if bad := ledger.Verify(list, cfg, true); len(bad) > 0 {
		t.Fatalf("invariants broken:\n  %s", strings.Join(bad, "\n  "))
	}
	done, dead, reclaims := 0, 0, 0
	for _, j := range list {
		switch j.State {
		case lq.StateDone:
			done++
			// the accepted completion carries the highest token, and it wrote that token to the resource last
			if got := res.HighestToken(j.Key); got != j.Token {
				t.Errorf("job %d: the resource's highest accepted token is %d, the job's final token is %d", j.ID, got, j.Token)
			}
			if v, _ := res.Read(j.Key); !strings.HasPrefix(string(j.Result), v+"#") {
				t.Errorf("job %d: the resource holds a write from %q but the accepted result is %q", j.ID, v, j.Result)
			}
		case lq.StateDead:
			dead++
		}
		if j.Token > 1 {
			reclaims++
		}
	}
	t.Logf("postgres concurrent run: %d workers, %d jobs, %d done, %d dead lettered, %d jobs claimed more than once, %d crashes, %d stalls past the ttl, %d stale calls refused by the queue, %d stale writes refused by the resource",
		workers, jobs, done, dead, reclaims, crashes.Load(), stalls.Load(), staleRefusals.Load(), resourceRefusals.Load())
	if done == 0 || dead == 0 || reclaims == 0 || staleRefusals.Load() == 0 {
		t.Errorf("the run did not exercise the rules: done=%d dead=%d reclaimed=%d stale=%d", done, dead, reclaims, staleRefusals.Load())
	}
}

// A row another transaction holds locked must be skipped, not waited for. With plain FOR UPDATE this Claim would
// block behind the open transaction until the timeout; with SKIP LOCKED it returns the next job at once.
func TestPostgresClaimSkipsARowAnotherTransactionHasLocked(t *testing.T) {
	s, pool := newStore(t, cfgFast)
	first, _, _ := s.Enqueue(ctx, "first", nil)
	second, _, _ := s.Enqueue(ctx, "second", nil)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	var locked int64
	if err := tx.QueryRow(ctx, `SELECT id FROM lq_jobs WHERE id = $1 FOR UPDATE`, first).Scan(&locked); err != nil {
		t.Fatal(err)
	}
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	l, ok, err := s.Claim(cctx, "w", time.Minute)
	if err != nil || !ok {
		t.Fatalf("Claim behind a locked row: ok=%v err=%v, want it to skip to the next job", ok, err)
	}
	if l.JobID != second {
		t.Fatalf("claimed job %d, want job %d because job %d is locked", l.JobID, second, first)
	}
}
