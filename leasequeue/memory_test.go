package leasequeue_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	lq "github.com/Exalt24/autoflow-pro/leasequeue"
)

var (
	epoch = time.Date(2026, 12, 6, 9, 0, 0, 0, time.UTC)
	ctx   = context.Background()
	cfg3  = lq.Config{MaxAttempts: 3, BaseBackoff: 2 * time.Second, MaxBackoff: 10 * time.Second}
)

func newMem(t *testing.T, cfg lq.Config) (*lq.Memory, *lq.FakeClock) {
	t.Helper()
	clock := lq.NewFakeClock(epoch)
	m, err := lq.NewMemory(clock, cfg)
	if err != nil {
		t.Fatal(err)
	}
	return m, clock
}

func mustEnqueue(t *testing.T, m *lq.Memory, key string) int64 {
	t.Helper()
	id, _, err := m.Enqueue(ctx, key, []byte("payload-"+key))
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func mustClaim(t *testing.T, m *lq.Memory, worker string, ttl time.Duration) lq.Lease {
	t.Helper()
	l, ok, err := m.Claim(ctx, worker, ttl)
	if err != nil || !ok {
		t.Fatalf("claim by %s: ok=%v err=%v", worker, ok, err)
	}
	return l
}

func mustGet(t *testing.T, m *lq.Memory, id int64) lq.Job {
	t.Helper()
	j, err := m.Get(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	return j
}

func TestConfigValidate(t *testing.T) {
	cases := []struct {
		name string
		cfg  lq.Config
		ok   bool
	}{
		{"good", cfg3, true},
		{"zero attempts", lq.Config{MaxAttempts: 0, BaseBackoff: time.Second, MaxBackoff: time.Second}, false},
		{"too many attempts", lq.Config{MaxAttempts: 31, BaseBackoff: time.Second, MaxBackoff: time.Second}, false},
		{"sub millisecond base", lq.Config{MaxAttempts: 3, BaseBackoff: time.Microsecond, MaxBackoff: time.Second}, false},
		{"max below base", lq.Config{MaxAttempts: 3, BaseBackoff: 2 * time.Second, MaxBackoff: time.Second}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := c.cfg.Validate()
			if (err == nil) != c.ok {
				t.Fatalf("Validate() = %v, want ok=%v", err, c.ok)
			}
			if err != nil && !errors.Is(err, lq.ErrBadArgument) {
				t.Fatalf("error %v does not wrap ErrBadArgument", err)
			}
		})
	}
}

func TestBackoffDoublesAndCaps(t *testing.T) {
	want := []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second, 10 * time.Second, 10 * time.Second}
	for i, w := range want {
		if got := cfg3.Backoff(i + 1); got != w {
			t.Errorf("Backoff(%d) = %v, want %v", i+1, got, w)
		}
	}
}

func TestEnqueue(t *testing.T) {
	m, _ := newMem(t, cfg3)
	id1, created, err := m.Enqueue(ctx, "order-1", []byte("first"))
	if err != nil || !created || id1 != 1 {
		t.Fatalf("first enqueue: id=%d created=%v err=%v", id1, created, err)
	}
	id2, created, err := m.Enqueue(ctx, "order-1", []byte("second payload"))
	if err != nil || created || id2 != id1 {
		t.Fatalf("same key: id=%d created=%v err=%v, want the first id and created=false", id2, created, err)
	}
	if got := mustGet(t, m, id1).Payload; !bytes.Equal(got, []byte("first")) {
		t.Fatalf("payload %q was replaced by a duplicate enqueue", got)
	}
	id3, created, _ := m.Enqueue(ctx, "order-2", nil)
	if !created || id3 != 2 {
		t.Fatalf("second key: id=%d created=%v", id3, created)
	}
	jobs, _ := m.List(ctx)
	if len(jobs) != 2 {
		t.Fatalf("%d jobs, want 2", len(jobs))
	}
	if _, _, err := m.Enqueue(ctx, "", nil); !errors.Is(err, lq.ErrBadArgument) {
		t.Fatalf("empty key: err=%v, want ErrBadArgument", err)
	}
	j := mustGet(t, m, id1)
	if j.State != lq.StateQueued || j.Token != 0 || j.Attempts != 0 {
		t.Fatalf("new job should be queued with token 0 and no attempts: %+v", j)
	}
}

