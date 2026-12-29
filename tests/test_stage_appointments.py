"""Exercise the launcher and its subprocess contract without any stage writes."""

import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest import mock
from urllib import error, request

from app import DashboardServer
from stage_appointments import AppointmentJobs


FAKE_HARNESS = """
import json
from pathlib import Path
import sys
import time

payload = json.load(sys.stdin)
with Path("calls.jsonl").open("a") as calls:
    calls.write(json.dumps({"args": sys.argv[1:], "payload": payload}) + "\\n")
row = {"appointmentId": "10011112223", "carId": 455364, "viz": {"status": "PENDING"}}
expect = {"registrationStateId": 19, "insuranceType": "", "carRegion": 5}
if "preset" in payload:
    expect.update(registrationCityId=0, duplicateKey="Yes")
if "--plan" in sys.argv:
    result = {"status": "PLANNED", "requested": payload["count"], "planned": 1, "expectedViz": expect}
elif payload["action"] == "verify":
    row["viz"]["status"] = "VERIFIED"
    result = {"status": "PASS", "rows": [row]}
else:
    output = Path(sys.argv[sys.argv.index("--output") + 1])
    result = {"status": "RUNNING", "requested": 1, "rows": [], "inFlight": [1], "expectedViz": expect}
    output.write_text(json.dumps(result))
    deadline = time.monotonic() + 4
    while not Path("release").exists() and time.monotonic() < deadline:
        time.sleep(0.02)
    row.update(index=1, reached="qc-done", status="PASS")
    result.update(status="PARTIAL", rows=[row], inFlight=[])
    output.write_text(json.dumps(result))
print(json.dumps(result))
"""

FORM = {
    "make": "Maruti Suzuki", "makeId": 21, "model": "Swift", "modelId": 146,
    "variant": "VXI", "variantId": 7406, "year": 2022, "registrationStateId": 19,
    "insuranceType": "", "carRegion": 5, "count": 1, "workers": 1,
    "location": {"storeId": 16, "storeName": "Lajpat Nagar", "storeCityId": 2, "stateId": 1,
                 "zoneId": 74, "lat": 7.63, "lng": 80.81},
}
PRESET_INFO = {"until": "qc-done", "car": "swift-petrol", "verifyViz": True, "location": FORM["location"], "slotTime": "18:00",
               "expect": {"registrationStateId": 19, "insuranceType": "", "carRegion": 5, "registrationCityId": 0}}


