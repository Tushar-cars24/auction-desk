"""Build only the public browser dashboard for GitHub Pages.

The repository may hold private desktop presets. This export deliberately removes
their car lists and operator identity, and never copies Python source or packages.
"""

from __future__ import annotations

import argparse
import copy
import json
import os
from pathlib import Path
import shutil

from backend import APP_VERSION, AuctionService


ROOT = Path(__file__).resolve().parent
PUBLIC_FILES = ("index.html", "app.js", "styles.css", "browser-api.js", "hosted-appointments.js",
                "onebridge-appointments.js", "bootstrap.json", ".nojekyll")


def build(output=None):
    destination = Path(output) if output else ROOT / "site"
    destination = destination.resolve()
    # Do not allow a build to overwrite a checkout or any of its source folders.
    if destination == ROOT or destination in ROOT.parents or any(
        destination.is_relative_to(ROOT / folder)
        for folder in ("web", "tests", ".github", "docs", ".git")
    ):
        raise ValueError("Choose a separate build output directory, such as site/.")
    if destination.exists() and any(destination.iterdir()):
        # Rebuild only an identifiable export rather than clearing arbitrary files.
        if not (destination / ".nojekyll").is_file() or any(
            path.name not in PUBLIC_FILES for path in destination.iterdir()
        ):
            raise ValueError("The output directory is not an Auction Desk Pages export.")

    service = AuctionService()
    try:
        bootstrap = service.bootstrap()
    finally:
        service.shutdown()
    bootstrap = copy.deepcopy(bootstrap)
    for preset in bootstrap["presets"]:
        preset["carIds"] = []
        preset["headers"] = {"Content-Type": "application/json"}
        if "bidPayload" in preset:
            preset["bidPayload"]["carId"] = None
            preset["bidPayload"]["tokenNo"] = ""
        if preset["id"] != "live":
            preset["headers"]["cache-control"] = "no-cache"
            preset["payload"]["dealer_engine_user"] = ""
    bootstrap["defaults"]["verifyTls"] = True
    bootstrap["runtime"] = {"version": APP_VERSION, "mode": "browser"}

    html = (ROOT / "web/index.html").read_text(encoding="utf-8")
    replacements = {
        'content="__AUCTION_TOKEN__"': 'content="browser-session"',
        '<title>Auction Desk · Local auction dashboard</title>': '<title>Auction Desk · Auction dashboard</title>',
        'href="/styles.css"': 'href="styles.css"',
        '<script src="/app.js" defer></script>': ('<script src="browser-api.js" defer></script>\n'
                                                '  <script src="hosted-appointments.js" defer></script>\n'
                                                '  <script src="onebridge-appointments.js" defer></script>\n'
                                                '  <script src="app.js" defer></script>'),
        'On your device<small>No hosted dashboard needed</small>': 'In your browser<small>Nothing to install</small>',
        'Keep the launcher open while your auctions are running.': 'Keep this tab open while your auctions are running.',
        '>Local app</span>': '>Browser app</span>',
        '>Quit app</button>': '>End session</button>',
        'id="load-preset">Load supplied list</button><span class="action-divider"></span>': 'id="load-preset" hidden>Load supplied list</button><span class="action-divider" hidden></span>',
        'Review auction runs from this launcher session.': 'Review auction runs from this browser tab.',
        'History stays available while the launcher is open. Export a run to keep a copy.': 'History stays available in this tab until you reload or end the session. Export a run to keep a copy.',
        'Headers are kept only for this session.': 'Headers stay in this tab. The browser manages cookies and User-Agent; those headers cannot be entered here.',
        'Keep enabled when the API has a trusted certificate. The supplied staging scripts disabled this check.': 'Your browser always verifies HTTPS certificates. This cannot be disabled on the hosted dashboard.',
        'The dashboard does not need external hosting. Auction requests still need network access to the API.': 'Auction requests go directly from your browser to the API. Company network or VPN access may still be required.',
        'Runs directly from this device.': 'Runs directly from this browser.',
    }
    for previous, following in replacements.items():
        if html.count(previous) != 1:
            raise ValueError(f"The dashboard template changed; review the Pages substitution: {previous[:70]}")
        html = html.replace(previous, following)
    html = html.replace('id="verify-tls" type="checkbox" checked', 'id="verify-tls" type="checkbox" checked disabled')
    if os.environ.get("AUCTION_DESK_ONEBRIDGE") == "true":
        html = html.replace('name="auction-desk-appointments" content="default"',
                            'name="auction-desk-appointments" content="onebridge"')
    for count in (24, 40, 89):
        html = html.replace(f'{count} cars in supplied list', 'Enter your car IDs')

    destination.mkdir(parents=True, exist_ok=True)
    for name in ("app.js", "styles.css", "browser-api.js", "hosted-appointments.js", "onebridge-appointments.js"):
        shutil.copy2(ROOT / "web" / name, destination / name)
    (destination / "index.html").write_text(html, encoding="utf-8")
    (destination / "bootstrap.json").write_text(json.dumps(bootstrap, indent=2) + "\n", encoding="utf-8")
    (destination / ".nojekyll").touch()
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Directory for public files (default: site/)")
    args = parser.parse_args()
    print(f"GitHub Pages dashboard: {build(args.output)}")


if __name__ == "__main__":
    main()
