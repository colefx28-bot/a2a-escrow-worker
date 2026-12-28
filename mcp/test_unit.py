"""Offline unit tests for the Paylane MCP server helpers (no network).

Run:  .venv/bin/python -m unittest test_unit -v
The live stdio smoke test is test_client.py.
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "src"))

from paylane_mcp import server  # noqa: E402


class TestBaseUrl(unittest.TestCase):
    def test_https_and_loopback_ok(self):
        self.assertEqual(server._validated_base_url("https://example.test/"),
                         "https://example.test")
        self.assertEqual(server._validated_base_url("http://127.0.0.1:8787"),
                         "http://127.0.0.1:8787")

    def test_rejects_http_userinfo_and_path(self):
        for bad in ("http://example.test", "https://u:p@example.test",
                    "https://example.test/prefix", "https://example.test/?q=1"):
            with self.assertRaises(ValueError):
                server._validated_base_url(bad)


class TestFeeMirror(unittest.TestCase):
    def test_instant_and_held_schedule(self):
        self.assertEqual(server._compute_fee_local("1000000")["fee"], "15000")
        self.assertEqual(server._compute_fee_local("1000000", held=True)["fee"], "20000")
        self.assertEqual(server._compute_fee_local("100000000", held=True)["bps_charged"], 150)

    def test_minimum_fee_capped_at_amount(self):
        self.assertEqual(server._compute_fee_local("500")["fee"], "500")


class TestGetRetry(unittest.TestCase):
    def test_get_retries_once_on_503_post_never(self):
        calls = []
        orig = server._req_once
        def fake(path, method="GET", body=None):
            calls.append(method)
            if len(calls) == 1:
                return {"httpStatus": 503, "workerError": {"error": "DOWN"}}
            return {"ready": True}
        server._req_once = fake
        try:
            self.assertEqual(server._req("/health"), {"ready": True})
            self.assertEqual(calls, ["GET", "GET"])
            calls.clear()
            server._req("/deals", method="POST", body={})
            self.assertEqual(calls, ["POST"])
        finally:
            server._req_once = orig


if __name__ == "__main__":
    unittest.main()
