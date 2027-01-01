#!/usr/bin/env python3
"""Tiny API stand-in for the local blue-green simulation."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import time

MODE = os.environ.get("MOCK_MODE", "ok")
NAME = os.environ.get("MOCK_NAME", "mock")
DELAY_MS = int(os.environ.get("MOCK_DELAY_MS", "0"))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A003
        return

    def _send(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        if DELAY_MS:
            time.sleep(DELAY_MS / 1000.0)
        if self.path.startswith("/healthz"):
            if MODE == "fail":
                self._send(500, {"status": "error", "name": NAME})
                return
            if MODE == "slow":
                time.sleep(3)
            self._send(200, {"status": "ok", "name": NAME})
            return
        if self.path.startswith("/readyz"):
            if MODE == "ready-fail":
                self._send(503, {"status": "degraded", "services": {"mongodb": "disconnected", "redis": "connected"}})
                return
            self._send(200, {"status": "ok", "services": {"mongodb": "connected", "redis": "connected"}, "name": NAME})
            return
        self._send(200, {"name": NAME, "path": self.path})


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
