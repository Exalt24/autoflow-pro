#!/usr/bin/env python3
"""LIFESPAN: permanent
Applies deploy/aws-compute to a real AWS account, calls what it made, reads it back, then destroys it and reads the
account again. The destroy sits in a finally block, so it runs when a step fails too.

Needs terraform, curl, go and boto3, and AWS credentials in the usual places (a profile, AWS_SHARED_CREDENTIALS_FILE or
the AWS_* variables). It prints a plain transcript to stdout; tee it into docs/test-runs/.

    python deploy/aws-compute/proof.py | tee docs/test-runs/<date>-aws-lambda-ec2-apply.txt

Only the allowed address (this machine's public address, asked from checkip.amazonaws.com) can reach the instance.
No key or secret is read or printed here: the SDK and terraform read their own credentials.
"""
from __future__ import annotations

import datetime as dt
import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import boto3
from botocore.exceptions import ClientError

HERE = Path(__file__).resolve().parent
TFGRAPH = HERE.parent / "aws" / "tfgraph"
REGION = "ap-southeast-2"
NAME = "autoflow-proof"
PORT = 8080


def say(text: str = "") -> None:
    print(text, flush=True)


def run(cmd: list[str], cwd: Path = HERE, check: bool = True, show: bool = True) -> subprocess.CompletedProcess:
    say(f"\n$ {' '.join(cmd)}")
    done = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    out = (done.stdout or "") + (done.stderr or "")
    if show:
        say(out.rstrip())
    if check and done.returncode != 0:
        raise RuntimeError(f"{cmd[0]} exited {done.returncode}")
    return done


def curl(url: str, label: str, extra: list[str] | None = None) -> str:
    cmd = ["curl", "-sS", "-i", "--max-time", "15", "-w", "\n[curl] http_code=%{http_code} time_total=%{time_total}s\n", *(extra or []), url]
    done = run(cmd, show=False, check=False)
    say(f"\n--- {label}\n$ curl -i {url}")
    say((done.stdout or done.stderr).rstrip())
    return done.stdout


