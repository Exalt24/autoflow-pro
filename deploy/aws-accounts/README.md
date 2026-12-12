# Terraform for several AWS accounts, one state object each

One Terraform codebase that deploys the same baseline to a dev, a prod and a shared account. Each account has its own variable file and its own state object in a versioned S3 bucket, and the run decides which account it changes by the role it assumes. It was run against a local AWS emulator (moto), never against a real account. The account numbers in `envs/` are made up.

```
bootstrap/    the state bucket itself (versioned, encrypted, public access blocked), applied once with local state
stack/        the root every account runs: baseline, an optional ECS Fargate service, optional IAM Identity Center
modules/
  baseline/        customer managed KMS key with rotation, audit bucket, MFA-gated read-only audit role, password policy, log group
  ecs-service/     cluster, task definition, execution role limited to its own log group, security group, deployment circuit breaker, CPU alarm (switch `enable_alarm`)
  identity-center/ permission sets and group-to-account assignments
envs/         <env>.tfvars (account ids, role to assume) and backend-<env>.hcl (the state key)
drills/       state rollback, import of an existing bucket, ECS update and rebuild, cost hygiene scan
proof.sh      the whole run; scan.sh the security scan; .gitlab-ci.yml the pipeline for this folder
```

## How an account is chosen

`terraform init -backend-config=../envs/backend-dev.hcl` points the stack at `accounts/dev/terraform.tfstate`, and `-var-file=../envs/dev.tfvars` sets `deployer_role_arn`, the role the AWS provider assumes in that account. The same files with `prod` change the other account. The shared account is the only one that sets `enable_identity_center`, so permission sets exist once.

## Run it

```
python -m moto.server -H 127.0.0.1 -p 5000     # with MOTO_IAM_LOAD_MANAGED_POLICIES=true in the environment
bash deploy/aws-accounts/proof.sh
bash deploy/aws-accounts/scan.sh               # needs Docker
```

`proof.sh` formats and validates every root, bootstraps the state bucket, applies dev, prod and shared in turn and checks no drift after each apply, checks that each audit bucket exists only in its own account, checks that the state bucket holds one object per account, runs the four drills, destroys the three stacks and reads each account back empty, then resets the emulator (moto cannot delete the state bucket's delete markers, so the bootstrap root is not destroyed here). The captured output is in [docs/test-runs](../../docs/test-runs).

## The drills

- **State rollback** (`drills/state-rollback.sh`): a change goes out and is rolled back by applying the old value; then the state is damaged with `terraform state rm` and the plan wants to create a bucket that already exists; restoring the previous object version in the state bucket makes the plan clean again.
- **Import** (`drills/import-legacy.sh`): a bucket made by hand is adopted with `import` blocks, the plan says one import and no change to the bucket, and hardening it is a second, separate, reviewed change.
- **ECS and Identity Center** (`drills/services.sh`): turning the service on, a new image tag as a rolling update, rebuilding the service alone with `-replace`, and a plan of the IAM Identity Center permission sets and assignments for the shared account (moto cannot apply them, so the shared account is applied without them).
- **Cost hygiene** (`drills/finops.sh`, `drills/finops_scan.py`): the applied account scans clean; an unattached 100 GiB volume, an idle Elastic IP and a log group with no expiry are created; the scan lists exactly those three and exits 1; after they are removed it is clean again. It also flags a versioned bucket with no rule to expire old versions.

## Security scan

`scan.sh` runs Trivy from its Docker image over the Terraform. The raw scan's findings are fixed in code (a customer managed key with rotation for the bucket and the log groups, container insights) or accepted one by one in `.trivyignore.yaml` with a reason and an end date, so an accepted risk expires and the gate fails again. The script then breaks a copy (key rotation switched off, a public bucket policy allowed) and checks that the gate exits 1, and compares fixable HIGH and CRITICAL image vulnerabilities between two nginx tags.

## Not tested

- No real AWS account. Moto does not enforce the MFA condition in the audit role's trust policy, does not start ECS tasks (the service and task definition exist, no container runs), and accepts any KMS key policy.
- Cross-account state access is not modelled: in the emulator one sign-in reads the state bucket and the provider assumes the deployer role per account. On AWS the state bucket policy has to allow the identity that runs Terraform.
- IAM Identity Center is planned, never applied: moto lacks the tagging calls the provider makes for permission sets. The instance and group ids are made up; the real ones come from the console or the identity store.
- `.gitlab-ci.yml` is the pipeline for this folder (format, validate, Trivy, a plan per account against an emulator service). `gitlab-ci-local --list` parses it; the pipeline itself has not been run, and the same commands are what `proof.sh` and `scan.sh` ran. See the note in the file for how it is started from a repository root.
- The CPU alarm is in the ECS service module and the drill plans it, but never applies it: moto's CloudWatch cannot answer the AWS provider's `PutMetricAlarm` call, so the drills run with `enable_alarm=false`.
- A real VPC with endpoints or a NAT gateway is not created; the ECS service uses the default VPC.
