"""Auction Desk's private, loopback-only desktop launcher (stdlib runtime)."""

from __future__ import annotations

import argparse
import csv
import hmac
import io
import json
import secrets
import ssl
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from backend import AuctionService
from stage_appointments import AppointmentJobs

ROOT = Path(__file__).resolve().parent
MAX_BODY = 1024 * 1024


def csv_cell(value):
    """Prevent response text from becoming a spreadsheet formula on CSV open."""
    text = "" if value is None else str(value)
    return "'" + text if text.lstrip().startswith(("=", "+", "-", "@")) else text


def export_csv(run):
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    workflow = run.get("config", {}).get("workflow", "auction_only")
    chained = workflow != "auction_only"
    columns = ["Run ID", "Auction type"]
    if chained:
        columns.extend(["Workflow", "Step"])
    columns.extend(["Dry run", "Appointment ID" if run["type"] == "migrate" else "Car ID", "Result", "HTTP status", "Elapsed ms", "Time", "Response", "Error"])
    writer.writerow(columns)
    for result in run["results"]:
        rows = result.get("steps", []) if chained else [result]
        for item in rows:
            values = [run["id"], run["type"]]
            if chained:
                values.extend([workflow, item["step"]])
            values.extend([
                run["dryRun"], result["carId"], item["status"],
                item.get("statusCode"), item.get("elapsedMs"), item.get("at"),
                item.get("response"), item.get("error"),
            ])
            writer.writerow([csv_cell(value) for value in values])
    return ("\ufeff" + output.getvalue()).encode("utf-8")


class DashboardServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, port=0, service=None, appointment_jobs=None):
        self.service = service or AuctionService()
        self.appointments = appointment_jobs or AppointmentJobs()
        self.token = secrets.token_urlsafe(32)
        super().__init__(("127.0.0.1", port), DashboardHandler)
        self.origin = f"http://127.0.0.1:{self.server_port}"

    def server_close(self):
        self.service.shutdown()
        super().server_close()


