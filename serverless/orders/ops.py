"""The operator's commands for the deployed order pipeline, run from serverless/.

    python -m orders.ops check-saga                       the definition's rules and its compensations, no AWS
    python -m orders.ops send order.json                  put an order on the queue
    python -m orders.ops status ORDER_ID CUSTOMER_ID      the order as written and as the read model shows it
    python -m orders.ops dlq                              how many dead letters, and what they are
    python -m orders.ops triage                           ask the model about each dead letter
    python -m orders.ops redrive                          send the dead letters back once the cause is fixed
    python -m orders.ops check-model                      whether this account may call the triage model

Everything that reaches AWS reads the names from the Terraform outputs of the stack (--stack, default
../deploy/aws-orders), so there is nothing to copy by hand.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from dataclasses import asdict
from pathlib import Path
from typing import Any, Callable

from botocore.exceptions import ClientError

from . import aws, store
from .bedrock import BedrockClient, BedrockError
from .messaging import Queues, dlq_depth, redrive_dlq
from .readmodel import get_view
from .saga import asl
from .saga.steps import load_saga

STACK = Path(__file__).resolve().parents[2] / "deploy" / "aws-orders"


def terraform_outputs(stack: Path) -> dict[str, str]:
    raw = subprocess.run(["terraform", "-chdir=%s" % stack, "output", "-json"], capture_output=True, text=True, check=True).stdout
    found = {name: entry["value"] for name, entry in json.loads(raw).items()}
    if not found:
        raise SystemExit("the stack in %s has no outputs: apply it first" % stack)
    return found


def check_saga() -> list[str]:
    saga = load_saga()
    return asl.validate_definition(saga) + asl.compensation_gaps(saga)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m orders.ops", description="Operate the deployed order pipeline.")
    parser.add_argument("--stack", type=Path, default=STACK, help="Terraform folder whose outputs name the resources")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("check-saga")
    sub.add_parser("send").add_argument("file", type=Path)
    status = sub.add_parser("status")
    status.add_argument("order_id")
    status.add_argument("customer_id")
    for name in ("dlq", "triage", "redrive", "check-model"):
        sub.add_parser(name)
    return parser


def run(args: argparse.Namespace, outputs: Callable[[Path], dict[str, str]] = terraform_outputs,
        client: Callable[[str], Any] = aws.client) -> Any:
    if args.command == "check-saga":
        return {"problems": check_saga()}
    out = outputs(args.stack)
    queues = Queues(out["queue_url"], "", out["dlq_url"], "")
    if args.command == "send":
        body = args.file.read_text(encoding="utf-8")
        store.parse_order(json.loads(body))  # a mistake is caught here, not after three deliveries
        return {"message_id": client("sqs").send_message(QueueUrl=queues.url, MessageBody=body)["MessageId"]}
    if args.command == "status":
        ddb = client("dynamodb")
        order = store.get_order(ddb, args.order_id, out["table"])
        return {"order": asdict(order), "read_model": get_view(ddb, args.customer_id, args.order_id, out["view_table"])}
    if args.command == "dlq":
        return {"depth": dlq_depth(client("sqs"), queues)}
    if args.command == "redrive":
        return {"moved": redrive_dlq(client("sqs"), queues)}
    if args.command == "triage":
        return {"dead_letters": aws.triage(client("sqs"), queues, BedrockClient(client("bedrock-runtime"), out["model_id"]))}
    model = out["model_id"].split(".", 1)[1] if out["model_id"].count(".") > 1 else out["model_id"]  # drop the region prefix
    BedrockClient(client("bedrock-runtime"), out["model_id"], client("bedrock")).check_model_access(model)
    return {"model": model, "access": "ok"}


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        result = run(args)
    except (BedrockError, ClientError, store.InvalidOrder, store.OrderNotFound) as exc:
        print("%s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2, default=str))
    return 1 if result.get("problems") else 0


if __name__ == "__main__":
    raise SystemExit(main())
