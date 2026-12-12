#!/usr/bin/env bash
# LIFESPAN: permanent
# Drill: run and rebuild an ECS Fargate service through the per-account stack, and give the shared account
# its IAM Identity Center permission sets. The emulator stores the service and task definition but does not
# start containers, so this proves the Terraform and the update paths, not that a container ran. Its
# CloudWatch cannot answer the provider's PutMetricAlarm call, so the alarm is planned and never applied here.
set -euo pipefail
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
cd "$ROOT"

ECS=(-var enable_ecs=true -var enable_alarm=false)
NEW_IMAGE=public.ecr.aws/docker/library/nginx:1.27.3-alpine

step "1. dev: turn the ECS service on (cluster, task definition, role, log group, security group)"
stack_init dev
echo "the CPU alarm is part of the same plan, shown here and not applied:"
tf dev plan -var enable_ecs=true | grep -E "aws_cloudwatch_metric_alarm.cpu.*will be created|^Plan:"
tf dev plan "${ECS[@]}" | grep -E "^Plan:"
tf dev apply -auto-approve "${ECS[@]}" | grep -E "^Apply complete"
$PROBE describe-service 111111111111 dev-web dev-web

step "2. a new image tag is a rolling deployment: a new task definition revision, the service updated in place"
tf dev plan "${ECS[@]}" -var ecs_image=$NEW_IMAGE \
  | grep -E "task_definition|must be replaced|will be updated in-place|^Plan:" || true
tf dev apply -auto-approve "${ECS[@]}" -var ecs_image=$NEW_IMAGE | grep -E "^Apply complete"
$PROBE describe-service 111111111111 dev-web dev-web

step "3. rebuild the service from nothing without touching the cluster, the role or the log group"
tf dev apply -auto-approve "${ECS[@]}" -var ecs_image=$NEW_IMAGE \
  -replace='module.service[0].aws_ecs_service.this' | grep -E "must be replaced|^Apply complete"
tf dev plan -detailed-exitcode "${ECS[@]}" -var ecs_image=$NEW_IMAGE | grep -E "No changes"

step "4. shared account: the IAM Identity Center permission sets and assignments, planned (the emulator cannot apply them)"
stack_init shared
tf shared plan | grep -E "aws_ssoadmin_(permission_set|managed_policy_attachment|account_assignment).*will be created|^Plan:" \
  | sed -E 's/\["[^"]*"\]/[...]/g' | sort | uniq -c
