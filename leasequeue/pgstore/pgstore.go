// Package pgstore is the Postgres Store: one table, one statement per operation.
//
// Every guard lives in a WHERE clause, so Postgres makes the check and the write one step. The claim picks a row
// with FOR UPDATE SKIP LOCKED, so concurrent workers each get a different row without waiting on each other, and
// in the same UPDATE it adds one to the token and writes the lease. Complete, Heartbeat and Fail match on
// id AND token AND state = 'running'; a stale token matches no row and nothing changes. Time is the database
// clock, now(), so workers on different machines do not need synchronised clocks.
package pgstore

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	lq "github.com/Exalt24/autoflow-pro/leasequeue"
)

// Schema creates the table and its two partial indexes. It is safe to run twice.
const Schema = `
CREATE TABLE IF NOT EXISTS lq_jobs (
    id            bigserial PRIMARY KEY,
    key           text NOT NULL UNIQUE,
    payload       bytea NOT NULL,
    state         text NOT NULL CHECK (state IN ('queued', 'running', 'done', 'dead')),
    attempts      int NOT NULL DEFAULT 0,
    token         bigint NOT NULL DEFAULT 0,
    lease_owner   text,
    lease_expires timestamptz,
    available_at  timestamptz NOT NULL DEFAULT now(),
    result        bytea,
    last_error    text,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lq_jobs_queued ON lq_jobs (available_at) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS lq_jobs_running ON lq_jobs (lease_expires) WHERE state = 'running';
`

const (
	sqlInsert = `
INSERT INTO lq_jobs (key, payload, state)
VALUES ($1, $2, 'queued')
ON CONFLICT (key) DO NOTHING
RETURNING id`

	sqlIDByKey = `SELECT id FROM lq_jobs WHERE key = $1`

	// An expired job with no attempts left goes to dead. Claim runs this first.
	sqlReap = `
UPDATE lq_jobs
SET state = 'dead', last_error = 'lease expired after the last attempt', lease_owner = NULL, lease_expires = NULL
WHERE state = 'running' AND lease_expires <= now() AND attempts >= $1`

	// The claim: pick the oldest eligible row nobody else has locked, add one to its token, write the lease.
	sqlClaim = `
WITH picked AS (
    SELECT id FROM lq_jobs
    WHERE (state = 'queued' AND available_at <= now())
       OR (state = 'running' AND lease_expires <= now() AND attempts < $3)
    ORDER BY id
    LIMIT 1
    FOR UPDATE SKIP LOCKED
)
UPDATE lq_jobs j
SET token = j.token + 1,
    attempts = j.attempts + 1,
    state = 'running',
    lease_owner = $1,
    lease_expires = now() + $2::bigint * interval '1 millisecond'
FROM picked
WHERE j.id = picked.id
RETURNING j.id, j.token, j.lease_expires`

	sqlHeartbeat = `
UPDATE lq_jobs
SET lease_expires = now() + $3::bigint * interval '1 millisecond'
WHERE id = $1 AND token = $2 AND state = 'running'
RETURNING COALESCE(lease_owner, ''), lease_expires`

	sqlComplete = `
UPDATE lq_jobs
SET state = 'done', result = $3, lease_owner = NULL, lease_expires = NULL
WHERE id = $1 AND token = $2 AND state = 'running'`

	// $4 is MaxAttempts, $5 the base backoff and $6 the cap, both in milliseconds. The attempts column in the
	// SET expressions is the value before this update, as in the Go version.
	sqlFail = `
UPDATE lq_jobs
SET state = CASE WHEN attempts >= $4 THEN 'dead' ELSE 'queued' END,
    available_at = CASE WHEN attempts >= $4 THEN available_at
                        ELSE now() + LEAST($6::bigint, $5::bigint * (1::bigint << (attempts - 1))) * interval '1 millisecond' END,
    last_error = $3, lease_owner = NULL, lease_expires = NULL
WHERE id = $1 AND token = $2 AND state = 'running'
RETURNING state`

	sqlExists = `SELECT EXISTS (SELECT 1 FROM lq_jobs WHERE id = $1)`

	sqlColumns = `id, key, payload, state, attempts, token, COALESCE(lease_owner, ''), lease_expires, available_at, result, COALESCE(last_error, '')`
)

// Store is a Postgres backed leasequeue.Store.
type Store struct {
	pool *pgxpool.Pool
	cfg  lq.Config
}

var _ lq.Store = (*Store)(nil)

// New returns a store on pool. Call Migrate once before use.
func New(pool *pgxpool.Pool, cfg lq.Config) (*Store, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &Store{pool: pool, cfg: cfg}, nil
}

