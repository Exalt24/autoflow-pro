// Breaks one guard at a time in a temp copy and requires the suite to go red.
// An anchor that no longer matches the source exactly once fails the run, and so does a red baseline.
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const MUTANTS = [
  ['enqueue is idempotent on the id', 'src/ledger.ts', 'ON CONFLICT (id) DO NOTHING ', ''],
  ['complete checks the fencing token', 'src/ledger.ts', "AND state = 'leased' AND token = $2 RETURNING id`,\n      [id, token, JSON.stringify(result)]", "AND state = 'leased' AND $2::bigint IS NOT NULL RETURNING id`,\n      [id, token, JSON.stringify(result)]"],
  ['an expired lease can be taken again', 'src/ledger.ts', "lease_until < $2)\n            ORDER BY seq", "lease_until < $2 - 1000000000)\n            ORDER BY seq"],
  ['the oldest job goes first', 'src/ledger.ts', 'ORDER BY seq LIMIT 1', 'ORDER BY seq DESC LIMIT 1'],
  ['each lease raises the token', 'src/ledger.ts', 'token = token + 1,', 'token = token,'],
  ['a failed job is parked after the last attempt', 'src/ledger.ts', 'WHEN attempts >= $3 THEN', 'WHEN attempts >= $3 + 100 THEN'],
  ['an expired lease after the last attempt is parked', 'src/ledger.ts', "AND attempts >= $2`", "AND attempts >= $2 + 100`"],
  ['fail only touches a leased job of the same token', 'src/ledger.ts', "WHERE id = $1 AND state = 'leased' AND token = $2 RETURNING id`,\n      [id, token, MAX_ATTEMPTS, error]", "WHERE id = $1 AND $2::bigint IS NOT NULL RETURNING id`,\n      [id, token, MAX_ATTEMPTS, error]"],
  ['only http and https urls', 'src/messages.ts', '/^https?$/', '/.*/'],
  ['profile names are plain', 'src/messages.ts', '/^[a-z0-9-]{1,32}$/', '/^.{1,32}$/'],
  ['the agent drops a browser after a failure', 'src/agent.ts', '      drop();\n    }\n  }\n}', '    }\n  }\n}'],
  ['the agent writes back with the leased token', 'src/agent.ts', 'ledger.complete(job.id, job.token, result)', 'ledger.complete(job.id, 1, result)'],
];

function suite(dir) {
  const bin = join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest');
  const r = spawnSync(bin, ['run', '--reporter=dot'], { cwd: dir, encoding: 'utf8', shell: process.platform === 'win32' });
  return r.status === 0;
}

const tmp = mkdtempSync(join(tmpdir(), 'node-lab-mut-'));
let caught = 0;
let bad = 0;
try {
  for (const d of ['src', 'test']) cpSync(join(root, d), join(tmp, d), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) cpSync(join(root, f), join(tmp, f));
  symlinkSync(join(root, 'node_modules'), join(tmp, 'node_modules'), 'junction');

  if (!suite(tmp)) {
    console.log('BASELINE RED: fix the suite before running mutants');
    process.exit(1);
  }
  console.log('baseline green');

  for (const [name, file, from, to] of MUTANTS) {
    const path = join(tmp, file);
    const original = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
    const hits = original.split(from).length - 1;
    if (hits !== 1) {
      console.log(`STALE ANCHOR (${hits} matches): ${name}`);
      bad++;
      continue;
    }
    writeFileSync(path, original.replace(from, to));
    const green = suite(tmp);
    writeFileSync(path, original);
    if (green) {
      console.log(`SURVIVED: ${name}`);
      bad++;
    } else {
      console.log(`caught:   ${name}`);
      caught++;
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`${caught} of ${MUTANTS.length} mutants caught, ${bad} survived or stale`);
process.exit(bad ? 1 : 0);
