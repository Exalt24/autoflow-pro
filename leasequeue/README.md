# leasequeue

A small work queue in Go where a claim is a lease and every claim carries a fencing token. A worker that stalls past its lease and wakes up later is refused by the queue and by any resource that checks the token.

It is a proof of the idea on one Postgres, not a service. There is no cluster, no consensus and no production use behind it. The design, the guard table and the reading list are in [docs/lease-queue.md](../docs/lease-queue.md).

## What it does

- `Enqueue(key, payload)` adds a job. The same key twice returns the first job's id and leaves the payload alone.
- `Claim(worker, ttl)` leases the oldest eligible job: a queued job whose retry backoff has passed, or a running job whose lease expired and that has attempts left. In the same atomic step it adds one to the job's token, a reclaim after expiry included, so a token is never issued twice for a job and a later claim always has a larger one.
- `Heartbeat(lease, ttl)` moves the expiry to now plus ttl.
- `Complete(lease, result)` finishes the job. `Fail(lease, reason)` puts it back after a doubling backoff, or dead letters it after `MaxAttempts` attempts.
- `Heartbeat`, `Complete` and `Fail` are refused with `ErrStaleLease` when the token presented is not the job's current token, and a refused call changes nothing.
- Time is never read from the wall clock inside the logic. The in-memory store reads an injected `Clock`, the Postgres store reads `now()` from the database. A test fails the build if a logic file calls `time.Now(`.

Two stores sit behind one `Store` interface: `leasequeue.Memory` (a mutex) and `pgstore.Store` (one `lq_jobs` table, a claim with `FOR UPDATE SKIP LOCKED`, and the token increment and lease write in one `UPDATE ... RETURNING`).

`fenced` is the demonstrator: a tiny key value store that accepts a write only if its token is at least the highest token it has seen for that key. The scenario test has worker A claim, pause past its ttl, worker B reclaim with a higher token and write, then A wake up. The resource refuses A's write and the queue refuses A's `Complete`. The control test runs the same story against a resource with no check, and A's stale write wins, which is the harm the check prevents.

## HTTP API

`httpapi` puts the same store behind HTTP with `net/http`, for workers that are not written in Go. A middleware checks a bearer token on every route and gives it one role (a producer adds jobs, a worker claims and finishes them), another writes one log line per request, and a stale lease token answers 409 without changing the job. Its tests drive a real `httptest` server over the in-memory store.

| Route | Role |
| --- | --- |
| `POST /jobs` | producer |
| `GET /jobs/{id}` | producer or worker |
| `POST /claims` | worker |
| `POST /jobs/{id}/heartbeat`, `/complete`, `/fail` | worker |

`PRODUCER_TOKEN=... WORKER_TOKEN=... go run ./cmd/serve` serves it on 127.0.0.1:8088 over the in-memory store.

## Run it

```
cd leasequeue
go vet ./...
go test ./...                                   # no database needed, the Postgres tests skip
go run ./cmd/mutate                             # the in-memory mutants; the SQL ones need DATABASE_URL

docker run -d --name lq-pg17 -e POSTGRES_PASSWORD=pick-one -p 55437:5432 postgres:17
DATABASE_URL='postgres://postgres:pick-one@localhost:55437/postgres?sslmode=disable' go test -race ./...
DATABASE_URL='postgres://postgres:pick-one@localhost:55437/postgres?sslmode=disable' go run ./cmd/mutate
```

The Go module needs Go 1.27 and pgx v5 (only the Postgres store uses it).

## What was run

All runs were on one Windows machine with Postgres 17.12 in a Docker container, and the same checks run on Linux in [.github/workflows/leasequeue.yml](../.github/workflows/leasequeue.yml). The saved outputs, each with its exact command on the first line:

