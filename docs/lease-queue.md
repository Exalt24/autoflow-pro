# Lease queue with fencing tokens

The code is in `leasequeue/`, a separate Go module (`github.com/Exalt24/autoflow-pro/leasequeue`, Go 1.27, pgx v5 for the Postgres store only). AutoFlow Pro already runs its workflows through BullMQ on Redis; this module is not wired into that path. It is a small, tested model of one problem: two workers must never both be treated as the owner of a job, even when one of them paused for longer than its lease.

## The problem

A worker claims a job with a lease that expires after a ttl. If the worker is paused past the ttl (a long garbage collection, a stopped VM, a slow network), another worker reclaims the job. The first worker wakes up and still believes it owns the job. A check of its own lease just before it writes does not help, since the pause can start right after the check. So the queue gives every claim a fencing token, and the token travels with every write.

## The token rule

Each job row has a `token`, a counter that starts at 0. Claiming a job adds one to it in the same atomic step that writes the lease, including a reclaim after expiry. So for one job the tokens issued are exactly 1, 2, 3 and so on, in the order claims happened, and never repeat. `Heartbeat`, `Complete` and `Fail` carry the token from the lease and are accepted only when it equals the job's current token and the job is running. A call with an older token is refused with `ErrStaleLease` and changes nothing.

A resource the worker writes to makes the same comparison: remember the highest token seen per key, refuse a lower one. That is the `fenced` package.

## States

```
queued --Claim--> running --Complete--> done
   ^                 |
   |<----Fail--------+ (attempts < MaxAttempts, after the backoff)
                     +--Fail--> dead        (attempts >= MaxAttempts)
running --lease expires, attempts < MaxAttempts--> Claim again (token + 1)
running --lease expires, attempts >= MaxAttempts--> dead (dead lettered by the next Claim)
```

`done` and `dead` are final. Attempts and token both go up by one per claim, so after any run `attempts == token`, which the tests check.

## What guards what

| Operation | Guard | In memory (`memory.go`) | In Postgres (`pgstore/pgstore.go`) |
| --- | --- | --- | --- |
| Enqueue | the key is unique, a repeat returns the first job | `byKey` map lookup under the mutex | `UNIQUE (key)` and `ON CONFLICT (key) DO NOTHING`, then a read of the id |
| Claim | the job is queued past its backoff, or running with an expired lease and attempts left; the oldest first | two passes over the jobs in id order | `WHERE (state = 'queued' AND available_at <= now()) OR (state = 'running' AND lease_expires <= now() AND attempts < $3) ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED` |
| Claim | the token goes up with the lease write | `j.Token++` in the same locked section | `SET token = j.token + 1, ... lease_expires = now() + ttl` in the same `UPDATE ... RETURNING` |
| Claim | an expired job with no attempts left is dead lettered, never handed out again | first pass | a separate `UPDATE` before the claim, plus the `attempts < $3` in the claim's `WHERE` |
| Heartbeat | the token is current and the job is running; the expiry becomes now plus ttl | one comparison, one assignment | `WHERE id = $1 AND token = $2 AND state = 'running'` |
| Complete | the token is current and the job is running | one comparison | the same `WHERE` |
| Fail | the token is current and the job is running; dead after `MaxAttempts`, else queued after `base * 2^(attempts-1)` capped | one comparison and a branch | the same `WHERE`, with `CASE WHEN attempts >= $4` in the `SET` |

In Postgres the check and the write are one statement, so a `Complete` racing a `Claim` on the same row waits on the row lock, then re-reads the row under READ COMMITTED and finds the token changed. The claim's `FOR UPDATE SKIP LOCKED` makes concurrent workers pick different rows without waiting on each other.

## The scenario

`fenced/fenced_test.go` and `pgstore/pgstore_test.go` both tell this story, the first on the in-memory store with a fake clock and the second on Postgres with real time and a 250 ms ttl:

