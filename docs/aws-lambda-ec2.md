# Lambda, API Gateway and EC2 on a real AWS account

`deploy/aws-compute/` is Terraform for two things that, until 2026-12-01, this repo had only run against an emulator or not at all: the order pipeline's strangler router as a **Lambda function behind an API Gateway HTTP API**, and **one small EC2 instance** that serves a page and a health route. `deploy/aws-compute/proof.py` applies it to a real AWS account, calls what it made, reads it back, destroys it and reads the account again. The full transcript of the one run is [docs/test-runs/2026-12-01-aws-lambda-ec2-apply.txt](test-runs/2026-12-01-aws-lambda-ec2-apply.txt) (the account id and the address of the machine that ran it are replaced with placeholders; nothing else was changed).

**It ran once, on my own AWS account (ap-southeast-2), and was destroyed in the same session.** Nothing from it is still running.

## What was built

| File | What it makes |
| --- | --- |
| `lambda.tf` | A DynamoDB table with the keys and the `by_status` index of the read model in `serverless/orders/readmodel.py`, on demand billing, with three seed rows. A Lambda function (Python 3.12, 128 MB, 10 s) whose package is the `serverless/orders/` folder, with the handler `orders.lambda_api.handler`. A CloudWatch log group with one day of retention. An IAM role that may write its own log group and run `GetItem` and `Query` on that one table and its index, nothing else. An API Gateway HTTP API (payload format 2.0) with a `$default` route, an `AWS_PROXY` integration, an auto deploy stage with a throttle of 10 requests a second (burst 20), and the permission that lets the API invoke the function. |
| `ec2.tf` | A VPC of its own with one public subnet and an internet gateway. A security group with one ingress rule (TCP 8080 from one /32, the address of the machine running the proof) and no egress rule at all. One `t3.micro` instance, Amazon Linux 2023 (looked up through the public SSM parameter), IMDSv2 required, an encrypted 8 GB gp3 root volume. No SSH rule and no key pair. |
| `ec2/` | `health_server.py` (Python standard library only) and the user data template that starts it as a systemd service. `/health` reads the instance id, type and zone from the instance metadata service, so the answer shows the request reached that instance. |
| `variables.tf`, `versions.tf`, `outputs.tf` | `allowed_cidr` has no default and refuses `0.0.0.0/0`. `route_modes` sets each route of the function to `legacy` or `modern`. `offline_plan` skips the credential checks so CI can plan with dummy credentials. |

The function code is `serverless/orders/lambda_api.py`: it builds the strangler router from `strangler.py` and `routes.py`. `GET /orders/{order_id}` is set to `modern` and reads the DynamoDB table; `GET /customers/{customer_id}/orders` is set to `legacy` and answers from a dict in the file, and the `x-served-by` header says which side answered. `/health` answers without touching the table. Each call writes one JSON log line (route, side, status, milliseconds). Six new pytest cases run it against moto (`serverless/tests/test_lambda_api.py`); the suite is 471 passed and the 50 deliberate breaks are all still caught.

## What ran, in order

1. `terraform fmt -check`, `terraform validate` and `terraform plan` (21 to add) against the real account, then `tfgraph check` over the plan JSON. The three IAM rules on the Lambda role's policy printed UNKNOWN, because the policy names ARNs that exist only after apply; tfgraph says so and does not count that as clean.
2. `terraform apply`: 21 resources created in 43 seconds.
3. `tfgraph check` over the applied state: 25 resources, 9 rules, no findings, including the three rules that were UNKNOWN on the plan.
4. Six calls with `curl` to the API Gateway URL (headers and bodies are in the transcript).
5. CloudWatch Logs and CloudWatch metrics read back for the function.
6. The instance: describe calls, then `curl` to its page and health route, then a port 22 attempt from the same machine.
7. `terraform destroy`: 21 resources destroyed, and a read back of the account.

## What was measured

| Check | Result |
| --- | --- |
| `GET /orders/ord-1001?customer_id=cust-100` through the API (modern route) | 200, `x-served-by: modern`, the DynamoDB row. The first call after the deploy took 4.29 s at curl (a cold start: the function's own log shows Init Duration 332 ms and Duration 2699 ms, billed 3032 ms). The same call again took 0.73 s at curl and 31 ms of function duration. |
| `GET /customers/cust-100/orders` (legacy route) | 200, `x-served-by: legacy`, two orders, 1.6 ms of function duration |
| unknown order, and an order call with no `customer_id` | 404 `order not found`, 400 `customer_id is required` |
| `GET /health` | 200 with the function and table name |
| CloudWatch Logs | the INIT_START, START, one JSON request line, END and REPORT lines of all six invocations; REPORT showed Max Memory Used 90 MB of 128 MB |
| CloudWatch metrics | `AWS/Lambda` Invocations sum 6, Errors sum 0 |
| EC2 `describe_instances` | `t3.micro`, running, ap-southeast-2b, IMDSv2 required |
| Security group | one ingress rule, TCP 8080 from the one /32, zero egress rules |
| `GET /health` on the instance from the allowed address | 200 with its own instance id, type and zone, 79 seconds after the service started, 0.45 s at curl |
| TCP 22 on the instance from the same machine | curl exit 28, timed out after 6 s (no rule opens it) |
| After `terraform destroy` | no Lambda function, no HTTP API, no security group, no VPC of the stack, no DynamoDB table, no log group, no IAM role; the instance listed as `terminated`, which AWS keeps in the listing for about an hour. A second read back of the whole region, not by name, found no EBS volume, no Elastic IP, no NAT gateway, no running instance, and one log group left over from the earlier EKS run |

## Not tested

- One region (ap-southeast-2), one run, one small instance, one function. No second run for the timings.
- No load test. The six calls are the whole traffic; the cold and warm times above are single samples measured from the Philippines, so most of the 0.7 s at curl is the network and not the function.
- No custom domain and no authorizer on the API: the route is open to anyone with the URL, which is why the stage has a small throttle and why the stack lived for minutes.
- No HTTPS on the instance. It serves plain HTTP on 8080 to one address. No load balancer, no auto scaling, no SSH or Systems Manager session, no patching, no monitoring on the instance.
- The function was not given a VPC, a dead-letter queue, provisioned concurrency or X-Ray. Only the read side of the order pipeline is in it: the SQS handler, the saga and the stream consumer were not deployed.
- No remote Terraform state (the run used local state) and no cost reading: the stack ran for about three minutes and the account's AWS Free Tier credit covers it, but I did not read a bill.
- The deployed Lambda and instance are not hosted anywhere now, so there is no live link. Nothing here ran in production.

## Run it yourself

```bash
cd deploy/aws-compute
terraform init
terraform validate
AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test terraform plan -var offline_plan=true -var ami_id=ami-0123456789abcdef0 -var allowed_cidr=203.0.113.7/32   # no AWS call
python proof.py | tee ../../docs/test-runs/$(date +%F)-aws-lambda-ec2-apply.txt                                                                              # real account: apply, call, read back, destroy
```

`proof.py` needs credentials that can create these resources, `go` (for tfgraph), `curl` and `boto3`. It destroys in a `finally` block and reads the account afterwards.

## What the run changed

The first attempt stopped at plan time because the script printed terraform's box drawing characters to a Windows console that could not encode them; the destroy and read back ran and found nothing, since nothing had been created. The script now writes UTF-8, and the second attempt is the transcript.
