#!/usr/bin/env python3
"""Cost hygiene scan for one AWS account: things that bill every month and do nothing.

  finops_scan.py <account-id>            scan, print findings, exit 1 when there are any
  finops_scan.py <account-id> --seed     create the waste (for the drill), print what was made
  finops_scan.py <account-id> --clean    delete what --seed made

Checks: EBS volumes attached to nothing, Elastic IPs attached to nothing, log groups that never expire,
S3 buckets with versioning on and no rule to expire old versions. It prints sizes and counts, not prices:
a price list goes stale, the size does not. Signs in through the account's deployer role on a local moto server.
"""
import os
import sys

import boto3

ENDPOINT = os.environ.get("MOTO_URL", "http://localhost:5000")
REGION = "ap-southeast-2"
SEED_TAG = {"Key": "finops-drill", "Value": "seed"}


def client(service, account):
    sts = boto3.client("sts", endpoint_url=ENDPOINT, aws_access_key_id="test", aws_secret_access_key="test", region_name=REGION)
    c = sts.assume_role(RoleArn=f"arn:aws:iam::{account}:role/terraform-deployer", RoleSessionName="finops")["Credentials"]
    return boto3.client(service, endpoint_url=ENDPOINT, aws_access_key_id=c["AccessKeyId"],
                        aws_secret_access_key=c["SecretAccessKey"], aws_session_token=c["SessionToken"], region_name=REGION)


def scan(account):
    ec2, logs, s3 = client("ec2", account), client("logs", account), client("s3", account)
    findings = []
    for v in ec2.describe_volumes()["Volumes"]:
        if not v.get("Attachments") and v["State"] == "available":
            findings.append(("unattached volume", v["VolumeId"], f"{v['Size']} GiB, {v['VolumeType']}"))
    for a in ec2.describe_addresses()["Addresses"]:
        if not (a.get("AssociationId") or a.get("InstanceId") or a.get("NetworkInterfaceId")):
            findings.append(("unassociated Elastic IP", a.get("AllocationId", a.get("PublicIp")), "bills every hour it is idle"))
    for g in logs.describe_log_groups()["logGroups"]:
        if "retentionInDays" not in g:
            findings.append(("log group never expires", g["logGroupName"], f"{g.get('storedBytes', 0)} bytes stored"))
    for b in s3.list_buckets()["Buckets"]:
        name = b["Name"]
        if s3.get_bucket_versioning(Bucket=name).get("Status") != "Enabled":
            continue
        try:
            rules = s3.get_bucket_lifecycle_configuration(Bucket=name)["Rules"]
        except Exception:
            rules = []
        if not any("NoncurrentVersionExpiration" in r and r.get("Status") == "Enabled" for r in rules):
            findings.append(("versioned bucket keeps old versions forever", name, "no noncurrent version expiry rule"))
    return findings


def seed(account):
    ec2, logs = client("ec2", account), client("logs", account)
    vol = ec2.create_volume(AvailabilityZone=f"{REGION}a", Size=100, VolumeType="gp3",
                            TagSpecifications=[{"ResourceType": "volume", "Tags": [SEED_TAG]}])
    eip = ec2.allocate_address(Domain="vpc", TagSpecifications=[{"ResourceType": "elastic-ip", "Tags": [SEED_TAG]}])
    logs.create_log_group(logGroupName="/drill/forgotten-debug-logs")
    print("seeded:", vol["VolumeId"], eip["AllocationId"], "/drill/forgotten-debug-logs")


def clean(account):
    ec2, logs = client("ec2", account), client("logs", account)
    for v in ec2.describe_volumes(Filters=[{"Name": "tag:finops-drill", "Values": ["seed"]}])["Volumes"]:
        ec2.delete_volume(VolumeId=v["VolumeId"])
    for a in ec2.describe_addresses(Filters=[{"Name": "tag:finops-drill", "Values": ["seed"]}])["Addresses"]:
        ec2.release_address(AllocationId=a["AllocationId"])
    logs.delete_log_group(logGroupName="/drill/forgotten-debug-logs")
    print("cleaned")


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    account = argv[1]
    if "--seed" in argv:
        seed(account)
        return 0
    if "--clean" in argv:
        clean(account)
        return 0
    findings = scan(account)
    for kind, what, detail in findings:
        print(f"  {kind}: {what} ({detail})")
    print(f"{len(findings)} finding(s) in account {account}")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
