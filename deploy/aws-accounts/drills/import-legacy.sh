#!/usr/bin/env bash
# LIFESPAN: permanent
# Drill: bring an existing, hand-made bucket under Terraform with import blocks. The plan must say
# "1 to import" and zero changes to the real bucket, then the second change hardens it in a reviewed step.
set -euo pipefail
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
DIR="$ROOT/drills/import-legacy"
WORK="$ROOT/.proof-work/import-legacy"
BUCKET="legacy-reports-111111111111"

mkdir -p "$WORK"
cp "$DIR/main.tf" "$WORK/main.tf"
cd "$WORK"
VARS=(-var "emulator_endpoint=$MOTO_URL")

step "1. a bucket made by hand, outside Terraform"
$PROBE make-unmanaged 111111111111 "$BUCKET"
$PROBE buckets 111111111111 | grep -x "$BUCKET"

step "2. init (local state is fine for the drill) and plan: the import blocks adopt it"
terraform init -input=false -no-color > /dev/null
terraform plan -input=false -no-color "${VARS[@]}" -out=import.tfplan | grep -E "will be imported|^Plan:"
terraform apply -input=false -no-color import.tfplan | grep -E "Import complete|^Apply complete"

step "3. second plan: Terraform now owns it and finds nothing to change (tags and versioning matched)"
terraform plan -input=false -no-color -detailed-exitcode "${VARS[@]}" | grep -E "No changes" || { echo "import left a diff"; exit 1; }

step "4. the hardening step is a normal reviewed change on top, one resource"
terraform plan -input=false -no-color "${VARS[@]}" -var harden=true | grep -E "^Plan:"
terraform apply -auto-approve -input=false -no-color "${VARS[@]}" -var harden=true | grep -E "^Apply complete"
terraform plan -input=false -no-color -detailed-exitcode "${VARS[@]}" -var harden=true | grep -E "No changes"

step "5. leave the real bucket alone on cleanup: forget it in state, do not destroy it"
terraform state rm aws_s3_bucket_public_access_block.legacy[0] aws_s3_bucket_versioning.legacy aws_s3_bucket.legacy | tail -1
cd "$ROOT"
rm -rf "$WORK"

step "6. the drill's own throwaway bucket is removed from the emulator so later checks see only what Terraform made"
$PROBE delete-bucket 111111111111 "$BUCKET"
