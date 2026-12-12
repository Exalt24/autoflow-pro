#!/usr/bin/env bash
# LIFESPAN: permanent
# One codebase, three AWS accounts, one state object each. Runs against a local moto server, never AWS:
#   python -m moto.server -H 127.0.0.1 -p 5000
# Moto keeps a separate account for each assumed role, so "deploy to dev, then prod, then shared" really
# lands in three accounts and the script checks that each bucket exists only where it belongs.
# Usage: deploy/aws-accounts/proof.sh   (MOTO_URL overrides the default)
set -euo pipefail
source "$(cd "$(dirname "$0")" && pwd)/lib.sh"
cd "$ROOT"

echo "# $(date -u +%Y-%m-%dT%H:%M:%SZ)  repo commit $(git rev-parse --short HEAD 2>/dev/null)$(git diff --quiet HEAD -- . 2>/dev/null || echo ' plus uncommitted changes')"
echo "# emulator: moto $($PY -c 'import moto;print(moto.__version__)') at ${MOTO_URL}, region ap-southeast-2, path-style S3, static test sign-in"
echo "# $(terraform version | head -1), aws provider $(sed -n 's/^  version     = "\(.*\)"/\1/p' stack/.terraform.lock.hcl | head -1)"
echo "# account ids are made up (111111111111 dev, 222222222222 prod, 333333333333 shared); no AWS account is touched"

curl -fsS "${MOTO_URL}/moto-api/" > /dev/null || { echo "moto is not running at ${MOTO_URL}"; exit 1; }

step "terraform fmt -check on every root and module"
terraform fmt -check -recursive -diff . && echo "formatted"

step "validate each root"
for d in bootstrap stack; do
  rm -f "$d/.terraform/terraform.tfstate" # the cached backend settings of an earlier run
  (cd "$d" && terraform init -backend=false -input=false -no-color > /dev/null && terraform validate -no-color)
done

step "emulator reset, then bootstrap the state bucket (versioned, encrypted, local state)"
$PROBE reset
rm -f bootstrap/terraform.tfstate bootstrap/terraform.tfstate.backup
(cd bootstrap && terraform init -input=false -no-color > /dev/null \
  && terraform apply -auto-approve -input=false -no-color -var "emulator_endpoint=$MOTO_URL" -var force_destroy=true \
  | grep -E "^Apply complete")

for env in dev prod shared; do
  step "account ${env}: init against its own state object, plan, apply, plan again"
  stack_init "$env"
  # Moto has no sso-admin tagging calls, which the provider makes after every permission set, so the emulated
  # shared account is applied without Identity Center and the permission sets get a plan of their own below.
  ic=(); [ "$env" = "shared" ] && ic=(-var enable_identity_center=false)
  tf "$env" plan -out="$env.tfplan" "${ic[@]}" | grep -E "^Plan:"
  tf_plain apply -input=false -no-color "$env.tfplan" | grep -E "^Apply complete|^audit_"
  rm -f "stack/$env.tfplan"
  tf "$env" plan -detailed-exitcode "${ic[@]}" | grep -E "No changes" || { echo "drift right after apply in ${env}"; exit 1; }
done

step "each account holds only its own audit bucket"
for pair in "111111111111:dev" "222222222222:prod" "333333333333:shared"; do
  acct="${pair%%:*}"; env="${pair##*:}"
  seen="$($PROBE buckets "$acct" | tr '\n' ' ')"
  echo "${acct} (${env}) sees: ${seen}"
  case "$seen" in *"${env}-audit-${acct}"*) ;; *) echo "missing the ${env} bucket"; exit 1 ;; esac
  for other in dev prod shared; do
    [ "$other" = "$env" ] && continue
    case "$seen" in *"${other}-audit-"*) echo "account ${acct} can see the ${other} bucket"; exit 1 ;; esac
  done
done

step "the state bucket holds one object per account"
$PY - <<'PYEOF'
import boto3, os
s3 = boto3.client("s3", endpoint_url=os.environ["MOTO_URL"], aws_access_key_id="test",
                  aws_secret_access_key="test", region_name="ap-southeast-2")
keys = sorted(o["Key"] for o in s3.list_objects_v2(Bucket="tfstate-shared").get("Contents", []))
print("\n".join(keys))
want = ["accounts/dev/terraform.tfstate", "accounts/prod/terraform.tfstate", "accounts/shared/terraform.tfstate"]
assert [k for k in keys if k.endswith(".tfstate")] == want, keys
print("state versioning:", s3.get_bucket_versioning(Bucket="tfstate-shared").get("Status"))
PYEOF

step "drill: roll back a change, then restore a damaged state file from an earlier object version"
bash drills/state-rollback.sh

step "drill: bring an existing hand-made bucket under Terraform with import blocks"
bash drills/import-legacy.sh

step "drill: ECS Fargate service update and rebuild, Identity Center permission sets"
bash drills/services.sh

step "drill: cost hygiene scan finds an unattached volume, an idle Elastic IP and a log group with no expiry"
bash drills/finops.sh

for env in shared prod dev; do
  step "destroy ${env}"
  stack_init "$env"
  extra=()
  [ "$env" = "dev" ] && extra=(-var enable_ecs=true -var enable_alarm=false -var ecs_image=public.ecr.aws/docker/library/nginx:1.27.3-alpine)
  [ "$env" = "shared" ] && extra=(-var enable_identity_center=false)
  tf "$env" destroy -auto-approve "${extra[@]}" | grep -E "^Destroy complete"
done

step "nothing is left in any account"
for acct in 111111111111 222222222222 333333333333; do
  echo "${acct}: [$($PROBE buckets "$acct" | tr '\n' ' ')]"
  [ -z "$($PROBE buckets "$acct")" ] || { echo "buckets left in ${acct}"; exit 1; }
done

# The state bucket is last. On AWS it is removed with the bootstrap root (force_destroy empties it), but moto
# answers 500 when asked to delete a delete marker, so the provider retries for ever; the emulator is reset instead.
step "the state bucket: reset the emulator (moto cannot delete the bucket's delete markers)"
rm -f bootstrap/terraform.tfstate bootstrap/terraform.tfstate.backup
$PROBE reset
echo; echo "multi-account proof passed"