1. Worker A claims the job and gets token 1.
2. A pauses past its ttl.
3. Worker B reclaims the job and gets token 2, writes to the resource with token 2.
4. A wakes up and writes with token 1. The resource refuses it. A's heartbeat and `Complete` are refused with `ErrStaleLease`.
5. B completes. The resource holds B's value.

The control test runs steps 1 to 5 against a resource built with fencing off. The queue still refuses A's `Complete`, but A's write already landed and the resource ends up holding A's stale value.

## How it is tested

- **Table tests per operation** in `memory_test.go`: new, duplicate and empty keys; first claim, oldest first, live lease, expired lease reclaimed with a higher token, 20 reclaims in a row, backoff, dead letter on expiry, bad ttl; heartbeat extension, repeated heartbeat, refusal after a reclaim; complete by the holder, stale, from the future, twice, late but before any reclaim; fail with retry, dead letter, stale, backoff cap. A refused call is compared row for row with the state before it.
- **A seeded simulation** in `sim_test.go`: 200 worlds, each with its own seed, a fake clock and a random schedule of claims, pauses longer than the ttl, crashes, replays of old leases as duplicate heartbeats, completes and fails, clock jumps forward and back, and duplicate enqueues. After every step the invariants below are checked, and every call is compared with a small model of the rules. A second test runs four seeds twice and requires an identical trace, and requires different seeds to differ. The test also requires that the run produced reclaims, refusals, dead letters and backward clock jumps, so a run that never tripped a rule cannot pass.
- **A Postgres integration test** in `pgstore/pgstore_test.go`, skipped unless `DATABASE_URL` is set: the operations on real time, backoff and dead letter, the fencing scenario, 12 goroutines claiming 60 jobs with no job handed out twice, a claim that skips a row another transaction holds locked, and 8 goroutine workers on 50 jobs that crash, stall past the ttl, heartbeat and write to a fenced resource before completing.
- **A mutation harness** in `cmd/mutate`, modelled on the one for tfgraph: each mutant removes one guard in a scratch copy and the tests must go red. 16 mutants break `memory.go` and `fenced/fenced.go`; 10 break one clause in the SQL and run the Postgres tests. The run fails on a surviving mutant, a mutant that does not compile or an anchor that no longer matches exactly once.

The invariants (`internal/check`), checked on the in-memory store after every step and on the final rows of the Postgres run:

1. A job has at most one accepted completion.
2. The accepted completion carries the highest token ever issued for the job, and the stored result is the accepted completion's.
3. The tokens issued for a job are exactly 1 to k with none reused or skipped, and strictly increasing in the order the simulation saw them. The row's token is k.
4. Attempts equal the token and never exceed `MaxAttempts`.
5. Once the schedule drains, every job is done or dead.
6. A refused stale call changes nothing (compared as a whole snapshot in the simulation).
7. A claim hands out the oldest eligible job and no job with a live lease.

The Postgres test also checks that for every done job the fenced resource's highest accepted token equals the job's final token.

The equivalent-mutant case is left out on purpose: the `attempts < $3` clause in the claim is a second guard behind the dead lettering step, so removing only it changes nothing a test could see.

## References I read first

Pages I fetched and read for this task, with what I took and where this code differs.

