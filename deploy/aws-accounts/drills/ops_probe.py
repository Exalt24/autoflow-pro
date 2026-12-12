#!/usr/bin/env python3
"""Small boto3 helper for the multi-account proof and its drills. Talks only to a local moto server.

  ops_probe.py reset
  ops_probe.py buckets <account-id>                      buckets one account can see (signed in through its deployer role)
  ops_probe.py make-unmanaged <account-id> <bucket>      a bucket nobody manages with Terraform yet, with a tag and versioning
  ops_probe.py delete-bucket <account-id> <bucket>       empty and delete a bucket (the drill's own throwaway)
  ops_probe.py state-versions <key>                     versions of a state object, newest first
  ops_probe.py state-restore <key> <n>                   make the nth newest version (0 = newest) the current one again
  ops_probe.py has-role <account-id> <role-name>         exit 0 when the account holds the IAM role
  ops_probe.py describe-service <account-id> <cluster> <service>
"""
import json
import os
import sys
import urllib.request

import boto3

ENDPOINT = os.environ.get("MOTO_URL", "http://localhost:5000")
REGION = "ap-southeast-2"
STATE_BUCKET = os.environ.get("STATE_BUCKET", "tfstate-shared")


def base(service):
    return boto3.client(service, endpoint_url=ENDPOINT, aws_access_key_id="test",
                        aws_secret_access_key="test", region_name=REGION)


def as_account(service, account):
    c = base("sts").assume_role(
        RoleArn=f"arn:aws:iam::{account}:role/terraform-deployer", RoleSessionName="probe")["Credentials"]
    return boto3.client(service, endpoint_url=ENDPOINT, aws_access_key_id=c["AccessKeyId"],
                        aws_secret_access_key=c["SecretAccessKey"], aws_session_token=c["SessionToken"],
                        region_name=REGION)


def main(argv):
    cmd = argv[1] if len(argv) > 1 else ""
    if cmd == "reset":
        urllib.request.urlopen(urllib.request.Request(ENDPOINT + "/moto-api/reset", method="POST"))
    elif cmd == "buckets":
        for b in as_account("s3", argv[2]).list_buckets()["Buckets"]:
            print(b["Name"])
    elif cmd == "make-unmanaged":
        s3 = as_account("s3", argv[2])
        s3.create_bucket(Bucket=argv[3], CreateBucketConfiguration={"LocationConstraint": REGION})
        s3.put_bucket_versioning(Bucket=argv[3], VersioningConfiguration={"Status": "Enabled"})
        s3.put_bucket_tagging(Bucket=argv[3], Tagging={"TagSet": [{"Key": "owner", "Value": "reporting"}]})
    elif cmd == "delete-bucket":
        s3 = as_account("s3", argv[2])
        for v in s3.list_object_versions(Bucket=argv[3]).get("Versions", []):
            s3.delete_object(Bucket=argv[3], Key=v["Key"], VersionId=v["VersionId"])
        s3.delete_bucket(Bucket=argv[3])
    elif cmd == "state-versions":
        s3 = base("s3")
        vs = s3.list_object_versions(Bucket=STATE_BUCKET, Prefix=argv[2]).get("Versions", [])
        vs = [v for v in vs if v["Key"] == argv[2]]
        vs.sort(key=lambda v: v["LastModified"], reverse=True)
        for i, v in enumerate(vs):
            body = json.loads(s3.get_object(Bucket=STATE_BUCKET, Key=argv[2], VersionId=v["VersionId"])["Body"].read())
            print(f"{i} serial={body.get('serial')} resources={len(body.get('resources', []))} latest={v['IsLatest']}")
    elif cmd == "state-restore":
        s3 = base("s3")
        vs = [v for v in s3.list_object_versions(Bucket=STATE_BUCKET, Prefix=argv[2]).get("Versions", [])
              if v["Key"] == argv[2]]
        vs.sort(key=lambda v: v["LastModified"], reverse=True)
        pick = vs[int(argv[3])]
        s3.copy_object(Bucket=STATE_BUCKET, Key=argv[2],
                       CopySource={"Bucket": STATE_BUCKET, "Key": argv[2], "VersionId": pick["VersionId"]})
        print(f"restored version {argv[3]} of {argv[2]}")
    elif cmd == "has-role":
        try:
            as_account("iam", argv[2]).get_role(RoleName=argv[3])
        except Exception:
            return 1
    elif cmd == "permission-sets":
        sso = as_account("sso-admin", argv[2])
        arn = os.environ.get("SSO_INSTANCE_ARN", "arn:aws:sso:::instance/ssoins-7223f1a0c1d2e3f4")
        for ps in sso.list_permission_sets(InstanceArn=arn)["PermissionSets"]:
            d = sso.describe_permission_set(InstanceArn=arn, PermissionSetArn=ps)["PermissionSet"]
            print(f"{d['Name']} session={d['SessionDuration']}")
    elif cmd == "describe-service":
        ecs = as_account("ecs", argv[2])
        d = ecs.describe_services(cluster=argv[3], services=[argv[4]])["services"][0]
        print(json.dumps({"status": d["status"], "taskDefinition": d["taskDefinition"].split("/")[-1],
                          "desired": d["desiredCount"], "circuitBreaker": d.get("deploymentConfiguration", {})
                          .get("deploymentCircuitBreaker")}))
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
