"""Drive the applied stack with real orders and check what AWS did. Run from anywhere: python deploy/aws-orders/proof.py

It seeds stock, sends six messages (a good order, the same order again, a declined payment, an out of stock order, a
payment that times out once and a body that is not an order), then reads the tables, the state machine histories, the
two consumer queues, the dead-letter queue and the triage function. It prints one PASS or FAIL line per claim and exits
1 on any FAIL. No account id or ARN is printed.
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "serverless"))

from orders import ops, store  # noqa: E402
from orders.aws import client  # noqa: E402
from orders.messaging import Queues, dlq_depth, redrive_dlq  # noqa: E402
from orders.readmodel import get_view, orders_by_status  # noqa: E402

FAILED: list[str] = []


def check(claim: str, ok: bool, detail: object = "") -> None:
    print("%s  %s%s" % ("PASS" if ok else "FAIL", claim, "  (%s)" % detail if detail != "" else ""))
    if not ok:
        FAILED.append(claim)


def until(probe, seconds: int = 120):
    end = time.time() + seconds
    while True:
        value = probe()
        if value or time.time() > end:
            return value
        time.sleep(3)


def main() -> int:
    out = ops.terraform_outputs(HERE)
    ddb, sqs, sfn = client("dynamodb"), client("sqs"), client("stepfunctions")
    table, views = out["table"], out["view_table"]
    queues = Queues(out["queue_url"], "", out["dlq_url"], "")
    run = str(int(time.time()))
    sku, empty = "widget-" + run, "gone-" + run
    store.seed_stock(ddb, sku, 10, table)
    store.seed_stock(ddb, empty, 0, table)

    def body(name: str, customer: str, item: str = sku, qty: int = 2) -> dict:
        return {"order_id": "%s-%s" % (name, run), "customer_id": customer, "lines": [{"sku": item, "qty": qty, "price_cents": 1500}]}

    good, declined = body("good", "cust-" + run), body("declined", "decline-" + run)
    nostock, flaky = body("nostock", "cust-" + run, empty), body("flaky", "flaky-" + run)
    for message in (good, good, declined, nostock, flaky, {"order_id": "poison-" + run}):
        sqs.send_message(QueueUrl=queues.url, MessageBody=json.dumps(message))

    def status(order: dict) -> str | None:
        try:
            return store.get_order(ddb, order["order_id"], table).status
        except store.OrderNotFound:
            return None

    for order, expected in ((good, store.CONFIRMED), (declined, store.CANCELLED), (nostock, store.CANCELLED), (flaky, store.CONFIRMED)):
        name = order["order_id"].split("-")[0]
        found = until(lambda: status(order) if status(order) in (store.CONFIRMED, store.CANCELLED) else None)
        check("%s order ends %s" % (name, expected), found == expected, found)

    left = store.stock_of(ddb, sku, table)
    check("stock: 10 less 2 for each of the two confirmed orders, nothing kept by the cancelled one", left == 6, left)

    history = {}
    for page in sfn.get_paginator("list_executions").paginate(stateMachineArn=out["state_machine_arn"]):
        for execution in page["executions"]:
            key = execution["name"].rsplit("-", 1)[0]
            if key.endswith(run):
                events = sfn.get_execution_history(executionArn=execution["executionArn"], maxResults=200)["events"]
                entered = [e["stateEnteredEventDetails"]["name"] for e in events if "stateEnteredEventDetails" in e]
                failures = [e["lambdaFunctionFailedEventDetails"]["error"] for e in events if "lambdaFunctionFailedEventDetails" in e]
                history.setdefault(key.split("-")[0], []).append((execution["status"], entered, failures))
    declined_run = history.get("declined", [("", [], [])])[0]
    check("declined payment ran the compensations newest first and ended Failed",
          declined_run[0] == "FAILED" and declined_run[1][-4:] == ["RefundPayment", "ReleaseInventory", "CancelOrder", "OrderCancelled"],
          " > ".join(declined_run[1]))
    flaky_run = history.get("flaky", [("", [], [])])[0]
    check("the payment timeout was retried by Step Functions and the order went through",
          flaky_run[0] == "SUCCEEDED" and flaky_run[2] == ["TransientError"], flaky_run[2])
    check("the duplicate message started no second saga", len(history.get("good", [])) == 1, len(history.get("good", [])))

    view = until(lambda: (get_view(ddb, good["customer_id"], good["order_id"], views) or {}).get("status") == store.CONFIRMED)
    check("the stream consumer put the confirmed order in the read model", bool(view))
    cancelled = {o["order_id"] for o in orders_by_status(ddb, store.CANCELLED, views)}
    check("the by_status index lists both cancelled orders", {declined["order_id"], nostock["order_id"]} <= cancelled)

    def drain(url: str, seen: list) -> list:
        for message in sqs.receive_message(QueueUrl=url, MaxNumberOfMessages=10, WaitTimeSeconds=5).get("Messages", []):
            seen.append(json.loads(message["Body"]))
            sqs.delete_message(QueueUrl=url, ReceiptHandle=message["ReceiptHandle"])
        return seen

    topic, bus = [], []
    until(lambda: len(drain(out["topic_consumer_url"], topic)) >= 4, 60)
    until(lambda: len(drain(out["bus_consumer_url"], bus)) >= 2, 60)
    check("the topic consumer got one event per finished order", len(topic) == 4, len(topic))
    kinds = sorted(e["detail-type"] for e in bus)
    check("the bus rule passed OrderConfirmed only", kinds == ["OrderConfirmed", "OrderConfirmed"], kinds)

    check("the poison message reached the dead-letter queue", bool(until(lambda: dlq_depth(sqs, queues) == 1, 300)), dlq_depth(sqs, queues))
    reply = client("lambda").invoke(FunctionName=out["triage_function"], Payload=b"{}")
    found = json.loads(reply["Payload"].read())
    summary = found.get("dead_letters", [{}])[0].get("summary", "") if found.get("dead_letters") else ""
    check("the triage function read the dead letter", found.get("read") == 1, found.get("read", found))
    if summary.startswith("no summary") and os.environ.get("AWS_ENDPOINT_URL"):
        print("SKIP  a reading of it from Bedrock: the emulator has none  (%s)" % summary[:160])
    else:
        check("Bedrock gave a reading of it", bool(summary) and not summary.startswith("no summary"), summary)
    moved = redrive_dlq(sqs, queues)
    check("redrive put it back on the work queue", moved == 1, moved)

    print("%d failed" % len(FAILED))
    return 1 if FAILED else 0


if __name__ == "__main__":
    raise SystemExit(main())
