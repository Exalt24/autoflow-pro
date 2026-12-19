import { PGlite } from '@electric-sql/pglite';
import { JobMessage } from './messages.ts';

export type JobState = 'pending' | 'leased' | 'done' | 'dead';

export interface Job {
  id: string;
  payload: JobMessage;
  state: JobState;
  attempts: number;
  token: number; // fencing token: grows with every lease
  leaseUntil: number;
  result: unknown;
  error: string | null;
}

export const MAX_ATTEMPTS = 3;

// The machine's own durable state. PGlite is Postgres compiled to WebAssembly and writes to a
// directory, so a job that was accepted before a crash or a reboot is still here afterwards.
export class Ledger {
  private db: PGlite;

  // no parameter property: Node runs these files by stripping types, which cannot compile one
  private constructor(db: PGlite) {
    this.db = db;
  }

  static async open(dir?: string): Promise<Ledger> {
    const db = new PGlite(dir);
    await db.waitReady;
    await db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id          text PRIMARY KEY,
        payload     jsonb NOT NULL,
        state       text NOT NULL CHECK (state IN ('pending','leased','done','dead')),
        attempts    int NOT NULL DEFAULT 0,
        token       bigint NOT NULL DEFAULT 0,
        lease_until bigint NOT NULL DEFAULT 0,
        result      jsonb,
        error       text,
        seq         bigserial
      );
      CREATE INDEX IF NOT EXISTS jobs_state_seq ON jobs (state, seq);
    `);
    return new Ledger(db);
  }

  async close() {
    await this.db.close();
  }

  // Idempotent on the job id: the control plane may deliver the same job twice.
  async enqueue(msg: JobMessage): Promise<boolean> {
    const r = await this.db.query(
      `INSERT INTO jobs (id, payload, state) VALUES ($1, $2::jsonb, 'pending') ON CONFLICT (id) DO NOTHING RETURNING id`,
      [msg.id, JSON.stringify(msg)],
    );
    return r.rows.length === 1;
  }

  // One statement picks the oldest job that is pending, or leased with an expired lease,
  // and takes it. A job that has used all its attempts is parked as dead instead.
  async claim(now: number, leaseMs: number): Promise<Job | null> {
    await this.db.query(
      `UPDATE jobs SET state = 'dead', error = COALESCE(error, 'lease expired after the last attempt')
         WHERE state = 'leased' AND lease_until < $1 AND attempts >= $2`,
      [now, MAX_ATTEMPTS],
    );
    const r = await this.db.query<Row>(
      `UPDATE jobs SET state = 'leased', attempts = attempts + 1, token = token + 1, lease_until = $1
         WHERE id = (
           SELECT id FROM jobs
            WHERE state = 'pending' OR (state = 'leased' AND lease_until < $2)
            ORDER BY seq LIMIT 1)
       RETURNING *`,
      [now + leaseMs, now],
    );
    return r.rows[0] ? toJob(r.rows[0]) : null;
  }

  // Only the holder of the latest token can finish a job. A worker that slept through its
  // lease finds the job taken and its write refused.
  async complete(id: string, token: number, result: unknown): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE jobs SET state = 'done', result = $3::jsonb, error = NULL
         WHERE id = $1 AND state = 'leased' AND token = $2 RETURNING id`,
      [id, token, JSON.stringify(result)],
    );
    return r.rows.length === 1;
  }

  async fail(id: string, token: number, error: string): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE jobs SET state = CASE WHEN attempts >= $3 THEN 'dead' ELSE 'pending' END, error = $4
         WHERE id = $1 AND state = 'leased' AND token = $2 RETURNING id`,
      [id, token, MAX_ATTEMPTS, error],
    );
    return r.rows.length === 1;
  }

  async get(id: string): Promise<Job | null> {
    const r = await this.db.query<Row>(`SELECT * FROM jobs WHERE id = $1`, [id]);
    return r.rows[0] ? toJob(r.rows[0]) : null;
  }

  async counts(): Promise<Record<JobState, number>> {
    const r = await this.db.query<{ state: JobState; n: number }>(`SELECT state, count(*)::int AS n FROM jobs GROUP BY state`);
    const out: Record<JobState, number> = { pending: 0, leased: 0, done: 0, dead: 0 };
    for (const row of r.rows) out[row.state] = row.n;
    return out;
  }
}

interface Row {
  id: string;
  payload: JobMessage;
  state: JobState;
  attempts: number;
  token: string | number;
  lease_until: string | number;
  result: unknown;
  error: string | null;
}

function toJob(r: Row): Job {
  return {
    id: r.id,
    payload: r.payload,
    state: r.state,
    attempts: Number(r.attempts),
    token: Number(r.token),
    leaseUntil: Number(r.lease_until),
    result: r.result,
    error: r.error,
  };
}
