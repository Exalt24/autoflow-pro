#!/usr/bin/env python3
"""Jenkins lab: a controller and an inbound agent in Docker, two pipeline jobs, four builds.

  controller  jenkins/jenkins LTS with the pipeline plugins, no published port except 127.0.0.1:18080
  agent       an inbound agent labelled "terraform", started with the secret the controller made for it
  job 1       Jenkinsfile (declarative: parameters, parallel stages, post conditions)
  job 2       Jenkinsfile.scripted (Groovy: a map of branches, error(), properties)

Each job runs once as it should (must be SUCCESS) and once with BREAK_ON_PURPOSE (must be FAILURE).
Needs Docker and internet access (plugins, Terraform binary). Removes everything it made on exit.
Usage: python lab.py [--keep]
"""
import http.cookiejar
import json
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parents[2]  # .../autoflow-pro
URL = "http://127.0.0.1:18080"
NET, CTL, AGT = "jklab", "jk-controller", "jk-agent"
CACHE_VOL = "jklab-tf-cache"
# Jenkins ties a CSRF crumb to the session, so every call goes through one cookie jar.
OPENER = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def sh(*args, check=True, quiet=False):
    r = subprocess.run(args, capture_output=True, text=True)
    if check and r.returncode != 0:
        print(r.stdout[-2000:], r.stderr[-2000:], sep="\n")
        raise SystemExit(f"command failed: {' '.join(args[:4])}")
    if not quiet and r.stdout.strip():
        print(r.stdout.rstrip())
    return r


def step(title):
    print(f"\n## {title}", flush=True)


