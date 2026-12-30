# The order pipeline as a stack

Terraform for the Python order pipeline in [serverless/](../../serverless/README.md): the order queue and its dead-letter queue, a queue function, a Step Functions state machine with one function per task, a stream consumer for the read model, an SNS topic, an EventBridge bus and a daily dead-letter triage that asks Bedrock. Each kind of function has its own role with only the calls its code makes.

```bash
terraform apply                                  # add -var visibility_timeout=30 before a proof run
python proof.py                                  # sends six messages and checks what happened
cd ../../serverless && python -m orders.ops dlq  # check-saga, send, status, dlq, triage, redrive, check-model
terraform destroy
```

It ran on LocalStack's free plan ([output](../../docs/test-runs/2026-12-30-aws-orders-localstack.txt)). It has not been applied to a real AWS account, and Bedrock is not in that plan, so the triage read the dead letter and reported that no model answered.

For the emulator, set `AWS_ENDPOINT_URL=http://localhost.localstack.cloud:4566` and any access key: Terraform, `proof.py` and the operator commands all follow that variable.

The payment provider and the carrier are table-backed stand-ins, since no account with either is held. A customer id starting `decline` is refused, one starting `flaky` times out once, and an order id containing `noship` is rejected by the carrier.
