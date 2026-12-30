"""Let the GitHub Pages dashboard create stage appointments through this computer.

The public page cannot hold stage credentials, so it calls this helper on the same computer. The helper listens on
127.0.0.1 only, answers the published dashboard's exact origin only, and exposes only the appointment routes.
"""

from __future__ import annotations

import argparse
import errno
from http.server import ThreadingHTTPServer
import os
from pathlib import Path
import plistlib
import re
import shutil
import socket
import subprocess
import sys
import time
from urllib.parse import urlsplit

from app import DashboardHandler
from stage_appointments import AppointmentJobs


PORT = 47824  # web/hosted-appointments.js calls this port
PAGES_ORIGIN = "https://tushar-cars24.github.io"
LOCAL_ORIGIN = re.compile(r"http://(localhost|127\.0\.0\.1):\d{1,5}")
LABEL = "com.cars24.auction-desk.appointment-helper"
AGENT = Path.home() / "Library" / "LaunchAgents" / (LABEL + ".plist")
LOG = Path.home() / "Library" / "Logs" / "AuctionDeskHelper.log"
# Settings the background helper keeps from the terminal that installs it. Stage credentials are never copied.
SETTINGS = ("C2B_STAGE_HARNESS_DIR", "C2B_STAGE_STATE", "C2B_STAGE_EMAIL")


class HelperServer(ThreadingHTTPServer):
    daemon_threads = True
    # Recently closed browser connections must not stop a restart. A second running copy is still refused.
    allow_reuse_address = os.name == "posix"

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


def agent_plist():
    python = shutil.which("python3") or sys.executable
    # Background programs get a minimal PATH, which would pick the older system Python for the harness.
    path = os.pathsep.join(dict.fromkeys([str(Path(python).parent), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]))
    settings = {name: os.environ[name] for name in SETTINGS if os.environ.get(name)}
    return {
        "Label": LABEL,
        "ProgramArguments": [python, str(Path(__file__).resolve())],
        "EnvironmentVariables": {**settings, "PATH": path, "C2B_STAGE_PYTHON": python},
        "RunAtLoad": True,
        "KeepAlive": True,
        "ProcessType": "Background",
        "StandardOutPath": str(LOG),
        "StandardErrorPath": str(LOG),
    }


def launchctl(*args):
    return subprocess.run(["launchctl", *args], capture_output=True, text=True, check=False).returncode == 0


def listening():
    try:
        socket.create_connection(("127.0.0.1", PORT), timeout=1).close()
    except OSError:
        return False
    return True


def install():
    """Start the helper now and at every login, as this user only."""
    domain = f"gui/{os.getuid()}"
    if launchctl("bootout", f"{domain}/{LABEL}"):
        # The previous background copy exits after this returns. Wait, so it is not mistaken for another one.
        for _ in range(40):
            if not launchctl("print", f"{domain}/{LABEL}") and not listening():
                break
            time.sleep(0.25)
    other = listening()
    AGENT.parent.mkdir(parents=True, exist_ok=True)
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with AGENT.open("wb") as out:
        plistlib.dump(agent_plist(), out)
    if not launchctl("bootstrap", domain, str(AGENT)):
        AGENT.unlink()
        raise SystemExit("macOS did not accept the background helper. Run it from a terminal instead.")
    if other:
        print("Installed. Another copy is still open: close it with Ctrl+C and the background helper takes over.")
        return
    for _ in range(20):
        if listening():
            print("Installed. The helper is running and starts by itself when you log in.")
            return
        time.sleep(0.5)
    raise SystemExit(f"Installed, but the helper has not started. See {LOG}")


def uninstall():
    launchctl("bootout", f"gui/{os.getuid()}/{LABEL}")
    AGENT.unlink(missing_ok=True)
    print("The background helper is stopped and will not start at login.")


def main():
    parser = argparse.ArgumentParser(description="Connect the GitHub Pages dashboard to the stage appointment harness.")
    parser.add_argument("--preview-origin", metavar="URL",
                        help="Also accept a local preview of the site, such as http://localhost:8000")
    background = parser.add_mutually_exclusive_group()
    background.add_argument("--install", action="store_true", help="Keep the helper running in the background from login (macOS)")
    background.add_argument("--uninstall", action="store_true", help="Stop the background helper and remove it from login (macOS)")
    args = parser.parse_args()
    if args.install or args.uninstall:
        if sys.platform != "darwin":
            parser.error("Background setup is available on macOS only")
        if args.preview_origin:
            parser.error("--preview-origin works only when the helper runs in a terminal")
        return install() if args.install else uninstall()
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