def check_clean(session: boto3.Session) -> list[str]:
    """Everything this stack makes, looked up by name. Returns what is still there."""
    left: list[str] = []
    lam, apigw, ec2, ddb, logs, iam = (session.client(s) for s in ("lambda", "apigatewayv2", "ec2", "dynamodb", "logs", "iam"))
    say("\nAccount read back (ap-southeast-2, everything this stack names):")

    fns = [f["FunctionName"] for f in lam.list_functions()["Functions"] if f["FunctionName"].startswith(NAME)]
    say(f"  lambda functions named {NAME}*: {fns or 'none'}")
    left += [f"lambda {f}" for f in fns]

    apis = [a["Name"] for a in apigw.get_apis()["Items"] if a["Name"].startswith(NAME)]
    say(f"  HTTP APIs named {NAME}*: {apis or 'none'}")
    left += [f"api {a}" for a in apis]

    insts = [(i["InstanceId"], i["State"]["Name"]) for r in ec2.describe_instances(Filters=[{"Name": "tag:Project", "Values": ["autoflow-pro"]}, {"Name": "tag:Stack", "Values": ["aws-compute"]}])["Reservations"] for i in r["Instances"]]
    live = [i for i in insts if i[1] not in ("terminated", "shutting-down")]
    say(f"  EC2 instances tagged Stack=aws-compute: {insts or 'none'}  (terminated ones stay listed by AWS for about an hour)")
    left += [f"instance {i}" for i in live]

    sgs = [g["GroupId"] for g in ec2.describe_security_groups(Filters=[{"Name": "group-name", "Values": [f"{NAME}-*"]}])["SecurityGroups"]]
    say(f"  security groups named {NAME}-*: {sgs or 'none'}")
    left += [f"sg {g}" for g in sgs]

    vpcs = [v["VpcId"] for v in ec2.describe_vpcs(Filters=[{"Name": "tag:Name", "Values": [f"{NAME}-vpc"]}])["Vpcs"]]
    say(f"  VPCs named {NAME}-vpc: {vpcs or 'none'}")
    left += [f"vpc {v}" for v in vpcs]

    tables = [t for t in ddb.list_tables()["TableNames"] if t.startswith(NAME)]
    say(f"  DynamoDB tables named {NAME}*: {tables or 'none'}")
    left += [f"table {t}" for t in tables]

    groups = [g["logGroupName"] for g in logs.describe_log_groups(logGroupNamePrefix=f"/aws/lambda/{NAME}")["logGroups"]]
    say(f"  log groups /aws/lambda/{NAME}*: {groups or 'none'}")
    left += [f"log group {g}" for g in groups]

    roles = [r["RoleName"] for r in iam.list_roles()["Roles"] if r["RoleName"].startswith(NAME)]
    say(f"  IAM roles named {NAME}*: {roles or 'none'}")
    left += [f"role {r}" for r in roles]
    return left


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")  # terraform prints box drawing characters, a Windows console code page cannot
    session = boto3.Session(region_name=REGION)
    ident = session.client("sts").get_caller_identity()
    say(f"# {dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}  region {REGION}  account {ident['Account']}  caller {ident['Arn'].split('/')[-1]}")
    say(f"# repo commit {run(['git', 'rev-parse', '--short', 'HEAD'], show=False).stdout.strip()}")
    run(["terraform", "version"])
    my_ip = urllib.request.urlopen("https://checkip.amazonaws.com", timeout=10).read().decode().strip()
    cidr = f"{my_ip}/32"
    say(f"allowed_cidr for the instance: {cidr} (this machine's public address)")
    before = check_clean(session)
    say("\nBefore: " + ("clean" if not before else f"NOT CLEAN, stopping: {before}"))
    if before:
        return 1

    applied = False
    problem: Exception | None = None
    tf_vars = ["-var", f"allowed_cidr={cidr}"]
    try:
        run(["terraform", "init", "-input=false", "-no-color"])
        run(["terraform", "fmt", "-check", "-recursive", "-no-color"])
        run(["terraform", "validate", "-no-color"])
        run(["terraform", "plan", "-input=false", "-no-color", "-out=real.tfplan", *tf_vars])
        (HERE / "plan.json").write_text(run(["terraform", "show", "-json", "real.tfplan"], show=False).stdout, encoding="utf-8")
        say("\ntfgraph over the real plan (a value known only after apply is reported UNKNOWN, never clean):")
        run(["go", "run", "./cmd/tfgraph", "check", str(HERE / "plan.json")], cwd=TFGRAPH, check=False)

        applied = True  # from here a failed apply may have made something, so the destroy runs either way
        started = time.time()
        run(["terraform", "apply", "-input=false", "-no-color", "-auto-approve", "real.tfplan"])
        say(f"\napply took {time.time() - started:.0f} seconds")
        out = json.loads(run(["terraform", "output", "-json"], show=False).stdout)
        out = {k: v["value"] for k, v in out.items()}
        say("outputs: " + json.dumps(out, indent=2))

        (HERE / "state.json").write_text(run(["terraform", "show", "-json"], show=False).stdout, encoding="utf-8")
        say("\ntfgraph over the applied state:")
        run(["go", "run", "./cmd/tfgraph", "check", str(HERE / "state.json")], cwd=TFGRAPH, check=False)

        # 1. Lambda behind API Gateway
        api = out["api_url"]
        say("\n==== 1. Lambda function behind the API Gateway HTTP API ====")
        curl(f"{api}/orders/ord-1001?customer_id=cust-100", "modern route, read from DynamoDB (first call, includes a cold start)")
        curl(f"{api}/orders/ord-1001?customer_id=cust-100", "same call again (warm)")
        curl(f"{api}/customers/cust-100/orders", "legacy route, answered from the dict in the function")
        curl(f"{api}/orders/does-not-exist?customer_id=cust-100", "unknown order")
        curl(f"{api}/orders/ord-1001", "missing customer_id")
        curl(f"{api}/health", "health route (no table read)")

        fn = session.client("lambda").get_function(FunctionName=out["function_name"])["Configuration"]
        say(f"\nget_function: runtime {fn['Runtime']}, handler {fn['Handler']}, memory {fn['MemorySize']} MB, timeout {fn['Timeout']} s, code size {fn['CodeSize']} bytes, state {fn['State']}")
        routes = session.client("apigatewayv2").get_routes(ApiId=out["api_url"].split("//")[1].split(".")[0])["Items"]
        say("api routes: " + ", ".join(r["RouteKey"] for r in routes))

        # 2. CloudWatch
        say("\n==== 2. CloudWatch Logs and metrics for the function ====")
        logs = session.client("logs")
        lines: list[dict] = []
        for _ in range(12):
            lines = logs.filter_log_events(logGroupName=out["log_group"])["events"]
            if any(e["message"].startswith("REPORT") for e in lines) and sum('"request"' in e["message"] for e in lines) >= 6:
                break
            time.sleep(5)
        for e in lines:
            say(f"  {dt.datetime.fromtimestamp(e['timestamp'] / 1000, dt.timezone.utc).strftime('%H:%M:%S.%f')[:-3]}  {e['message'].rstrip()}")
        cw = session.client("cloudwatch")
        say("\nInvocations and Errors for the function (CloudWatch metrics lag; read for up to 4 minutes):")
        for _ in range(24):
            now = dt.datetime.now(dt.timezone.utc)
            sums = {}
            for metric in ("Invocations", "Errors"):
                pts = cw.get_metric_statistics(Namespace="AWS/Lambda", MetricName=metric, Dimensions=[{"Name": "FunctionName", "Value": out["function_name"]}], StartTime=now - dt.timedelta(minutes=30), EndTime=now, Period=60, Statistics=["Sum"])["Datapoints"]
                sums[metric] = sum(p["Sum"] for p in pts)
            if sums["Invocations"] >= 6:
                break
            time.sleep(10)
        say(f"  Invocations sum {sums['Invocations']:.0f}, Errors sum {sums['Errors']:.0f}")

        # 3. EC2
        say("\n==== 3. EC2 instance in a locked down security group ====")
        ec2 = session.client("ec2")
        ec2.get_waiter("instance_running").wait(InstanceIds=[out["instance_id"]])
        inst = ec2.describe_instances(InstanceIds=[out["instance_id"]])["Reservations"][0]["Instances"][0]
        say(f"instance {inst['InstanceId']}: {inst['InstanceType']}, state {inst['State']['Name']}, AZ {inst['Placement']['AvailabilityZone']}, IMDSv2 required: {inst['MetadataOptions']['HttpTokens'] == 'required'}")
        sg = ec2.describe_security_groups(GroupIds=[g["GroupId"] for g in inst["SecurityGroups"]])["SecurityGroups"][0]
        say(f"security group {sg['GroupName']}: ingress {[(p['IpProtocol'], p['FromPort'], p['ToPort'], [r['CidrIp'] for r in p['IpRanges']]) for p in sg['IpPermissions']]}, egress rules {len(sg['IpPermissionsEgress'])}")
        url = out["instance_url"]
        body = ""
        began = time.time()
        for attempt in range(60):  # 5 s steps, up to 5 minutes for boot and the unit start
            body = run(["curl", "-sS", "--max-time", "4", f"{url}/health"], show=False, check=False).stdout
            if '"status"' in body:
                break
            time.sleep(5)
        say(f"first answer from the instance after {time.time() - began:.0f} s of polling (attempt {attempt + 1})")
        curl(f"{url}/health", "instance health route")
        curl(f"{url}/", "instance page")
        say("\nPort 22 from here (no SSH rule exists, expect a timeout):")
        done = run(["curl", "-sS", "--max-time", "6", "telnet://" + url.split("//")[1].split(":")[0] + ":22"], show=False, check=False)
        say(f"  curl exit code {done.returncode} ({(done.stderr or '').strip()[:80]})")
    except Exception as exc:  # noqa: BLE001
        problem = exc
        say(f"\nSTEP FAILED: {type(exc).__name__}: {exc}")
    finally:
        if applied:
            say("\n==== Destroy ====")
            for attempt in (1, 2):
                done = run(["terraform", "destroy", "-input=false", "-no-color", "-auto-approve", *tf_vars], check=False)
                if done.returncode == 0:
                    break
                say(f"destroy attempt {attempt} exited {done.returncode}")
        left = check_clean(session)
        say("\nAfter destroy: " + ("nothing left of this stack" if not left else f"STILL THERE: {left}"))
        for stale in ("real.tfplan", "plan.json", "state.json"):
            (HERE / stale).unlink(missing_ok=True)
        if left:
            problem = problem or RuntimeError("resources left behind")
    return 1 if problem else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ClientError as err:
        say(f"AWS call refused: {err}")
        sys.exit(2)
