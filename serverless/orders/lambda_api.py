"""The strangler router as a real Lambda function behind an API Gateway HTTP API (payload format 2.0).

`handler` is the entry point Terraform deploys from deploy/aws-compute. It wires the router in strangler.py to the two
implementations in routes.py: the legacy one answers from a small dict kept in this file, the new one reads the
DynamoDB read model table named by VIEW_TABLE. ROUTE_MODES is a JSON object of route -> mode, so moving a route is a
variable change and not a code change. A request to /health answers without touching the table.

Each call writes one JSON log line (route, which side served it, status, milliseconds) that CloudWatch Logs keeps.
"""
from __future__ import annotations

import json
import logging
import os
import time
from typing import Any

from . import routes, strangler

LOG = logging.getLogger()
LOG.setLevel(logging.INFO)

# The old system's table, as a monolith would hold it. The same rows are seeded into the DynamoDB read model by
# deploy/aws-compute so the two sides give the same answer for the same call.
LEGACY_ORDERS: dict[tuple[str, str], dict[str, Any]] = {
    ("cust-100", "ord-1001"): {"order_id": "ord-1001", "status": "CONFIRMED", "total_cents": 4599},
    ("cust-100", "ord-1002"): {"order_id": "ord-1002", "status": "PENDING", "total_cents": 1250},
    ("cust-200", "ord-2001"): {"order_id": "ord-2001", "status": "CANCELLED", "total_cents": 9900},
}

_ROUTER: strangler.StranglerRouter | None = None


def build_router(ddb: Any, table: str, modes: dict[str, str]) -> strangler.StranglerRouter:
    unknown = set(modes) - set(routes.ROUTES)
    if unknown:
        raise ValueError(f"ROUTE_MODES names routes this function does not have: {sorted(unknown)}")
    rules = {route: strangler.Rule(mode=modes.get(route, "legacy")) for route in routes.ROUTES}
    return strangler.StranglerRouter(routes.legacy_app(LEGACY_ORDERS), routes.modern_app(ddb, table), rules)


def _router() -> strangler.StranglerRouter:
    global _ROUTER
    if _ROUTER is None:
        import boto3  # imported here so the unit tests can run the module without a region configured

        ddb = boto3.resource("dynamodb").meta.client
        _ROUTER = build_router(ddb, os.environ["VIEW_TABLE"], json.loads(os.environ.get("ROUTE_MODES", "{}")))
    return _ROUTER


def _respond(status: int, body: dict[str, Any], side: str = "none") -> dict[str, Any]:
    return {"statusCode": status, "headers": {"content-type": "application/json", "x-served-by": side}, "body": json.dumps(body)}


def handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
    started = time.perf_counter()
    http = event["requestContext"]["http"]
    if http["method"] == "GET" and http["path"] == "/health":
        result = _respond(200, {"status": "ok", "function": getattr(context, "function_name", None), "table": os.environ.get("VIEW_TABLE")})
        route, side = "health", "none"
    else:
        router = _router()
        result = router.handle(event, context)
        route, side = router.log[-1]
    LOG.info(json.dumps({"msg": "request", "route": route, "side": side, "status": result["statusCode"], "ms": round((time.perf_counter() - started) * 1000, 2)}))
    return result
