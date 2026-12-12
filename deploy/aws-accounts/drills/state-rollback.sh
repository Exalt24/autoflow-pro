#!/usr/bin/env bash
# LIFESPAN: permanent
# Drill: a change is rolled back, then the state file itself is damaged and restored from an earlier S3
# object version. Needs the dev stack applied first (proof.sh does that) and a moto server running.
set -euo pipefail
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
KEY="$(state_key dev)"
cd "$ROOT"
stack_init dev

step "1. a config change goes out, then is rolled back by applying the previous value"
tf dev plan -detailed-exitcode > /dev/null && echo "start: no drift"
tf dev apply -auto-approve -var log_retention_days=45 | grep -E "^Apply complete" || true
echo "-- the plan against the old value shows exactly the revert:"
tf dev plan -detailed-exitcode | grep -E "must be replaced|will be updated in-place|^Plan:|retention_in_days|expiration|days " || true
tf dev apply -auto-approve | grep -E "^Apply complete"
tf dev plan -detailed-exitcode > /dev/null && echo "rolled back: no drift"

step "2. the state object has one version per apply"
$PROBE state-versions "$KEY"

step "3. damage the state: forget the audit bucket (a bad 'state rm' or a lost file looks the same)"
(cd "$ROOT/stack" && terraform state rm module.baseline.aws_s3_bucket.audit | tail -1)
echo "-- the plan now wants to create a bucket that already exists:"
set +e
tf dev plan -detailed-exitcode | grep -E "aws_s3_bucket.audit will be created|^Plan:"
code=${PIPESTATUS[0]}
set -e
echo "plan exit code ${code} (2 means it sees changes)"
[ "$code" = "2" ]
$PROBE state-versions "$KEY"

step "4. restore the version from before the damage (the second newest)"
$PROBE state-restore "$KEY" 1
$PROBE state-versions "$KEY"
tf dev plan -detailed-exitcode | grep -E "No changes" || { echo "state restore did not converge"; exit 1; }
echo "state rollback: plan is clean again"