class DashboardHandler(BaseHTTPRequestHandler):
    server_version = "AuctionDesk/1.0"

    def log_message(self, *_args):
        # Tokens, payloads and response bodies never enter the terminal log.
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def _send(self, status, body, content_type="application/json; charset=utf-8", filename=None):
        if isinstance(body, dict):
            body = json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _error(self, status, message):
        self._send(status, {"error": message})

    def _guard(self, api=False):
        # Exact Host + Origin checking also prevents DNS rebinding. No CORS.
        if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}":
            self._error(403, "Open the dashboard using its launcher URL.")
            return False
        origin = self.headers.get("Origin")
        if origin and origin != self.server.origin:
            self._error(403, "Requests from other websites are blocked.")
            return False
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            self._error(403, "Requests from other websites are blocked.")
            return False
        supplied_token = self.headers.get("X-Auction-Token", "")
        if api and (not supplied_token.isascii() or not hmac.compare_digest(supplied_token, self.server.token)):
            self._error(403, "This dashboard session has expired. Reopen the launcher URL.")
            return False
        return True

    def _body(self):
        if self.headers.get("Transfer-Encoding"):
            raise ValueError("Chunked requests are not supported.")
        if self.headers.get_content_type() != "application/json":
            raise ValueError("Request must use application/json.")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as exc:
            raise ValueError("Invalid request size.") from exc
        if not 0 < length <= MAX_BODY:
            raise ValueError("Request body must be between 1 byte and 1 MB.")
        def reject_constant(_value):
            raise ValueError("JSON numbers must be finite.")
        try:
            data = json.loads(self.rfile.read(length), parse_constant=reject_constant)
        except (UnicodeError, json.JSONDecodeError) as exc:
            raise ValueError("Request contains invalid JSON.") from exc
        if not isinstance(data, dict):
            raise ValueError("Request must be a JSON object.")
        return data

    def do_GET(self):
        path = urlsplit(self.path).path
        if not self._guard(api=path.startswith("/api/")):
            return
        try:
            if path == "/api/bootstrap":
                self._send(200, self.server.service.bootstrap())
            elif path == "/api/runs":
                self._send(200, {"runs": self.server.service.list_runs()})
            elif path == "/api/appointments/config":
                self._send(200, self.server.appointments.config())
            elif path == "/api/appointments":
                self._send(200, self.server.appointments.get())
            elif path.startswith("/api/appointments/") and path.count("/") == 3:
                self._send(200, self.server.appointments.get(path.rsplit("/", 1)[1]))
            elif path.startswith("/api/runs/"):
                pieces = path.strip("/").split("/")
                if len(pieces) not in (3, 4) or (len(pieces) == 4 and pieces[3] != "export"):
                    self._error(404, "Route not found.")
                    return
                run = self.server.service.get_run(pieces[2])
                if len(pieces) == 3:
                    self._send(200, run)
                else:
                    format_name = parse_qs(urlsplit(self.path).query).get("format", ["json"])[0]
                    if format_name == "csv":
                        self._send(200, export_csv(run), "text/csv; charset=utf-8", f"auction-{run['id']}.csv")
                    elif format_name == "json":
                        self._send(200, json.dumps(run, ensure_ascii=False, indent=2), filename=f"auction-{run['id']}.json")
                    else:
                        self._error(400, "Choose csv or json export.")
            elif path in ("/", "/index.html", "/styles.css", "/app.js"):
                asset = ROOT / "web" / ("index.html" if path == "/" else path[1:])
                if not asset.is_file():
                    self._error(404, "Dashboard asset is missing.")
                    return
                body = asset.read_bytes()
                if asset.suffix == ".html":
                    body = body.replace(b"__AUCTION_TOKEN__", self.server.token.encode("ascii"))
                content_type = {".html": "text/html", ".css": "text/css", ".js": "text/javascript"}[asset.suffix]
                self._send(200, body, content_type + "; charset=utf-8")
            elif path == "/favicon.ico":
                self._send(204, b"", "image/x-icon")
            else:
                self._error(404, "Route not found.")
        except KeyError:
            self._error(404, "Appointment job not found." if path.startswith("/api/appointments/") else
                        "Run not found. History lasts until the launcher closes.")
        except (ValueError, RuntimeError) as exc:
            self._error(400, str(exc))
        except OSError:
            self._error(500, "Could not read local dashboard data.")

    def do_POST(self):
        if not self._guard(api=True):
            return
        path = urlsplit(self.path).path
        try:
            data = self._body()
            if path == "/api/preview":
                self._send(200, self.server.service.preview(data))
            elif path == "/api/runs":
                self._send(201, self.server.service.start(data))
            elif path == "/api/appointments/plan":
                self._send(200, self.server.appointments.plan(data))
            elif path == "/api/appointments":
                self._send(202, self.server.appointments.start(data))
            elif path.startswith("/api/appointments/") and path.endswith("/viz") and path.count("/") == 4:
                self._send(202, self.server.appointments.refresh_viz(path.split("/")[3]))
            elif path == "/api/auction-over/discover":
                self._send(200, self.server.service.discover(data))
            elif path == "/api/auction-over/discover/cancel":
                self._send(200, self.server.service.cancel_discovery())
            elif path.startswith("/api/runs/") and path.endswith("/cancel") and len(path.strip("/").split("/")) == 4:
                self._send(200, self.server.service.cancel(path.strip("/").split("/")[2]))
            elif path == "/api/shutdown":
                if self.server.appointments.busy():
                    raise RuntimeError("An appointment job is running. Wait for it to finish before quitting.")
                self.server.service.shutdown()
                self._send(200, {"stopped": True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            else:
                self._error(404, "Route not found.")
        except KeyError:
            self._error(404, "Appointment job not found." if path.startswith("/api/appointments/") else "Run not found.")
        except ValueError as exc:
            self._error(400, str(exc))
        except RuntimeError as exc:
            self._error(409, str(exc))
        except OSError:
            self._error(500, "Could not open local dashboard data.")

    def do_OPTIONS(self):
        self._error(403, "Cross-origin requests are blocked.")


def self_test():
    """Verify bundled assets and exercise every preset without any network."""
    service = AuctionService()
    try:
        presets = service.bootstrap()["presets"]
        assert {preset["id"] for preset in presets} == {"live", "ocb", "c2d"}
        for name in ("index.html", "styles.css", "app.js"):
            assert (ROOT / "web" / name).is_file(), f"Missing {name}"
        assert "__AUCTION_TOKEN__" in (ROOT / "web" / "index.html").read_text()
        ca_bundle = ROOT / "cacert.pem"
        if getattr(sys, "frozen", False):
            assert ca_bundle.is_file(), "Missing bundled HTTPS certificates"
        if ca_bundle.is_file():
            context = ssl.create_default_context(cafile=str(ca_bundle))
            assert context.cert_store_stats()["x509_ca"] > 0, "Empty HTTPS trust bundle"
        for preset in presets:
            run = service.start({"type": preset["id"], "carIds": ["123456"], "dryRun": True, "delaySeconds": 0})
            deadline = time.monotonic() + 5
            while run["status"] == "running" and time.monotonic() < deadline:
                time.sleep(0.01)
                run = service.get_run(run["id"])
            assert run["simulated"] == 1 and run["succeeded"] == 0, run
        print("Auction Desk self-test passed: all assets and three offline dry runs.")
    finally:
        service.shutdown()


def main():
    parser = argparse.ArgumentParser(description="Run the portable Auction Desk dashboard locally.")
    parser.add_argument("--port", type=int, default=0, help="Local port (default: choose an available port)")
    parser.add_argument("--no-browser", action="store_true", help="Print the URL without opening the browser")
    parser.add_argument("--self-test", action="store_true", help="Check the package offline and exit")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return
    if not 0 <= args.port <= 65535:
        parser.error("port must be between 0 and 65535")
    server = DashboardServer(args.port)
    print(f"Auction Desk: {server.origin}", flush=True)
    print("Keep the launcher open. Use Quit app in the dashboard to stop it.", flush=True)
    if not args.no_browser:
        threading.Timer(0.3, webbrowser.open, args=(server.origin,)).start()
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
