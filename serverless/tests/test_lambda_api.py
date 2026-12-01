"""The deployed entry point, run in process against moto: routing by ROUTE_MODES, the health route and the log line."""
import json
from types import SimpleNamespace

import pytest

from orders import lambda_api, readmodel

MODES = {"GET /orders/{order_id}": "modern", "GET /customers/{customer_id}/orders": "legacy"}


def event(method, path, query=None):
    return {"version": "2.0", "requestContext": {"http": {"method": method, "path": path}}, "queryStringParameters": query}


@pytest.fixture
def api(tables, monkeypatch):
    for (cid, oid), row in lambda_api.LEGACY_ORDERS.items():
        tables.ddb.put_item(TableName=readmodel.VIEW_TABLE, Item={"customer_id": cid, **row, "version": 1, "line_count": 1, "created_at": "2026-12-01"})
    monkeypatch.setenv("VIEW_TABLE", readmodel.VIEW_TABLE)
    monkeypatch.setenv("ROUTE_MODES", json.dumps(MODES))
    monkeypatch.setattr(lambda_api, "_ROUTER", None)
    return tables


def call(path, query=None):
    return lambda_api.handler(event("GET", path, query), SimpleNamespace(function_name="fn"))


def test_modern_route_reads_the_table(api):
    result = call("/orders/ord-1001", {"customer_id": "cust-100"})
    assert result["statusCode"] == 200
    assert result["headers"]["x-served-by"] == "modern"
    assert json.loads(result["body"]) == {"order_id": "ord-1001", "status": "CONFIRMED", "total_cents": 4599, "customer_id": "cust-100"}


def test_legacy_route_answers_from_the_dict(api):
    result = call("/customers/cust-100/orders")
    assert result["headers"]["x-served-by"] == "legacy"
    assert [o["order_id"] for o in json.loads(result["body"])["orders"]] == ["ord-1001", "ord-1002"]


def test_unknown_order_is_404_and_missing_customer_is_400(api):
    assert call("/orders/nope", {"customer_id": "cust-100"})["statusCode"] == 404
    assert call("/orders/ord-1001")["statusCode"] == 400


def test_health_does_not_need_the_table(monkeypatch):
    monkeypatch.setenv("VIEW_TABLE", "t")
    result = call("/health")
    assert result["statusCode"] == 200 and json.loads(result["body"]) == {"status": "ok", "function": "fn", "table": "t"}


def test_a_route_the_function_does_not_have_is_refused():
    with pytest.raises(ValueError):
        lambda_api.build_router(None, "t", {"GET /nope": "modern"})


def test_each_call_logs_one_json_line(api, caplog):
    with caplog.at_level("INFO"):
        call("/orders/ord-1001", {"customer_id": "cust-100"})
    line = json.loads(next(r.message for r in caplog.records if '"request"' in r.message))
    assert (line["route"], line["side"], line["status"]) == ("GET /orders/{order_id}", "modern", 200)
