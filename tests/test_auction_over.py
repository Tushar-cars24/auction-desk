"""Auction over uses synthetic credentials and mocked listing/mutation transport."""
import copy
import io
import json
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import backend
import catalog
from app import export_csv

TOKEN = "auction-over-synthetic-session-token"
DEVICE = "auction-over-synthetic-device"


def car(value, appointment="999999"):
    return {"carInfo": {"carId": value, "appointmentId": appointment}}


def legacy(ids, total=None, page_size=2, other=False, **extra):
    detail = {"total": len(ids) if total is None else total, "page_size": page_size,
              "servedTimestamp": 1234567, "isLastPage": False,
              "other" if other else "filtered": {"cars": [car(value) for value in ids]}}
    detail.update(extra)
    return {"status": 200, "detail": detail}


def c2d(ids, page=0, total=None, page_size=10, envelope=None, **extra):
    count = len(ids) if total is None else total
    detail = {"cars": [car(value) for value in ids], "tabName": "c2d", "sessionTimestamp": 1234567,
              "pagination": {"currentPage": page, "pageSize": page_size, "totalCount": count,
                             "totalPages": (count + page_size - 1) // page_size, "nextCursor": None}}
    detail.update(extra)
    return {envelope: detail} if envelope else detail


def capi_c2d(filtered, other, page=0, total=None, timestamp=777777, envelope="data", clean=False):
    count = len(filtered) + len(other) if total is None else total
    detail = {"filtered": {"cars": [car(value) for value in filtered], "total": 3},
              "other": {"cars": [car(value) for value in other], "total": count - 3},
              "currentPage": page, "totalPages": (count + catalog.C2D_PAGE_LIMIT - 1) // catalog.C2D_PAGE_LIMIT,
              "totalCount": count, "sessionTimestamp": timestamp,
              "metaData": {"leadBanner": "synthetic-banner"}}
    if clean:
        for group in ("filtered", "other"):
            if not detail[group]["cars"]:
                del detail[group]["cars"]
    return {"SUCCESS": True, "status": 200, envelope: detail} if envelope else detail


class AuctionOverTests(unittest.TestCase):
    def setUp(self):
        self.service = backend.AuctionService()
        self.sent = []

    def tearDown(self):
        self.service.shutdown()

    def over(self, **extra):
        config = {"type": "over", "workflow": "over_only", "carIds": ["101", "202"],
                  "delaySeconds": 0, "session": {"token": TOKEN, "deviceId": DEVICE}}
        config.update(extra)
        return config

    def discover(self, **extra):
        data = {"source": "live", "session": {"token": TOKEN, "deviceId": DEVICE}}
        data.update(extra)
        return data

    def complete(self, run):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            result = self.service.get_run(run["id"])
            if result["status"] != "running":
                return result
            time.sleep(.002)
        self.fail("Mock run did not finish")

    def reply(self, body=True, status=200):
        def send(request, config):
            self.sent.append(copy.deepcopy(request))
            return status, json.dumps(body), None
        return send

    def test_manual_preview_and_dry_run_never_call_transport(self):
        with mock.patch.object(self.service, "_send") as send:
            preview = self.service.preview(self.over(carIds="00101, 101;202"))
            run = self.complete(self.service.start(self.over(dryRun=True)))
        send.assert_not_called()
        self.assertEqual(preview["carIds"], ["101", "202"])
        self.assertEqual(preview["duplicateCount"], 1)
        self.assertEqual(preview["requests"][0]["payload"], {"carId": 101})
        self.assertEqual(preview["requests"][0]["steps"][0]["step"], "over")
        self.assertEqual(run["simulated"], 2)
        self.assertNotIn(TOKEN, json.dumps(preview))

    def test_manual_over_without_token_supported_and_literal_true_required(self):
        with mock.patch.object(self.service, "_send", side_effect=self.reply(True)):
            run = self.complete(self.service.start(self.over(session={})))
        self.assertEqual(run["succeeded"], 2)
        for sent in self.sent:
            self.assertEqual(sent["url"], backend.BASE_URL + "/v1/auction/trigger/over")
            self.assertEqual(list(sent["payload"]), ["carId"])
            self.assertNotIn("Authorization", sent["headers"])

    def test_false_or_missing_over_ack_fails_but_next_car_continues(self):
        for body in (False, "true", {}, {"success": True}):
            with self.subTest(body=body), mock.patch.object(self.service, "_send", side_effect=self.reply(body)):
                run = self.complete(self.service.start(self.over()))
            self.assertEqual((run["processed"], run["failed"]), (2, 2))
            self.assertEqual([r["steps"][0]["status"] for r in run["results"]], ["error", "error"])

    def test_over_session_applied_and_redacted_in_history_preview_and_exports(self):
        with mock.patch.object(self.service, "_send", side_effect=self.reply(TOKEN)):
            run = self.complete(self.service.start(self.over()))
        self.assertEqual(self.sent[0]["headers"]["Authorization"], "Bearer " + TOKEN)
        self.assertEqual(self.sent[0]["headers"]["X-Device-Id"], backend.DEFAULT_DEVICE_ID)
        public = json.dumps([self.service.preview(self.over()), self.service.list_runs(), self.service.get_run(run["id"])])
        for secret in (TOKEN, DEVICE):
            self.assertNotIn(secret, public)
            self.assertNotIn(secret.encode(), export_csv(run))
        self.assertIn(b"over_only", export_csv(run))
        self.assertNotIn(run["id"], self.service._executionConfigs)

    def test_shared_session_wins_for_every_start_bid_and_over_call(self):
        for kind in ("live", "ocb", "c2d"):
            requests = []
            def send(req, config):
                requests.append(req)
                body = True if req["url"].endswith("/trigger/over") else {"status": 200, "detail": {"bidSuccess": True}} if req["url"].endswith("/v1/bid") else {"status": 201, "detail": {"success": True, "auctionId": 101}}
                return 200, json.dumps(body), None
            data = {"type": kind, "workflow": "auction_bid_over", "carIds": [101], "stepDelaySeconds": 0,
                    "session": {"token": "Bearer " + TOKEN, "deviceId": DEVICE},
                    "bid": {"token": "old-token", "deviceId": "old-device"},
                    "headers": {"authorization": "Bearer old-advanced", "x-device-id": "old-header-device", "Content-Type": "application/json"}}
            with mock.patch.object(self.service, "_send", side_effect=send):
                run = self.complete(self.service.start(data))
            self.assertEqual(run["succeeded"], 1)
            self.assertEqual(len(requests), 3)
            self.assertTrue(all(r["headers"]["Authorization"] == "Bearer " + TOKEN for r in requests))
            self.assertTrue(all(r["headers"]["X-Device-Id"] == backend.DEFAULT_DEVICE_ID for r in requests))
            self.assertTrue(all(sum(key.lower() == "x-device-id" for key in r["headers"]) == 1 for r in requests))
            self.assertTrue(all(sum(k.lower() == "authorization" for k in r["headers"]) == 1 for r in requests))
            self.assertEqual(requests[1]["payload"]["tokenNo"], TOKEN)

    def test_explicit_empty_session_token_clears_advanced_auth_and_legacy_bid(self):
        data = {"type": "live", "carIds": [101], "session": {"token": ""},
                "headers": {"Authorization": "Bearer old-advanced"}}
        preview = self.service.preview(data)
        self.assertNotIn("Authorization", preview["requests"][0]["headers"])
        data.update(workflow="auction_bid", bid={"token": "old-token"})
        with self.assertRaisesRegex(ValueError, "token"):
            self.service.start(data)
        self.assertEqual(self.service.list_runs(), [])

    def test_auction_over_rejects_other_workflow_invalid_source_and_invalid_session(self):
        for extra in ({"workflow": "auction_bid"}, {"overSource": []}, {"session": []}, {"session": {"token": "bad token"}}, {"carIds": [True]}):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                self.service.preview(self.over(**extra))

    def test_over_supports_bulk_above_original_thousand_but_enforces_cap(self):
        preview = self.service.preview(self.over(carIds=list(range(1, 1002))))
        self.assertEqual(preview["count"], 1001)
        with self.assertRaisesRegex(ValueError, "10000"):
            self.service.preview(self.over(carIds=list(range(1, 10002))))

    def test_listing_source_payloads_match_supplied_shapes_with_runtime_credentials(self):
        for source in ("live", "ocb", "c2d"):
            with self.subTest(source=source), mock.patch.object(self.service, "_send", side_effect=self.reply(c2d([101]) if source == "c2d" else legacy([101]))):
                self.service.discover(self.discover(source=source))
            sent = self.sent[-1]
            self.assertEqual(sent["headers"]["Authorization"], "Bearer " + TOKEN)
            self.assertEqual(sent["headers"]["X-Device-Id"], backend.DEFAULT_DEVICE_ID)
            self.assertEqual(sent["headers"]["versionCode"], "472")
            if source == "live":
                self.assertEqual(sent["payload"]["tab_name"], "bidding")
                self.assertEqual(sent["payload"]["source"], "live view")
                self.assertEqual(sent["payload"]["token"], TOKEN)
            elif source == "ocb":
                self.assertEqual(sent["payload"]["tab_name"], "ocb")
                self.assertEqual(sent["payload"]["token"], TOKEN)
            else:
                self.assertEqual(sent["payload"]["pagination"], {"page": 0, "offset": 0, "limit": 10})
                self.assertEqual(sent["payload"]["tabName"], "C2D")
                self.assertNotIn("token", sent["payload"])

    def test_legacy_all_pages_use_totals_not_unreliable_last_page_and_forward_metadata(self):
        def send(req, config):
            self.sent.append(copy.deepcopy(req))
            page = req["payload"]["page"]
            return 200, json.dumps(legacy([101, 202] if page == 1 else [303], total=3, other=True,
                                         isLastPage=True, auctionIdOffset="17")), None
        with mock.patch.object(self.service, "_send", side_effect=send):
            result = self.service.discover(self.discover())
        self.assertEqual(result["carIds"], ["101", "202", "303"])
        self.assertEqual(result["sources"], [{"type": "live", "count": 3, "pages": 2}])
        self.assertEqual(self.sent[1]["payload"]["served_time_stamp"], 1234567)
        self.assertEqual(self.sent[1]["payload"]["auction_id_offset"], "17")
        self.assertNotIn("999999", result["carIds"])

    def test_c2d_explicit_envelopes_and_zero_based_pagination(self):
        for envelope in (None, "detail", "data"):
            self.sent.clear()
            def send(req, config):
                self.sent.append(copy.deepcopy(req))
                page = req["payload"]["pagination"]["page"]
                return 200, json.dumps(c2d([101, 202] if page == 0 else [303], page=page, total=3, page_size=2, envelope=envelope)), None
            with mock.patch.object(self.service, "_send", side_effect=send):
                result = self.service.discover(self.discover(source="c2d"))
            self.assertEqual(result["count"], 3)
            self.assertEqual(self.sent[1]["payload"]["pagination"]["page"], 1)
            self.assertEqual(self.sent[1]["payload"]["sessionTimestamp"], 1234567)

    def test_all_sources_union_deduplicates_and_never_calls_over(self):
        def send(req, config):
            self.sent.append(req)
            p = req["payload"]
            body = c2d([303, 404]) if "tabName" in p else legacy([101, 202] if p["tab_name"] == "bidding" else [202, 303])
            return 200, json.dumps(body), None
        with mock.patch.object(self.service, "_send", side_effect=send):
            result = self.service.discover(self.discover(source="all"))
        self.assertEqual(result["carIds"], ["101", "202", "303", "404"])
        self.assertEqual(result["duplicateCount"], 2)
        self.assertTrue(result["complete"])
        self.assertEqual(len(self.sent), 3)
        self.assertTrue(all(not r["url"].endswith("/trigger/over") for r in self.sent))
        self.assertNotIn(TOKEN, json.dumps(result))

    def test_empty_catalog_succeeds_only_with_verified_zero_total(self):
        with mock.patch.object(self.service, "_send", side_effect=self.reply(legacy([], total=0))):
            result = self.service.discover(self.discover())
        self.assertEqual(result["count"], 0)
        with mock.patch.object(self.service, "_send", side_effect=self.reply(legacy([], total=2))):
            with self.assertRaisesRegex(ValueError, "before its total"):
                self.service.discover(self.discover())

    def test_discovery_requires_session_token_and_valid_source_before_transport(self):
        with mock.patch.object(self.service, "_send") as send:
            for extra in ({"session": {}}, {"source": []}, {"source": "manual"}, {"session": {"token": "a\nb"}}):
                with self.subTest(extra=extra), self.assertRaises(ValueError):
                    self.service.discover(self.discover(**extra))
        send.assert_not_called()

    def test_listing_device_is_fixed_for_missing_invalid_and_overridden_inputs(self):
        supplied = (None, "", "short", "unsafe/device", "device with spaces", "ünique-id", "a" * 129, False)
        def reply(req, config):
            self.sent.append(copy.deepcopy(req))
            body = c2d([]) if req["url"] == catalog.C2D_URL else legacy([])
            return 200, json.dumps(body), None
        for source in ("live", "ocb", "c2d", "all"):
            for device in supplied:
                self.sent.clear()
                session = {"token": TOKEN}
                if device is not None:
                    session["deviceId"] = device
                with self.subTest(source=source, device=device), mock.patch.object(self.service, "_send", side_effect=reply):
                    self.assertTrue(self.service.discover(self.discover(source=source, session=session))["complete"])
                self.assertTrue(all(req["headers"]["X-Device-Id"] == backend.DEFAULT_DEVICE_ID for req in self.sent))
        for device in supplied:
            with self.subTest(invalid_config=device), self.assertRaisesRegex(ValueError, "Device ID"):
                catalog.validate_listing_device("live", device)
        self.assertEqual(self.service.bootstrap()["defaults"]["deviceId"], backend.DEFAULT_DEVICE_ID)

    def test_c2d_uses_fixed_device_when_caller_omits_it(self):
        with mock.patch.object(self.service, "_send", side_effect=self.reply(c2d([101]))):
            result = self.service.discover(self.discover(source="c2d", session={"token": TOKEN}))
        self.assertEqual(result["carIds"], ["101"])
        self.assertEqual(self.sent[0]["headers"]["X-Device-Id"], backend.DEFAULT_DEVICE_ID)

    def test_listing_http_error_reports_source_endpoint_page_and_redacted_reason(self):
        body = {"message": "X-Device-Id is missing or invalid " + TOKEN,
                "data": {"detail": {"message": "device " + DEVICE, "code": 400,
                                     "request": {"value": "private-request-marker"}}},
                "headers": {"marker": "private-header-marker"},
                "stackTrace": "private-stack-marker"}
        with mock.patch.object(self.service, "_send", return_value=(400, json.dumps(body), "HTTP 400")):
            with self.assertRaises(ValueError) as caught:
                self.service.discover(self.discover())
        message = str(caught.exception)
        for expected in ("LIVE", "page 1", "HTTP 400", catalog.CATALOG_URL, "X-Device-Id is missing or invalid", "[REDACTED]"):
            self.assertIn(expected, message)
        for private in (TOKEN, DEVICE, "private-request-marker", "private-header-marker", "private-stack-marker"):
            self.assertNotIn(private, message)
        self.assertIsNone(self.service._discovery)

    def test_listing_error_details_are_redacted_before_clipping_and_skip_html(self):
        body = json.dumps({"message": "x" * 790 + TOKEN + " suffix"})
        detail = backend._listing_error_detail(body, {TOKEN, DEVICE})
        self.assertLessEqual(len(detail), 800)
        self.assertNotIn(TOKEN, detail)
        self.assertNotIn(TOKEN[:12], detail)
        self.assertEqual(backend._listing_error_detail("<html><body>private error page</body></html>", {TOKEN}), "")
        self.assertEqual(backend._listing_error_detail("Request denied: " + TOKEN, {TOKEN}), "Request denied: [REDACTED]")
        self.assertEqual(backend._listing_error_detail(json.dumps({"errors": [{"message": "Invalid device", "request": {"private": "hidden"}}]}), {TOKEN}), "Invalid device")

    def test_listing_errors_restrictions_and_unsupported_shapes_never_return_partial_ids(self):
        malformed = [
            {"status": 200, "detail": {"total": 0, "page_size": 2, "servedTimestamp": 0}},
            legacy([101], isListingRestricted=True), legacy([101], error="denied"),
            {"status": "200", "detail": legacy([101])["detail"]},
            legacy([101], page_size=0), legacy([101], total=-1), legacy([101, 101], total=2),
            {"status": 200, "detail": {"filtered": {"cars": [{"carInfo": {"appointmentId": 101}}]}, "total": 1, "page_size": 2, "servedTimestamp": 0}},
        ]
        with mock.patch.object(self.service, "_send") as send:
            for body in malformed:
                send.return_value = (200, json.dumps(body), None)
                with self.subTest(body=body), self.assertRaises(ValueError):
                    self.service.discover(self.discover())
        with mock.patch.object(self.service, "_send", return_value=(403, TOKEN, "echo " + TOKEN)):
            with self.assertRaises(ValueError) as exc:
                self.service.discover(self.discover())
        self.assertNotIn(TOKEN, str(exc.exception))
        self.assertIsNone(self.service._discovery)

    def test_incomplete_changed_duplicate_and_overfull_pages_are_rejected(self):
        second_pages = [legacy([], total=3), legacy([303], total=4), legacy([202], total=3), legacy([303, 404], total=3), legacy([303], total=3, page_size=3)]
        for second in second_pages:
            with self.subTest(second=second), mock.patch.object(self.service, "_send", side_effect=[(200, json.dumps(legacy([101, 202], total=3)), None), (200, json.dumps(second), None)]):
                with self.assertRaises(ValueError):
                    self.service.discover(self.discover())

    def test_c2d_unsupported_wrappers_cursors_and_pagination_fail_closed(self):
        ambiguous = c2d([101]); ambiguous["detail"] = copy.deepcopy(ambiguous)
        bad_cursor = c2d([101]); bad_cursor["pagination"]["nextCursor"] = "opaque"
        wrong_page = c2d([101], page=1)
        wrong_total = c2d([101]); wrong_total["pagination"]["totalPages"] = 99
        wrong_tab = c2d([101], tabName="ocb")
        invalid_tab = c2d([101], tabName=123)
        for body in ({"unknown": c2d([101])}, ambiguous, bad_cursor, wrong_page, wrong_total, wrong_tab, invalid_tab):
            with self.subTest(body=body), mock.patch.object(self.service, "_send", side_effect=self.reply(body)), self.assertRaises(ValueError):
                self.service.discover(self.discover(source="c2d"))

    def test_capi_c2d_grouped_flat_response_collects_all_eleven_cars_and_preserves_snapshot(self):
        def send(req, config):
            self.sent.append(copy.deepcopy(req))
            page = req["payload"]["pagination"]["page"]
            response = capi_c2d([101, 102, 103], list(range(104, 111)), total=11) if page == 0 else capi_c2d([], [111], page=1, total=11, clean=True)
            return 200, json.dumps(response), None
        with mock.patch.object(self.service, "_send", side_effect=send):
            result = self.service.discover(self.discover(source="c2d"))
        self.assertEqual(result["carIds"], [str(value) for value in range(101, 112)])
        self.assertEqual(result["sources"], [{"type": "c2d", "count": 11, "pages": 2}])
        self.assertTrue(result["complete"])
        self.assertEqual([req["payload"]["pagination"] for req in self.sent], [
            {"page": 0, "offset": 0, "limit": catalog.C2D_PAGE_LIMIT},
            {"page": 1, "offset": 0, "limit": catalog.C2D_PAGE_LIMIT}])
        self.assertEqual(self.sent[1]["payload"]["sessionTimestamp"], 777777)
        self.assertTrue(all(req["url"] == catalog.C2D_URL for req in self.sent))
        self.assertEqual(self.service.list_runs(), [])

    def test_capi_c2d_explicit_envelopes_ignore_rails_appointment_ids_and_global_group_totals(self):
        for envelope in (None, "detail", "data"):
            body = capi_c2d([101], [], envelope=envelope, clean=True)
            payload = body if envelope is None else body[envelope]
            payload["recommendations"] = {"cars": [car(999)]}
            # DLite can have a negative global other total; it does not describe this page.
            payload["filtered"]["total"] = 5
            payload["other"]["total"] = -4
            with self.subTest(envelope=envelope), mock.patch.object(self.service, "_send", side_effect=self.reply(body)):
                result = self.service.discover(self.discover(source="c2d"))
            self.assertEqual(result["carIds"], ["101"])
            self.assertEqual(result["count"], 1)

    def test_c2d_verified_empty_raw_and_grouped_responses_survive_bff_empty_array_cleanup(self):
        raw = c2d([]); del raw["cars"]
        grouped = capi_c2d([], [], clean=True)
        no_groups = capi_c2d([], [], clean=True)
        del no_groups["data"]["filtered"]; del no_groups["data"]["other"]
        for body in (raw, grouped, no_groups):
            with self.subTest(body=body), mock.patch.object(self.service, "_send", side_effect=self.reply(body)):
                result = self.service.discover(self.discover(source="c2d"))
            self.assertEqual(result["carIds"], [])
            self.assertTrue(result["complete"])

    def test_c2d_uppercase_success_failure_never_unlocks_a_listing(self):
        for value in (False, None, 1, "true"):
            body = capi_c2d([101], []); body["SUCCESS"] = value
            with self.subTest(value=value), mock.patch.object(self.service, "_send", side_effect=self.reply(body)), self.assertRaisesRegex(ValueError, "SUCCESS"):
                self.service.discover(self.discover(source="c2d"))
        body = capi_c2d([101], []); body["detail"] = {"SUCCESS": False}
        with mock.patch.object(self.service, "_send", side_effect=self.reply(body)), self.assertRaisesRegex(ValueError, "SUCCESS"):
            self.service.discover(self.discover(source="c2d"))

    def test_c2d_mixed_or_multiple_format_candidates_are_rejected(self):
        mixed = capi_c2d([101], [])["data"]; mixed.update(c2d([101]))
        split = capi_c2d([101], []); split["detail"] = c2d([202])
        malformed_candidate = capi_c2d([101], []); malformed_candidate["detail"] = {"cars": []}
        for body in (mixed, split, malformed_candidate, {"unknown": capi_c2d([101], [])["data"]}):
            with self.subTest(body=body), mock.patch.object(self.service, "_send", side_effect=self.reply(body)), self.assertRaises(ValueError):
                self.service.discover(self.discover(source="c2d"))

    def test_c2d_flat_metadata_and_grouped_ids_fail_closed_when_malformed(self):
        malformed = []
        for key, value in (("currentPage", 1), ("currentPage", True), ("totalPages", 2), ("totalCount", -1),
                           ("totalCount", "1"), ("sessionTimestamp", None), ("sessionTimestamp", 0)):
            body = capi_c2d([101], []); body["data"][key] = value; malformed.append(body)
        for key in ("currentPage", "totalPages", "totalCount", "sessionTimestamp"):
            body = capi_c2d([101], []); del body["data"][key]; malformed.append(body)
        missing_cars = capi_c2d([], [], total=1, clean=True); malformed.append(missing_cars)
        overfull = capi_c2d([], list(range(101, 112)), total=11); malformed.append(overfull)
        bad_group = capi_c2d([101], []); bad_group["data"]["filtered"] = []; malformed.append(bad_group)
        for rows in (None, {}, [{"carInfo": {"appointmentId": 101}}], [car(False)], [car(-1)]):
            body = capi_c2d([101], []); body["data"]["filtered"]["cars"] = rows; malformed.append(body)
        raw_missing = c2d([101]); del raw_missing["cars"]; malformed.append(raw_missing)
        for body in malformed:
            with self.subTest(body=body), mock.patch.object(self.service, "_send", side_effect=self.reply(body)), self.assertRaises(ValueError):
                self.service.discover(self.discover(source="c2d"))
        for page, body in ((0, capi_c2d([101], [], total=11)),
                           (1, capi_c2d([], [111, 112], page=1, total=11)),
                           (0, c2d([101], total=11)),
                           (1, c2d([111, 112], page=1, total=11))):
            with self.subTest(page=page, rows=body), self.assertRaisesRegex(ValueError, "row counts"):
                catalog.parse_page(body, "c2d", page)
        self.assertEqual(self.service.list_runs(), [])

    def test_c2d_later_page_errors_never_return_partial_or_changed_snapshot_ids(self):
        first = capi_c2d([], list(range(101, 111)), total=11)
        seconds = [capi_c2d([], [], page=1, total=11, clean=True),
                   capi_c2d([], [101], page=1, total=11),
                   capi_c2d([], [111], page=1, total=12),
                   capi_c2d([], [111], page=1, total=11, timestamp=888888)]
        for second in seconds:
            with self.subTest(second=second), mock.patch.object(self.service, "_send", side_effect=[(200, json.dumps(first), None), (200, json.dumps(second), None)]), self.assertRaises(ValueError):
                self.service.discover(self.discover(source="c2d"))
            self.assertIsNone(self.service._discovery)
        self.assertEqual(self.service.list_runs(), [])

    def test_limits_and_truncated_json_never_return_ready_list(self):
        for body in (legacy([101], total=10001),):
            with mock.patch.object(self.service, "_send", side_effect=self.reply(body)), self.assertRaisesRegex(ValueError, "10000"):
                self.service.discover(self.discover())
        with mock.patch.object(self.service, "_send", return_value=(200, '{"status":200', None)), self.assertRaisesRegex(ValueError, "valid JSON"):
            self.service.discover(self.discover())
        with self.assertRaisesRegex(ValueError, "size limit"):
            self.service._response_text(io.BytesIO(b"x" * 30), limit=20, strict=True)
        with mock.patch.object(catalog, "MAX_DISCOVERY_PAGES", 1), mock.patch.object(self.service, "_send", side_effect=self.reply(legacy([101, 202], total=3))):
            with self.assertRaisesRegex(ValueError, "page limit"):
                self.service.discover(self.discover())

    def test_cancel_discovery_and_session_shutdown_reject_partial_result_and_concurrent_mutation(self):
        for close in (False, True):
            if close:
                self.service = backend.AuctionService()
            entered, release = threading.Event(), threading.Event()
            failures = []
            def send(req, config):
                entered.set(); release.wait(2)
                return 200, json.dumps(legacy([101, 202], total=3)), None
            def discover():
                try: self.service.discover(self.discover())
                except Exception as exc: failures.append(exc)
            with mock.patch.object(self.service, "_send", side_effect=send):
                thread = threading.Thread(target=discover); thread.start(); self.assertTrue(entered.wait(1))
                with self.assertRaisesRegex(RuntimeError, "discovery"):
                    self.service.start(self.over(dryRun=True))
                with self.assertRaisesRegex(RuntimeError, "discovery"):
                    self.service.discover(self.discover())
                self.service.shutdown() if close else self.service.cancel_discovery()
                release.set(); thread.join(2)
            self.assertEqual(len(failures), 1)
            self.assertIn("stopped", str(failures[0]))
            self.assertIsNone(self.service._discovery)

    def test_running_batch_prevents_discovery(self):
        entered, release = threading.Event(), threading.Event()
        def send(req, config):
            entered.set(); release.wait(2)
            return 200, "true", None
        with mock.patch.object(self.service, "_send", side_effect=send):
            run = self.service.start(self.over())
            self.assertTrue(entered.wait(1))
            with self.assertRaisesRegex(RuntimeError, "batch is running"):
                self.service.discover(self.discover())
            release.set(); self.complete(run)


if __name__ == "__main__":
    unittest.main()
