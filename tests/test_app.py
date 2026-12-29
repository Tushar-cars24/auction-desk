"""Exercise the desktop boundary with a local server; never use staging."""

import csv
import io
import json
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest import mock
from urllib import error, request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from app import DashboardServer, csv_cell, export_csv


class DesktopBoundaryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = DashboardServer()
        cls.worker = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.worker.start()
        cls.origin = cls.server.origin

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.worker.join(timeout=2)

    def call(self, path, data=None, token=True, extra_headers=None, raw=None):
        headers = {"X-Auction-Token": self.server.token} if token else {}
        if data is not None:
            raw = json.dumps(data).encode()
        if raw is not None:
            headers["Content-Type"] = "application/json"
        headers.update(extra_headers or {})
        req = request.Request(self.origin + path, data=raw, headers=headers)
        try:
            with request.urlopen(req, timeout=5) as response:
                return response.status, response.headers, response.read()
        except error.HTTPError as response:
            return response.code, response.headers, response.read()

    def test_page_injects_session_and_only_serves_allowlisted_files(self):
        status, headers, body = self.call("/", token=False)
        self.assertEqual(status, 200)
        self.assertIn(self.server.token.encode(), body)
        self.assertNotIn(b"__AUCTION_TOKEN__", body)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])
        for path in ("/backend.py", "/presets.json", "/../app.py", "/%2e%2e/app.py"):
            with self.subTest(path=path):
                self.assertEqual(self.call(path, token=False)[0], 404)

    def test_local_api_requires_token_and_rejects_other_sites(self):
        self.assertEqual(self.call("/api/bootstrap", token=False)[0], 403)
        self.assertEqual(self.call("/api/bootstrap", extra_headers={"X-Auction-Token": "\u00e9"})[0], 403)
        self.assertEqual(self.call("/api/bootstrap", extra_headers={"Origin": "https://other.example"})[0], 403)
        self.assertEqual(self.call("/api/bootstrap", extra_headers={"Host": "evil.example"})[0], 403)
        self.assertEqual(self.call("/", token=False, extra_headers={"Sec-Fetch-Site": "cross-site"})[0], 403)
        status, _, body = self.call("/api/bootstrap")
        self.assertEqual(status, 200)
        self.assertEqual(len(json.loads(body)["presets"]), 3)

    def test_invalid_input_stays_a_json_error(self):
        for raw in (b"[]", b"{", b'{"delaySeconds": NaN}', b"null"):
            with self.subTest(raw=raw):
                status, _, body = self.call("/api/preview", raw=raw)
                self.assertEqual(status, 400)
                self.assertIn("error", json.loads(body))
        self.assertEqual(self.call("/api/runs/unknown")[0], 404)
        self.assertEqual(self.call("/api/preview", data={"type": "live", "carIds": "no"})[0], 400)

    def test_complete_dry_run_flow_and_exports(self):
        data = {"type": "live", "carIds": "123,123,456", "dryRun": True, "delaySeconds": 0}
        status, _, body = self.call("/api/preview", data=data)
        self.assertEqual(status, 200)
        preview = json.loads(body)
        self.assertEqual((preview["count"], preview["duplicateCount"]), (2, 1))
        status, _, body = self.call("/api/runs", data=data)
        self.assertEqual(status, 201)
        run = json.loads(body)
        deadline = time.monotonic() + 3
        while run["status"] == "running" and time.monotonic() < deadline:
            time.sleep(0.01)
            run = json.loads(self.call("/api/runs/" + run["id"])[2])
        self.assertEqual(run["simulated"], 2)
        self.assertEqual(run["succeeded"], 0)
        self.assertEqual(len(json.loads(self.call("/api/runs")[2])["runs"]), 1)
        for format_name in ("csv", "json"):
            status, headers, body = self.call(f"/api/runs/{run['id']}/export?format={format_name}")
            self.assertEqual(status, 200)
            self.assertIn("attachment", headers["Content-Disposition"])
            self.assertIn(b"simulated", body)
        self.assertEqual(self.call(f"/api/runs/{run['id']}/export?format=html")[0], 400)

    def test_csv_does_not_execute_response_formulas(self):
        for value in ("=1+1", "+cmd", "-1", "@SUM(A1)", "  =HYPERLINK()", "\t@bad"):
            self.assertTrue(csv_cell(value).startswith("'"))
        self.assertEqual(csv_cell("HTTP accepted"), "HTTP accepted")

    def test_over_discovery_routes_require_launcher_token_and_return_only_verified_ids(self):
        secret = "desktop-discovery-synthetic-session"
        body = {"status": 200, "detail": {"other": {"cars": [{"carInfo": {"carId": 123, "appointmentId": 999}}]},
                                              "total": 1, "page_size": 20, "servedTimestamp": 123}}
        data = {"source": "live", "session": {"token": secret, "deviceId": "desktop-test-device"}}
        self.assertEqual(self.call("/api/auction-over/discover", data=data, token=False)[0], 403)
        self.assertEqual(self.call("/api/auction-over/discover/cancel", data={}, token=False)[0], 403)
        with mock.patch.object(self.server.service, "_send", return_value=(200, json.dumps(body), None)) as send:
            status, _, raw = self.call("/api/auction-over/discover", data=data)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["carIds"], ["123"])
        self.assertTrue(json.loads(raw)["complete"])
        self.assertNotIn(secret.encode(), raw)
        self.assertEqual(send.call_count, 1)
        status, _, raw = self.call("/api/auction-over/discover/cancel", data={})
        self.assertEqual((status, json.loads(raw)), (200, {"cancelled": False}))
        self.assertEqual(self.call("/api/auction-over/discover", data={"source": "live"})[0], 400)

    def test_over_preview_dry_run_and_csv_export_use_one_over_step(self):
        secret = "desktop-over-synthetic-session"
        data = {"type": "over", "workflow": "over_only", "overSource": "manual", "carIds": "123,456",
                "session": {"token": secret}, "delaySeconds": 0, "dryRun": True}
        status, _, body = self.call("/api/preview", data=data)
        self.assertEqual(status, 200)
        self.assertNotIn(secret.encode(), body)
        self.assertEqual(json.loads(body)["requests"][0]["steps"][0]["payload"], {"carId": 123})
        status, _, body = self.call("/api/runs", data=data)
        self.assertEqual(status, 201)
        run = json.loads(body)
        deadline = time.monotonic() + 3
        while run["status"] == "running" and time.monotonic() < deadline:
            time.sleep(.01)
            run = json.loads(self.call("/api/runs/" + run["id"])[2])
        self.assertEqual(run["simulated"], 2)
        status, _, body = self.call(f"/api/runs/{run['id']}/export?format=csv")
        self.assertEqual(status, 200)
        rows = list(csv.DictReader(io.StringIO(body.decode("utf-8-sig"))))
        self.assertEqual([row["Step"] for row in rows], ["over", "over"])
        self.assertTrue(all(row["Workflow"] == "over_only" for row in rows))
        self.assertNotIn(secret.encode(), body)

    def test_workflow_preview_dry_run_and_exports_redact_credentials(self):
        secret = "sample-private-bid-credential"
        device = "sample-private-device"
        data = {
            "type": "live", "carIds": ["123"], "workflow": "auction_bid_over",
            "dryRun": True, "delaySeconds": 0, "stepDelaySeconds": 0,
            "bid": {"token": "Bearer " + secret, "deviceId": device},
        }
        status, _, body = self.call("/api/preview", data=data)
        self.assertEqual(status, 200)
        self.assertNotIn(secret.encode(), body)
        self.assertNotIn(device.encode(), body)
        plan = json.loads(body)["requests"][0]["steps"]
        self.assertEqual([step["step"] for step in plan], ["auction", "bid", "over"])
        self.assertTrue(plan[1]["url"].endswith("/v1/bid"))
        self.assertTrue(plan[2]["url"].endswith("/v1/auction/trigger/over"))
        status, _, body = self.call("/api/runs", data=data)
        self.assertEqual(status, 201)
        run = json.loads(body)
        deadline = time.monotonic() + 3
        while run["status"] == "running" and time.monotonic() < deadline:
            time.sleep(0.01)
            run = json.loads(self.call("/api/runs/" + run["id"])[2])
        self.assertEqual(run["simulated"], 1)
        self.assertEqual([step["status"] for step in run["results"][0]["steps"]], ["simulated"] * 3)
        for format_name in ("json", "csv"):
            status, _, body = self.call(f"/api/runs/{run['id']}/export?format={format_name}")
            self.assertEqual(status, 200)
            self.assertNotIn(secret.encode(), body)
            self.assertNotIn(device.encode(), body)
            if format_name == "csv":
                rows = list(csv.DictReader(io.StringIO(body.decode("utf-8-sig"))))
                self.assertEqual([row["Step"] for row in rows], ["auction", "bid", "over"])
                self.assertTrue(all(row["Workflow"] == "auction_bid_over" for row in rows))

    def test_workflow_missing_bid_token_is_rejected_before_any_run_is_created(self):
        before = len(json.loads(self.call("/api/runs")[2])["runs"])
        status, _, body = self.call("/api/runs", data={
            "type": "live", "carIds": ["123"], "workflow": "auction_bid_over",
            "bid": {"token": ""}, "delaySeconds": 0, "stepDelaySeconds": 0,
        })
        self.assertEqual(status, 400)
        self.assertIn("token", json.loads(body)["error"].lower())
        self.assertEqual(len(json.loads(self.call("/api/runs")[2])["runs"]), before)

    def test_workflow_csv_keeps_skipped_steps_and_escapes_response_formulas(self):
        run = {
            "id": "example-run", "type": "live", "dryRun": False,
            "config": {"workflow": "auction_bid_over"},
            "results": [{"carId": "123", "steps": [
                {"step": "auction", "status": "success", "statusCode": 200, "response": "started"},
                {"step": "bid", "status": "error", "statusCode": 200, "response": "=unsafe-formula"},
                {"step": "over", "status": "skipped", "error": "Earlier step failed"},
            ]}],
        }
        rows = list(csv.DictReader(io.StringIO(export_csv(run).decode("utf-8-sig"))))
        self.assertEqual([row["Step"] for row in rows], ["auction", "bid", "over"])
        self.assertEqual(rows[1]["Response"], "'=unsafe-formula")
        self.assertEqual(rows[2]["Result"], "skipped")


if __name__ == "__main__":
    unittest.main()
