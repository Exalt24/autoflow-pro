Terraform for a Lambda function behind an API Gateway HTTP API, and one small EC2 instance. It ran once on a real AWS account and was destroyed the same session. What it makes, the numbers measured and what was not tested are in [docs/aws-lambda-ec2.md](../../docs/aws-lambda-ec2.md); the transcript is `docs/test-runs/2026-12-01-aws-lambda-ec2-apply.txt`.

```bash
terraform init
terraform validate
AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test terraform plan -var offline_plan=true -var ami_id=ami-0123456789abcdef0 -var allowed_cidr=203.0.113.7/32   # no AWS call, as CI runs it
python proof.py     # real account: plan, tfgraph, apply, curl, CloudWatch, EC2 call, destroy, read back
```

`allowed_cidr` (the one address that may reach the instance) has no default and refuses `0.0.0.0/0`. The API route has no authorizer, so destroy it when you are done. `proof.py` destroys in a `finally` block and reads the account afterwards.
