"""Multi-step workflow contracts, using synthetic credentials and loopback HTTP only."""

import copy
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import sys
import threading
import time
import unittest
from unittest import mock


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import backend
from app import export_csv


# Deliberately synthetic, non-JWT credentials; never use an operator token here.
TEST_CREDENTIAL = "workflow-test-credential-not-a-real-token"
TEST_DEVICE = "workflow-test-device-identifier"


def auction_ack(car_id=101):
    return {"status": 201, "detail": {"auctionId": int(car_id), "success": True}}


class WorkflowHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        car_id = str(payload.get("carId", payload.get("appointmentId")))
        captured = {"path": self.path, "payload": payload, "headers": dict(self.headers)}
        self.server.captured.append(captured)
        default = ({"status": 200, "detail": {"bidSuccess": True}} if self.path == "/v1/bid"
                   else True if self.path == "/v1/auction/trigger/over" else auction_ack(car_id))
        if payload.get("requestType") == "retail":
            default = self.server.pai_reply
        code, body = self.server.replies.get((self.path, car_id), (200, default))
        delay = self.server.delays.get((self.path, car_id), 0)
        if delay:
            time.sleep(delay)
        encoded = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        self.send_response(code)
        if 300 <= code < 400:
            self.send_header("Location", "/unexpected-replay")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        try:
            self.wfile.write(encoded)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *_):
        pass


class WorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), WorkflowHandler)
        cls.server.daemon_threads = True
        cls.server.captured = []
        cls.server.replies = {}
        cls.server.delays = {}
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.server_thread.join(timeout=2)

    def setUp(self):
        self.service = backend.AuctionService()
        self.server.captured.clear()
        self.server.replies.clear()
        self.server.delays.clear()
        self.server.pai_reply = {"status": 201, "detail": {"requestedC24QuoteId": 777, "currentHb": 540000}}

    def tearDown(self):
        self.service.shutdown()

    def config(self, **overrides):
        config = {"type": "live", "workflow": "auction_bid_over", "carIds": ["101"],
                  "baseUrl": self.base_url, "delaySeconds": 0, "stepDelaySeconds": 0,
                  "bid": {"token": TEST_CREDENTIAL, "deviceId": TEST_DEVICE}}
        config.update(overrides)
        return config

    def wait_until(self, predicate, timeout=4):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = predicate()
            if value:
                return value
            time.sleep(0.005)
        self.fail("Timed out waiting for the loopback workflow.")

    def complete(self, run):
        return self.wait_until(lambda: snapshot if (
            snapshot := self.service.get_run(run["id"]))["status"] != "running" else None)

    def test_all_types_execute_each_cars_entire_workflow_before_next_car(self):
        for kind, path in (("live", "/internal/v1/auction"), ("ocb", "/v1/requestBid"), ("c2d", "/v1/requestBid")):
            with self.subTest(type=kind):
                self.server.captured.clear()
                run = self.complete(self.service.start(self.config(type=kind, carIds=["101", "202"])))
                self.assertEqual((run["processed"], run["succeeded"], run["failed"]), (2, 2, 0))
                self.assertEqual([(entry["path"], str(entry["payload"]["carId"])) for entry in self.server.captured], [
                    (path, "101"), ("/v1/bid", "101"), ("/v1/auction/trigger/over", "101"),
                    (path, "202"), ("/v1/bid", "202"), ("/v1/auction/trigger/over", "202"),
                ])
                for offset in (0, 3):
                    auction, bid, over = self.server.captured[offset:offset + 3]
                    self.assertIs(type(auction["payload"]["carId"]), str if kind == "live" else int)
                    self.assertIs(type(bid["payload"]["carId"]), int)
                    self.assertIs(type(over["payload"]["carId"]), int)
                    self.assertEqual(over["payload"], {"carId": int(bid["payload"]["carId"])})
                    self.assertFalse(any(key.lower() == "authorization" for key in auction["headers"]))
                    self.assertFalse(any(key.lower() == "authorization" for key in over["headers"]))
                    self.assertEqual(auction["headers"]["X-Device-Id"], backend.DEFAULT_DEVICE_ID)
                    self.assertEqual(over["headers"]["X-Device-Id"], backend.DEFAULT_DEVICE_ID)
                    self.assertEqual(bid["headers"]["Authorization"], "Bearer " + TEST_CREDENTIAL)
                    self.assertEqual(bid["payload"]["tokenNo"], TEST_CREDENTIAL)
                    self.assertEqual(bid["headers"]["X-Device-Id"], backend.DEFAULT_DEVICE_ID)
                    self.assertFalse(any(key.lower() == "xdeviceid" for key in bid["headers"]))
                    self.assertEqual(bid["headers"]["Versioncode"], "472")
                    self.assertEqual(bid["headers"]["Devicetimezone"], "Asia/Calcutta")
                    self.assertEqual(bid["headers"]["Utm_Source"], "android")
                    self.assertRegex(bid["headers"]["Starttime"], r"^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{2} \d{4} \d{2}:\d{2}:\d{2} GMT[+-]\d{4}$")
                    self.assertTrue(bid["payload"]["oneClickBuy"])
                    self.assertEqual(bid["payload"]["auctionType"], "")
                self.assertTrue(all([step["status"] for step in row["steps"]] == ["success"] * 3 for row in run["results"]))

    def test_two_step_workflow_omits_over_and_sends_fixed_device_header(self):
        run = self.complete(self.service.start(self.config(workflow="auction_bid", bid={"token": "Bearer " + TEST_CREDENTIAL})))
        self.assertEqual(run["succeeded"], 1)
        self.assertEqual([entry["path"] for entry in self.server.captured], ["/internal/v1/auction", "/v1/bid"])
        self.assertEqual(self.server.captured[1]["headers"]["X-Device-Id"], backend.DEFAULT_DEVICE_ID)
        self.assertEqual(self.server.captured[1]["payload"]["tokenNo"], TEST_CREDENTIAL)

    def test_default_workflow_preserves_legacy_http_acceptance(self):
        self.server.replies[("/internal/v1/auction", "101")] = (200, {"status": 500, "detail": {"success": False}})
        config = self.config()
        config.pop("workflow")
        config.pop("bid")
        run = self.complete(self.service.start(config))
        self.assertEqual((run["workflow"], run["succeeded"]), ("auction_only", 1))
        self.assertEqual(len(self.server.captured), 1)
        self.assertEqual(len(run["results"][0]["steps"]), 1)

    def test_live_gate_requires_exact_creation_ack_and_skips_later_stages(self):
        cases = [
            {}, True, {"status": 201, "data": {"success": True, "auctionId": 101}},
            {"status": 200, "detail": {"success": True, "auctionId": 101}},
            {"status": 201, "detail": {"success": False, "auctionId": 101}},
            {"status": 201, "detail": {"auctionId": 101}},
            {"status": 201, "detail": {"success": True, "auctionId": 0}},
            {"status": 201, "detail": {"success": True, "auctionId": True}},
            {"status": 201, "detail": {"success": True, "requestedC24QuoteId": 101}},
            {"status": 201, "success": False, "detail": {"success": True, "auctionId": 101}},
            {"status": 201, "error": "failed", "detail": {"success": True, "auctionId": 101}},
            b"not-json",
        ]
        for body in cases:
            with self.subTest(body=body):
                self.server.captured.clear()
                self.server.replies[("/internal/v1/auction", "101")] = (200, body)
                run = self.complete(self.service.start(self.config(carIds=["101", "202"])))
                self.assertEqual((run["failed"], run["succeeded"]), (1, 1))
                self.assertEqual([step["status"] for step in run["results"][0]["steps"]], ["error", "skipped", "skipped"])
                self.assertEqual([(entry["path"], str(entry["payload"]["carId"])) for entry in self.server.captured], [
                    ("/internal/v1/auction", "101"), ("/internal/v1/auction", "202"),
                    ("/v1/bid", "202"), ("/v1/auction/trigger/over", "202"),
                ])

    def test_request_bid_gate_needs_real_auction_id_not_quote_id(self):
        for kind in ("ocb", "c2d"):
            for detail in ({"requestedC24QuoteId": 777}, {"auctionId": -1}, {}, {"auctionId": 123, "success": False}):
                with self.subTest(type=kind, detail=detail):
                    self.server.captured.clear()
                    self.server.replies[("/v1/requestBid", "101")] = (200, {"status": 201, "detail": detail})
                    run = self.complete(self.service.start(self.config(type=kind)))
                    self.assertEqual(run["failed"], 1)
                    self.assertEqual(len(self.server.captured), 1)
            self.server.replies[("/v1/requestBid", "101")] = (200, {"status": 201, "detail": {"auctionId": 123}})
            run = self.complete(self.service.start(self.config(type=kind)))
            self.assertEqual(run["succeeded"], 1)

    def test_positive_numeric_string_auction_id_confirms_live_and_request_bid(self):
        for kind, path in (("live", "/internal/v1/auction"), ("ocb", "/v1/requestBid"), ("c2d", "/v1/requestBid")):
            with self.subTest(type=kind):
                self.server.captured.clear()
                self.server.replies[(path, "101")] = (200, {
                    "status": 201, "detail": {"success": True, "auctionId": "000123"},
                })
                run = self.complete(self.service.start(self.config(type=kind)))
                self.assertEqual(run["succeeded"], 1)
                self.assertEqual([entry["path"] for entry in self.server.captured], [path, "/v1/bid", "/v1/auction/trigger/over"])

    def test_zero_negative_nonnumeric_boolean_or_float_auction_ids_do_not_unlock_bid(self):
        for kind, path in (("live", "/internal/v1/auction"), ("ocb", "/v1/requestBid"), ("c2d", "/v1/requestBid")):
            for auction_id in (0, "0", "000", "-1", "not-an-id", "1.5", " 123", True, 1.5):
                with self.subTest(type=kind, auctionId=auction_id):
                    self.server.captured.clear()
                    self.server.replies[(path, "101")] = (200, {
                        "status": 201, "detail": {"success": True, "auctionId": auction_id},
                    })
                    run = self.complete(self.service.start(self.config(type=kind)))
                    self.assertEqual(run["failed"], 1)
                    self.assertEqual(len(self.server.captured), 1)
                    self.assertEqual([step["status"] for step in run["results"][0]["steps"]], ["error", "skipped", "skipped"])

    def test_http_200_bid_failure_or_unknown_ack_never_triggers_over(self):
        for body in ({"detail": {"bidSuccess": False}}, {"detail": {}},
                     {"data": {"bidSuccess": True}}, {"detail": {"bidSuccess": "true"}},
                     {"status": 500, "detail": {"bidSuccess": True}},
                     {"success": False, "detail": {"bidSuccess": True}}):
            with self.subTest(body=body):
                self.server.captured.clear()
                self.server.replies[("/v1/bid", "101")] = (200, body)
                run = self.complete(self.service.start(self.config()))
                self.assertEqual(run["failed"], 1)
                self.assertEqual([step["status"] for step in run["results"][0]["steps"]], ["success", "error", "skipped"])
                self.assertEqual([entry["path"] for entry in self.server.captured], ["/internal/v1/auction", "/v1/bid"])

    def test_over_requires_literal_true_not_truthy_or_wrapped_values(self):
        for body in (False, 1, "true", {"detail": True}, {"success": True}, None):
            with self.subTest(body=body):
                self.server.replies[("/v1/auction/trigger/over", "101")] = (200, body)
                run = self.complete(self.service.start(self.config()))
                self.assertEqual(run["failed"], 1)
                self.assertEqual(run["results"][0]["steps"][2]["status"], "error")
                self.assertEqual(run["results"][0]["steps"][2]["statusCode"], 200)

    def test_http_failure_preserves_status_and_body_without_retry(self):
        self.server.replies[("/v1/bid", "101")] = (503, {"error": "temporarily unavailable"})
        run = self.complete(self.service.start(self.config()))
        step = run["results"][0]["steps"][1]
        self.assertEqual(step["statusCode"], 503)
        self.assertEqual(json.loads(step["response"]), {"error": "temporarily unavailable"})
        self.assertEqual(len(self.server.captured), 2)
        self.assertEqual(run["results"][0]["steps"][2]["status"], "skipped")

    def test_bid_redirect_is_not_followed(self):
        self.server.replies[("/v1/bid", "101")] = (307, {"message": "moved"})
        run = self.complete(self.service.start(self.config()))
        self.assertEqual(run["failed"], 1)
        self.assertEqual(len(self.server.captured), 2)
        self.assertEqual(run["results"][0]["steps"][1]["statusCode"], 307)

    def test_timeout_skips_later_steps_and_never_retries(self):
        self.server.delays[("/internal/v1/auction", "101")] = 1.2
        run = self.complete(self.service.start(self.config(timeoutSeconds=1)))
        self.assertEqual(run["failed"], 1)
        self.assertEqual(len(self.server.captured), 1)
        self.assertIn("outcome may be unknown", run["results"][0]["error"])
        self.assertEqual([step["status"] for step in run["results"][0]["steps"]], ["error", "skipped", "skipped"])

    def test_preview_and_dry_run_allow_empty_token_without_network(self):
        config = self.config(dryRun=True, bid={"token": ""})
        with mock.patch.object(backend.request, "build_opener", side_effect=AssertionError("No network")) as opener:
            preview = self.service.preview(config)
            run = self.complete(self.service.start(config))
        opener.assert_not_called()
        self.assertEqual([step["step"] for step in preview["requests"][0]["steps"]], ["auction", "bid", "over"])
        self.assertEqual([step["status"] for step in run["results"][0]["steps"]], ["simulated"] * 3)
        self.assertEqual((run["simulated"], run["succeeded"]), (1, 0))
        self.assertFalse(self.server.captured)

    def test_missing_real_token_rejects_before_first_auction(self):
        for token in ("", "  ", "Bearer", "bEaReR   "):
            with self.subTest(token=token), mock.patch.object(self.service, "_send") as send:
                with self.assertRaises(ValueError):
                    self.service.start(self.config(bid={"token": token}))
                send.assert_not_called()
        self.assertEqual(self.service.list_runs(), [])

    def test_validation_error_does_not_echo_credential_pasted_into_car_ids(self):
        with self.assertRaises(ValueError) as raised:
            self.service.preview(self.config(carIds=[TEST_CREDENTIAL]))
        self.assertNotIn(TEST_CREDENTIAL, str(raised.exception))
        self.assertNotIn(TEST_CREDENTIAL[:20], str(raised.exception))

    def test_bid_settings_validate_required_fields_types_and_header_controls(self):
        template = self.service.bootstrap()["presets"][0]["bidPayload"]
        for field in template:
            payload = dict(template)
            payload.pop(field)
            with self.subTest(missing=field), self.assertRaises(ValueError):
                self.service.preview(self.config(bid={"token": TEST_CREDENTIAL, "payload": payload}))
        for payload in (dict(template, oneClickBuy="true"), dict(template, bidAmount=True),
                        dict(template, bidAmount=float("nan")), dict(template, highestBidder=1)):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                self.service.preview(self.config(bid={"payload": payload}))
        for bid in ({"token": "fake\r\nInjected: bad"}, {"token": "contains space"},
                    {"token": 123}):
            with self.subTest(bid=bid), self.assertRaises(ValueError):
                self.service.preview(self.config(bid=bid))
        for delay in (-1, 61, True, float("nan"), 10 ** 1000):
            with self.subTest(stepDelaySeconds=delay), self.assertRaises(ValueError):
                self.service.preview(self.config(stepDelaySeconds=delay))

    def test_bid_business_flags_remain_unchanged_except_dynamic_fields(self):
        template = self.service.bootstrap()["presets"][0]["bidPayload"]
        payload = dict(template, carId="replace", auctionType="operator-value", bidAmount=650000,
                       highestBidder=True, isMaxBid=True, isParticipated=True,
                       oneClickBuy=False, applyHighestBidDnpLogic=False, utm_source="edited-source",
                       tokenNo="ignored-input-token")
        run = self.complete(self.service.start(self.config(bid={"token": TEST_CREDENTIAL, "payload": payload})))
        expected = dict(payload, carId=101, tokenNo=TEST_CREDENTIAL)
        self.assertEqual(self.server.captured[1]["payload"], expected)
        self.assertEqual(run["succeeded"], 1)

    def test_zero_or_negative_bid_amount_rejects_before_any_auction_call(self):
        template = self.service.bootstrap()["presets"][0]["bidPayload"]
        for amount in (0, -1, -0.5):
            config = self.config(bid={"token": TEST_CREDENTIAL, "payload": dict(template, bidAmount=amount)})
            with self.subTest(bidAmount=amount), mock.patch.object(self.service, "_send") as send:
                with self.assertRaisesRegex(ValueError, "greater than zero"):
                    self.service.preview(config)
                with self.assertRaisesRegex(ValueError, "greater than zero"):
                    self.service.start(config)
                send.assert_not_called()
        self.assertEqual(self.service.list_runs(), [])

    def test_start_time_is_fresh_at_bid_dispatch_and_raw_preview_is_immutable(self):
        class Clock(datetime):
            tick = 0

            @classmethod
            def now(cls, tz=None):
                if tz is not None:
                    return datetime.now(tz)
                cls.tick += 1
                return datetime(2026, 12, 29, 8) + timedelta(seconds=cls.tick)

        config = self.config()
        original = copy.deepcopy(config)
        with mock.patch.object(backend, "datetime", Clock):
            preview = self.service.preview(config)
            run = self.complete(self.service.start(config))
        self.assertNotEqual(preview["requests"][0]["steps"][1]["headers"]["startTime"], self.server.captured[1]["headers"]["Starttime"])
        self.assertEqual(config, original)
        self.assertEqual(run["succeeded"], 1)

    def test_secrets_are_redacted_before_preview_results_history_and_snapshots(self):
        extra_secret = "ignored-private-template-token"
        payload = dict(self.service.bootstrap()["presets"][0]["bidPayload"], tokenNo=extra_secret)
        config = self.config(bid={"token": "Bearer " + TEST_CREDENTIAL, "deviceId": TEST_DEVICE, "payload": payload})
        self.server.replies[("/v1/bid", "101")] = (200, {
            "detail": {"bidSuccess": True},
            "echo": {"Authorization": "Bearer " + TEST_CREDENTIAL, "tokenNo": TEST_CREDENTIAL,
                     "nested": [{"cookie": "server-session-value", "XDeviceId": TEST_DEVICE}]},
            "message": "echo " + TEST_CREDENTIAL + " and " + TEST_DEVICE + " and " + extra_secret,
        })
        preview = self.service.preview(config)
        started = self.service.start(config)
        final = self.complete(started)
        public = json.dumps([preview, started, final, self.service.list_runs(), self.service._runs])
        for value in (TEST_CREDENTIAL, TEST_DEVICE, extra_secret, "server-session-value"):
            self.assertNotIn(value, public)
        self.assertIn(backend.REDACTED, public)
        self.assertEqual(preview["requests"][0]["steps"][1]["headers"]["Authorization"], backend.REDACTED)
        self.assertEqual(preview["requests"][0]["steps"][1]["payload"]["tokenNo"], backend.REDACTED)
        self.assertEqual(self.service._executionConfigs, {})
        self.assertEqual(self.service._runSecrets, {})
        final["results"][0]["steps"][0]["request"]["payload"]["tp"] = -1
        self.assertEqual(self.service.get_run(final["id"])["results"][0]["steps"][0]["request"]["payload"]["tp"], 600000)

    def test_exception_and_plaintext_echo_cannot_expose_credentials(self):
        def fail(request_data, config):
            raise RuntimeError("echo " + TEST_CREDENTIAL + " " + TEST_DEVICE)

        with mock.patch.object(self.service, "_send", side_effect=fail) as send:
            final = self.complete(self.service.start(self.config()))
        public = json.dumps(final)
        self.assertNotIn(TEST_CREDENTIAL, public)
        self.assertNotIn(TEST_DEVICE, public)
        self.assertEqual(send.call_count, 1)
        self.assertEqual(final["failed"], 1)
        self.assertEqual(self.service._runSecrets, {})

    def test_cancel_interrupts_step_delay_and_skips_later_mutations(self):
        started = self.service.start(self.config(carIds=["101", "202"], stepDelaySeconds=60))
        self.wait_until(lambda: len(self.server.captured) == 1)
        before = time.monotonic()
        self.service.cancel(started["id"])
        final = self.complete(started)
        self.assertLess(time.monotonic() - before, 1)
        self.assertEqual(len(self.server.captured), 1)
        self.assertEqual((final["status"], final["processed"], final["remaining"], final["failed"]), ("cancelled", 1, 1, 1))
        self.assertEqual([step["status"] for step in final["results"][0]["steps"]], ["success", "skipped", "skipped"])
        self.assertTrue(final["results"][0]["cancelled"])

    def test_cancel_during_inflight_bid_finishes_bid_but_never_triggers_over(self):
        entered = threading.Event()
        release = threading.Event()
        calls = []

        def send(request_data, config):
            calls.append(request_data["url"])
            if request_data["url"].endswith("/v1/bid"):
                entered.set()
                release.wait(3)
                return 200, json.dumps({"detail": {"bidSuccess": True}}), None
            return 201, json.dumps(auction_ack()), None

        with mock.patch.object(self.service, "_send", side_effect=send):
            started = self.service.start(self.config())
            self.assertTrue(entered.wait(3))
            try:
                self.service.cancel(started["id"])
                snapshot = self.service.get_run(started["id"])
                self.assertEqual(snapshot["status"], "running")
                self.assertIn(started["id"], self.service._executionConfigs)
                self.assertIn(started["id"], self.service._runSecrets)
            finally:
                release.set()
            final = self.complete(started)
        self.assertEqual(len(calls), 2)
        self.assertEqual([step["status"] for step in final["results"][0]["steps"]], ["success", "success", "skipped"])
        self.assertEqual((final["status"], final["failed"]), ("cancelled", 1))
        self.assertEqual(self.service._executionConfigs, {})
        self.assertEqual(self.service._runSecrets, {})

    def test_pai_starts_bids_marks_over_then_resends_the_start_as_retail(self):
        for kind in ("ocb", "c2d"):
            with self.subTest(type=kind):
                self.server.captured.clear()
                run = self.complete(self.service.start(self.config(type=kind, workflow="auction_bid_over_pai")))
                self.assertEqual((run["succeeded"], run["failed"]), (1, 0))
                self.assertEqual([entry["path"] for entry in self.server.captured],
                                 ["/v1/requestBid", "/v1/bid", "/v1/auction/trigger/over", "/v1/requestBid"])
                start, pai = self.server.captured[0]["payload"], self.server.captured[3]["payload"]
                self.assertEqual((start["requestType"], pai["requestType"]), ("pll", "retail"))
                self.assertEqual(dict(start, requestType="retail"), pai)

    def test_pai_is_not_confirmed_without_a_quote_id_and_names_a_replacement_ocb(self):
        for detail, message in (({"auctionId": 999}, "started another OCB"), ({}, "did not confirm a raised PAI")):
            with self.subTest(detail=detail):
                self.server.pai_reply = {"status": 201, "detail": detail}
                run = self.complete(self.service.start(self.config(type="ocb", workflow="auction_bid_over_pai")))
                self.assertEqual(run["failed"], 1)
                self.assertEqual([step["status"] for step in run["results"][0]["steps"]],
                                 ["success", "success", "success", "error"])
                self.assertIn(message, run["results"][0]["error"])

    def test_pai_is_not_sent_when_mark_over_is_unconfirmed_and_never_runs_for_live(self):
        self.server.replies[("/v1/auction/trigger/over", "101")] = (200, False)
        run = self.complete(self.service.start(self.config(type="c2d", workflow="auction_bid_over_pai")))
        self.assertEqual([step["status"] for step in run["results"][0]["steps"]], ["success", "success", "error", "skipped"])
        self.assertEqual(len(self.server.captured), 3)
        self.server.captured.clear()
        with self.assertRaisesRegex(ValueError, "PAI is available only for OCB"):
            self.service.start(self.config(type="live", workflow="auction_bid_over_pai"))
        self.assertEqual(self.server.captured, [])

    def test_migrate_sends_the_documented_request_and_reports_refusals(self):
        path = "/v1/auction/migrate"
        self.server.replies[(path, "10010000001")] = (200, {"appointmentId": "10010000001", "sourceFlow": "GS_ASSURED", "resultantFlow": "C2D"})
        self.server.replies[(path, "10010000002")] = (400, {"status": 400, "message": "C2B movement is not allowed"})
        self.server.replies[(path, "10010000003")] = (200, {})
        items = [{"appointmentId": f"1001000000{n}", "price": price} for n, price in ((1, 380000), (2, 410000), (3, 95000), (1, 380000))]
        config = {"type": "migrate", "items": items, "baseUrl": self.base_url, "delaySeconds": 0, "session": {"token": TEST_CREDENTIAL}}
        preview = self.service.preview(config)
        self.assertEqual((preview["count"], preview["duplicateCount"]), (3, 1))
        run = self.complete(self.service.start(config))
        self.assertEqual((run["succeeded"], run["failed"]), (1, 2))
        first = self.server.captured[0]
        self.assertEqual((first["path"], first["payload"]), (path, {"appointmentId": "10010000001", "price": 380000, "sourceFlow": "GS_ASSURED"}))
        headers = {key.lower(): value for key, value in first["headers"].items()}
        self.assertEqual(headers["x-tenant"], "CATEGORY_PANEL")
        self.assertNotIn("authorization", headers)
        self.assertIn("C2B movement is not allowed", run["results"][1]["error"])
        self.assertIn("did not confirm the migration", run["results"][2]["error"])
        self.assertIn(b"Appointment ID", export_csv(run))

    def test_migrate_rejects_bad_input_before_any_request(self):
        good = "10010000001"
        for items, message in (([], "at least one appointment"), ([{"appointmentId": "455364", "price": 1}], "at least 10 digits"),
                               ([{"appointmentId": good, "price": 0}], "whole-number price"), ([{"appointmentId": good}], "whole-number price"),
                               ([{"appointmentId": good, "price": 1}, {"appointmentId": good, "price": 2}], "two different prices")):
            with self.subTest(items=items), self.assertRaisesRegex(ValueError, message):
                self.service.start({"type": "migrate", "items": items, "baseUrl": self.base_url})
        with self.assertRaises(ValueError):
            self.service.start(self.config(workflow="migrate_only"))
        self.assertEqual(self.server.captured, [])


if __name__ == "__main__":
    unittest.main()
