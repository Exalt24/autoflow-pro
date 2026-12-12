#!/usr/bin/env bash
# LIFESPAN: permanent
# Drill: run and rebuild an ECS Fargate service through the per-account stack, and give the shared account
# its IAM Identity Center permission sets. The emulator stores the service and task definition but does not
# start containers, so this proves the Terraform and the update paths, not that a container ran.
set -euo pipefail
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
cd "$ROOT"

step "1. dev: turn the ECS service on (cluster, task definition, role, log group, security group, alarm)"
stack_init dev
tf dev plan -var enable_ecs=true | grep -E "^Plan:"
tf dev apply -auto-approve -var enable_ecs=true | grep -E "^Apply complete"
$PROBE describe-service 111111111111 dev-web dev-web

step "2. a new image tag is a rolling deployment: a new task definition revision, the service updated in place"
tf dev plan -var enable_ecs=true -var ecs_image=public.ecr.aws/docker/library/nginx:1.27.3-alpine \
  | grep -E "task_definition|must be replaced|will be updated in-place|^Plan:" || true
tf dev apply -auto-approve -var enable_ecs=true -var ecs_image=public.ecr.aws/docker/library/nginx:1.27.3-alpine | grep -E "^Apply complete"
$PROBE describe-service 111111111111 dev-web dev-web

step "3. rebuild the service from nothing without touching the cluster, the role or the log group"
tf dev apply -auto-approve -var enable_ecs=true -var ecs_image=public.ecr.aws/docker/library/nginx:1.27.3-alpine \
  -replace='module.service[0].aws_ecs_service.this' | grep -E "must be replaced|^Apply complete"
tf dev plan -detailed-exitcode -var enable_ecs=true -var ecs_image=public.ecr.aws/docker/library/nginx:1.27.3-alpine | grep -E "No changes"

step "4. shared account: IAM Identity Center permission sets and group assignments"
stack_init shared
tf shared plan | grep -E "^Plan:"
tf shared apply -auto-approve | grep -E "^Apply complete"
(cd "$ROOT/stack" && terraform output -no-color permission_set_arns | sed -E 's/ssoins-[0-9a-f]+/ssoins-<instance>/')
tf shared plan -detailed-exitcode | grep -E "No changes"