// Migrate creates the table if it is not there.
func (s *Store) Migrate(ctx context.Context) error {
	_, err := s.pool.Exec(ctx, Schema)
	return err
}

func (s *Store) Enqueue(ctx context.Context, key string, payload []byte) (int64, bool, error) {
	if key == "" {
		return 0, false, fmt.Errorf("%w: empty key", lq.ErrBadArgument)
	}
	if payload == nil {
		payload = []byte{}
	}
	var id int64
	err := s.pool.QueryRow(ctx, sqlInsert, key, payload).Scan(&id)
	if err == nil {
		return id, true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, false, err
	}
	// the key was already there, possibly inserted a moment ago by another connection
	if err := s.pool.QueryRow(ctx, sqlIDByKey, key).Scan(&id); err != nil {
		return 0, false, err
	}
	return id, false, nil
}

func (s *Store) Claim(ctx context.Context, worker string, ttl time.Duration) (lq.Lease, bool, error) {
	if ttl < time.Millisecond {
		return lq.Lease{}, false, fmt.Errorf("%w: ttl %v, want at least 1ms", lq.ErrBadArgument, ttl)
	}
	if _, err := s.pool.Exec(ctx, sqlReap, s.cfg.MaxAttempts); err != nil {
		return lq.Lease{}, false, err
	}
	l := lq.Lease{Worker: worker}
	err := s.pool.QueryRow(ctx, sqlClaim, worker, ttl.Milliseconds(), s.cfg.MaxAttempts).Scan(&l.JobID, &l.Token, &l.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return lq.Lease{}, false, nil
	}
	if err != nil {
		return lq.Lease{}, false, err
	}
	return l, true, nil
}

func (s *Store) Heartbeat(ctx context.Context, l lq.Lease, ttl time.Duration) (lq.Lease, error) {
	if ttl < time.Millisecond {
		return lq.Lease{}, fmt.Errorf("%w: ttl %v, want at least 1ms", lq.ErrBadArgument, ttl)
	}
	out := lq.Lease{JobID: l.JobID, Token: l.Token}
	err := s.pool.QueryRow(ctx, sqlHeartbeat, l.JobID, l.Token, ttl.Milliseconds()).Scan(&out.Worker, &out.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return lq.Lease{}, s.whyRefused(ctx, l.JobID)
	}
	if err != nil {
		return lq.Lease{}, err
	}
	return out, nil
}

func (s *Store) Complete(ctx context.Context, l lq.Lease, result []byte) error {
	if result == nil {
		result = []byte{}
	}
	tag, err := s.pool.Exec(ctx, sqlComplete, l.JobID, l.Token, result)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return s.whyRefused(ctx, l.JobID)
	}
	return nil
}

func (s *Store) Fail(ctx context.Context, l lq.Lease, reason string) (lq.State, error) {
	var st string
	err := s.pool.QueryRow(ctx, sqlFail, l.JobID, l.Token, reason, s.cfg.MaxAttempts,
		s.cfg.BaseBackoff.Milliseconds(), s.cfg.MaxBackoff.Milliseconds()).Scan(&st)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", s.whyRefused(ctx, l.JobID)
	}
	if err != nil {
		return "", err
	}
	return lq.State(st), nil
}

// whyRefused turns "no row matched" into ErrNotFound for an id that does not exist and ErrStaleLease otherwise.
func (s *Store) whyRefused(ctx context.Context, id int64) error {
	var exists bool
	if err := s.pool.QueryRow(ctx, sqlExists, id).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return lq.ErrNotFound
	}
	return lq.ErrStaleLease
}

func scanJob(row pgx.Row) (lq.Job, error) {
	var j lq.Job
	var state string
	var expires *time.Time
	var avail time.Time
	if err := row.Scan(&j.ID, &j.Key, &j.Payload, &state, &j.Attempts, &j.Token, &j.LeaseOwner, &expires, &avail, &j.Result, &j.LastError); err != nil {
		return lq.Job{}, err
	}
	j.State = lq.State(state)
	j.AvailableAt = avail
	if expires != nil {
		j.LeaseExpires = *expires
	}
	return j, nil
}

func (s *Store) Get(ctx context.Context, id int64) (lq.Job, error) {
	j, err := scanJob(s.pool.QueryRow(ctx, `SELECT `+sqlColumns+` FROM lq_jobs WHERE id = $1`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return lq.Job{}, lq.ErrNotFound
	}
	return j, err
}

func (s *Store) List(ctx context.Context) ([]lq.Job, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+sqlColumns+` FROM lq_jobs ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []lq.Job
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}
