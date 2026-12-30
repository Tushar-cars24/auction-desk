"""Auction runner: standard-library HTTP, validated batches, and no automatic retries.

The presets combine the supplied Live script and the latest RequestBid example.
Importing this module, loading presets, and previewing a batch never contacts the
Auction API.
"""

from __future__ import annotations

import copy
import json
import math
from pathlib import Path
import re
import ssl
import threading
import time
from datetime import datetime, timezone
from urllib import error, request
from urllib.parse import urlsplit, urlunsplit
import uuid

import catalog


BASE_URL = "https://auction-service-stage.qac24svc.dev"
BID_BASE_URL = BASE_URL
APP_VERSION = "1.3.2"
DEFAULT_DEVICE_ID = "b6f04e3e5b116af2"
USER_AGENT = f"AuctionDesk/{APP_VERSION}"
WORKFLOWS = {
    "over_only": ("Auction over", ("over",)),
    "migrate_only": ("Migrate GS to NGS", ("migrate",)),
    "auction_only": ("Auction only", ("auction",)),
    "auction_bid": ("Auction + bid", ("auction", "bid")),
    "auction_bid_over": ("Auction + bid + trigger over", ("auction", "bid", "over")),
    "auction_bid_over_pai": ("Auction + bid + trigger over + PAI", ("auction", "bid", "over", "pai")),
}
STEP_LABELS = {"auction": "Auction", "bid": "Place bid", "over": "Trigger auction over", "pai": "Raise PAI",
               "migrate": "Migrate GS to NGS"}
REDACTED = "[REDACTED]"
MAX_CARS = 1000
MAX_OVER_CARS = 10000
MAX_RESPONSE_BYTES = 256 * 1024
MAX_RETAINED_RUNS = 50
FORBIDDEN_HEADERS = {
    "host", "content-length", "connection", "transfer-encoding", "upgrade",
    "proxy-authorization", "proxy-connection", "trailer", "te", "expect",
}


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _finite_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        # Python accepts JSON integers too large for the floating point check.
        return False


def _sensitive_key(key):
    key = re.sub(r"[^a-z0-9]", "", str(key).lower())
    return "token" in key or "cookie" in key or key in {"auth", "authorization", "deviceid", "xdeviceid"}


def _secret_values(value):
    """Find credentials before normalization, including ignored tokenNo values."""
    found = set()
    if isinstance(value, dict):
        for key, item in value.items():
            if _sensitive_key(key) and isinstance(item, str) and item:
                found.add(item)
                if item.lower().startswith("bearer ") and item[7:].strip():
                    found.add(item[7:].strip())
            found.update(_secret_values(item))
    elif isinstance(value, list):
        for item in value:
            found.update(_secret_values(item))
    return found


def _redact(value, secrets=()):
    """Sanitize before storage, so exports/history never need raw credentials."""
    if isinstance(value, dict):
        return {key: REDACTED if _sensitive_key(key) else _redact(item, secrets)
                for key, item in value.items()}
    if isinstance(value, list):
        return [_redact(item, secrets) for item in value]
    if isinstance(value, tuple):
        return tuple(_redact(item, secrets) for item in value)
    if isinstance(value, str):
        # API response text may itself contain nested JSON credential fields.
        stripped = value.lstrip()
        if stripped.startswith(("{", "[")):
            try:
                parsed = json.loads(value)
                sanitized = _redact(parsed, secrets)
                if parsed != sanitized:
                    value = json.dumps(sanitized, ensure_ascii=True)
            except (ValueError, TypeError, RecursionError):
                pass
        for secret in sorted(secrets, key=len, reverse=True):
            if secret:
                value = value.replace(secret, REDACTED)
        return value
    return copy.deepcopy(value)


def _listing_error_detail(response, secrets):
    """Select diagnostic fields only, redacting before any display truncation."""
    sanitized = _redact(response if isinstance(response, str) else "", secrets)
    try:
        body = json.loads(sanitized)
    except (ValueError, TypeError, RecursionError):
        body = None
    parts = []

    def primitive(value):
        if isinstance(value, str) and value.strip():
            parts.append(value)
        elif _finite_number(value):
            parts.append(str(value))

    def fields(value, depth=0):
        if depth > 3:
            return
        if isinstance(value, dict):
            for key in ("message", "error", "title", "detail", "code"):
                item = value.get(key)
                if isinstance(item, (dict, list)) and key in {"error", "detail"}:
                    fields(item, depth + 1)
                else:
                    primitive(item)
            if isinstance(value.get("data"), dict):
                fields(value["data"], depth + 1)
            if "errors" in value:
                fields(value["errors"], depth + 1)
        elif isinstance(value, list):
            for item in value[:10]:
                fields(item, depth + 1)
        else:
            primitive(value)

    if body is not None:
        fields(body)
    elif sanitized.strip() and not sanitized.lstrip().startswith(("{", "[")):
        parts.append(sanitized)
    # Error pages and stack traces are not useful, safe application messages.
    parts = [part for part in parts if not re.search(r"<!doctype|</?[a-z][^>]*>|(?:^|\n)\s*at\s+[\w.$]+\(", part, re.IGNORECASE)]
    detail = " ".join(dict.fromkeys(" ".join(part.split()) for part in parts))
    # The full response has already been sanitized; mask generic Bearer values too.
    detail = re.sub(r"(?i)\bBearer\s+[^\s,;]+", "Bearer [REDACTED]", detail)
    return detail[:797] + "..." if len(detail) > 800 else detail