func TestClaim(t *testing.T) {
	t.Run("empty queue gives none", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		if _, ok, err := m.Claim(ctx, "a", time.Second); ok || err != nil {
			t.Fatalf("ok=%v err=%v", ok, err)
		}
	})
	t.Run("first claim is token 1 and sets the lease", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		id := mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", 5*time.Second)
		if l.JobID != id || l.Token != 1 || l.Worker != "a" || !l.ExpiresAt.Equal(clock.Now().Add(5*time.Second)) {
			t.Fatalf("lease %+v", l)
		}
		j := mustGet(t, m, id)
		if j.State != lq.StateRunning || j.LeaseOwner != "a" || j.Attempts != 1 || j.Token != 1 {
			t.Fatalf("job %+v", j)
		}
	})
	t.Run("oldest job first", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		a, b := mustEnqueue(t, m, "a"), mustEnqueue(t, m, "b")
		if got := mustClaim(t, m, "w", time.Second).JobID; got != a {
			t.Fatalf("claimed %d, want %d", got, a)
		}
		if got := mustClaim(t, m, "w", time.Second).JobID; got != b {
			t.Fatalf("claimed %d, want %d", got, b)
		}
	})
	t.Run("a live lease is not claimable", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		mustEnqueue(t, m, "k")
		mustClaim(t, m, "a", 5*time.Second)
		clock.Advance(4999 * time.Millisecond)
		if _, ok, _ := m.Claim(ctx, "b", time.Second); ok {
			t.Fatal("claimed a job whose lease had not expired")
		}
	})
	t.Run("an expired lease is reclaimed with a higher token", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		id := mustEnqueue(t, m, "k")
		a := mustClaim(t, m, "a", 5*time.Second)
		clock.Advance(5 * time.Second)
		b := mustClaim(t, m, "b", 5*time.Second)
		if b.JobID != id || b.Token != a.Token+1 || b.Worker != "b" {
			t.Fatalf("reclaim %+v after %+v", b, a)
		}
		if j := mustGet(t, m, id); j.Attempts != 2 || j.LeaseOwner != "b" {
			t.Fatalf("job %+v", j)
		}
	})
	t.Run("tokens never repeat across many reclaims", func(t *testing.T) {
		m, clock := newMem(t, lq.Config{MaxAttempts: 30, BaseBackoff: time.Second, MaxBackoff: time.Second})
		mustEnqueue(t, m, "k")
		var last int64
		for i := 0; i < 20; i++ {
			l := mustClaim(t, m, "w", time.Second)
			if l.Token != last+1 {
				t.Fatalf("claim %d got token %d after %d", i, l.Token, last)
			}
			last = l.Token
			clock.Advance(time.Second)
		}
	})
	t.Run("a failed job waits out its backoff", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", time.Second)
		if _, err := m.Fail(ctx, l, "boom"); err != nil {
			t.Fatal(err)
		}
		clock.Advance(1999 * time.Millisecond)
		if _, ok, _ := m.Claim(ctx, "a", time.Second); ok {
			t.Fatal("claimed before the 2s backoff passed")
		}
		clock.Advance(time.Millisecond)
		if l2 := mustClaim(t, m, "a", time.Second); l2.Token != 2 {
			t.Fatalf("token %d after the retry, want 2", l2.Token)
		}
	})
	t.Run("an expired job with no attempts left is dead lettered, not claimed", func(t *testing.T) {
		m, clock := newMem(t, lq.Config{MaxAttempts: 2, BaseBackoff: time.Second, MaxBackoff: time.Second})
		id := mustEnqueue(t, m, "k")
		mustClaim(t, m, "a", time.Second)
		clock.Advance(time.Second)
		mustClaim(t, m, "b", time.Second)
		clock.Advance(time.Second)
		if _, ok, _ := m.Claim(ctx, "c", time.Second); ok {
			t.Fatal("a third attempt was handed out with MaxAttempts 2")
		}
		j := mustGet(t, m, id)
		if j.State != lq.StateDead || j.Attempts != 2 || j.LastError == "" {
			t.Fatalf("job %+v, want dead after 2 attempts with a reason", j)
		}
	})
	t.Run("done and dead jobs are never claimed", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", time.Second)
		if err := m.Complete(ctx, l, []byte("r")); err != nil {
			t.Fatal(err)
		}
		clock.Advance(time.Hour)
		if _, ok, _ := m.Claim(ctx, "b", time.Second); ok {
			t.Fatal("claimed a done job")
		}
	})
	t.Run("a ttl under a millisecond is refused", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		if _, _, err := m.Claim(ctx, "a", 0); !errors.Is(err, lq.ErrBadArgument) {
			t.Fatalf("err=%v", err)
		}
	})
}