def http(path, data=None, method=None, headers=None, form=None):
    body = None
    h = dict(headers or {})
    if form is not None:
        body = urllib.parse.urlencode(form).encode()
        h["Content-Type"] = "application/x-www-form-urlencoded"
    elif data is not None:
        body = data.encode() if isinstance(data, str) else data
    req = urllib.request.Request(URL + path, data=body, method=method or ("POST" if body is not None else "GET"), headers=h)
    try:
        with OPENER.open(req, timeout=30) as resp:
            return resp.status, resp.read().decode("utf-8", "replace"), dict(resp.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace"), dict(e.headers)


def crumb_headers():
    code, body, _ = http("/crumbIssuer/api/json")
    if code == 200:
        j = json.loads(body)
        return {j["crumbRequestField"]: j["crumb"]}
    return {}


def wait_for(what, fn, seconds, every=1.0):
    end = time.time() + seconds
    while time.time() < end:
        try:
            v = fn()
            if v:
                return v
        except Exception:
            pass
        time.sleep(every)
    raise SystemExit(f"timed out waiting for {what}")


def cleanup():
    sh("docker", "rm", "-f", AGT, CTL, check=False, quiet=True)
    sh("docker", "network", "rm", NET, check=False, quiet=True)
    sh("docker", "volume", "rm", "-f", CACHE_VOL, check=False, quiet=True)


def job_xml(jenkinsfile):
    script = (HERE / jenkinsfile).read_text(encoding="utf-8")
    esc = script.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return (
        "<?xml version='1.1' encoding='UTF-8'?><flow-definition plugin=\"workflow-job\">"
        f"<description>{jenkinsfile} from the repository, loaded by the lab</description>"
        "<keepDependencies>false</keepDependencies><properties/>"
        "<definition class=\"org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition\" plugin=\"workflow-cps\">"
        f"<script>{esc}</script><sandbox>true</sandbox></definition><triggers/><disabled>false</disabled>"
        "</flow-definition>"
    )


def run_build(job, params, headers):
    path = f"/job/{job}/buildWithParameters" if params else f"/job/{job}/build"
    code, _, hdr = http(path, form=params or {}, headers=headers, method="POST")
    if code not in (200, 201):
        raise SystemExit(f"could not start {job}: HTTP {code}")
    queue = hdr.get("Location", "").replace(URL, "").rstrip("/")

    def number():
        c, b, _ = http(queue + "/api/json")
        j = json.loads(b)
        return j.get("executable", {}).get("number")

    n = wait_for(f"{job} to leave the queue", number, 120)

    def result():
        c, b, _ = http(f"/job/{job}/{n}/api/json")
        j = json.loads(b)
        return None if j.get("building") else j.get("result")

    res = wait_for(f"{job} #{n}", result, 480, every=2.0)
    _, log, _ = http(f"/job/{job}/{n}/consoleText")
    return n, res, log


def show(log, patterns):
    for line in log.splitlines():
        if any(re.search(p, line) for p in patterns):
            print("   ", line.strip())


def main():
    keep = "--keep" in sys.argv
    cleanup()
    try:
        step("build the controller image (pipeline plugins) and the agent image (Terraform binary)")
        sh("docker", "build", "-q", "-t", "jklab-controller", str(HERE / "controller"), quiet=True)
        sh("docker", "build", "-q", "-t", "jklab-agent", str(HERE / "agent"), quiet=True)
        print("images built:", sh("docker", "run", "--rm", "--entrypoint", "terraform", "jklab-agent", "version", quiet=True).stdout.splitlines()[0])

        step("start the controller (setup wizard off, loopback port only) and wait for it")
        sh("docker", "network", "create", NET, quiet=True)
        sh("docker", "run", "-d", "--name", CTL, "--network", NET, "-p", "127.0.0.1:18080:8080",
           "-e", "JAVA_OPTS=-Djenkins.install.runSetupWizard=false", "jklab-controller", quiet=True)
        wait_for("Jenkins to answer", lambda: http("/login")[0] == 200, 240)
        headers = crumb_headers()
        code, body, _ = http("/api/json")
        print("controller up, version", json.loads(body).get("nodeDescription", "?"), "| CSRF crumb needed:", bool(headers))

        step("register the agent node 'tf-agent' (label terraform) and start the inbound agent with its secret")
        groovy = (
            "import jenkins.model.*; import hudson.slaves.*; "
            "def j = Jenkins.get(); "
            "def n = new DumbSlave('tf-agent', '/home/jenkins/agent', new JNLPLauncher(true)); "
            "n.setLabelString('terraform'); n.setNumExecutors(2); j.addNode(n); "
            "println j.getComputer('tf-agent').getJnlpMac()"
        )
        code, out, _ = http("/scriptText", form={"script": groovy}, headers=headers)
        secret = out.strip().splitlines()[-1]
        assert re.fullmatch(r"[0-9a-f]{64}", secret), out
        sh("docker", "volume", "create", CACHE_VOL, quiet=True)
        sh("docker", "run", "-d", "--name", AGT, "--network", NET, "-v", f"{CACHE_VOL}:/home/jenkins/tf-plugin-cache",
           "-v", f"{REPO}:/repo:ro", "-e", f"JENKINS_URL=http://{CTL}:8080", "-e", "JENKINS_AGENT_NAME=tf-agent",
           "-e", f"JENKINS_SECRET={secret}", "-e", "JENKINS_WEB_SOCKET=true", "jklab-agent", quiet=True)

        def online():
            _, b, _ = http("/computer/tf-agent/api/json")
            j = json.loads(b)
            return not j["offline"] and j

        j = wait_for("the agent to connect", online, 120)
        print(f"agent tf-agent is online, executors {j['numExecutors']}, labels {[l['name'] for l in j['assignedLabels']]}")

        step("create the two jobs from the two files in the repository")
        for name, f in (("terraform-gate", "Jenkinsfile"), ("env-files-gate", "Jenkinsfile.scripted")):
            code, body, _ = http(f"/createItem?name={name}", data=job_xml(f), headers={**headers, "Content-Type": "text/xml"})
            assert code == 200, (code, body[:300])
            print(f"job {name} created from {f}")

        results = []
        plan = [
            ("terraform-gate", None, "SUCCESS", "declarative pipeline, defaults (first run registers the parameters)"),
            ("terraform-gate", {"ENVIRONMENT": "prod", "BREAK_ON_PURPOSE": "false"}, "SUCCESS", "declarative, environment prod"),
            ("terraform-gate", {"ENVIRONMENT": "dev", "BREAK_ON_PURPOSE": "true"}, "FAILURE", "declarative, a badly formatted file must stop the build"),
            ("env-files-gate", None, "SUCCESS", "scripted pipeline, three parallel branches from a map"),
            ("env-files-gate", {"BREAK_ON_PURPOSE": "true"}, "FAILURE", "scripted, dev file pointing at the wrong account must stop the build"),
        ]
        for job, params, want, label in plan:
            step(f"build {job}: {label}")
            n, res, log = run_build(job, params, headers)
            show(log, [r"^Running on ", r"\[Pipeline\] \{ \((?!Branch)", r"^\+ terraform (fmt|version)", r"Terraform v", r"environment \w+: variable",
                       r"^\w+: deployer role", r"Success! The configuration", r"^[-+@~].*sloppy", r"points at the wrong account",
                       r"all gates passed|a gate failed", r"^Finished: "])
            print(f"result: {res} (expected {want})")
            results.append((job, n, res, want))
            if res != want:
                print(log[-3000:])
                raise SystemExit(f"{job} #{n} gave {res}, expected {want}")
        step("summary")
        for job, n, res, want in results:
            print(f"{job} #{n}: {res}")
        print("\njenkins lab passed")
    finally:
        if not keep:
            cleanup()


if __name__ == "__main__":
    main()
