"""A page and a health route for the EC2 proof of deploy/aws-compute. Standard library only: the instance installs nothing.

GET /        a small HTML page
GET /health  JSON with the status, the instance id, the instance type, the availability zone and the seconds up,
             read from the instance metadata service (IMDSv2), so the answer shows the request reached that instance
"""
import json
import os
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

STARTED = time.time()
PORT = int(os.environ.get("PORT", "8080"))
IMDS = "http://169.254.169.254/latest"


def metadata(path):
    token_request = urllib.request.Request(f"{IMDS}/api/token", method="PUT", headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"})
    token = urllib.request.urlopen(token_request, timeout=2).read().decode()
    return urllib.request.urlopen(urllib.request.Request(f"{IMDS}/meta-data/{path}", headers={"X-aws-ec2-metadata-token": token}), timeout=2).read().decode()


def health():
    return {
        "status": "ok",
        "service": "autoflow-pro aws-compute proof",
        "instance_id": metadata("instance-id"),
        "instance_type": metadata("instance-type"),
        "availability_zone": metadata("placement/availability-zone"),
        "uptime_seconds": int(time.time() - STARTED),
    }


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body, kind):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            self._send(200, json.dumps(health()), "application/json")
        elif self.path == "/":
            self._send(200, "<!doctype html><title>autoflow-pro</title><h1>autoflow-pro</h1><p>Served from an EC2 instance. See /health.</p>", "text/html")
        else:
            self._send(404, json.dumps({"error": "not found"}), "application/json")


if __name__ == "__main__":
    HTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