| Run | Result | Output |
| --- | --- | --- |
| `go test ./...` with no database | 16 test functions passed, 7 Postgres tests skipped; the simulation ran 200 worlds and 46,515 steps (2,114 claims, 859 of them reclaims after expiry, 804 accepted completions, 16,785 stale or duplicate calls refused) | [tests](../docs/test-runs/2026-12-06-leasequeue-tests.txt) |
| Postgres 17 integration tests | 7 test functions passed, including 8 goroutine workers on 50 jobs with crashes, stalls past the ttl and heartbeats | [postgres](../docs/test-runs/2026-12-06-leasequeue-postgres.txt) |
| `go test -race` with the database | 23 test functions passed, 0 data races reported, on the Windows machine (cgo with gcc from WinLibs), not in a container | [race](../docs/test-runs/2026-12-06-leasequeue-race.txt) |
| `go run ./cmd/mutate` | 26 of 26 mutants caught (16 in memory, 10 in SQL) | [mutation](../docs/test-runs/2026-12-06-leasequeue-mutation.txt) |

## References I read first

Pages I fetched and read for this task. Each line says what I took and where this code differs.

- [Martin Kleppmann, How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html). Took the fencing token itself: a number that goes up on every acquisition, sent with every write, and the storage server rejects a write whose token went backwards. Also the point that checking the lease just before writing does not help, because a pause can land right after the check. Differs: his tokens come from a lock service; mine come from a counter on the job row in one Postgres, which is why this is not a consensus system.
- [antirez, Is Redlock safe? (reply to Kleppmann)](http://antirez.com/news/101). Took his objections as test cases to think about: a token only helps if whatever issues it is linearizable, token order need not match the order work was done in, and clock jumps are a real problem. Differs: I do not use Redis. The token issuer is a single Postgres row update, and expiry is judged by the database clock, so workers' clocks never matter.
- [Amazon SQS visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html). Took the lease shape: a received message is hidden for a timeout, a heartbeat extends it, a dead letter queue catches repeated failures, and delivery is at least once with no absolute guarantee against a second delivery inside the timeout. Differs: the page describes no token that the later delete must present; here a stale `Complete` is refused. SQS caps the total at 12 hours, this has no cap.
- [PostgreSQL 17 docs, SELECT, the locking clause](https://www.postgresql.org/docs/17/sql-select.html#SQL-FOR-UPDATE-SHARE). Took `SKIP LOCKED` and its warning that it gives an inconsistent view of the data and suits queue-like tables. Differs: nothing in how it is used, but the warning has a consequence stated under Limits: a `Claim` can return none while a locked job exists.
- [River (Go queue on Postgres): getting started, job retries, reliable workers, stuck jobs](https://riverqueue.com/docs). Took the retry shape (a growing delay, a job discarded after its final attempt) and the stance that execution is at least once and workers must be written to tolerate a repeat; River also recovers jobs left running with a rescuer. Differs: River's backoff is quartic with jitter and 25 attempts by default; mine doubles from a base to a cap with no jitter so runs are reproducible, and `MaxAttempts` is one setting for the store. There is no rescuer process: an expired lease is noticed by the next `Claim`. None of the four pages mention a fencing token or a token check on completion.

## Limits

- One Postgres. It is not a consensus system and there is no leader election. Tokens are only as durable as the database: a failover that loses committed writes could reissue a token.
- Delivery is at least once. A worker that did the work and died before `Complete` makes the job run again. Exactly once holds only in effect, when `Complete` is fenced and the effect is idempotent or fenced at the resource.
- The fencing check only protects a resource that makes it. `fenced` is an in-process map; a real database or API needs a conditional write on the token.
- Expiry is by clock. With Postgres that is the database clock; the in-memory store trusts its injected clock. A clock jump backward delays a reclaim, it does not break the token rules (the simulation jumps the clock both ways).
- A `Complete` with the current token is accepted after expiry if nobody reclaimed the job yet, because the token is still the highest issued (a `Heartbeat` follows the same rule).
- `Claim` can return none while a job exists, if that job is locked by another claim in flight. There is no `LISTEN/NOTIFY`, workers poll.
- No redrive from the dead letter state, no priorities, no per job attempt limit, no cleanup of done rows. Throughput was not measured.
- Tested on one machine. There is no cluster run, no network partition, no killed database and no killed worker process; a crash in the tests is a worker that walks away from its lease. The concurrent Postgres test uses a seeded generator for each worker's choices, but goroutine scheduling and the database clock are real, so two runs do not interleave the same way.
- The simulation runs the in-memory store only, with a model that restates the rules. The Postgres store is judged by the integration tests and its 10 SQL mutants.