@unittest.skipUnless(os.name == "posix", "The stage harness runs on POSIX")
class StageAppointmentTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "tools").mkdir()
        (self.root / "tools" / "dashboard_appointments.py").write_text(FAKE_HARNESS, encoding="utf-8")
        (self.root / "c2b-stage").touch()
        (self.root / "harness").mkdir()
        (self.root / "harness" / "config.py").write_text("def secret(name): return 'configured'\n")
        fixtures = self.root / "fixtures" / "stage"
        fixtures.mkdir(parents=True)
        (fixtures / "dashboard-presets.json").write_text(json.dumps({"lajpat-nagar-swift-qc": PRESET_INFO}))
        vehicle = {key: FORM[key] for key in ("make", "makeId", "model", "modelId", "variant", "variantId", "year")}
        (fixtures / "cars.json").write_text(json.dumps({"cars": {"swift-petrol": vehicle}}))
        with mock.patch.dict(os.environ, {"C2B_STAGE_EMAIL": "tester@cars24.com"}):
            self.jobs = AppointmentJobs(self.root, self.root / "state")
        self.server = DashboardServer(appointment_jobs=self.jobs)
        worker = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def call(self, path, data=None, token=True, origin=None):
        headers = {"X-Auction-Token": self.server.token} if token else {}
        if origin:
            headers["Origin"] = origin
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = request.Request(self.server.origin + "/api/appointments" + path, headers=headers,
                              data=json.dumps(data).encode() if data is not None else None)
        try:
            with request.urlopen(req, timeout=4) as response:
                return response.status, json.load(response)
        except error.HTTPError as response:
            return response.code, json.load(response)

    def wait_for(self, check):
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            _, job = self.call("")
            if check(job):
                return job
            time.sleep(0.025)
        self.fail("Appointment job did not reach the expected state.")

    def test_plan_create_checkpoint_restore_and_read_only_viz(self):
        self.assertEqual(self.call("", token=False)[0], 403)
        self.assertEqual(self.call("/plan", FORM, origin="https://other.example")[0], 403)
        self.assertEqual(self.call("/plan", {**FORM, "remote": True})[0], 400)
        status, plan = self.call("/plan", {**FORM, "count": 2})
        self.assertEqual((status, plan["planned"]), (200, 1))
        self.assertEqual(self.call("", {"planId": plan["planId"]})[0], 400)

        manual = {key.lower() if key in {"makeId", "modelId", "variantId"} else key: value for key, value in FORM.items()}
        self.assertEqual(self.call("/plan", {**manual, "makeId": 21})[0], 400)
        status, plan = self.call("/plan", manual)
        self.assertEqual(status, 200)
        self.assertEqual(self.call(""), (200, {"job": None}))
        ticket = {"planId": plan["planId"]}
        status, job = self.call("", ticket)
        self.assertEqual((status, job["id"]), (202, ticket["planId"]))
        self.assertEqual(self.call("", ticket)[1]["id"], job["id"])
        self.wait_for(lambda row: row.get("inFlight") == [1])
        self.assertEqual(self.call(f"/{job['id']}/viz", {})[0], 409)
        (self.root / "release").touch()
        finished = self.wait_for(lambda row: row.get("busy") is False)
        restored = AppointmentJobs(self.root, self.root / "state").get()
        self.assertEqual(restored, finished)
        row = finished["rows"][0]
        self.assertEqual((row["appointmentId"], row["carId"], row["reached"], row["viz"]["status"]),
                         ("10011112223", 455364, "qc-done", "PENDING"))

        self.assertEqual(self.call(f"/{job['id']}/viz", {})[0], 202)
        checked = self.wait_for(lambda row: row.get("busy") is False and row["status"] == "PASS")
        self.assertEqual(checked["rows"][0]["viz"]["status"], "VERIFIED")
        calls = [json.loads(line) for line in (self.root / "calls.jsonl").read_text().splitlines()]
        self.assertEqual([call["args"][:1] for call in calls], [["--plan"], ["--plan"], ["--output"], []])
        self.assertEqual(calls[2]["payload"], {**FORM, "action": "create", "until": "qc-done", "verifyViz": True})
        self.assertEqual(calls[3]["payload"]["appointments"], [{"appointmentId": "10011112223", "carId": 455364}])
        self.assertEqual(calls[3]["payload"]["expect"], {"registrationStateId": 19, "insuranceType": "", "carRegion": 5})

    def test_prefilled_mode_uses_the_harness_preset_through_creation(self):
        status, config = self.call("/config")
        self.assertEqual(status, 200)
        prefill = config["prefill"]
        fields = prefill["fields"]
        self.assertEqual(prefill["id"], "lajpat-nagar-swift-qc")
        self.assertEqual((fields["makeId"], fields["modelId"], fields["variantId"], fields["year"]), (21, 146, 7406, 2022))
        self.assertEqual((fields["registrationStateId"], fields["insuranceType"], fields["carRegion"]), (19, "", 5))
        preset = {"preset": prefill["id"], "count": 1, "workers": 1}
        self.assertEqual(self.call("/plan", {**preset, "insuranceType": "Comprehensive"})[0], 400)
        status, plan = self.call("/plan", preset)
        self.assertEqual((status, plan["expectedViz"]["registrationCityId"]), (200, 0))
        (self.root / "release").touch()
        self.assertEqual(self.call("", {"planId": plan["planId"]})[0], 202)
        job = self.wait_for(lambda result: result.get("busy") is False)
        self.assertEqual(job["rows"][0]["appointmentId"], "10011112223")
        calls = [json.loads(line)["payload"] for line in (self.root / "calls.jsonl").read_text().splitlines()]
        self.assertEqual(calls, [{**preset, "action": "create"}] * 2)

    def test_abandoned_checkpoint_preserves_in_flight_appointments(self):
        directory = self.jobs.jobs / ("a" * 32)
        directory.mkdir(parents=True)
        (directory / "checkpoint.json").write_text(json.dumps({"status": "RUNNING", "inFlight": [2], "rows": []}))
        result = self.jobs.get()
        self.assertEqual((result["status"], result["inFlight"], result["busy"]), ("INTERRUPTED", [2], False))