func TestHeartbeat(t *testing.T) {
	t.Run("extends the lease from now", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", 5*time.Second)
		clock.Advance(4 * time.Second)
		l2, err := m.Heartbeat(ctx, l, 5*time.Second)
		if err != nil || l2.Token != l.Token || !l2.ExpiresAt.Equal(epoch.Add(9*time.Second)) {
			t.Fatalf("heartbeat %+v err=%v", l2, err)
		}
		clock.Advance(4 * time.Second) // 8s in: past the first expiry (5s), inside the new one (9s)
		if _, ok, _ := m.Claim(ctx, "b", time.Second); ok {
			t.Fatal("the job was claimable although the lease had been extended")
		}
		clock.Advance(time.Second)
		if mustClaim(t, m, "b", time.Second).Token != 2 {
			t.Fatal("not reclaimed after the extended lease ran out")
		}
	})
	t.Run("a repeated heartbeat is accepted", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", 5*time.Second)
		for i := 0; i < 3; i++ {
			if _, err := m.Heartbeat(ctx, l, 5*time.Second); err != nil {
				t.Fatalf("heartbeat %d: %v", i, err)
			}
		}
	})
	t.Run("refused after a reclaim and changes nothing", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		id := mustEnqueue(t, m, "k")
		a := mustClaim(t, m, "a", time.Second)
		clock.Advance(time.Second)
		mustClaim(t, m, "b", 10*time.Second)
		before := mustGet(t, m, id)
		if _, err := m.Heartbeat(ctx, a, time.Hour); !errors.Is(err, lq.ErrStaleLease) {
			t.Fatalf("err=%v, want ErrStaleLease", err)
		}
		if after := mustGet(t, m, id); !sameJob(before, after) {
			t.Fatalf("a refused heartbeat changed the job: %+v -> %+v", before, after)
		}
	})
	t.Run("refused on a finished job", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", time.Second)
		_ = m.Complete(ctx, l, nil)
		if _, err := m.Heartbeat(ctx, l, time.Second); !errors.Is(err, lq.ErrStaleLease) {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("unknown job and bad ttl", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		if _, err := m.Heartbeat(ctx, lq.Lease{JobID: 99, Token: 1}, time.Second); !errors.Is(err, lq.ErrNotFound) {
			t.Fatalf("err=%v", err)
		}
		if _, err := m.Heartbeat(ctx, lq.Lease{JobID: 1, Token: 1}, 0); !errors.Is(err, lq.ErrBadArgument) {
			t.Fatalf("err=%v", err)
		}
	})
}

func TestComplete(t *testing.T) {
	t.Run("the holder completes and the result is stored", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		id := mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", time.Second)
		if err := m.Complete(ctx, l, []byte("done by a")); err != nil {
			t.Fatal(err)
		}
		j := mustGet(t, m, id)
		if j.State != lq.StateDone || string(j.Result) != "done by a" || j.LeaseOwner != "" {
			t.Fatalf("job %+v", j)
		}
	})
	t.Run("a stale token is refused after a reclaim, the newer holder still completes", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		id := mustEnqueue(t, m, "k")
		a := mustClaim(t, m, "a", time.Second)
		clock.Advance(2 * time.Second)
		b := mustClaim(t, m, "b", time.Second)
		before := mustGet(t, m, id)
		if err := m.Complete(ctx, a, []byte("from a")); !errors.Is(err, lq.ErrStaleLease) {
			t.Fatalf("err=%v, want ErrStaleLease", err)
		}
		if after := mustGet(t, m, id); !sameJob(before, after) {
			t.Fatalf("a refused Complete changed the job: %+v -> %+v", before, after)
		}
		if err := m.Complete(ctx, b, []byte("from b")); err != nil {
			t.Fatal(err)
		}
		if got := string(mustGet(t, m, id).Result); got != "from b" {
			t.Fatalf("result %q", got)
		}
	})
	t.Run("a token from the future is refused", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", time.Second)
		l.Token++
		if err := m.Complete(ctx, l, nil); !errors.Is(err, lq.ErrStaleLease) {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("a second Complete is refused and keeps the first result", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		id := mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", time.Second)
		_ = m.Complete(ctx, l, []byte("first"))
		if err := m.Complete(ctx, l, []byte("second")); !errors.Is(err, lq.ErrStaleLease) {
			t.Fatalf("err=%v", err)
		}
		if got := string(mustGet(t, m, id).Result); got != "first" {
			t.Fatalf("result %q", got)
		}
	})
	t.Run("an expired lease nobody reclaimed can still complete", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		id := mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", time.Second)
		clock.Advance(time.Hour)
		if err := m.Complete(ctx, l, []byte("late but first")); err != nil {
			t.Fatalf("err=%v: the token is still the highest issued, so the completion is safe", err)
		}
		if mustGet(t, m, id).State != lq.StateDone {
			t.Fatal("not done")
		}
	})
	t.Run("unknown job", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		if err := m.Complete(ctx, lq.Lease{JobID: 7, Token: 1}, nil); !errors.Is(err, lq.ErrNotFound) {
			t.Fatalf("err=%v", err)
		}
	})
}

