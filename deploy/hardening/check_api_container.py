# LIFESPAN: permanent
"""Container hardening checklist for the API image (backend/Dockerfile).

Builds the image, then runs the checks below twice: with Docker's default run flags, and with the hardened flags.
Every line prints PASS, FAIL or INFO with the evidence read from the container itself, and the exit code is 1 if a
check that must hold fails. Needs Docker and nothing else. Run from the repo root:  python deploy/hardening/check_api_container.py
"""
import re
import subprocess
import sys
import time

IMAGE = "autoflow-api-hardening-check"
HARDENED = ["--cap-drop", "ALL", "--read-only", "--tmpfs", "/tmp", "--security-opt", "no-new-privileges", "--pids-limit", "256", "--memory", "512m"]
results = []


def sh(*args, check=False):
    p = subprocess.run(list(args), capture_output=True, text=True)
    if check and p.returncode != 0:
        print(p.stdout + p.stderr)
        sys.exit(2)
    return p


def record(ok, name, evidence, must=True):
    results.append((ok, must))
    tag = "PASS" if ok else ("FAIL" if must else "INFO")
    print(f"{tag}  {name}: {evidence}")


def start(flags):
    p = sh("docker", "run", "-d", *flags, "--entrypoint", "sh", IMAGE, "-c", "sleep 600", check=True)
    return p.stdout.strip()


def inside(cid, script):
    p = sh("docker", "exec", cid, "sh", "-c", script)
    return (p.stdout + p.stderr).strip(), p.returncode


def status_field(cid, field):
    out, _ = inside(cid, f"grep '^{field}:' /proc/self/status")
    return out.split(":", 1)[1].strip() if ":" in out else out


def checks(label, flags, hardened):
    print(f"\n== {label}: docker run {' '.join(flags) if flags else '(default flags)'}")
    cid = start(flags)
    try:
        time.sleep(1)
        inspect = sh("docker", "inspect", "--format", "{{.HostConfig.Privileged}}|{{json .Mounts}}|{{.HostConfig.CapDrop}}|{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.SecurityOpt}}|{{.HostConfig.PidsLimit}}", cid, check=True).stdout.strip()
        priv, mounts, capdrop, ro, secopt, pids = inspect.split("|")
        record(priv == "false", "not privileged", f"HostConfig.Privileged={priv}")
        modes = sh("docker", "inspect", "--format", "pid={{.HostConfig.PidMode}} net={{.HostConfig.NetworkMode}} ipc={{.HostConfig.IpcMode}}", cid, check=True).stdout.strip()
        record(modes.startswith("pid= ") and "net=host" not in modes, "host pid and host network not shared", modes)
        init, _ = inside(cid, "cat /proc/1/comm")
        record(init in ("sh", "sleep"), "process 1 is the container's own", f"/proc/1/comm={init}")
        record("docker.sock" not in mounts, "docker socket not mounted", f"mounts={mounts}")
        sock, _ = inside(cid, "test -S /var/run/docker.sock && echo present || echo absent")
        record(sock == "absent", "no docker socket inside", sock)
        uid, _ = inside(cid, "id -u")
        record(uid != "0", "process is not root", f"uid={uid}")
        capeff = status_field(cid, "CapEff")
        record(int(capeff, 16) == 0, "no effective capabilities", f"CapEff={capeff}")
        capbnd = status_field(cid, "CapBnd")
        record(int(capbnd, 16) == 0, "capability bounding set empty", f"CapBnd={capbnd}", must=hardened)
        seccomp = status_field(cid, "Seccomp")
        record(seccomp == "2", "seccomp filter active", f"Seccomp={seccomp} (2 means a filter is loaded)")
        nnp = status_field(cid, "NoNewPrivs")
        record(nnp == "1", "no_new_privs set", f"NoNewPrivs={nnp}", must=hardened)
        out, rc = inside(cid, "touch /usr/x 2>&1")
        record(rc != 0, "image files not writable by the app user", out or "touch succeeded")
        out, rc = inside(cid, "touch /app/x 2>&1")
        record(rc != 0, "app folder not writable by the app user", out or "touch succeeded")
        out, rc = inside(cid, "touch /etc/x 2>&1")
        record(rc != 0, "etc not writable", out or "touch succeeded")
        out, rc = inside(cid, "touch /tmp/x 2>&1 && echo ok")
        record(rc == 0, "tmp still writable", out)
        record(ro == str(hardened).lower() or not hardened, "root filesystem read only" if hardened else "root filesystem flag", f"ReadonlyRootfs={ro}", must=hardened)
        for name, cmd in [
            ("mount a filesystem", "mount -t tmpfs none /mnt"),
            ("new user namespace", "unshare -U true"),
            ("new mount namespace", "unshare -m true"),
            ("write kernel setting", "echo 1 > /proc/sys/kernel/panic"),
            ("change file owner", "chown root /tmp/x"),
            ("raw block device", "ls /dev/sda /dev/nvme0n1 /dev/vda"),
        ]:
            out, rc = inside(cid, cmd + " 2>&1")
            record(rc != 0, f"escape attempt refused: {name}", out.splitlines()[0] if out else "no output")
        out, rc = inside(cid, "node -e \"require('http').createServer((q,r)=>r.end('ok')).listen(8080,()=>{console.log('listening');process.exit(0)})\"")
        record(rc == 0 and "listening" in out, "node still starts and binds its port", out, must=True)
    finally:
        sh("docker", "rm", "-f", cid)


print("build:", IMAGE)
sh("docker", "build", "-q", "-t", IMAGE, "backend", check=True)
cfg = sh("docker", "inspect", "--format", "{{.Config.User}}|{{json .Config.Env}}|{{json .Config.ExposedPorts}}", IMAGE, check=True).stdout.strip()
user, env, ports = cfg.split("|")
print("\n== image")
record(user not in ("", "0", "root"), "image user is not root", f"Config.User={user!r}")
record(not re.search(r"(SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE)", env, re.I), "no secret looking variable baked in", env)
record(ports == '{"8080/tcp":{}}', "only port 8080 exposed", ports)
print("\n== compose file")
rendered = sh("docker", "compose", "-f", "docker-compose.yml", "-f", "deploy/hardening/docker-compose.api.yml", "config")
api = rendered.stdout.split("  api:")[1].split("\n  postgres:")[0] if rendered.returncode == 0 and "  api:" in rendered.stdout else ""
for what, needle in [("drops every capability", "cap_drop:\n      - ALL"), ("read only root", "read_only: true"), ("no new privileges", "no-new-privileges:true"), ("pid limit", "pids_limit: 256"), ("memory limit", "mem_limit:")]:
    record(needle in api, f"compose api service {what}", "present" if needle in api else (rendered.stderr.strip()[:200] or "missing"))
checks("default run", [], hardened=False)
checks("hardened run", HARDENED, hardened=True)
failed = [r for r in results if not r[0] and r[1]]
info = [r for r in results if not r[0] and not r[1]]
print(f"\n{len(results)} checks, {len(failed)} must-hold failures, {len(info)} noted differences between default and hardened")
sys.exit(1 if failed else 0)
