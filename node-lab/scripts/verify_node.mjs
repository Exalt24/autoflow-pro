// Builds nothing: run `docker build -t autoflow-node-lab .` first. Starts the machine image with
// systemd as PID 1, then drives it the way an operator would and prints PASS or FAIL per step.
// Writes the transcript to docs/test-runs/<date>-node-lab.txt. Exit 0 only if every step passes.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'autoflow-node-lab-run';
const IMAGE = 'autoflow-node-lab';
const lines = [];
let failures = 0;

const log = (l) => {
  console.log(l);
  lines.push(l);
};
const docker = (args) => spawnSync('docker', args, { encoding: 'utf8' });
const sh = (cmd) => {
  const r = docker(['exec', NAME, 'bash', '-c', cmd]);
  return (r.stdout ?? '').trim();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (name, ok, detail = '') => {
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures++;
  return ok;
};
async function waitFor(fn, ms = 60_000, step = 250) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(step);
  }
}
const api = (method, path, body) => {
  const data = body ? `-d '${JSON.stringify(body)}'` : '';
  const out = sh(`curl -s -m 5 -w '\\n%{http_code}' -X ${method} -H 'authorization: Bearer lab-token' -H 'content-type: application/json' ${data} http://127.0.0.1:8700${path}`);
  const i = out.lastIndexOf('\n');
  let json = null;
  try {
    json = JSON.parse(out.slice(0, i));
  } catch {}
  return { code: Number(out.slice(i + 1)), json };
};
const job = (id, url, extra = {}) => ({ id, tenant: 'dealer-7', profile: 'default', url, ...extra });
const SITE = 'http://127.0.0.1:8080';
const pid = (unit) => sh(`systemctl show ${unit} -p MainPID --value`);
const done = (id, ms = 60_000) => waitFor(() => {
  const j = api('GET', `/jobs/${id}`).json;
  return j && j.state === 'done' ? j : null;
}, ms);

log(`node-lab verify, ${new Date().toISOString()}`);
docker(['rm', '-f', NAME]);
const run = docker(['run', '-d', '--name', NAME, '--privileged', '--cgroupns=private', '--tmpfs', '/run', '--tmpfs', '/run/lock', IMAGE]);
if (run.status !== 0) {
  log(`FAIL could not start the image: ${run.stderr}`);
  process.exit(1);
}