func TestFail(t *testing.T) {
	t.Run("retry then dead letter after MaxAttempts", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		id := mustEnqueue(t, m, "k")
		wantBackoff := []time.Duration{2 * time.Second, 4 * time.Second}
		for attempt := 1; attempt <= 3; attempt++ {
			l := mustClaim(t, m, "a", time.Second)
			st, err := m.Fail(ctx, l, "reason "+string(rune('0'+attempt)))
			if err != nil {
				t.Fatal(err)
			}
			j := mustGet(t, m, id)
			if attempt < 3 {
				if st != lq.StateQueued || j.State != lq.StateQueued || !j.AvailableAt.Equal(clock.Now().Add(wantBackoff[attempt-1])) {
					t.Fatalf("attempt %d: state %s, available %v, want queued after %v", attempt, st, j.AvailableAt, wantBackoff[attempt-1])
				}
				clock.Advance(wantBackoff[attempt-1])
			} else if st != lq.StateDead || j.State != lq.StateDead || j.LastError != "reason 3" {
				t.Fatalf("attempt 3: state %s job %+v, want dead", st, j)
			}
		}
		clock.Advance(time.Hour)
		if _, ok, _ := m.Claim(ctx, "a", time.Second); ok {
			t.Fatal("a dead job was claimed")
		}
	})
	t.Run("a stale token is refused and changes nothing", func(t *testing.T) {
		m, clock := newMem(t, cfg3)
		id := mustEnqueue(t, m, "k")
		a := mustClaim(t, m, "a", time.Second)
		clock.Advance(time.Second)
		mustClaim(t, m, "b", time.Second)
		before := mustGet(t, m, id)
		if _, err := m.Fail(ctx, a, "late"); !errors.Is(err, lq.ErrStaleLease) {
			t.Fatalf("err=%v", err)
		}
		if after := mustGet(t, m, id); !sameJob(before, after) {
			t.Fatalf("a refused Fail changed the job: %+v -> %+v", before, after)
		}
	})
	t.Run("failing twice with the same lease is refused", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		mustEnqueue(t, m, "k")
		l := mustClaim(t, m, "a", time.Second)
		_, _ = m.Fail(ctx, l, "x")
		if _, err := m.Fail(ctx, l, "y"); !errors.Is(err, lq.ErrStaleLease) {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("backoff is capped", func(t *testing.T) {
		m, clock := newMem(t, lq.Config{MaxAttempts: 8, BaseBackoff: 2 * time.Second, MaxBackoff: 5 * time.Second})
		id := mustEnqueue(t, m, "k")
		for i := 0; i < 5; i++ {
			l := mustClaim(t, m, "a", time.Second)
			_, _ = m.Fail(ctx, l, "x")
			clock.Advance(5 * time.Second)
		}
		l := mustClaim(t, m, "a", time.Second)
		_, _ = m.Fail(ctx, l, "x")
		if got := mustGet(t, m, id).AvailableAt.Sub(clock.Now()); got != 5*time.Second {
			t.Fatalf("backoff %v, want the 5s cap", got)
		}
	})
	t.Run("unknown job", func(t *testing.T) {
		m, _ := newMem(t, cfg3)
		if _, err := m.Fail(ctx, lq.Lease{JobID: 7, Token: 1}, "x"); !errors.Is(err, lq.ErrNotFound) {
			t.Fatalf("err=%v", err)
		}
	})
}

func TestGetUnknown(t *testing.T) {
	m, _ := newMem(t, cfg3)
	if _, err := m.Get(ctx, 5); !errors.Is(err, lq.ErrNotFound) {
		t.Fatalf("err=%v", err)
	}
}

// The logic reads time only from the injected Clock or the database. No file that holds logic may call
// time.Now.
func TestNoWallClockInLogic(t *testing.T) {
	var files []string
	for _, pattern := range []string{"*.go", "pgstore/*.go", "fenced/*.go"} {
		m, err := filepath.Glob(pattern)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, m...)
	}
	checked := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		data, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		checked++
		if strings.Contains(string(data), "time.Now(") {
			t.Errorf("%s calls time.Now(); take the time from the injected Clock or from now() in SQL", f)
		}
	}
	if checked < 4 {
		t.Fatalf("looked at %d logic files, expected the core, the memory store, the Postgres store and the resource", checked)
	}
}

func sameJob(a, b lq.Job) bool {
	return a.ID == b.ID && a.Key == b.Key && bytes.Equal(a.Payload, b.Payload) && a.State == b.State &&
		a.Attempts == b.Attempts && a.Token == b.Token && a.LeaseOwner == b.LeaseOwner &&
		a.LeaseExpires.Equal(b.LeaseExpires) && a.AvailableAt.Equal(b.AvailableAt) &&
		bytes.Equal(a.Result, b.Result) && a.LastError == b.LastError
}
