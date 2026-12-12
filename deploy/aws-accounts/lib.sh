#!/usr/bin/env bash
# LIFESPAN: permanent
# Shared by proof.sh and drills/*.sh. Source it, do not run it.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOTO_URL="${MOTO_URL:-http://localhost:5000}"
# The emulator accepts any sign-in for the admin calls terraform makes
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=ap-southeast-2 TF_IN_AUTOMATION=1
export MOTO_URL

# The AWS provider is large: every root in the proof shares one download.
mkdir -p "$ROOT/.proof-work/plugin-cache"
export TF_PLUGIN_CACHE_DIR="${TF_PLUGIN_CACHE_DIR:-$ROOT/.proof-work/plugin-cache}"

PY="${PYTHON:-python}"
PROBE="$PY $ROOT/drills/ops_probe.py"

step() { echo; echo "## $*"; }

# One codebase, one state object per account: init points the stack at that account's backend file.
stack_init() {
  (cd "$ROOT/stack" && terraform init -reconfigure -input=false -no-color \
    -backend-config="../envs/backend-$1.hcl" -backend-config=../envs/backend-emulator.hcl > /dev/null)
}

# tf <env> <plan|apply|destroy> [extra args]: the per-account variable file and the emulator settings.
tf() {
  local env="$1" cmd="$2"
  shift 2
  (cd "$ROOT/stack" && terraform "$cmd" -input=false -no-color \
    -var-file="../envs/$env.tfvars" -var "emulator_endpoint=$MOTO_URL" -var force_destroy=true "$@")
}

tf_plain() { (cd "$ROOT/stack" && terraform "$@"); }

state_key() { echo "accounts/$1/terraform.tfstate"; }