class _NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Starting an auction is a mutation: never replay a POST at another URL.
        return None


class AuctionService:
    def __init__(self, presets_path=None):
        path = Path(presets_path) if presets_path else Path(__file__).with_name("presets.json")
        self._presets = json.loads(path.read_text(encoding="utf-8"))
        self._by_type = {preset["id"]: preset for preset in self._presets}
        self._runs = {}
        self._cancellations = {}
        self._executionConfigs = {}
        self._runSecrets = {}
        self._lock = threading.RLock()
        self._closed = False
        self._discovery = None

    def bootstrap(self):
        return {
            "presets": copy.deepcopy(self._presets),
            "defaults": {
                "baseUrl": BASE_URL,
                "bidBaseUrl": BID_BASE_URL,
                "delaySeconds": 1,
                "stepDelaySeconds": 1,
                "timeoutSeconds": 30,
                "verifyTls": True,
                "deviceId": DEFAULT_DEVICE_ID,
            },
            "runtime": {"version": APP_VERSION},
        }

    @staticmethod
    def _number(value, name, lower, upper):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"{name} must be a number between {lower} and {upper}.")
        if not _finite_number(value) or not lower <= value <= upper:
            raise ValueError(f"{name} must be between {lower} and {upper}.")
        return value

    @staticmethod
    def _car_ids(raw, limit=MAX_CARS):
        if isinstance(raw, str):
            values = [value for value in re.split(r"[\s,;]+", raw.strip()) if value]
        elif isinstance(raw, list):
            values = raw
        else:
            raise ValueError("Car IDs must be a list or comma, space, or line separated text.")
        if not values:
            raise ValueError("Enter at least one car ID.")
        if len(values) > limit:
            raise ValueError(f"A batch can contain at most {limit} car IDs.")
        unique = []
        seen = set()
        for value in values:
            if isinstance(value, bool) or not isinstance(value, (str, int)):
                raise ValueError("Every car ID must be a positive integer.")
            value = str(value).strip()
            if not re.fullmatch(r"[0-9]{1,20}", value) or int(value) <= 0:
                raise ValueError("Invalid car ID. Use positive integers only.")
            value = str(int(value))
            if value not in seen:
                seen.add(value)
                unique.append(value)
        return unique, len(values) - len(unique)

    @staticmethod
    def _base_url(value):
        if not isinstance(value, str) or not value.strip():
            raise ValueError("Enter an API base URL.")
        value = value.strip().rstrip("/")
        if any(ord(char) < 33 or ord(char) == 127 for char in value):
            raise ValueError("The API base URL cannot contain whitespace or control characters.")
        try:
            parsed = urlsplit(value)
            _ = parsed.port
        except ValueError as exc:
            raise ValueError("Enter a valid API base URL.") from exc
        if not parsed.hostname or parsed.username is not None or parsed.password is not None:
            raise ValueError("The API base URL needs a host and cannot include credentials.")
        if parsed.path or parsed.query or parsed.fragment:
            raise ValueError("Use only the API origin, such as https://auction-service-stage.qac24svc.dev.")
        if parsed.scheme != "https":
            if parsed.scheme != "http" or parsed.hostname.lower() not in {"localhost", "127.0.0.1", "::1"}:
                raise ValueError("Use HTTPS for the API. HTTP is allowed only for local testing.")
        return urlunsplit((parsed.scheme, parsed.netloc, "", "", ""))

    @staticmethod
    def _headers(value):
        if not isinstance(value, dict):
            raise ValueError("Headers must be a JSON object.")
        normalized = {}
        names = set()
        for key, item in value.items():
            if not isinstance(key, str) or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", key):
                raise ValueError("Header names must be valid HTTP field names.")
            name = key.lower()
            if name in FORBIDDEN_HEADERS:
                raise ValueError(f"The {key} header is managed by the HTTP client.")
            if name in names:
                raise ValueError(f"Header {key} is repeated with different letter case.")
            if not isinstance(item, str) or any(ord(char) < 32 or ord(char) == 127 for char in item):
                raise ValueError(f"Header {key} must be text without control characters.")
            try:
                item.encode("latin-1")
            except UnicodeEncodeError as exc:
                raise ValueError(f"Header {key} contains unsupported characters.") from exc
            if name == "content-type" and item.lower().split(";")[0].strip() != "application/json":
                raise ValueError("Content-Type must be application/json.")
            names.add(name)
            normalized[key] = item
        if "content-type" not in names:
            normalized["Content-Type"] = "application/json"
        # urllib's default Python-urllib signature is rejected by the staging
        # edge with HTTP 403 / Cloudflare 1010. Identify this client explicitly,
        # and include the effective header in previews and recorded requests.
        if "user-agent" not in names:
            normalized["User-Agent"] = USER_AGENT
        return normalized

    @staticmethod
    def _payload(value, template):
        if not isinstance(value, dict):
            raise ValueError("Payload must be a JSON object.")
        missing = set(template) - set(value)
        if missing:
            raise ValueError("Payload is missing required fields: " + ", ".join(sorted(missing)) + ".")
        # Validate business field types while leaving values editable. Dynamic fields
        # are overwritten for each car rather than accepted from user JSON.
        for key, default in template.items():
            if default is None:
                continue
            item = value[key]
            if isinstance(default, bool):
                valid = isinstance(item, bool)
            elif isinstance(default, (int, float)):
                valid = _finite_number(item)
            else:
                valid = isinstance(item, type(default))
            if not valid:
                raise ValueError(f"Payload field {key} must be {type(default).__name__}.")
        if any(not isinstance(item, str) for item in value.get("skipValidationsList", [])):
            raise ValueError("skipValidationsList must contain only strings.")
        try:
            encoded = json.dumps(value, allow_nan=False)
        except (ValueError, TypeError) as exc:
            raise ValueError("Payload must contain valid finite JSON values.") from exc
        if len(encoded.encode("utf-8")) > 128 * 1024:
            raise ValueError("Payload is too large (maximum 128 KB).")
        return copy.deepcopy(value)

    @staticmethod
    def _request_for(config, car_id):
        payload = copy.deepcopy(config["payload"])
        # The latest RequestBid contract uses a JSON number. The Live script
        # continues to send its string ID; queue/result IDs stay normalized text.
        payload["carId"] = car_id if config["type"] == "live" else int(car_id)
        if config["type"] == "live":
            payload["start_time"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        return {
            "carId": car_id,
            "url": config["baseUrl"] + config["endpoint"],
            "headers": AuctionService._shared_headers(config["headers"], config),
            "payload": payload,
        }

    @staticmethod
    def _credential(value, name, required=False, bearer=False):
        if not isinstance(value, str):
            raise ValueError(f"{name} must be text.")
        if any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError(f"{name} cannot contain control characters.")
        value = value.strip()
        if bearer:
            value = re.sub(r"^Bearer(?: +|$)", "", value, count=1, flags=re.IGNORECASE).strip()
            if value and (not value.isascii() or any(char.isspace() for char in value)):
                raise ValueError(f"{name} must be a single token with an optional Bearer prefix.")
        try:
            value.encode("latin-1")
        except UnicodeEncodeError as exc:
            raise ValueError(f"{name} contains unsupported characters.") from exc
        if len(value) > 16384:
            raise ValueError(f"{name} is too long.")
        if required and not value:
            raise ValueError("Enter the bid bearer token before starting this workflow.")
        return value

    @staticmethod
    def _session(data):
        session = data.get("session", {})
        if not isinstance(session, dict):
            raise ValueError("Session settings must be a JSON object.")
        result = {"deviceId": DEFAULT_DEVICE_ID}
        if "token" in session:
            result["token"] = AuctionService._credential(session["token"], "Session token", bearer=True)
        return result

    @staticmethod
    def _shared_headers(headers, config):
        headers = copy.deepcopy(headers)
        session = config.get("session", {})
        if "token" in session:
            headers = {key: value for key, value in headers.items() if key.lower() != "authorization"}
            if session["token"]:
                headers["Authorization"] = "Bearer " + session["token"]
        if "deviceId" in session:
            headers = {key: value for key, value in headers.items() if key.lower() != "x-device-id"}
            if session["deviceId"]:
                headers["X-Device-Id"] = session["deviceId"]
        return headers

    def _normalize_over(self, data):
        workflow = data.get("workflow", "over_only")
        if workflow != "over_only":
            raise ValueError("Auction over supports only the mark-over operation.")
        source = data.get("overSource", "manual")
        if not isinstance(source, str) or source not in {"manual", "live", "ocb", "c2d", "all"}:
            raise ValueError("Choose Manual, Live, OCB, Touch & Buy, or All auction over.")
        ids, duplicates = self._car_ids(data.get("carIds", ""), MAX_OVER_CARS)
        tls = data.get("verifyTls", True)
        if not isinstance(tls, bool):
            raise ValueError("verifyTls must be true or false.")
        return {
            "type": "over", "name": "Auction over", "endpoint": "/v1/auction/trigger/over",
            "count": len(ids), "duplicateCount": duplicates, "workflow": "over_only",
            "workflowLabel": WORKFLOWS["over_only"][0], "overSource": source, "carIds": ids,
            "baseUrl": self._base_url(data.get("baseUrl", BASE_URL)),
            "delaySeconds": self._number(data.get("delaySeconds", 1), "Request delay", 0, 60),
            "stepDelaySeconds": 0,
            "timeoutSeconds": self._number(data.get("timeoutSeconds", 30), "Timeout", 1, 120),
            "verifyTls": tls,
            "session": self._session(data),
            "headers": self._headers({"Content-Type": "application/json"}), "payload": {},
        }

    @staticmethod
    def _migrate_items(raw):
        if not isinstance(raw, list) or not raw:
            raise ValueError("Enter at least one appointment ID.")
        if len(raw) > MAX_CARS:
            raise ValueError(f"A batch can contain at most {MAX_CARS} appointment IDs.")
        prices = {}
        for item in raw:
            item = item if isinstance(item, dict) else {}
            appointment_id, price = item.get("appointmentId"), item.get("price")
            if not isinstance(appointment_id, str) or not re.fullmatch(r"[1-9][0-9]{9,19}", appointment_id):
                raise ValueError("Every appointment ID must be a number of at least 10 digits.")
            if isinstance(price, bool) or not isinstance(price, int) or not 1 <= price <= 2147483647:
                raise ValueError(f"Enter a positive whole-number price for appointment {appointment_id}.")
            if prices.get(appointment_id, price) != price:
                raise ValueError(f"Appointment {appointment_id} is listed with two different prices.")
            prices[appointment_id] = price
        return prices, len(raw) - len(prices)

    def _normalize_migrate(self, data):
        if data.get("workflow", "migrate_only") != "migrate_only":
            raise ValueError("GS to NGS migrate supports only the migrate operation.")
        tls = data.get("verifyTls", True)
        if not isinstance(tls, bool):
            raise ValueError("verifyTls must be true or false.")
        prices, duplicates = self._migrate_items(data.get("items"))
        return {
            "type": "migrate", "name": "GS to NGS migrate", "endpoint": "/v1/auction/migrate",
            "count": len(prices), "duplicateCount": duplicates, "workflow": "migrate_only",
            "workflowLabel": WORKFLOWS["migrate_only"][0], "carIds": list(prices), "prices": prices,
            "baseUrl": self._base_url(data.get("baseUrl", BASE_URL)),
            "delaySeconds": self._number(data.get("delaySeconds", 1), "Request delay", 0, 60),
            "stepDelaySeconds": 0,
            "timeoutSeconds": self._number(data.get("timeoutSeconds", 30), "Timeout", 1, 120),
            "verifyTls": tls,
            # The migrate API takes no login, so the session token is never sent to it.
            "session": self._session({}),
            "headers": self._headers({"Content-Type": "application/json", "x-tenant": "CATEGORY_PANEL"}),
        }

    def _normalize(self, data, require_token=False):
        if not isinstance(data, dict):
            raise ValueError("Request body must be a JSON object.")
        if data.get("type") == "migrate":
            return self._normalize_migrate(data)
        if data.get("type") == "over":
            return self._normalize_over(data)
        type_id = data.get("type")
        if not isinstance(type_id, str) or type_id not in self._by_type:
            raise ValueError("Choose Live, OCB, or Touch & Buy (C2D).")
        preset = self._by_type[type_id]
        car_ids, duplicate_count = self._car_ids(data.get("carIds", ""))
        verify_tls = data.get("verifyTls", True)
        if not isinstance(verify_tls, bool):
            raise ValueError("verifyTls must be true or false.")
        workflow = data.get("workflow", "auction_only")
        if not isinstance(workflow, str) or workflow not in WORKFLOWS or workflow in {"over_only", "migrate_only"}:
            raise ValueError("Choose auction only, auction + bid, or auction + bid + trigger over.")
        if workflow == "auction_bid_over_pai" and type_id not in {"ocb", "c2d"}:
            raise ValueError("PAI is available only for OCB and Touch & Buy (C2D).")
        config = {
            "type": type_id,
            "session": self._session(data),
            "name": preset["name"],
            "endpoint": preset["endpoint"],
            "count": len(car_ids),
            "duplicateCount": duplicate_count,
            "workflow": workflow,
            "workflowLabel": WORKFLOWS[workflow][0],
            "carIds": car_ids,
            "baseUrl": self._base_url(data.get("baseUrl", preset["baseUrl"])),
            "delaySeconds": self._number(data.get("delaySeconds", 1), "Request delay", 0, 60),
            "stepDelaySeconds": self._number(data.get("stepDelaySeconds", 1), "Step delay", 0, 60),
            "timeoutSeconds": self._number(data.get("timeoutSeconds", 30), "Timeout", 1, 120),
            "verifyTls": verify_tls,
            "headers": self._headers(data.get("headers", preset["headers"])),
            "payload": self._payload(data.get("payload", preset["payload"]), preset["payload"]),
        }
        if workflow != "auction_only":
            bid = data.get("bid", {})
            if not isinstance(bid, dict):
                raise ValueError("Bid settings must be a JSON object.")
            template = preset["bidPayload"]
            config["bid"] = {
                "token": self._credential(config["session"].get("token", bid.get("token", "")), "Bid bearer token", required=require_token, bearer=True),
                "deviceId": self._credential(config["session"].get("deviceId", bid.get("deviceId", "")), "Bid device ID"),
                "payload": self._payload(bid.get("payload", template), template),
            }
            if config["bid"]["payload"]["bidAmount"] <= 0:
                raise ValueError("Bid amount must be greater than zero before starting this workflow.")
        return config

    def _step_request(self, config, car_id, step):
        if step == "migrate":
            return {"carId": car_id, "url": config["baseUrl"] + config["endpoint"],
                    "headers": self._shared_headers(config["headers"], config),
                    "payload": {"appointmentId": car_id, "price": config["prices"][car_id], "sourceFlow": "GS_ASSURED"}}
        if step == "auction":
            return self._request_for(config, car_id)
        if step == "pai":
            request_data = self._request_for(config, car_id)
            request_data["payload"]["requestType"] = "retail"
            return request_data
        if step == "bid":
            bid = config["bid"]
            payload = copy.deepcopy(bid["payload"])
            payload["carId"] = int(car_id)
            payload["tokenNo"] = bid["token"]
            headers = {
                "Accept": "application/json, text/plain, */*",
                "Content-Type": "application/json",
                "Authorization": "Bearer " + bid["token"],
                "utm_source": "android",
                "versionCode": "472",
                "deviceTimeZone": "Asia/Calcutta",
                "startTime": datetime.now().astimezone().strftime("%a %b %d %Y %H:%M:%S GMT%z"),
            }
            if bid["deviceId"]:
                headers["X-Device-Id"] = bid["deviceId"]
            return {"carId": car_id, "url": config["baseUrl"] + "/v1/bid",
                    "headers": self._shared_headers(self._headers(headers), config), "payload": payload}
        return {"carId": car_id, "url": config["baseUrl"] + "/v1/auction/trigger/over",
                "headers": self._shared_headers(self._headers({"Content-Type": "application/json"}), config), "payload": {"carId": int(car_id)}}

    def cancel_discovery(self):
        with self._lock:
            cancelled = self._discovery is not None
            if cancelled:
                self._discovery.set()
            return {"cancelled": cancelled}

    def discover(self, data):
        if not isinstance(data, dict):
            raise ValueError("Listing settings must be a JSON object.")
        secrets = _secret_values(data)
        session = self._session(data)
        secrets |= _secret_values(session)
        if not session.get("token"):
            raise ValueError("Enter the shared session token before fetching auctions.")
        source = data.get("source")
        if not isinstance(source, str) or source not in {"live", "ocb", "c2d", "all"}:
            raise ValueError("Choose Live, OCB, Touch & Buy, or All auctions to fetch.")
        catalog.validate_listing_device(source, session.get("deviceId"))
        verify_tls = data.get("verifyTls", True)
        if not isinstance(verify_tls, bool):
            raise ValueError("verifyTls must be true or false.")
        config = {
            "session": session, "verifyTls": verify_tls,
            "timeoutSeconds": self._number(data.get("timeoutSeconds", 30), "Timeout", 1, 120),
            "_responseLimit": catalog.MAX_LISTING_RESPONSE_BYTES, "_strictResponseSize": True,
        }
        event = threading.Event()
        with self._lock:
            if self._closed:
                raise RuntimeError("The dashboard is shutting down.")
            if self._discovery is not None:
                raise RuntimeError("Another catalog discovery is active.")
            if any(run["status"] == "running" for run in self._runs.values()):
                raise RuntimeError("A batch is running. Finish or stop it before fetching auctions.")
            self._discovery = event
        try:
            ids, seen, sources = [], set(), []
            duplicate_count = 0
            for kind in (("live", "ocb", "c2d") if source == "all" else (source,)):
                source_ids, raw_count, total, page_size = set(), 0, None, None
                metadata, pages = {}, 0
                page = 0 if kind == "c2d" else 1
                timestamp = int(time.time())
                while True:
                    if event.is_set():
                        raise ValueError("Auction discovery was stopped; no partial list was accepted.")
                    if pages >= catalog.MAX_DISCOVERY_PAGES:
                        raise ValueError("Listing exceeded the page limit; no partial list was accepted.")
                    url, payload = catalog.listing_request(kind, page, session["token"], timestamp, metadata)
                    headers = self._shared_headers(self._headers({
                        "Accept": "application/json, text/plain, */*", "Content-Type": "application/json",
                        "utm_source": "android", "versionCode": "472", "deviceTimeZone": "Asia/Calcutta",
                        "startTime": datetime.now().astimezone().strftime("%a %b %d %Y %H:%M:%S GMT%z"),
                    }), config)
                    status, text, message = self._send({"url": url, "headers": headers, "payload": payload}, config)
                    if event.is_set():
                        raise ValueError("Auction discovery was stopped; no partial list was accepted.")
                    if message is not None or status is None or not 200 <= status < 300:
                        detail = _listing_error_detail(text, secrets)
                        reason = f": {detail}" if detail else ""
                        raise ValueError(f"{kind.upper()} listing request failed (page {page}, "
                                         f"HTTP {status if status is not None else 'unavailable'}, POST {url})"
                                         f"{reason}; no partial list was accepted.")
                    try:
                        body = json.loads(text, parse_constant=lambda _: (_ for _ in ()).throw(ValueError("Invalid JSON constant")))
                    except (ValueError, TypeError) as exc:
                        raise ValueError("Listing response was not complete valid JSON; no partial list was accepted.") from exc
                    parsed = catalog.parse_page(body, kind, page)
                    if kind == "c2d" and "sessionTimestamp" in metadata and parsed["metadata"]["sessionTimestamp"] != metadata["sessionTimestamp"]:
                        raise ValueError("Touch & Buy session timestamp changed during discovery; no partial list was accepted.")
                    pages += 1
                    if total is None:
                        total, page_size = parsed["total"], parsed["pageSize"]
                        if total > MAX_OVER_CARS:
                            raise ValueError(f"Listing contains more than {MAX_OVER_CARS} cars; no partial list was accepted.")
                    elif parsed["total"] != total or parsed["pageSize"] != page_size:
                        raise ValueError("Listing totals or page size changed during discovery; fetch again before marking over.")
                    current_ids = parsed["ids"]
                    if len(current_ids) > page_size or raw_count + len(current_ids) > total:
                        raise ValueError("Listing row counts conflict with pagination; no partial list was accepted.")
                    if len(set(current_ids)) != len(current_ids):
                        raise ValueError("Listing repeated cars within a page; no partial list was accepted.")
                    if source_ids.intersection(current_ids):
                        raise ValueError("Listing repeated cars across pages; no partial list was accepted.")
                    if not current_ids and raw_count != total:
                        raise ValueError("Listing ended before its total was reached; no partial list was accepted.")
                    source_ids.update(current_ids)
                    raw_count += len(current_ids)
                    for car_id in current_ids:
                        if car_id in seen:
                            duplicate_count += 1
                        else:
                            seen.add(car_id)
                            ids.append(car_id)
                            if len(ids) > MAX_OVER_CARS:
                                raise ValueError(f"Combined listing exceeds {MAX_OVER_CARS} cars; no partial list was accepted.")
                    metadata.update(parsed["metadata"])
                    if raw_count == total:
                        break
                    page += 1
                sources.append({"type": kind, "count": len(source_ids), "pages": pages})
            if event.is_set():
                raise ValueError("Auction discovery was stopped; no partial list was accepted.")
            return {"source": source, "carIds": ids, "count": len(ids), "duplicateCount": duplicate_count,
                    "sources": sources, "complete": True, "fetchedAt": _now()}
        except Exception as exc:
            # Never expose the private listing body or a server credential echo.
            message = _redact(str(exc), secrets)
            if isinstance(exc, RuntimeError):
                raise RuntimeError(message) from None
            raise ValueError(message) from None
        finally:
            with self._lock:
                if self._discovery is event:
                    self._discovery = None

    def preview(self, data):
        config = self._normalize(data)
        secrets = _secret_values(data) | _secret_values(config)
        requests = []
        for car_id in config["carIds"]:
            first = (self._step_request(config, car_id, "migrate") if config["type"] == "migrate"
                     else self._request_for(config, car_id))
            first["steps"] = [dict(self._step_request(config, car_id, step), step=step, label=STEP_LABELS[step])
                              for step in WORKFLOWS[config["workflow"]][1]]
            requests.append(first)
        return _redact(dict(config, requests=requests), secrets)

    def start(self, data):
        if not isinstance(data, dict):
            raise ValueError("Request body must be a JSON object.")
        dry_run = data.get("dryRun", False)
        if not isinstance(dry_run, bool):
            raise ValueError("dryRun must be true or false.")
        config = self._normalize(data, require_token=not dry_run)
        secrets = _secret_values(data) | _secret_values(config)
        with self._lock:
            if self._closed:
                raise RuntimeError("The dashboard is shutting down.")
            if self._discovery is not None:
                raise RuntimeError("Catalog discovery is active. Finish or stop fetching before running a batch.")
            if any(run["status"] == "running" for run in self._runs.values()):
                raise RuntimeError("Another batch is running. Stop it or wait until it finishes.")
            while len(self._runs) >= MAX_RETAINED_RUNS:
                oldest = next(iter(self._runs))
                self._runs.pop(oldest)
                self._cancellations.pop(oldest, None)
                self._executionConfigs.pop(oldest, None)
                self._runSecrets.pop(oldest, None)
            run_id = uuid.uuid4().hex
            run = {
                "id": run_id,
                "type": config["type"],
                "name": config["name"],
                "workflow": config["workflow"],
                "workflowLabel": config["workflowLabel"],
                "status": "running",
                "dryRun": dry_run,
                "startedAt": _now(),
                "finishedAt": None,
                "total": config["count"],
                "processed": 0,
                "succeeded": 0,
                "failed": 0,
                "simulated": 0,
                "remaining": config["count"],
                "results": [],
                "config": _redact(config, secrets),
            }
            self._runs[run_id] = run
            self._executionConfigs[run_id] = config
            self._runSecrets[run_id] = secrets
            cancel_event = threading.Event()
            self._cancellations[run_id] = cancel_event
            worker = threading.Thread(target=self._execute, args=(run_id, cancel_event), daemon=True)
            worker.start()
            return copy.deepcopy(run)

    def list_runs(self):
        with self._lock:
            return copy.deepcopy(list(reversed(self._runs.values())))

    def get_run(self, run_id):
        with self._lock:
            if run_id not in self._runs:
                raise KeyError("Batch not found.")
            return copy.deepcopy(self._runs[run_id])

    def cancel(self, run_id):
        with self._lock:
            if run_id not in self._runs:
                raise KeyError("Batch not found.")
            if self._runs[run_id]["status"] == "running":
                self._cancellations[run_id].set()
            return copy.deepcopy(self._runs[run_id])

    def shutdown(self):
        with self._lock:
            self._closed = True
            if self._discovery is not None:
                self._discovery.set()
            for cancel_event in self._cancellations.values():
                cancel_event.set()

    @staticmethod
    def _response_text(response, limit=MAX_RESPONSE_BYTES, strict=False):
        body = response.read(limit + 1)
        if strict and len(body) > limit:
            raise ValueError("Listing response exceeds the size limit; no partial car list was accepted.")
        text = body[:limit].decode("utf-8", errors="replace")
        if len(body) > limit:
            text += "\n[Response truncated at 256 KB]"
        return text

    def _send(self, request_data, config):
        context = ssl.create_default_context()
        # Packaged builds ship public roots because a bundled interpreter cannot
        # rely on certificate files from the machine that produced the build.
        # Loading these augments the system/environment trust already above.
        bundled_ca = Path(__file__).with_name("cacert.pem")
        if config["verifyTls"] and bundled_ca.is_file():
            context.load_verify_locations(cafile=str(bundled_ca))
        if not config["verifyTls"]:
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
        opener = request.build_opener(_NoRedirect(), request.HTTPSHandler(context=context))
        req = request.Request(
            request_data["url"],
            data=json.dumps(request_data["payload"], allow_nan=False).encode("utf-8"),
            headers=request_data["headers"],
            method="POST",
        )
        try:
            with opener.open(req, timeout=config["timeoutSeconds"]) as response:
                status = response.status
                text = self._response_text(response, config.get("_responseLimit", MAX_RESPONSE_BYTES), config.get("_strictResponseSize", False))
                return status, text, None
        except error.HTTPError as exc:
            with exc:
                message = f"HTTP {exc.code}: {exc.reason}"
                try:
                    body = self._response_text(exc, config.get("_responseLimit", MAX_RESPONSE_BYTES), config.get("_strictResponseSize", False))
                except Exception as read_error:
                    return exc.code, "", f"{message}; response body could not be read ({type(read_error).__name__}: {read_error})."
                if exc.code == 403 and re.search(r"error\s+code\s*:\s*1010\b", body, re.IGNORECASE):
                    message += "; Cloudflare rejected the HTTP client signature (error 1010). Check the User-Agent header in Advanced request settings."
                return exc.code, body, message
        except Exception as exc:
            return None, "", f"{type(exc).__name__}: {exc}. Delivery outcome may be unknown; verify before retrying."

    @staticmethod
    def _confirmed_step(config, step, status, response, message):
        """Only source-proven acknowledgements unlock later mutations."""
        if message is not None:
            reason = _listing_error_detail(response, ()) if step == "migrate" and response else ""
            return False, f"{message}: {reason}" if reason else message
        if status is None or not 200 <= status < 300:
            return False, f"{STEP_LABELS[step]} was not accepted by HTTP."
        # Preserve the original single-request runner's HTTP acceptance semantics.
        if config["workflow"] == "auction_only":
            return True, None
        try:
            body = json.loads(response)
        except (ValueError, TypeError):
            return False, f"{STEP_LABELS[step]} response did not contain a confirmed acknowledgement."
        if step == "over":
            return (True, None) if body is True else (False, "Trigger auction over response was not literal true.")
        if not isinstance(body, dict):
            return False, f"{STEP_LABELS[step]} response did not contain a confirmed acknowledgement."
        detail = body.get("detail")
        # A success-looking detail must not override a failure envelope.
        for envelope in (body, detail if isinstance(detail, dict) else {}):
            if envelope.get("success") is False or envelope.get("isSuccess") is False:
                return False, f"{STEP_LABELS[step]} response reported failure."
            if any(envelope.get(key) not in (None, False, "", [], {}) for key in ("error", "errors")):
                return False, f"{STEP_LABELS[step]} response reported an error."
            envelope_status = envelope.get("status")
            if (_finite_number(envelope_status) and envelope_status >= 400) or (
                    isinstance(envelope_status, str) and envelope_status.lower() in {"error", "failed", "failure"}):
                return False, f"{STEP_LABELS[step]} response reported failure."
        if step == "migrate":
            flow = body.get("resultantFlow")
            return (True, None) if isinstance(flow, str) and flow else (
                False, "The API did not confirm the migration with a resultant flow.")
        if not isinstance(detail, dict):
            return False, f"{STEP_LABELS[step]} response did not include the required detail acknowledgement."
        if step == "bid":
            return (True, None) if detail.get("bidSuccess") is True else (
                False, "Bid response did not confirm detail.bidSuccess=true.")
        def valid(value):
            return (isinstance(value, int) and not isinstance(value, bool) and value > 0) or (
                isinstance(value, str) and re.fullmatch(r"[0-9]+", value) is not None
                and any(digit != "0" for digit in value))

        valid_id = valid(detail.get("auctionId"))
        raised = valid(detail.get("requestedC24QuoteId"))
        if step == "pai":
            # The same endpoint starts another OCB, with an auction ID, when stage
            # finds no verified highest bid to raise the PAI against.
            if body.get("status") == 201 and raised:
                return True, None
            return False, (
                "No PAI was raised. Stage started another OCB auction because it found no verified bid that qualifies for a PAI."
                if valid_id else "The API did not confirm a raised PAI with a requested quote ID.")
        if raised and not valid_id:
            return False, ("Stage raised a PAI instead of starting an auction because this car already has a verified bid; "
                           "later steps were not sent.")
        if body.get("status") != 201 or not valid_id:
            return False, "Auction response did not confirm status=201 and a positive detail.auctionId."
        if config["type"] == "live" and detail.get("success") is not True:
            return False, "Live auction response did not confirm detail.success=true."
        return True, None

    def _car_steps(self, config, car_id, cancel_event, dry_run, secrets):
        results = []
        blocked_reason = None
        cancelled = False
        for position, step in enumerate(WORKFLOWS[config["workflow"]][1]):
            request_data = self._step_request(config, car_id, step)
            started = time.monotonic()
            if cancel_event.is_set():
                cancelled = True
                blocked_reason = "Cancelled before this step; no API call sent."
            if blocked_reason:
                status, response, message, result_status = None, "", blocked_reason, "skipped"
            elif dry_run:
                status, response, message, result_status = (
                    None, "Dry run: request prepared; no API call sent.", None, "simulated")
            else:
                try:
                    status, response, message = self._send(request_data, config)
                    confirmed, message = self._confirmed_step(config, step, status, response, message)
                except Exception as exc:
                    # In particular, don't let an exception echoing a credential
                    # escape into the runner error or abort unrelated cars.
                    status, response, message, confirmed = (
                        None, "", f"{type(exc).__name__}: {exc}. Delivery outcome may be unknown; verify before retrying.", False)
                result_status = "success" if confirmed else "error"
                if not confirmed:
                    blocked_reason = f"Skipped because {STEP_LABELS[step].lower()} was not confirmed."
            results.append(_redact({
                "step": step, "label": STEP_LABELS[step], "status": result_status,
                "statusCode": status, "elapsedMs": round((time.monotonic() - started) * 1000),
                "request": {key: value for key, value in request_data.items() if key != "carId"},
                "response": response, "error": message, "at": _now(),
            }, secrets))
            if position < len(WORKFLOWS[config["workflow"]][1]) - 1 and not blocked_reason:
                cancel_event.wait(config["stepDelaySeconds"])
        return results, cancelled

    def _execute(self, run_id, cancel_event):
        with self._lock:
            run = self._runs[run_id]
            config = self._executionConfigs[run_id]
            secrets = self._runSecrets[run_id]
            dry_run = run["dryRun"]
        try:
            for index, car_id in enumerate(config["carIds"], 1):
                if cancel_event.is_set():
                    break
                started = time.monotonic()
                steps, cancelled = self._car_steps(config, car_id, cancel_event, dry_run, secrets)
                complete = all(step["status"] in {"success", "simulated"} for step in steps)
                result_status = ("simulated" if dry_run else "success") if complete else "error"
                last_attempt = next((step for step in reversed(steps) if step["status"] != "skipped"), steps[0])
                failure = next((step["error"] for step in steps if step["status"] in {"error", "skipped"}), None)
                result = {
                    "index": index, "carId": car_id, "status": result_status,
                    "statusCode": last_attempt["statusCode"],
                    "elapsedMs": round((time.monotonic() - started) * 1000),
                    "request": steps[0]["request"], "response": last_attempt["response"],
                    "error": failure, "at": _now(), "steps": steps,
                }
                if cancelled:
                    result["cancelled"] = True
                with self._lock:
                    run["results"].append(result)
                    run["processed"] += 1
                    run["remaining"] = run["total"] - run["processed"]
                    run[{"success": "succeeded", "error": "failed", "simulated": "simulated"}[result_status]] += 1
                if index < len(config["carIds"]) and cancel_event.wait(config["delaySeconds"]):
                    break
        except Exception as exc:
            with self._lock:
                run["error"] = _redact(f"Runner stopped: {type(exc).__name__}: {exc}", secrets)
        finally:
            with self._lock:
                run["status"] = "cancelled" if cancel_event.is_set() else "completed"
                run["finishedAt"] = _now()
                self._executionConfigs.pop(run_id, None)
                self._runSecrets.pop(run_id, None)
