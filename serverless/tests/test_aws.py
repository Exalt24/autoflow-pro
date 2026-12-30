"""The deployed entry points and the operator commands, against moto and hand written fakes."""
import json

import pytest
from botocore.exceptions import ClientError

from orders import aws as entry
from orders import ops, store
from orders.messaging import Queues
from orders.saga import asl, steps
from orders.standins import CarrierRejected, DynamoCarrier, DynamoPaymentProvider, PaymentDeclined, TransientError

ORDER = {"order_id": "o-1", "customer_id": "c-1", "lines": [{"sku": "s", "qty": 2, "price_cents": 100}]}


class FakeStepFunctions:
    def __init__(self, answers):
        self.answers, self.started = list(answers), []

    def start_execution(self, **kw):
        self.started.append(kw)
        return {"executionArn": "arn:execution"}

    def describe_execution(self, executionArn):
        return self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]


def test_the_runner_waits_for_the_execution_and_keeps_its_error():
    sfn = FakeStepFunctions([{"status": "RUNNING"}, {"status": "SUCCEEDED", "output": '{"a": 1}'}])
    done = entry.step_functions_runner(sfn, "machine", sleep=lambda s: None)({"order_id": "a b/c"})
    assert done.status == "SUCCEEDED" and done.output == {"a": 1}
    assert sfn.started[0]["name"].startswith("a-b-c-") and len(sfn.started[0]["name"]) <= 80
    failed = entry.step_functions_runner(FakeStepFunctions([{"status": "FAILED", "error": "OrderCancelled"}]), "m")({"order_id": "x"})
    assert (failed.status, failed.error) == ("FAILED", "OrderCancelled")
    stuck = entry.step_functions_runner(FakeStepFunctions([{"status": "RUNNING"}]), "m", sleep=lambda s: None, max_waits=3)({"order_id": "x"})
    assert stuck.error == "StillRunning"


def test_each_task_function_runs_its_own_saga_step(tables, monkeypatch):
    tables.ddb.create_table(TableName="standins", BillingMode="PAY_PER_REQUEST",
                            KeySchema=[{"AttributeName": "PK", "KeyType": "HASH"}],
                            AttributeDefinitions=[{"AttributeName": "PK", "AttributeType": "S"}])
    monkeypatch.setattr(entry, "client", lambda name: tables.ddb)
    monkeypatch.setenv("TABLE", store.TABLE)
    monkeypatch.setenv("STANDINS_TABLE", "standins")
    store.seed_stock(tables.ddb, "s", 5)
    store.place_order(tables.ddb, store.parse_order(ORDER))
    for task, expected in (("reserve-inventory", {"reserved": True}), ("charge-payment", {"payment_id": "pay_order-o-1"}),
                           ("create-shipment", {"tracking_id": "trk_order-o-1"}), ("cancel-shipment", {"cancelled": True}),
                           ("refund-payment", {"refunded": True}), ("release-inventory", {"released": True}),
                           ("cancel-order", {"cancelled": True})):
        monkeypatch.setenv("TASK", task)
        got = entry.task_handler({"order_id": "o-1"})
        assert got.keys() == expected.keys(), task
        assert list(got.values())[0] in (list(expected.values())[0], 2, 1), task
    assert store.get_order(tables.ddb, "o-1").status == store.CANCELLED and store.stock_of(tables.ddb, "s") == 5


def test_the_table_backed_stand_ins_keep_one_effect_per_key_and_fail_on_their_triggers(aws):
    aws.ddb.create_table(TableName="standins", BillingMode="PAY_PER_REQUEST",
                         KeySchema=[{"AttributeName": "PK", "KeyType": "HASH"}],
                         AttributeDefinitions=[{"AttributeName": "PK", "AttributeType": "S"}])
    pay, carrier = DynamoPaymentProvider(aws.ddb, "standins"), DynamoCarrier(aws.ddb, "standins")
    with pytest.raises(TransientError):
        pay.charge("k", "flaky-1", 10)
    assert pay.charge("k", "flaky-1", 10) == "pay_k" and pay.charge("k", "flaky-1", 10) == "pay_k"
    with pytest.raises(PaymentDeclined):
        pay.charge("d", "decline-1", 10)
    assert [pay.refund("d"), pay.refund("k"), pay.refund("k")] == [False, True, False]
    with pytest.raises(CarrierRejected):
        carrier.ship("order-noship")
    assert [carrier.cancel("o"), carrier.ship("o"), carrier.cancel("o"), carrier.cancel("o")] == [False, "trk_o", True, False]


class Model:
    def __init__(self, error=None):
        self.error = error

    def converse(self, **kw):
        if self.error:
            raise ClientError({"Error": {"Code": self.error, "Message": "no"}}, "Converse")
        return {"output": {"message": {"content": [{"text": "A field is missing."}]}}, "stopReason": "end_turn"}


@pytest.mark.parametrize("error, start", [(None, "A field is missing."), ("InternalFailure", "no summary: ClientError"),
                                          ("AccessDeniedException", "no summary: ModelAccessError")])
def test_triage_describes_each_dead_letter_and_names_a_model_that_fails(aws, queues, error, start):
    from orders.bedrock import BedrockClient

    aws.sqs.send_message(QueueUrl=queues.dlq_url, MessageBody="{}")
    found = entry.triage(aws.sqs, queues, BedrockClient(Model(error), "m"))
    assert len(found) == 1 and found[0]["summary"].startswith(start)


def test_the_operator_commands_reach_the_queue_the_tables_and_the_definition(tables, queues, tmp_path):
    out = {"queue_url": queues.url, "dlq_url": queues.dlq_url, "table": store.TABLE, "view_table": "order_views", "model_id": "m"}
    clients = {"sqs": tables.sqs, "dynamodb": tables.ddb}

    def run(*argv):
        return ops.run(ops.build_parser().parse_args(list(argv)), outputs=lambda stack: out, client=clients.get)

    assert run("check-saga") == {"problems": []}
    order = tmp_path / "order.json"
    order.write_text(json.dumps(ORDER), encoding="utf-8")
    assert run("send", str(order))["message_id"]
    bad = tmp_path / "bad.json"
    bad.write_text("{}", encoding="utf-8")
    with pytest.raises(store.InvalidOrder):
        run("send", str(bad))
    store.place_order(tables.ddb, store.parse_order(ORDER))
    seen = run("status", "o-1", "c-1")
    assert seen["order"]["status"] == store.PENDING and seen["read_model"] is None
    tables.sqs.send_message(QueueUrl=queues.dlq_url, MessageBody="x")
    assert run("dlq") == {"depth": 1} and run("redrive") == {"moved": 1} and run("dlq") == {"depth": 0}


def test_the_terraform_definition_swap_covers_every_task_of_the_saga():
    for state in steps.load_saga()["States"].values():
        if state["Type"] == "Task":
            assert state["Resource"].startswith(steps.ACCOUNT_REGION)
    assert asl.validate_definition(steps.load_saga()) == []