- [Martin Kleppmann, How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html). Took the fencing token: a number that goes up on every acquisition, sent with every write, with the storage server rejecting a write whose token went backwards. Took the argument that a lease expiry check just before the write does not close the gap, because a pause can land right after the check. Differs: his tokens come from a lock service (he names ZooKeeper's zxid or znode version) and he argues that issuing them safely generally needs consensus. Mine come from a counter on a job row in one Postgres, which is one authority that can fail, not a consensus system.
- [antirez, Is Redlock safe? (his reply to Kleppmann)](http://antirez.com/news/101). Took his objections as things to test: a token helps only if what issues it is linearizable, token order may not match the order in which clients do work, and clock jumps are a real hazard. He also notes a pause after the last check is a problem common to all auto-expiring locks. Differs: no Redis here. The issuer is one row update in one Postgres, which is linearizable for that row, and expiry is judged by the database clock, not by any worker's clock. The simulation jumps its injected clock both ways to check that the token rules hold.
- [Amazon SQS, visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html). Took the lease shape: a received message is hidden for a timeout, a heartbeat extends it with `ChangeMessageVisibility`, a dead letter queue holds messages that keep failing, and delivery is at least once with no guarantee against a second delivery inside the timeout. Differs: the page describes no token that the later delete must present, so a late consumer's delete is not distinguished from the current consumer's; here a stale `Complete` is refused. SQS also caps the total visibility at 12 hours from first receipt, and this has no cap.
- [PostgreSQL 17 documentation, SELECT, the locking clause](https://www.postgresql.org/docs/17/sql-select.html#SQL-FOR-UPDATE-SHARE). Took `SKIP LOCKED` for the claim, and its stated trade: skipped rows give an inconsistent view of the data, acceptable for queue-like tables. Differs: nothing in the use. The consequence is under Limits.
- [River, the Go job queue on Postgres: getting started, job retries, reliable workers, stuck jobs](https://riverqueue.com/docs). Took the retry shape (a delay that grows with attempts, a job discarded after its last attempt), the statement that execution is at least once and that jobs can and will be retried so workers must tolerate repeats, and that jobs left running are recovered by a rescuer. Differs: River's delay is quartic with jitter and 25 attempts by default, mine doubles from a base to a cap with no jitter so a run can be replayed from a seed, and `MaxAttempts` is one value for the whole store. I run no rescuer: an expired lease is noticed by the next `Claim`. None of the four pages mention a fencing token or a check of the token at completion, and the reliable workers page does not address two workers holding the same job at once, which is the case the token is for.

## Limits

- One Postgres. This is not a consensus system and there is no leader election. Tokens are as durable as the database: a failover that loses committed writes could hand out a token again.
- Delivery is at least once. A worker that finished the effect and died before `Complete` makes the job run a second time. Exactly once holds only in effect, when `Complete` is fenced and the effect is idempotent or fenced at the resource.
- Fencing protects only a resource that checks the token. `fenced` is an in-process map written for the demonstration. A real database or API has to offer a conditional write on the token, and many do not.
- Clock based expiry. With Postgres the clock is the database's `now()`, so workers on different machines need no synchronised clocks, but the database clock is the one the whole design trusts. The in-memory store trusts its injected clock. A clock that jumps backward delays a reclaim; it does not break the token rules.
- A `Complete` with the current token is accepted after expiry when nobody has reclaimed the job yet, because the token is still the highest issued; a `Heartbeat` follows the same rule. A test pins it for `Complete`.
- `Claim` can return none while a job exists, if that job is locked by another claim in flight (the documented cost of `SKIP LOCKED`). There is no `LISTEN/NOTIFY`, workers poll.
- Missing: redrive from the dead letter state, priorities, a per job attempt limit, deleting finished rows, jitter on the backoff. Throughput was not measured.
- Tested on one machine: a Windows machine with Postgres 17.12 in Docker, and the same checks on a Linux runner in CI. There is no cluster run, no network partition, no killed database and no killed worker process. A crash in the tests is a worker that walks away from its lease. The Postgres concurrent test seeds each worker's choices, but goroutine scheduling and the database clock are real, so two runs do not interleave the same way.
- The simulation runs the in-memory store only, and its model restates the rules rather than coming from an independent source. The Postgres store is judged by the integration tests and its SQL mutants.
- Nothing here has been used in production.

## Run outputs

Each file has its exact command on the first line.

- [Tests, no database](test-runs/2026-12-06-leasequeue-tests.txt)
- [Postgres 17 integration tests](test-runs/2026-12-06-leasequeue-postgres.txt)
- [Race detector, with the database](test-runs/2026-12-06-leasequeue-race.txt)
- [Mutation run](test-runs/2026-12-06-leasequeue-mutation.txt)