try {
  // 1. the machine boots under systemd
  const state = await waitFor(() => {
    const s = sh('systemctl is-system-running');
    return ['running', 'degraded'].includes(s) ? s : null;
  }, 90_000);
  check('systemd is PID 1 and finished booting', !!state, `is-system-running: ${state}`);
  log(`  failed units: ${sh('systemctl --failed --no-legend --plain | cut -d" " -f1 | tr "\\n" " "') || 'none'}`);
  for (const u of ['xvfb', 'chromium', 'fixture-site', 'node-agent']) {
    const ok = await waitFor(() => sh(`systemctl is-active ${u}`) === 'active', 30_000);
    check(`${u}.service is active`, !!ok);
  }
  check('Chromium answers on its debugging port', !!(await waitFor(() => sh('curl -s -m 2 http://127.0.0.1:9222/json/version').includes('Browser'), 30_000)));
  check('the agent answers on its port', !!(await waitFor(() => api('GET', '/status').code === 200, 30_000)));

  // 2. the browser really is headed, on the virtual display
  const cpid = sh("pgrep -f 'remote-debugging-port=9222' | head -1");
  const env = sh(`tr '\\0' '\\n' < /proc/${cpid}/environ | grep ^DISPLAY=`);
  check('Chromium runs with DISPLAY=:99 under Xvfb', env === 'DISPLAY=:99' && sh('pgrep -x Xvfb | wc -l') === '1', `${env}, Xvfb processes ${sh('pgrep -x Xvfb | wc -l')}`);
  check('no headless flag on the browser command line', !sh(`tr '\\0' ' ' < /proc/${cpid}/cmdline`).includes('--headless'));

  // 3. intake and the first jobs
  const bad = api('POST', '/jobs', job('bad', 'file:///etc/passwd'));
  check('a file:// job is refused with 400 and nothing is stored', bad.code === 400 && api('GET', '/jobs/bad').code === 404, `HTTP ${bad.code}`);
  const noauth = sh("curl -s -o /dev/null -w '%{http_code}' -X POST -d '{}' http://127.0.0.1:8700/jobs");
  check('a request without the bearer token is refused', noauth === '401', `HTTP ${noauth}`);

  const t0 = Date.now();
  const a = api('POST', '/jobs', job('j1', `${SITE}/`));
  check('a valid job is accepted (202)', a.code === 202 && a.json?.accepted === true);
  const j1 = await done('j1');
  const base = Date.now() - t0;
  check('the job ran in the persistent browser', j1?.result?.title === 'Fixture site' && j1.result.headed === true, `title "${j1?.result?.title}", ${j1?.result?.browser}, headed ${j1?.result?.headed}`);
  check('the same job id sent again is not queued twice', api('POST', '/jobs', job('j1', `${SITE}/`)).json?.accepted === false);

  // three visits each way, median of each, so one cold or noisy visit does not decide it
  const median = (xs) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
  const timeVisit = async (id, extra) => {
    const t = Date.now();
    api('POST', '/jobs', job(id, `${SITE}/`, extra));
    const r = await done(id);
    return { ms: Date.now() - t, r };
  };
  const plain = [];
  for (const id of ['plain1', 'plain2', 'plain3']) plain.push((await timeVisit(id)).ms);
  const shaped = [];
  let shapedOk = true;
  for (const id of ['lat1', 'lat2', 'lat3']) {
    const v = await timeVisit(id, { latencyMs: 500 });
    shaped.push(v.ms);
    shapedOk &&= v.r?.result?.latencyMs === 500;
  }
  check('CDP network shaping (Network.emulateNetworkConditions) slows the visit', shapedOk && median(shaped) >= median(plain) + 150, `median ${median(plain)} ms without, ${median(shaped)} ms with 500 ms latency (cold first visit ${base} ms)`);

  // 4. the profile survives a browser restart
  api('POST', '/jobs', job('c0', `${SITE}/whoami`));
  const c0 = await done('c0');
  check('control: a fresh profile sends no cookie', c0?.result?.title === 'cookie:none', c0?.result?.title);
  api('POST', '/jobs', job('c1', `${SITE}/set`));
  await done('c1');
  api('POST', '/jobs', job('c1b', `${SITE}/whoami`));
  const c1b = await done('c1b');
  check('control: the cookie is there in the same browser before the restart', c1b?.result?.title === 'cookie:fleet=profile-ok', c1b?.result?.title);
  const before = pid('chromium');
  sh('systemctl restart chromium');
  await waitFor(() => pid('chromium') !== before && sh('curl -s -m 2 http://127.0.0.1:9222/json/version').includes('Browser'), 30_000);
  api('POST', '/jobs', job('c2', `${SITE}/whoami`));
  const c2 = await done('c2');
  check('after a browser restart the profile still holds the cookie', c2?.result?.title === 'cookie:fleet=profile-ok', c2?.result?.title);

  // 5. the browser is killed hard and systemd brings it back
  const before2 = pid('chromium');
  sh('systemctl kill -s KILL chromium');
  const back = await waitFor(() => {
    const p = pid('chromium');
    return p !== '0' && p !== before2 && sh('curl -s -m 2 http://127.0.0.1:9222/json/version').includes('Browser');
  }, 30_000);
  check('systemd restarts a Chromium that was killed with SIGKILL', !!back, `pid ${before2} to ${pid('chromium')}, restarts ${sh('systemctl show chromium -p NRestarts --value')}`);
  api('POST', '/jobs', job('k1', `${SITE}/`));
  const k1 = await done('k1');
  check('the agent re-attaches and finishes the next job', k1?.result?.title === 'Fixture site', k1 ? `attempts ${k1.attempts}` : 'timed out');

  // 6. the agent is killed while it holds a job
  api('POST', '/jobs', job('s1', `${SITE}/slow?ms=2500`));
  const leased = await waitFor(() => api('GET', '/jobs/s1').json?.state === 'leased', 15_000, 100);
  check('the slow job is leased by the agent', !!leased);
  const apid = pid('node-agent');
  sh('systemctl kill -s KILL node-agent');
  const restarted = await waitFor(() => pid('node-agent') !== apid && pid('node-agent') !== '0' && api('GET', '/status').code === 200, 40_000);
  check('systemd restarts the agent killed with SIGKILL', !!restarted, `pid ${apid} to ${pid('node-agent')}`);
  const s1 = await done('s1', 60_000);
  check('the job leased at the crash is run again after its lease ends, once', s1?.state === 'done' && s1.attempts === 2 && s1.token === 2, s1 ? `attempts ${s1.attempts}, token ${s1.token}` : 'timed out');

  // 7. a job accepted just before a crash is not lost
  const acc = api('POST', '/jobs', job('d1', `${SITE}/`));
  const apid2 = pid('node-agent');
  sh('systemctl kill -s KILL node-agent');
  await waitFor(() => pid('node-agent') !== apid2 && pid('node-agent') !== '0' && api('GET', '/status').code === 200, 40_000);
  const d1 = await done('d1', 60_000);
  check('a job acknowledged with 202 survives an immediate SIGKILL of the agent', acc.code === 202 && d1?.state === 'done', `HTTP ${acc.code}, state ${d1?.state}`);
  const counts = api('GET', '/status').json;
  check('no job is stuck or dead at the end', counts && counts.pending === 0 && counts.leased === 0 && counts.dead === 0, JSON.stringify(counts));
  log(`  agent log tail:\n${sh('journalctl -u node-agent --no-pager -o cat | tail -n 8 | sed "s/^/    /"')}`);

  // 8. remote management over key only SSH
  check('sshd is active under systemd', !!(await waitFor(() => sh('systemctl is-active ssh') === 'active', 30_000)));
  sh('mkdir -p /root/.ssh && chmod 700 /root/.ssh && rm -f /tmp/opkey /tmp/opkey.pub && ssh-keygen -q -t ed25519 -N "" -f /tmp/opkey && cat /tmp/opkey.pub >> /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys');
  const viaSsh = sh('ssh -i /tmp/opkey -o StrictHostKeyChecking=no -o LogLevel=ERROR -o BatchMode=yes root@127.0.0.1 "systemctl is-active node-agent chromium xvfb" 2>&1');
  check('an operator key logs in and reads the unit states over SSH', viaSsh.split('\n').every((l) => l === 'active') && viaSsh.split('\n').length === 3, viaSsh.replace(/\n/g, ' '));
  const pw = sh('ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no -o StrictHostKeyChecking=no -o BatchMode=yes root@127.0.0.1 true 2>&1');
  check('password login is refused', /Permission denied/.test(pw), pw.split('\n').pop());

  // 9. libvirt and QEMU: two guests, defined and managed with virsh
  const kvmOpens = sh('(exec 3</dev/kvm) 2>&1 && echo opens || echo cannot-open').split('\n').pop();
  log(`  /dev/kvm node: ${sh('test -e /dev/kvm && echo present || echo absent')}, ${kvmOpens}; libvirt ${sh('virsh --version')}; QEMU ${sh('qemu-system-x86_64 --version | head -1')}`);
  check('KVM cannot be used on this host, so guests run under software emulation', kvmOpens === 'cannot-open', 'the guest XML is type qemu');
  check('libvirtd is active under systemd', !!(await waitFor(() => sh('systemctl is-active libvirtd') === 'active', 30_000)), sh('virsh -c qemu:///system uri'));
  for (const n of ['dealer-pc-1', 'dealer-pc-2']) {
    sh(`sed 's/@NAME@/${n}/g' /opt/fleet/libvirt/guest.xml > /tmp/${n}.xml; rm -f /var/log/libvirt/${n}.serial.log`);
    const def = sh(`virsh -c qemu:///system define /tmp/${n}.xml 2>&1`);
    const st = sh(`virsh -c qemu:///system start ${n} 2>&1`);
    check(`virsh defines and starts ${n} (software emulation, no /dev/kvm)`, def.includes('defined') && st.includes('started'), `${def} | ${st}`.slice(0, 200));
  }
  for (const n of ['dealer-pc-1', 'dealer-pc-2']) {
    const up = await waitFor(() => /Alpine|OpenRC|login:/i.test(sh(`cat /var/log/libvirt/${n}.serial.log 2>/dev/null`)), 180_000, 2000);
    check(`${n} boots a Linux guest and prints to its serial console`, !!up, sh(`grep -m1 -iE "Welcome to Alpine|OpenRC|login:" /var/log/libvirt/${n}.serial.log`));
  }
  const listing = sh('virsh -c qemu:///system list --all 2>&1');
  log(`  virsh list --all:\n${listing.split('\n').map((l) => `    ${l}`).join('\n')}`);
  check('both guests are running', (listing.match(/running/g) ?? []).length === 2);
  sh('virsh -c qemu:///system destroy dealer-pc-2');
  check('virsh destroy stops one guest and leaves the other running', sh('virsh -c qemu:///system domstate dealer-pc-2') === 'shut off' && sh('virsh -c qemu:///system domstate dealer-pc-1') === 'running');
  check('virsh autostart marks a guest to start with the host', sh('virsh -c qemu:///system autostart dealer-pc-1 2>&1').includes('marked as autostarted'));
  sh('virsh -c qemu:///system destroy dealer-pc-1; virsh -c qemu:///system autostart --disable dealer-pc-1; virsh -c qemu:///system undefine dealer-pc-1; virsh -c qemu:///system undefine dealer-pc-2');
  check('virsh undefine removes both guests', sh('virsh -c qemu:///system list --all --name').trim() === '');
} finally {
  log(failures ? `\n${failures} step(s) FAILED` : '\nall steps passed');
  const dir = join(root, 'docs', 'test-runs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${new Date().toISOString().slice(0, 10)}-node-lab.txt`), `${lines.join('\n')}\n`);
  docker(['rm', '-f', NAME]);
}
process.exit(failures ? 1 : 0);
