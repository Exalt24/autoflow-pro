"""The Lambda entry points deploy/aws-orders deploys: the queue handler, one function per saga task, the stream consumer
and the dead-letter triage. Everything here is wiring: the rules live in the modules it calls.

Clients are made on the first call, not at import, so the tests can import this module with no region or account and hand
in their own.
"""
from __future__ import annotations

import json
import logging
import os
import re
import time
import uuid
from functools import lru_cache
from typing import Any, Callable

from botocore.exceptions import ClientError

from . import store
from .bedrock import BedrockClient, BedrockError
from .events import EventPublisher
from .handler import Dependencies, make_handler
from .messaging import Queues, read_dlq
from .readmodel import make_stream_handler
from .saga import asl
from .saga.steps import ACCOUNT_REGION, build_tasks
from .standins import DynamoCarrier, DynamoPaymentProvider
from .triage import summarize_dead_letter

# Lambda calls these by name: deploy/aws-orders sets each function's handler to one of them.
__all__ = ["order_handler", "task_handler", "stream_handler", "triage_handler"]

LOG = logging.getLogger()
LOG.setLevel(logging.INFO)


@lru_cache(maxsize=None)
def client(name: str) -> Any:
    import boto3

    if name == "dynamodb":
        return boto3.resource("dynamodb").meta.client  # takes plain Python values, as store.py expects
    return boto3.client(name)


def step_functions_runner(sfn: Any, state_machine_arn: str, sleep: Callable[[float], None] = time.sleep,
                          wait_seconds: float = 0.5, max_waits: int = 50) -> Callable[[dict[str, Any]], asl.Execution]:
    """Start the saga as a Standard execution and wait for it, giving the handler the same result the local runner gives.

    An execution still running when the wait runs out is reported as failed, so the message comes back. The saga steps are
    idempotent, so the second execution repeats nothing the first one did.
    """
    def run(payload: dict[str, Any]) -> asl.Execution:
        name = "%s-%s" % (re.sub(r"[^A-Za-z0-9_-]", "-", str(payload["order_id"]))[:60], uuid.uuid4().hex[:12])
        arn = sfn.start_execution(stateMachineArn=state_machine_arn, name=name, input=json.dumps(payload))["executionArn"]
        for _ in range(max_waits):
            found = sfn.describe_execution(executionArn=arn)
            if found["status"] == "SUCCEEDED":
                return asl.Execution("SUCCEEDED", json.loads(found.get("output") or "{}"))
            if found["status"] != "RUNNING":
                return asl.Execution("FAILED", {}, error=found.get("error") or found["status"], cause=found.get("cause"))
            sleep(wait_seconds)
        return asl.Execution("FAILED", {}, error="StillRunning", cause=arn)

    return run


@lru_cache(maxsize=None)
def _order_handler() -> Callable[[dict[str, Any], Any], dict[str, Any]]:
    publisher = EventPublisher(client("sns"), os.environ["TOPIC_ARN"], client("events"), os.environ["BUS_NAME"])
    deps = Dependencies(client("dynamodb"), step_functions_runner(client("stepfunctions"), os.environ["STATE_MACHINE_ARN"]),
                        publisher, os.environ["TABLE"])
    return make_handler(deps)


def order_handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
    """SQS event source, with ReportBatchItemFailures."""
    return _order_handler()(event, context)


def task_handler(event: dict[str, Any], context: Any = None) -> Any:
    """One saga task. The TASK variable names which; an exception's class name is the error Step Functions matches on."""
    ddb = client("dynamodb")
    payments = DynamoPaymentProvider(ddb, os.environ["STANDINS_TABLE"])
    carrier = DynamoCarrier(ddb, os.environ["STANDINS_TABLE"])
    tasks = build_tasks(ddb, payments, carrier, os.environ["TABLE"])
    return tasks[ACCOUNT_REGION + os.environ["TASK"]](event)


def stream_handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
    """DynamoDB stream event source for the read model, with ReportBatchItemFailures."""
    return make_stream_handler(client("dynamodb"), os.environ["VIEW_TABLE"])(event, context)


def triage(sqs: Any, queues: Queues, bedrock: BedrockClient, limit: int = 10) -> list[dict[str, Any]]:
    """Read the dead letters where they are and ask the model about each. A model that fails is named, not hidden."""
    out = []
    for message in read_dlq(sqs, queues, limit):
        try:
            summary = summarize_dead_letter(bedrock, message)
        except (BedrockError, ClientError) as exc:  # an error code the client does not map is still only "no summary"
            summary = "no summary: %s: %s" % (type(exc).__name__, exc)
        out.append({"message_id": message["MessageId"], "body": message["Body"][:200],
                    "receives": message.get("Attributes", {}).get("ApproximateReceiveCount"), "summary": summary})
    return out


def triage_handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
    """Runs on a daily EventBridge schedule. It only reads and describes; moving a dead letter stays with a person."""
    queues = Queues("", "", os.environ["DLQ_URL"], "")
    found = triage(client("sqs"), queues, BedrockClient(client("bedrock-runtime"), os.environ["MODEL_ID"]))
    for row in found:
        LOG.info(json.dumps({"dead_letter": row}))
    return {"read": len(found), "dead_letters": found}
