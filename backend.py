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


BASE_URL = "https://auction-api-stage.qac24svc.dev"
BID_BASE_URL = "https://auction-api-stage.qac24svc.dev"
APP_VERSION = "1.1.0"
USER_AGENT = f"AuctionDesk/{APP_VERSION}"
MAX_CARS = 1000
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
        self._lock = threading.RLock()
        self._closed = False

    def bootstrap(self):
        return {
            "presets": copy.deepcopy(self._presets),
            "defaults": {
                "baseUrl": BASE_URL,
                "bidBaseUrl": BID_BASE_URL,
                "delaySeconds": 1,
                "timeoutSeconds": 30,
                "verifyTls": True,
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
    def _car_ids(raw):
        if isinstance(raw, str):
            values = [value for value in re.split(r"[\s,;]+", raw.strip()) if value]
        elif isinstance(raw, list):
            values = raw
        else:
            raise ValueError("Car IDs must be a list or comma, space, or line separated text.")
        if not values:
            raise ValueError("Enter at least one car ID.")
        if len(values) > MAX_CARS:
            raise ValueError(f"A batch can contain at most {MAX_CARS} car IDs.")
        unique = []
        seen = set()
        for value in values:
            if isinstance(value, bool) or not isinstance(value, (str, int)):
                raise ValueError("Every car ID must be a positive integer.")
            value = str(value).strip()
            if not re.fullmatch(r"[0-9]{1,20}", value) or int(value) <= 0:
                raise ValueError(f"Invalid car ID: {value[:40]!r}. Use positive integers only.")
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
            raise ValueError("Use only the API origin, such as https://auction-api-stage.qac24svc.dev.")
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
            "headers": copy.deepcopy(config["headers"]),
            "payload": payload,
        }

    def preview(self, data):
        if not isinstance(data, dict):
            raise ValueError("Request body must be a JSON object.")
        type_id = data.get("type")
        if not isinstance(type_id, str) or type_id not in self._by_type:
            raise ValueError("Choose Live, OCB, or Touch & Buy (C2D).")
        preset = self._by_type[type_id]
        car_ids, duplicate_count = self._car_ids(data.get("carIds", ""))
        verify_tls = data.get("verifyTls", True)
        if not isinstance(verify_tls, bool):
            raise ValueError("verifyTls must be true or false.")
        config = {
            "type": type_id,
            "name": preset["name"],
            "endpoint": preset["endpoint"],
            "count": len(car_ids),
            "duplicateCount": duplicate_count,
            "carIds": car_ids,
            "baseUrl": self._base_url(data.get("baseUrl", preset["baseUrl"])),
            "delaySeconds": self._number(data.get("delaySeconds", 1), "Request delay", 0, 60),
            "timeoutSeconds": self._number(data.get("timeoutSeconds", 30), "Timeout", 1, 120),
            "verifyTls": verify_tls,
            "headers": self._headers(data.get("headers", preset["headers"])),
            "payload": self._payload(data.get("payload", preset["payload"]), preset["payload"]),
        }
        config["requests"] = [self._request_for(config, car_id) for car_id in car_ids]
        return config

    def start(self, data):
        config = self.preview(data)
        config.pop("requests")
        dry_run = data.get("dryRun", False)
        if not isinstance(dry_run, bool):
            raise ValueError("dryRun must be true or false.")
        with self._lock:
            if self._closed:
                raise RuntimeError("The dashboard is shutting down.")
            if any(run["status"] == "running" for run in self._runs.values()):
                raise RuntimeError("Another batch is running. Stop it or wait until it finishes.")
            while len(self._runs) >= MAX_RETAINED_RUNS:
                oldest = next(iter(self._runs))
                self._runs.pop(oldest)
                self._cancellations.pop(oldest, None)
            run_id = uuid.uuid4().hex
            run = {
                "id": run_id,
                "type": config["type"],
                "name": config["name"],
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
                "config": config,
            }
            self._runs[run_id] = run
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
            for cancel_event in self._cancellations.values():
                cancel_event.set()

    @staticmethod
    def _response_text(response):
        body = response.read(MAX_RESPONSE_BYTES + 1)
        text = body[:MAX_RESPONSE_BYTES].decode("utf-8", errors="replace")
        if len(body) > MAX_RESPONSE_BYTES:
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
                text = self._response_text(response)
                return status, text, None
        except error.HTTPError as exc:
            with exc:
                message = f"HTTP {exc.code}: {exc.reason}"
                try:
                    body = self._response_text(exc)
                except Exception as read_error:
                    return exc.code, "", f"{message}; response body could not be read ({type(read_error).__name__}: {read_error})."
                if exc.code == 403 and re.search(r"error\s+code\s*:\s*1010\b", body, re.IGNORECASE):
                    message += "; Cloudflare rejected the HTTP client signature (error 1010). Check the User-Agent header in Advanced request settings."
                return exc.code, body, message
        except Exception as exc:
            return None, "", f"{type(exc).__name__}: {exc}. Delivery outcome may be unknown; verify before retrying."

    def _execute(self, run_id, cancel_event):
        with self._lock:
            run = self._runs[run_id]
            config = copy.deepcopy(run["config"])
            dry_run = run["dryRun"]
        try:
            for index, car_id in enumerate(config["carIds"], 1):
                if cancel_event.is_set():
                    break
                request_data = self._request_for(config, car_id)
                started = time.monotonic()
                if dry_run:
                    status, response, message = None, "Dry run: request prepared; no API call sent.", None
                    result_status = "simulated"
                else:
                    status, response, message = self._send(request_data, config)
                    result_status = "success" if status is not None and 200 <= status < 300 and message is None else "error"
                result = {
                    "index": index,
                    "carId": car_id,
                    "status": result_status,
                    "statusCode": status,
                    "elapsedMs": round((time.monotonic() - started) * 1000),
                    "request": {key: value for key, value in request_data.items() if key != "carId"},
                    "response": response,
                    "error": message,
                    "at": _now(),
                }
                with self._lock:
                    run["results"].append(result)
                    run["processed"] += 1
                    run["remaining"] = run["total"] - run["processed"]
                    run[{"success": "succeeded", "error": "failed", "simulated": "simulated"}[result_status]] += 1
                if index < len(config["carIds"]) and cancel_event.wait(config["delaySeconds"]):
                    break
        except Exception as exc:
            # Keep a worker failure visible instead of leaving the batch forever running.
            with self._lock:
                run["error"] = f"Runner stopped: {type(exc).__name__}: {exc}"
        finally:
            with self._lock:
                run["status"] = "cancelled" if cancel_event.is_set() else "completed"
                run["finishedAt"] = _now()
