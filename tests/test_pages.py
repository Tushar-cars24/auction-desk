"""Verify the public artifact boundary without HTTP or browser automation."""

import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_pages
from backend import DEFAULT_DEVICE_ID


class PagesExportTests(unittest.TestCase):
    def test_export_has_only_public_assets_and_removes_private_operator_and_car_lists(self):
        source = (build_pages.ROOT / "presets.json").read_bytes()
        with tempfile.TemporaryDirectory() as folder:
            destination = build_pages.build(Path(folder) / "site")
            self.assertEqual({path.name for path in destination.iterdir()}, set(build_pages.PUBLIC_FILES))
            bootstrap = json.loads((destination / "bootstrap.json").read_text())
            self.assertEqual(bootstrap["runtime"], {"version": "1.3.2", "mode": "browser"})
            self.assertTrue(bootstrap["defaults"]["verifyTls"])
            self.assertEqual(bootstrap["defaults"]["deviceId"], DEFAULT_DEVICE_ID)
            self.assertEqual(bootstrap["defaults"]["baseUrl"], "https://auction-service-stage.qac24svc.dev")
            self.assertEqual(bootstrap["defaults"]["bidBaseUrl"], "https://auction-service-stage.qac24svc.dev")
            for preset in bootstrap["presets"]:
                self.assertEqual(preset["baseUrl"], "https://auction-service-stage.qac24svc.dev")
                self.assertEqual(preset["endpoint"], "/internal/v1/auction" if preset["id"] == "live" else "/v1/requestBid")
                self.assertEqual(preset["carIds"], [])
                self.assertEqual(preset["bidPayload"]["tokenNo"], "")
                self.assertIsNone(preset["bidPayload"]["carId"])
                self.assertFalse(any(key.lower() in {"cookie", "authorization", "token", "user-agent", "postman-token"} for key in preset["headers"]))
                if preset["id"] != "live":
                    self.assertEqual(preset["payload"]["dealer_engine_user"], "")
            private = json.loads(source)
            output_text = "\n".join(path.read_text() for path in destination.iterdir())
            for preset in private:
                for car_id in preset["carIds"]:
                    self.assertNotIn(json.dumps(car_id), output_text)
                identity = preset["payload"].get("dealer_engine_user", "")
                if "@" in identity:
                    self.assertNotIn(identity, output_text)
            self.assertEqual((build_pages.ROOT / "presets.json").read_bytes(), source)

    def test_public_export_removes_private_bid_template_credentials(self):
        service = build_pages.AuctionService()
        bootstrap = service.bootstrap()
        service.shutdown()
        for preset in bootstrap["presets"]:
            preset["bidPayload"]["tokenNo"] = "sample-private-preset-token"
            preset["bidPayload"]["carId"] = 999999
        fake = mock.Mock()
        fake.bootstrap.return_value = bootstrap
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(build_pages, "AuctionService", return_value=fake):
            destination = build_pages.build(Path(folder) / "site")
            public = json.loads((destination / "bootstrap.json").read_text())
            for preset in public["presets"]:
                self.assertEqual(preset["bidPayload"]["tokenNo"], "")
                self.assertIsNone(preset["bidPayload"]["carId"])
            self.assertNotIn("sample-private-preset-token", (destination / "bootstrap.json").read_text())
        self.assertEqual(bootstrap["presets"][0]["bidPayload"]["tokenNo"], "sample-private-preset-token")
        fake.shutdown.assert_called_once()

    def test_project_pages_assets_are_relative_and_browser_engine_loads_first(self):
        with tempfile.TemporaryDirectory() as folder:
            destination = build_pages.build(Path(folder) / "site")
            html = (destination / "index.html").read_text()
            # Each address changes with the file, so a cached script never runs against a newer page.
            for name in ("styles.css", "browser-api.js", "hosted-appointments.js", "app.js"):
                stamp = hashlib.sha256((destination / name).read_bytes()).hexdigest()[:12]
                self.assertEqual(html.count(f'="{name}?v={stamp}"'), 1, name)
                self.assertNotIn(f'="{name}"', html)
            self.assertLess(html.index('src="browser-api.js'), html.index('src="app.js'))
            self.assertLess(html.index('src="hosted-appointments.js'), html.index('src="app.js'))
            self.assertIn('id="appointment-connect"', html)
            self.assertIn("auction-desk/setup.sh | bash", html)
            published = html + (destination / "app.js").read_text() + (destination / "hosted-appointments.js").read_text()
            self.assertNotRegex(published, "(?i)github[ _-]?(token|pat)|api\\.github\\.com")
            self.assertNotIn('href="/', html)
            self.assertNotIn('src="/', html)
            self.assertNotIn("__AUCTION_TOKEN__", html)
            self.assertNotIn("Keep the launcher open", html)
            self.assertNotIn("launcher", html)
            self.assertIn('id="load-preset" hidden', html)
            self.assertIn("Keep this tab open", html)
            self.assertIn("End session", html)
            self.assertIn('id="verify-tls" type="checkbox" checked disabled', html)
            self.assertIn("Your browser always verifies HTTPS", html)
            for name in ("app.js", "browser-api.js", "hosted-appointments.js", "styles.css"):
                self.assertEqual((destination / name).read_bytes(), (build_pages.ROOT / "web" / name).read_bytes())

    def test_rebuild_does_not_delete_unknown_files_or_overwrite_checkout(self):
        with tempfile.TemporaryDirectory() as folder:
            destination = build_pages.build(Path(folder) / "site")
            build_pages.build(destination)
            private = destination / "do-not-delete.txt"
            private.write_text("keep")
            with self.assertRaises(ValueError):
                build_pages.build(destination)
            self.assertEqual(private.read_text(), "keep")
            unrelated = Path(folder) / "other"
            unrelated.mkdir()
            (unrelated / "important.txt").write_text("keep")
            with self.assertRaises(ValueError):
                build_pages.build(unrelated)
        for directory in (build_pages.ROOT, build_pages.ROOT / "web", build_pages.ROOT.parent):
            with self.subTest(directory=directory), self.assertRaises(ValueError):
                build_pages.build(directory)


if __name__ == "__main__":
    unittest.main()
