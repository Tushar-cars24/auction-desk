"""Auction runner contract tests. All HTTP calls terminate at an in-process mock."""

from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from urllib.error import HTTPError, URLError


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import backend


LIVE_PAYLOAD = {
    "carId": None, "status": "instant_deal", "utm_source": "dealer_engine",
    "dealer_engine_user": "dealer", "startAuction": 1, "increaseTimer": 300,
    "tp": 600000, "skipValidationsList": ["VALIDATE_DUPLICATE_REG_NO"],
    "start_time": None,
}
BID_PAYLOAD = {
    "requestedC24Quote": 0, "carId": None, "requestType": "pll",
    "dealer_engine_user": "",
    "requestedC24QuoteStatus": "Request", "device_source": "visualization_panel",
    "ocbAcceptanceProbability": "", "requestedHb": 600000,
    "isCustomerOcb": True, "leadPrice": 5000,
}


class MockAuctionHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        payload = json.loads(body)
        self.server.captured.append({
            "path": self.path, "payload": payload, "headers": dict(self.headers),
        })
        status = self.server.statuses.get(payload["carId"], 201)
        response = json.dumps({"carId": payload["carId"], "status": status}).encode()
        content_type = "application/json"
        if self.server.filter_urllib_user_agent and self.headers.get("User-Agent", "").startswith("Python-urllib/"):
            status = 403
            response = b"error code: 1010"
            content_type = "text/plain"
        self.send_response(status)
        if 300 <= status < 400:
            self.send_header("Location", "/redirected")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)

    def log_message(self, *_):
        pass


class AuctionServiceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), MockAuctionHandler)
        cls.server.daemon_threads = True
        cls.server.captured = []
        cls.server.statuses = {}
        cls.server.filter_urllib_user_agent = False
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
        self.server.statuses.clear()
        self.server.filter_urllib_user_agent = False

    def tearDown(self):
        self.service.shutdown()

    def config(self, **overrides):
        config = {"type": "live", "carIds": ["123", "456"],
                  "baseUrl": self.base_url, "delaySeconds": 0}
        config.update(overrides)
        return config

    def wait_until(self, predicate, timeout=3):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = predicate()
            if value:
                return value
            time.sleep(0.005)
        self.fail("Timed out waiting for the local runner.")

    def complete(self, run):
        run_id = run["id"]
        return self.wait_until(lambda: (
            snapshot if (snapshot := self.service.get_run(run_id))["status"] != "running" else None
        ))

    def test_presets_apply_latest_bid_contract_with_empty_public_defaults(self):
        data = self.service.bootstrap()
        presets = {preset["id"]: preset for preset in data["presets"]}
        self.assertEqual(set(presets), {"live", "ocb", "c2d"})
        self.assertEqual(presets["live"]["payload"], LIVE_PAYLOAD)
        for kind in ("ocb", "c2d"):
            self.assertEqual(presets[kind]["payload"], BID_PAYLOAD)
            self.assertEqual(presets[kind]["endpoint"], "/v1/requestBid")
            self.assertEqual(presets[kind]["baseUrl"], "https://auction-service-stage.qac24svc.dev")
            self.assertEqual(presets[kind]["headers"], {
                "Content-Type": "application/json", "cache-control": "no-cache",
            })
        self.assertEqual(presets["live"]["endpoint"], "/internal/v1/auction")
        self.assertEqual(presets["live"]["baseUrl"], "https://auction-service-stage.qac24svc.dev")
        self.assertEqual(presets["live"]["headers"], {"Content-Type": "application/json"})
        self.assertEqual([presets[kind]["carIds"] for kind in ("live", "ocb", "c2d")], [[], [], []])
        self.assertTrue(data["defaults"]["verifyTls"])

    def test_default_routes_use_latest_bid_destination_without_browser_metadata(self):
        expected = {
            "live": "https://auction-service-stage.qac24svc.dev/internal/v1/auction",
            "ocb": "https://auction-service-stage.qac24svc.dev/v1/requestBid",
            "c2d": "https://auction-service-stage.qac24svc.dev/v1/requestBid",
        }
        with mock.patch.object(backend.request, "build_opener", side_effect=AssertionError("Preview must not authenticate or send requests")) as opener:
            for kind, url in expected.items():
                with self.subTest(type=kind):
                    preview = self.service.preview({"type": kind, "carIds": ["123"]})
                    request = preview["requests"][0]
                    self.assertEqual(request["url"], url)
                    self.assertFalse(any(name.lower() in {"token", "authorization", "cookie", "postman-token"}
                                         for name in request["headers"]))
                    self.assertNotIn("token", request["payload"])
                    if kind in ("ocb", "c2d"):
                        self.assertEqual(request["headers"], {
                            "Content-Type": "application/json", "cache-control": "no-cache",
                            "User-Agent": backend.USER_AGENT, "X-Device-Id": backend.REDACTED,
                        })
        opener.assert_not_called()
        defaults = self.service.bootstrap()["defaults"]
        self.assertEqual(defaults["baseUrl"], "https://auction-service-stage.qac24svc.dev")
        self.assertEqual(defaults["bidBaseUrl"], "https://auction-service-stage.qac24svc.dev")

    def test_each_auction_posts_expected_payload_to_fixed_endpoint(self):
        for kind, template, path in (
            ("live", LIVE_PAYLOAD, "/internal/v1/auction"),
            ("ocb", BID_PAYLOAD, "/v1/requestBid"),
            ("c2d", BID_PAYLOAD, "/v1/requestBid"),
        ):
            with self.subTest(type=kind):
                self.server.captured.clear()
                run = self.complete(self.service.start(self.config(type=kind)))
                self.assertEqual((run["succeeded"], run["failed"], run["processed"]), (2, 0, 2))
                self.assertEqual(len(self.server.captured), 2)
                for captured, car_id in zip(self.server.captured, ["123", "456"]):
                    self.assertEqual(captured["path"], path)
                    expected = dict(template, carId=car_id if kind == "live" else int(car_id))
                    if kind == "live":
                        timestamp = captured["payload"]["start_time"]
                        datetime.strptime(timestamp, "%Y-%m-%d %H:%M:%S")
                        expected["start_time"] = timestamp
                    self.assertEqual(captured["payload"], expected)
                    self.assertIs(type(captured["payload"]["carId"]), str if kind == "live" else int)
                    self.assertEqual(captured["headers"]["Content-Type"], "application/json")
                    self.assertFalse(any(name.lower() in {"token", "authorization", "cookie", "postman-token"}
                                         for name in captured["headers"]))
                    self.assertNotIn("token", captured["payload"])
                self.assertEqual([row["carId"] for row in run["results"]], ["123", "456"])
                self.assertEqual(run["results"][0]["statusCode"], 201)

    def test_bid_business_fields_remain_editable_and_car_id_is_numeric_at_dispatch(self):
        payload = dict(BID_PAYLOAD, carId="must-be-replaced", requestedC24Quote=200,
                       requestType="edited-request", dealer_engine_user="auction.operator@example.test",
                       requestedC24QuoteStatus="Edited", device_source="edited-panel",
                       ocbAcceptanceProbability="HIGH", requestedHb=725000,
                       isCustomerOcb=False, leadPrice=7500)
        for kind in ("ocb", "c2d"):
            with self.subTest(type=kind):
                self.server.captured.clear()
                config = self.config(type=kind, carIds=["00456321"], payload=payload)
                preview = self.service.preview(config)
                expected = dict(payload, carId=456321)
                self.assertEqual(preview["requests"][0]["payload"], expected)
                run = self.complete(self.service.start(config))
                self.assertEqual((run["processed"], run["succeeded"]), (1, 1))
                self.assertEqual(self.server.captured[0]["payload"], expected)
                self.assertIs(type(self.server.captured[0]["payload"]["carId"]), int)
                self.assertEqual(run["results"][0]["carId"], "456321")
        self.assertEqual(payload["carId"], "must-be-replaced")

    def test_live_timestamp_is_recreated_at_each_dispatch(self):
        class Clock(datetime):
            tick = 0

            @classmethod
            def now(cls, tz=None):
                if tz is not None:
                    return datetime.now(tz)
                cls.tick += 1
                return datetime(2026, 12, 11, 12) + timedelta(seconds=cls.tick)

        with mock.patch.object(backend, "datetime", Clock):
            preview = self.service.preview(self.config())
            run = self.complete(self.service.start(self.config()))
        timestamps = [row["request"]["payload"]["start_time"] for row in run["results"]]
        self.assertNotEqual(timestamps[0], timestamps[1])
        self.assertGreater(timestamps[0], preview["requests"][-1]["payload"]["start_time"])

    def test_default_client_identity_is_visible_in_every_preview(self):
        for kind in ("live", "ocb", "c2d"):
            with self.subTest(type=kind):
                preview = self.service.preview(self.config(type=kind, carIds=["123"]))
                user_agents = [(name, value) for name, value in preview["headers"].items()
                               if name.lower() == "user-agent"]
                self.assertEqual(user_agents, [("User-Agent", backend.USER_AGENT)])
                self.assertEqual(preview["requests"][0]["headers"], dict(preview["headers"], **{"X-Device-Id": backend.REDACTED}))

    def test_descriptive_client_identity_passes_gateway_for_every_auction_type(self):
        self.server.filter_urllib_user_agent = True
        for kind in ("live", "ocb", "c2d"):
            with self.subTest(type=kind):
                run = self.complete(self.service.start(self.config(type=kind, carIds=["123"])))
                self.assertEqual((run["succeeded"], run["failed"]), (1, 0))
                self.assertEqual(run["results"][0]["statusCode"], 201)
                self.assertEqual(run["results"][0]["request"]["headers"]["User-Agent"], backend.USER_AGENT)
                sent_headers = self.server.captured[-1]["headers"]
                self.assertEqual(sent_headers["User-Agent"], backend.USER_AGENT)
                self.assertFalse(any(name.lower() in {"token", "authorization"} for name in sent_headers))
        self.assertEqual(len(self.server.captured), 3)

    def test_custom_client_identity_is_preserved_without_duplicate_header(self):
        self.server.filter_urllib_user_agent = True
        config = self.config(carIds=["123"], headers={"uSeR-aGeNt": "InternalAuctionOperator/1.0"})
        preview = self.service.preview(config)
        user_agents = [value for name, value in preview["headers"].items() if name.lower() == "user-agent"]
        self.assertEqual(user_agents, ["InternalAuctionOperator/1.0"])
        run = self.complete(self.service.start(config))
        self.assertEqual(run["succeeded"], 1)
        self.assertEqual(self.server.captured[0]["headers"]["User-Agent"], "InternalAuctionOperator/1.0")

    def test_gateway_signature_rejection_keeps_body_and_never_retries(self):
        self.server.filter_urllib_user_agent = True
        run = self.complete(self.service.start(self.config(
            carIds=["123"], headers={"user-agent": "Python-urllib/3.12"},
        )))
        self.assertEqual((run["succeeded"], run["failed"], run["processed"]), (0, 1, 1))
        self.assertEqual(len(self.server.captured), 1)
        self.assertEqual(run["results"][0]["statusCode"], 403)
        self.assertEqual(run["results"][0]["response"], "error code: 1010")
        self.assertIn("HTTP 403", run["results"][0]["error"])

    def test_application_412_remains_a_distinct_api_error(self):
        self.server.filter_urllib_user_agent = True
        self.server.statuses["123"] = 412
        run = self.complete(self.service.start(self.config(carIds=["123"])))
        self.assertEqual((run["succeeded"], run["failed"]), (0, 1))
        self.assertEqual(len(self.server.captured), 1)
        result = run["results"][0]
        self.assertEqual(result["statusCode"], 412)
        self.assertEqual(json.loads(result["response"]), {"carId": "123", "status": 412})
        self.assertIn("HTTP 412", result["error"])

    def test_http_errors_keep_status_body_and_do_not_retry(self):
        self.server.statuses.update({"123": 400, "456": 503})
        run = self.complete(self.service.start(self.config()))
        self.assertEqual((run["succeeded"], run["failed"]), (0, 2))
        self.assertEqual(len(self.server.captured), 2)
        self.assertEqual([row["statusCode"] for row in run["results"]], [400, 503])
        for row in run["results"]:
            self.assertEqual(json.loads(row["response"])["carId"], row["carId"])
            self.assertIn(str(row["statusCode"]), row["error"])

    def test_post_redirect_is_not_followed(self):
        self.server.statuses["123"] = 307
        run = self.complete(self.service.start(self.config(carIds=["123"])))
        self.assertEqual([entry["path"] for entry in self.server.captured], ["/internal/v1/auction"])
        self.assertEqual(run["results"][0]["statusCode"], 307)
        self.assertEqual(run["failed"], 1)

    def test_http_error_body_read_failure_is_per_car_and_queue_continues(self):
        body = mock.Mock()
        body.closed = False
        body.read.side_effect = TimeoutError("error body stalled")
        failure = HTTPError(self.base_url, 503, "Service Unavailable", {}, body)
        accepted = mock.MagicMock()
        accepted.__enter__.return_value = accepted
        accepted.status = 201
        accepted.read.return_value = b'{"accepted": true}'
        opener = mock.Mock()
        opener.open.side_effect = [failure, accepted]
        with mock.patch.object(backend.request, "build_opener", return_value=opener):
            run = self.complete(self.service.start(self.config()))
        self.assertEqual((run["processed"], run["failed"], run["succeeded"]), (2, 1, 1))
        self.assertEqual(run["results"][0]["statusCode"], 503)
        self.assertIn("response body could not be read", run["results"][0]["error"])
        self.assertIn("TimeoutError", run["results"][0]["error"])
        self.assertEqual(opener.open.call_count, 2)

    def test_network_error_records_unknown_outcome_and_does_not_retry(self):
        opener = mock.Mock()
        opener.open.side_effect = URLError("connection interrupted")
        with mock.patch.object(backend.request, "build_opener", return_value=opener):
            run = self.complete(self.service.start(self.config(carIds=["123"])))
        self.assertEqual(opener.open.call_count, 1)
        self.assertIsNone(run["results"][0]["statusCode"])
        self.assertIn("outcome may be unknown", run["results"][0]["error"])

    def test_preview_and_dry_run_never_create_http_client(self):
        with mock.patch.object(backend.request, "build_opener", side_effect=AssertionError("Network forbidden")) as opener:
            self.service.bootstrap()
            self.service.preview(self.config())
            run = self.complete(self.service.start(self.config(dryRun=True)))
        opener.assert_not_called()
        self.assertEqual((run["simulated"], run["succeeded"], run["failed"]), (2, 0, 0))
        self.assertEqual([row["status"] for row in run["results"]], ["simulated", "simulated"])
        self.assertFalse(self.server.captured)

    def test_optional_bundled_certificate_augments_default_trust(self):
        config = self.service.preview(self.config(carIds=["123"]))
        for bundle_present, verify_tls in ((False, True), (True, True), (True, False)):
            with self.subTest(bundle_present=bundle_present, verify_tls=verify_tls), tempfile.TemporaryDirectory() as directory:
                certificate = Path(directory) / "cacert.pem"
                if bundle_present:
                    certificate.write_text("certificate fixture", encoding="utf-8")
                context = mock.Mock()
                opener = mock.Mock()
                opener.open.side_effect = URLError("test prevents network")
                config["verifyTls"] = verify_tls
                with mock.patch.object(backend, "__file__", str(Path(directory) / "backend.py")), \
                     mock.patch.object(backend.ssl, "create_default_context", return_value=context) as defaults, \
                     mock.patch.object(backend.request, "build_opener", return_value=opener):
                    self.service._send(config["requests"][0], config)
                defaults.assert_called_once_with()
                if bundle_present and verify_tls:
                    context.load_verify_locations.assert_called_once_with(cafile=str(certificate))
                else:
                    context.load_verify_locations.assert_not_called()
                if not verify_tls:
                    self.assertFalse(context.check_hostname)
                    self.assertEqual(context.verify_mode, backend.ssl.CERT_NONE)

    def test_ids_deduplicate_in_order_and_normalize_positive_integers(self):
        preview = self.service.preview(self.config(carIds="00123, 456\n123;789 456"))
        self.assertEqual(preview["carIds"], ["123", "456", "789"])
        self.assertEqual(preview["duplicateCount"], 2)
        self.assertEqual([row["payload"]["carId"] for row in preview["requests"]], ["123", "456", "789"])

    def test_invalid_ids_fail_before_network(self):
        for ids in ("", "0", "-1", "1.2", "1e3", "12oops", [True], [1.0], [None], {}, ["1"] * 1001):
            with self.subTest(ids=repr(ids)[:80]), self.assertRaises(ValueError):
                self.service.preview(self.config(carIds=ids))
        self.assertFalse(self.server.captured)

    def test_invalid_numeric_and_boolean_settings_are_rejected(self):
        for field, values in {
            "delaySeconds": [True, "1", None, -1, 61, float("nan"), float("inf"), 10 ** 1000],
            "timeoutSeconds": [False, "30", 0, 121, float("nan"), float("-inf"), 10 ** 1000],
            "verifyTls": [0, "false", None],
        }.items():
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    self.service.preview(self.config(**{field: value}))
        with self.assertRaises(ValueError):
            self.service.start(self.config(dryRun="true"))

    def test_api_origin_rejects_credentials_paths_and_insecure_remote_urls(self):
        for value in (
            "http://example.com", "ftp://example.com", "https://user:pass@example.com",
            "https://example.com/path", "https://example.com?secret=value",
            "https://example.com#fragment", "https://example.com\r\nx: y",
            "https://example.com:abc", "", None,
        ):
            with self.subTest(url=value), self.assertRaises(ValueError):
                self.service.preview(self.config(baseUrl=value))

    def test_header_validation_prevents_transport_overrides_and_injection(self):
        for headers in (
            [], {"Host": "example.com"}, {"Content-Length": "0"},
            {"Connection": "keep-alive"}, {"X-Test": "safe\r\nHost: evil"},
            {"X-Test": False}, {"Bad Header": "value"}, {1: "value"},
            {"X-Test": "one", "x-test": "two"}, {"Content-Type": "text/plain"},
        ):
            with self.subTest(headers=headers), self.assertRaises(ValueError):
                self.service.preview(self.config(headers=headers))
        preview = self.service.preview(self.config(headers={"X-Correlation-Id": "test"}))
        self.assertEqual(preview["headers"]["Content-Type"], "application/json")

    def test_bid_payload_requires_all_current_fields_and_valid_business_types(self):
        invalid = [[], {}]
        for field in BID_PAYLOAD:
            payload = dict(BID_PAYLOAD)
            payload.pop(field)
            invalid.append(payload)
        for field, values in {
            "isCustomerOcb": [1, "true"],
            "requestedHb": [True, "600000", float("nan"), 10 ** 1000],
            "requestedC24Quote": [False, "0"],
            "leadPrice": [True, "5000", float("inf")],
            "requestType": [None, 1],
            "dealer_engine_user": [[], False],
            "requestedC24QuoteStatus": [None, 1],
            "device_source": [False, 1],
            "ocbAcceptanceProbability": [None, 0],
        }.items():
            invalid.extend(dict(BID_PAYLOAD, **{field: value}) for value in values)
        for kind in ("ocb", "c2d"):
            for payload in invalid:
                with self.subTest(type=kind, payload=payload), self.assertRaises(ValueError):
                    self.service.preview(self.config(type=kind, payload=payload))

    def test_live_payload_still_validates_fields_and_recreates_dynamic_values(self):
        with self.assertRaises(ValueError):
            self.service.preview(self.config(payload=dict(LIVE_PAYLOAD, skipValidationsList=[123])))
        payload = dict(LIVE_PAYLOAD, carId="ignored", start_time="ignored", tp=700000)
        preview = self.service.preview(self.config(payload=payload))
        self.assertEqual(preview["requests"][0]["payload"]["carId"], "123")
        self.assertNotEqual(preview["requests"][0]["payload"]["start_time"], "ignored")
        self.assertEqual(preview["requests"][0]["payload"]["tp"], 700000)

    def test_snapshots_and_bootstrap_are_detached_from_internal_state(self):
        bootstrap = self.service.bootstrap()
        bootstrap["presets"][0]["payload"]["tp"] = -1
        self.assertEqual(self.service.bootstrap()["presets"][0]["payload"]["tp"], 600000)
        config = self.config(dryRun=True)
        run = self.complete(self.service.start(config))
        run["results"][0]["request"]["payload"]["tp"] = -1
        run["config"]["carIds"].append("999")
        stored = self.service.get_run(run["id"])
        self.assertEqual(stored["results"][0]["request"]["payload"]["tp"], 600000)
        self.assertEqual(stored["config"]["carIds"], ["123", "456"])
        listed = self.service.list_runs()
        listed[0]["results"].clear()
        self.assertEqual(len(self.service.get_run(run["id"])["results"]), 2)

    def test_one_active_batch_and_cancel_finishes_only_in_flight_request(self):
        entered = threading.Event()
        release = threading.Event()
        calls = []

        def blocked_send(request_data, config):
            calls.append(request_data["payload"]["carId"])
            entered.set()
            release.wait(2)
            return 201, "accepted", None

        with mock.patch.object(self.service, "_send", side_effect=blocked_send):
            run = self.service.start(self.config())
            self.assertTrue(entered.wait(2))
            try:
                with self.assertRaises(RuntimeError):
                    self.service.start(self.config(dryRun=True))
                self.service.cancel(run["id"])
                self.assertEqual(self.service.get_run(run["id"])["status"], "running")
            finally:
                release.set()
            final = self.complete(run)
        self.assertEqual(calls, ["123"])
        self.assertEqual((final["status"], final["processed"], final["remaining"]), ("cancelled", 1, 1))
        self.assertEqual(final["succeeded"], 1)

    def test_cancel_interrupts_delay_instead_of_waiting_for_next_request(self):
        run = self.service.start(self.config(dryRun=True, delaySeconds=60))
        self.wait_until(lambda: self.service.get_run(run["id"])["processed"] == 1)
        started = time.monotonic()
        self.service.cancel(run["id"])
        final = self.complete(run)
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual((final["status"], final["processed"]), ("cancelled", 1))

    def test_missing_batch_and_shutdown_are_reported(self):
        for operation in (self.service.get_run, self.service.cancel):
            with self.assertRaises(KeyError):
                operation("does-not-exist")
        self.service.shutdown()
        with self.assertRaises(RuntimeError):
            self.service.start(self.config(dryRun=True))


if __name__ == "__main__":
    unittest.main()
