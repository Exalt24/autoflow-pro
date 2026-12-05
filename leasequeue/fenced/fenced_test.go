package fenced_test

import (
	"context"
	"errors"
	"testing"
	"time"

	lq "github.com/Exalt24/autoflow-pro/leasequeue"
	"github.com/Exalt24/autoflow-pro/leasequeue/fenced"
)

var ctx = context.Background()

func TestResourceTable(t *testing.T) {
	type write struct {
		value string
		token int64
		ok    bool
	}
	cases := []struct {
		name      string
		writes    []write
		wantValue string
		wantHigh  int64
	}{
		{"first write", []write{{"a", 1, true}}, "a", 1},
		{"higher replaces lower", []write{{"a", 1, true}, {"b", 2, true}}, "b", 2},
		{"lower after higher is refused", []write{{"b", 2, true}, {"a", 1, false}}, "b", 2},
		{"equal token is accepted, one holder may write twice", []write{{"a", 3, true}, {"a2", 3, true}}, "a2", 3},
		{"a gap in tokens is fine", []write{{"a", 1, true}, {"c", 9, true}, {"b", 5, false}}, "c", 9},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := fenced.New(true)
			for i, w := range c.writes {
				err := r.Write("k", w.value, w.token)
				if w.ok && err != nil {
					t.Fatalf("write %d: %v", i, err)
				}
				if !w.ok && !errors.Is(err, fenced.ErrStaleToken) {
					t.Fatalf("write %d: err=%v, want ErrStaleToken", i, err)
				}
			}
			if v, _ := r.Read("k"); v != c.wantValue {
				t.Fatalf("value %q, want %q", v, c.wantValue)
			}
			if h := r.HighestToken("k"); h != c.wantHigh {
				t.Fatalf("highest %d, want %d", h, c.wantHigh)
			}
		})
	}
}

func TestKeysAreFencedSeparately(t *testing.T) {
	r := fenced.New(true)
	_ = r.Write("x", "x9", 9)
	if err := r.Write("y", "y1", 1); err != nil {
		t.Fatalf("a low token on another key was refused: %v", err)
	}
}

// scenario is the story the package exists to tell. Worker A claims, pauses past its ttl, worker B reclaims with a
// higher token and writes, then A wakes up and writes and completes.
type outcome struct {
	value        string
	aWrite       error
	aComplete    error
	aHeartbeat   error
	bComplete    error
	tokenA, tokB int64
}

func scenario(t *testing.T, res *fenced.Resource) outcome {
	t.Helper()
	clock := lq.NewFakeClock(time.Date(2026, 12, 6, 9, 0, 0, 0, time.UTC))
	q, err := lq.NewMemory(clock, lq.Config{MaxAttempts: 3, BaseBackoff: time.Second, MaxBackoff: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := q.Enqueue(ctx, "invoice-17", []byte("pay it")); err != nil {
		t.Fatal(err)
	}
	a, ok, err := q.Claim(ctx, "worker-a", 10*time.Second)
	if err != nil || !ok {
		t.Fatalf("A claim: ok=%v err=%v", ok, err)
	}
	// A is paused (a long GC, a stopped VM) for 11 seconds, past its 10 second ttl.
	clock.Advance(11 * time.Second)
	b, ok, err := q.Claim(ctx, "worker-b", 10*time.Second)
	if err != nil || !ok {
		t.Fatalf("B claim: ok=%v err=%v", ok, err)
	}
	if err := res.Write("invoice-17", "paid by B", b.Token); err != nil {
		t.Fatalf("B's write was refused: %v", err)
	}
	var o outcome
	o.tokenA, o.tokB = a.Token, b.Token
	// A wakes up, believing it still holds the job.
	o.aWrite = res.Write("invoice-17", "paid by A", a.Token)
	_, o.aHeartbeat = q.Heartbeat(ctx, a, 10*time.Second)
	o.aComplete = q.Complete(ctx, a, []byte("A"))
	o.bComplete = q.Complete(ctx, b, []byte("B"))
	o.value, _ = res.Read("invoice-17")
	return o
}

func TestFencedResourceRefusesTheStaleWriter(t *testing.T) {
	o := scenario(t, fenced.New(true))
	if o.tokB <= o.tokenA {
		t.Fatalf("B's token %d is not higher than A's %d", o.tokB, o.tokenA)
	}
	if !errors.Is(o.aWrite, fenced.ErrStaleToken) {
		t.Fatalf("A's stale write: err=%v, want the resource to refuse it", o.aWrite)
	}
	if !errors.Is(o.aHeartbeat, lq.ErrStaleLease) {
		t.Fatalf("A's heartbeat: err=%v, want ErrStaleLease", o.aHeartbeat)
	}
	if !errors.Is(o.aComplete, lq.ErrStaleLease) {
		t.Fatalf("A's Complete: err=%v, want ErrStaleLease", o.aComplete)
	}
	if o.bComplete != nil {
		t.Fatalf("B's Complete: %v", o.bComplete)
	}
	if o.value != "paid by B" {
		t.Fatalf("the resource holds %q, want B's write", o.value)
	}
}

// The control: the same story against a resource that does not check the token. The queue still refuses A's
// Complete, but A's write already landed, so the resource ends up holding the stale worker's value. This is the
// harm the fencing check prevents.
func TestControlWithoutFencingTheStaleWriteWins(t *testing.T) {
	o := scenario(t, fenced.New(false))
	if o.aWrite != nil {
		t.Fatalf("the unfenced resource refused A: %v", o.aWrite)
	}
	if !errors.Is(o.aComplete, lq.ErrStaleLease) {
		t.Fatalf("A's Complete: err=%v, the queue should still refuse it", o.aComplete)
	}
	if o.value != "paid by A" {
		t.Fatalf("the resource holds %q, the control expects the stale write to have won", o.value)
	}
}

func TestRefusedCounter(t *testing.T) {
	r := fenced.New(true)
	_ = r.Write("k", "v", 5)
	_ = r.Write("k", "w", 4)
	_ = r.Write("k", "w", 3)
	if r.Refused() != 2 {
		t.Fatalf("refused %d, want 2", r.Refused())
	}
}
