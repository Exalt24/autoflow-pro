# node-lab

An Ubuntu machine run by systemd, shaped like the mini PC a site would host for AutoFlow Pro: a virtual display, one persistent Chromium, an agent that drives it over CDP and a libvirt host for guests.

**Proof:** `node scripts/verify_node.mjs` boots the image with systemd as PID 1 and drives it through 38 checks, all passed on the last run. The transcript is [`docs/test-runs/2026-12-19-node-lab.txt`](docs/test-runs/2026-12-19-node-lab.txt), one run on one machine (Docker Desktop on Windows, no usable `/dev/kvm`).

## What it is and why

The control plane in this repository queues browser workflows and a Playwright worker runs them. A deployment that puts the worker on a machine at a customer's site has other questions: who keeps the browser alive, where a job is written down before it is acknowledged, what happens when the agent or the browser is killed mid job, and how an operator reaches the box. This folder is that machine, small enough to read and run in a container.

```mermaid
flowchart LR
    CP["control plane<br/>POST /jobs, bearer token"] --> A["node-agent<br/>Zod check, then PGlite ledger"]
    A -- "claim with lease and token" --> A
    A -- "CDP :9222" --> C["Chromium, headed<br/>profile in /var/lib/fleet"]
    X["Xvfb :99"] --- C
    S["systemd<br/>Restart=always"] -. keeps up .-> C
    S -. keeps up .-> A
    S -. keeps up .-> X
    L["libvirtd + QEMU<br/>virsh define, start, destroy"] --- S
    O["operator<br/>key only SSH"] --> S
```

- **Intake.** `POST /jobs` parses the body with Zod (`src/messages.ts`): an `http` or `https` URL, a profile name of lowercase letters, digits and hyphens, an optional latency. Anything else is a 400 and nothing is stored. The same job id sent twice is stored once. A 202 is sent only after the ledger write.
- **Ledger.** PGlite is Postgres compiled to WebAssembly and writing to a directory (`src/ledger.ts`). A job is `pending`, `leased`, `done` or `dead`. Claiming a job takes a lease and raises a fencing token. A worker that finishes after its lease ran out is refused, so a slow worker cannot overwrite the worker that took the job over. After three attempts a job is parked as `dead`.
- **Browser.** systemd runs Chromium headed on Xvfb with `--remote-debugging-port=9222` and a profile directory. The agent attaches with `chromium.connectOverCDP`, opens a page, and uses a CDP session for `Network.emulateNetworkConditions`, `Browser.getVersion` and `Target.getTargets` (`src/browser.ts`). Restarting the agent never loses the browser, and restarting the browser keeps the profile.
- **Guests.** libvirt runs QEMU guests from an XML template (`libvirt/guest.xml`) that boots Alpine's netboot kernel and initramfs. `virsh` defines, starts, lists, destroys and undefines them.
- **Remote access.** Key only SSH; a note on Tailscale between my own PCs is in [docs/remote-access.md](docs/remote-access.md).

## Results of the last run

- Chromium killed with SIGKILL: systemd started a new one, the agent re-attached and the next job finished (attempts 1).
- Agent killed with SIGKILL while it held a job: the job ran again after its lease ended, exactly once (attempts 2, fencing token 2). A job acknowledged with 202 and followed at once by a SIGKILL was not lost.
- A cookie set before `systemctl restart chromium` was still sent after it.
- CDP latency of 500 ms moved the median visit from 516 ms to 859 ms (three visits each way).
- Two Alpine guests defined, started and booted to a serial console under libvirt, then one destroyed and both undefined, without KVM.
- At the end: 14 jobs done, none pending, leased or dead.

## Run it

You need Docker. From this folder:

```
docker build -t autoflow-node-lab .
node scripts/verify_node.mjs
```

Expected: a PASS line per step, then `all steps passed`, and a transcript under `docs/test-runs/`. The build downloads Ubuntu packages, Node 22, Chromium and Alpine's kernel, and takes several minutes the first time.

## Tests

```
npm install
npm test          # Vitest: ledger, message schema, agent loop
npm run typecheck # tsc, with erasableSyntaxOnly because Node runs the files by stripping types
npm run mutants   # breaks one guard at a time in a temp copy, the suite must go red
```

22 Vitest tests cover the ledger (idempotent enqueue, lease expiry, fencing token refusal, the three attempt limit), the message schema and the agent loop, each with a control that has to fail first. `npm run mutants` removes 12 guards one at a time and all 12 are caught.

## What was hard

- **The agent passed its tests and crashed under systemd.** Node 22 runs the `.ts` files by stripping types, and it refuses a constructor parameter property (`private constructor(private db: PGlite)`). Vitest compiles them, so the tests were green while `node-agent.service` died on start; the first verify run showed all seven intake steps failing. The class now assigns the field by hand and `erasableSyntaxOnly` in `tsconfig.json` makes `tsc` refuse the construct.
- **A fresh cookie was lost on `systemctl restart chromium`.** systemd sends SIGTERM to what is left the moment `ExecStop` returns, and Chromium had not yet written a cookie set a few seconds earlier. `src/close_browser.ts` now closes the browser over CDP and waits until the debugging port stops answering. The verify script holds a control that proves the cookie is present in the running browser before it restarts it.
- **Zod 4 ran a `.refine` after a failed `.url()`.** A non-URL body raised `TypeError: Invalid URL` instead of a 400; a test found it, and `z.url({ protocol: /^https?$/ })` replaced the chain.
- **A mutant survived.** Nothing tested `fail()` with a stale token, so removing the token check passed. [`test/ledger.test.ts`](test/ledger.test.ts) now has that case.
- **One timing check was a coin flip.** Single visits with and without 500 ms of CDP latency varied by more than the effect, so the check compares the median of three each way.

## Limits

- **No KVM.** Docker Desktop's WSL2 kernel here has no `kvm` module, so `/dev/kvm` cannot be opened and the guests run under QEMU's software emulation (TCG). They boot and print to a serial console; they are slow and are not a performance test.
- **`--no-sandbox`.** Chromium runs without its own sandbox because the container is the isolation. A real machine would turn the sandbox on.
- **One machine, one browser profile.** Several profiles per machine and many machines are the next step; the profile name travels in the job message but the lab runs only `default`.
- **The control plane here is `curl`.** The agent does not yet pull work from the API in `backend/`; the verify script plays that part.
- **The profile and a hard kill.** A cookie survives `systemctl restart chromium` because Chromium shuts down cleanly. After SIGKILL the browser comes back and the agent re-attaches, but the last seconds of profile writes are not promised.
- **The fixture site is local.** No third party website is visited, so nothing here says how a real site behaves.
- **Guests are not managed from the agent.** `virsh` is driven from the verify script, not from the job queue.

## Stack

TypeScript run by Node 22, Zod, PGlite, Playwright (`playwright-core`) and CDP, Vitest, Ubuntu 24.04, systemd, Xvfb, Chromium, libvirt, QEMU, OpenSSH, Docker.
