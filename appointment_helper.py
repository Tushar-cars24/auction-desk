"""Let the GitHub Pages dashboard create stage appointments through this computer.

The public page cannot hold stage credentials, so it calls this helper on the same computer. The helper listens on
127.0.0.1 only, answers the published dashboard's exact origin only, and exposes only the appointment routes.
"""

from __future__ import annotations

import argparse
import errno
from http.server import ThreadingHTTPServer
import re
from urllib.parse import urlsplit

from app import DashboardHandler
from stage_appointments import AppointmentJobs


PORT = 47824  # web/hosted-appointments.js calls this port
PAGES_ORIGIN = "https://tushar-cars24.github.io"
LOCAL_ORIGIN = re.compile(r"http://(localhost|127\.0\.0\.1):\d{1,5}")


class HelperServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, port=PORT, origins=(PAGES_ORIGIN,), appointment_jobs=None):
        self.appointments = appointment_jobs or AppointmentJobs()
        self.origins = frozenset(origins)
        super().__init__(("127.0.0.1", port), HelperHandler)


class HelperHandler(DashboardHandler):
    server_version = "AuctionDeskHelper/1.0"

    def end_headers(self):
        origin = self.headers.get("Origin") if getattr(self, "headers", None) else None
        if origin in self.server.origins:
            self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Vary", "Origin")
        super().end_headers()

    def _guard(self, api=False):
        # The exact Host blocks DNS rebinding. Browsers set Origin themselves, so another site cannot claim this one.
        if (self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}"
                or self.headers.get("Origin") not in self.server.origins):
            self._error(403, "Only the Auction Desk dashboard can use this helper.")
            return False
        path = urlsplit(self.path).path
        if path != "/api/appointments" and not path.startswith("/api/appointments/"):
            self._error(404, "Route not found.")
            return False
        return True

    def do_OPTIONS(self):
        if not self._guard():
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, POST")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()


def main():
    parser = argparse.ArgumentParser(description="Connect the GitHub Pages dashboard to the stage appointment harness.")
    parser.add_argument("--preview-origin", metavar="URL",
                        help="Also accept a local preview of the site, such as http://localhost:8000")
    args = parser.parse_args()
    origins = [PAGES_ORIGIN]
    if args.preview_origin:
        if not LOCAL_ORIGIN.fullmatch(args.preview_origin):
            parser.error("--preview-origin accepts only a localhost address with a port")
        origins.append(args.preview_origin)
    try:
        server = HelperServer(origins=origins)
    except OSError as exc:
        if exc.errno == errno.EADDRINUSE:
            parser.exit(1, "The appointment helper is already running, or another program is using its port.\n")
        raise
    config = server.appointments.config()
    print(config["message"] or "Ready. Open " + PAGES_ORIGIN + "/auction-desk/ and choose Create new appointment.", flush=True)
    print("Keep this window open. Press Ctrl+C to stop.", flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
