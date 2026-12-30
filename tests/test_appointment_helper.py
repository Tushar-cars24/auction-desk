"""Exercise the Pages helper and the git request flow against a local stand-in for the private repository."""

import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock
from urllib import error, request

import appointment_helper
from appointment_helper import PAGES_ORIGIN, HelperServer
from stage_appointments import AppointmentJobs, read_json, write_json
import stage_runner
from tests.test_stage_appointments import CARS, FAKE_HARNESS, FORM

SLOTS = [{"date": "2026-12-30", "time": "18:00:00", "inventoryId": 1}]
GIT_ENV = {**os.environ, **stage_runner.IDENTITY}


def git(folder, *args, stdin=None):
    return subprocess.run(["git", "-C", str(folder), *args], input=stdin, check=True, capture_output=True, text=True,
                          env=GIT_ENV).stdout.strip()


class FakeActions(threading.Thread):
    """Answer request branches the way the private workflow does: one result commit per request."""

    def __init__(self, origin, slots=SLOTS, unchecked=False):
        super().__init__(daemon=True)
        self.unchecked = {"vehicleUnchecked": True} if unchecked else {}
        self.origin, self.slots, self.seen, self.stopped = origin, slots, [], threading.Event()

    def run(self):
        while not self.stopped.wait(0.03):
            for ref in git(self.origin, "for-each-ref", "--format=%(refname)", "refs/heads/c2b-stage-requests").split():
                asked = json.loads(git(self.origin, "show", f"{ref}:{stage_runner.REQUEST_FILE}"))
                if asked["requestId"] in [item[0]["requestId"] for item in self.seen]:
                    continue
                self.seen.append((asked, git(self.origin, "log", "-1", "--format=%s", ref)))
                self.answer(ref, asked)

    def answer(self, ref, asked):
        result = {"requestId": asked["requestId"], "operation": asked["operation"], "requested": 1, "rows": []}
        if asked["operation"] == "plan":
            result.update(status="PLANNED", planned=1, slots=self.slots, **self.unchecked)
        else:
            row = {"index": 1, "appointmentId": "10011112223", "carId": 455364, "reached": "qc-done", "status": "PASS",
                   "viz": {"status": "PENDING"}}
            if self.seen[0][0].get("payload", {}).get("cars"):
                row.update(vehicle={"model": "Polo"}, expectedViz={"carRegion": 27, "modelId": 253})
            result.update(status="PARTIAL", rows=[row], expectedViz={"carRegion": 5})
        blob = git(self.origin, "hash-object", "-w", "--stdin", stdin=json.dumps(result))
        entries = [line for line in git(self.origin, "ls-tree", ref).splitlines() if not line.endswith(stage_runner.RESULT_FILE)]
        entries.append(f"100644 blob {blob}\t{stage_runner.RESULT_FILE}")
        tree = git(self.origin, "mktree", stdin="\n".join(entries) + "\n")
        git(self.origin, "update-ref", ref, git(self.origin, "commit-tree", tree, "-p", ref, "-m", "c2b-stage result"))


@unittest.skipUnless(os.name == "posix" and shutil.which("git"), "The stage harness runs on POSIX with git")
class AppointmentHelperTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "harness"
        self.origin = Path(temp.name) / "origin.git"
        for folder in ("tools", "harness"):
            (self.root / folder).mkdir(parents=True)
        fake = FAKE_HARNESS.replace('"planned": 1,', f'"planned": 1, "slots": {SLOTS!r},')
        (self.root / "tools" / "dashboard_appointments.py").write_text(fake)
        (self.root / "harness" / "config.py").write_text("def secret(name): return None\n")
        (self.root / "c2b-stage").touch()
        (self.root / ".gitignore").write_text("__pycache__/\n")
        subprocess.run(["git", "init", "-q", "--bare", str(self.origin)], check=True)
        git(self.root, "init", "-q")
        git(self.root, "add", ".")
        git(self.root, "commit", "-qm", "harness")
        url = f"https://github.com/{stage_runner.REPOSITORY}.git"
        git(self.root, "remote", "add", "origin", url)
        git(self.root, "config", f"url.{self.origin}.insteadOf", url)
        git(self.root, "push", "-q", "origin", f"HEAD:refs/heads/{stage_runner.RUNNER_BRANCH}")
        self.head = git(self.root, "rev-parse", "HEAD")
        self.state = Path(temp.name) / "state"
        self.jobs = self.new_jobs()
        self.server = HelperServer(port=0, appointment_jobs=self.jobs)
        worker = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def new_jobs(self):
        with mock.patch.dict(os.environ, {"C2B_STAGE_EMAIL": "tester@cars24.com"}):
            jobs = AppointmentJobs(self.root, self.state)
        jobs.runner.poll_seconds = 0.03
        return jobs

    def actions(self, **options):
        actions = FakeActions(self.origin, **options)
        actions.start()
        self.addCleanup(actions.join, 5)
        self.addCleanup(actions.stopped.set)
        return actions

    def call(self, path, data=None, method=None, **headers):
        headers = {"Origin": PAGES_ORIGIN, **headers}
        if data is not None:
            headers.setdefault("Content-Type", "application/json")
        req = request.Request(f"http://127.0.0.1:{self.server.server_port}{path}", method=method,
                              headers={key: value for key, value in headers.items() if value},
                              data=json.dumps(data).encode() if data is not None else None)
        try:
            response = request.urlopen(req, timeout=5)
        except error.HTTPError as failed:
            response = failed
        with response:
            body = response.read()
            return response.status, json.loads(body) if body else None, response.headers

    def finish(self, jobs=None):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            job = (jobs or self.jobs).get()
            if job.get("busy") is False and job["status"] != "RUNNING":
                return job
            time.sleep(0.03)
        self.fail("The appointment job did not finish.")

    def test_only_the_published_dashboard_can_use_the_appointment_routes(self):
        config = "/api/appointments/config"
        status, body, headers = self.call(config)
        self.assertEqual((status, body["canCreate"], body["maxCount"]), (200, True, 25))
        self.assertEqual(headers["Access-Control-Allow-Origin"], PAGES_ORIGIN)
        for origin in ("https://other.example", "null", None, PAGES_ORIGIN + ".evil.example", PAGES_ORIGIN.replace("https", "http")):
            with self.subTest(origin=origin):
                for method in ("GET", "OPTIONS"):
                    status, _, headers = self.call(config, method=method, Origin=origin)
                    self.assertEqual((status, headers["Access-Control-Allow-Origin"]), (403, None))
                self.assertEqual(self.call("/api/appointments/plan", FORM, Origin=origin)[0], 403)
        self.assertEqual(self.call(config, Host="rebound.example")[0], 403)
        for path in ("/", "/app.js", "/api/bootstrap", "/api/runs", "/api/appointmentsx"):
            self.assertEqual(self.call(path)[0], 404, path)
        self.assertEqual(self.call("/api/shutdown", {})[0], 404)
        # A form post skips the browser's preflight, so it must not be accepted.
        self.assertEqual(self.call("/api/appointments/plan", FORM, **{"Content-Type": "text/plain"})[0], 400)
        self.assertFalse((self.root / "calls.jsonl").exists())
        status, _, headers = self.call("/api/appointments/plan", method="OPTIONS")
        self.assertEqual((status, headers["Access-Control-Allow-Headers"]), (204, "Content-Type"))

    def test_batch_is_created_by_the_private_runner_without_local_credentials(self):
        actions = self.actions()
        status, plan, _ = self.call("/api/appointments/plan", FORM)
        self.assertEqual((status, actions.seen), (200, []))  # Checking slots writes nothing.
        ticket = {"planId": plan["planId"]}
        status, job, _ = self.call("/api/appointments", ticket)
        self.assertEqual((status, job["status"]), (202, "RUNNING"))
        self.call("/api/appointments", ticket)  # A repeat returns the same job.
        job = self.finish()
        self.assertEqual((job["status"], job["rows"][0]["appointmentId"], job["rows"][0]["carId"]), ("PARTIAL", "10011112223", 455364))
        self.assertIn(plan["planId"], job["runUrl"])
        (planned, _), (created, message) = actions.seen
        self.assertEqual(planned["payload"], FORM)
        self.assertEqual((planned["email"], created["previous"]), ("tester@cars24.com", planned["requestId"]))
        self.assertEqual((created["operation"], message), ("create", "c2b-stage request: batch of 1"))
        self.assertEqual(self.call(f"/api/appointments/{job['id']}/viz", {})[0], 202)
        self.assertEqual(self.finish()["rows"][0]["viz"]["status"], "VERIFIED")
        self.assertEqual(len(actions.seen), 2)
        # The harness checkout keeps its branch, commit and files.
        self.assertEqual(git(self.root, "rev-parse", "HEAD"), self.head)
        self.assertEqual(git(self.root, "status", "--porcelain"), "?? calls.jsonl")
        self.assertEqual(git(self.root, "for-each-ref", "refs/auction-desk"), "")

    def test_random_cars_go_through_the_runner_that_can_check_them(self):
        (self.root / "fixtures" / "stage").mkdir(parents=True)
        (self.root / "fixtures" / "stage" / "dashboard-cars.json").write_text(json.dumps(CARS))
        # Booking credentials alone cannot check an unlisted car, so the batch must not run on this computer.
        (self.root / "harness" / "config.py").write_text("def secret(name): return 'configured'\n")
        actions = self.actions()
        ask = {"random": True, "appointmentType": "C2B", "count": 1, "workers": 1}
        _, plan, _ = self.call("/api/appointments/plan", ask)
        job = self.call("/api/appointments", {"planId": plan["planId"]})[1]
        self.assertEqual(job["appointmentType"], "C2B")
        job = self.finish()
        self.assertEqual((job["appointmentType"], job["rows"][0]["vehicle"]), ("C2B", {"model": "Polo"}))
        sent = actions.seen[0][0]["payload"]
        self.assertEqual(sent, {"appointmentType": "C2B", "cars": [plan["vehicles"][0]["model"]], "count": 1, "workers": 1})
        self.call(f"/api/appointments/{job['id']}/viz", {})
        self.finish()
        checked = json.loads((self.root / "calls.jsonl").read_text().splitlines()[-1])["payload"]
        self.assertEqual(checked["appointments"][0]["expect"], {"carRegion": 27, "modelId": 253})

    def test_helper_restarts_right_after_use_but_never_runs_twice(self):
        port = self.server.server_port
        with self.assertRaises(OSError):
            HelperServer(port=port, appointment_jobs=self.jobs)
        self.call("/api/appointments/config")
        self.server.shutdown()
        self.server.server_close()
        self.server = HelperServer(port=port, appointment_jobs=self.jobs)
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.assertEqual(self.call("/api/appointments/config")[0], 200)
        self.server.shutdown()
        self.server.server_close()

    def test_changed_slots_stop_before_booking(self):
        actions = self.actions(slots=[{**SLOTS[0], "date": "2026-12-31"}])
        _, plan, _ = self.call("/api/appointments/plan", FORM)
        self.call("/api/appointments", {"planId": plan["planId"]})
        job = self.finish()
        self.assertEqual(job["status"], "FAIL")
        self.assertRegex(job["error"], "slots changed.*Nothing was booked")
        self.assertEqual([asked["operation"] for asked, _ in actions.seen], ["plan"])

    def test_car_the_runner_cannot_check_is_never_submitted_for_booking(self):
        actions = self.actions(unchecked=True)
        _, plan, _ = self.call("/api/appointments/plan", FORM)
        self.call("/api/appointments", {"planId": plan["planId"]})
        job = self.finish()
        self.assertEqual(job["status"], "FAIL")
        self.assertRegex(job["error"], "no saved profile.*Nothing was booked")
        self.assertEqual([asked["operation"] for asked, _ in actions.seen], ["plan"])

    def test_lost_push_reply_is_resolved_without_a_second_push(self):
        actions = self.actions()
        real, pushes = self.jobs.runner._git, []

        def flaky(*args, **options):
            output = real(*args, **options)
            if args[0] == "push":
                pushes.append(args)
                raise stage_runner.RunnerError("connection lost")
            return output

        _, plan, _ = self.call("/api/appointments/plan", FORM)
        with mock.patch.object(self.jobs.runner, "_git", side_effect=flaky):
            self.call("/api/appointments", {"planId": plan["planId"]})
            job = self.finish()
        self.assertEqual((job["status"], len(pushes), len(actions.seen)), ("PARTIAL", 2, 2))

    def test_restarted_helper_resumes_a_submitted_batch_and_never_resubmits(self):
        directory = self.jobs.jobs / ("b" * 32)
        directory.mkdir(parents=True)
        ask = self.jobs.runner.request("create", "tester@cars24.com", previous="c" * 32)
        saved = {"status": "RUNNING", "rows": [], "requested": 1, "remote": {"operation": "create", "requestId": ask["requestId"]}}
        write_json(directory / "job.json", saved)
        self.jobs.runner.submit(directory.name, ask, "c2b-stage request: batch of 1", start=True)
        actions = self.actions()
        self.assertEqual(self.finish(self.new_jobs())["rows"][0]["appointmentId"], "10011112223")
        self.assertEqual(len(actions.seen), 1)

        directory = self.jobs.jobs / ("d" * 32)
        directory.mkdir()
        write_json(directory / "job.json", {**saved, "remote": {"operation": "plan", "requestId": "e" * 32}})
        job = self.finish(self.new_jobs())
        self.assertEqual((job["id"], job["status"]), ("d" * 32, "INTERRUPTED"))
        self.assertIn("Nothing was booked", job["error"])
        self.assertEqual(len(actions.seen), 1)
        self.assertEqual(read_json(directory / "job.json")["status"], "INTERRUPTED")

    def test_wrong_harness_checkout_cannot_create(self):
        git(self.root, "remote", "set-url", "origin", "https://github.com/someone/c2b-inspection-service.git")
        config = self.jobs.config()
        self.assertEqual((config["available"], config["canCreate"]), (True, False))
        self.assertIn(stage_runner.REPOSITORY, config["message"])
        _, plan, _ = self.call("/api/appointments/plan", FORM)
        self.assertEqual(self.call("/api/appointments", {"planId": plan["planId"]})[0], 409)

    def test_background_setup_keeps_settings_but_never_credentials(self):
        env = {"C2B_STAGE_EMAIL": "tester@cars24.com", "C2B_STAGE_LEAD_SERVICE_BASIC": "sample-secret",
               "C2B_STAGE_INS_ENGINE_AUTHORIZATION": "sample-secret"}
        agent, calls = Path(self.root) / "agents" / "helper.plist", []
        with (mock.patch.dict(os.environ, env), mock.patch.object(appointment_helper, "AGENT", agent),
              mock.patch.object(appointment_helper, "LOG", Path(self.root) / "logs" / "helper.log"),
              mock.patch.object(appointment_helper, "launchctl", side_effect=lambda *args: calls.append(args[0]) or args[0] == "bootstrap"),
              mock.patch.object(appointment_helper, "listening", side_effect=[False, True]), mock.patch("builtins.print")):
            appointment_helper.install()
            saved = plistlib.loads(agent.read_bytes())
            appointment_helper.uninstall()
        self.assertEqual(calls, ["bootout", "bootstrap", "bootout"])
        self.assertFalse(agent.exists())
        self.assertNotIn("sample-secret", str(saved))
        self.assertEqual(saved["EnvironmentVariables"]["C2B_STAGE_EMAIL"], "tester@cars24.com")
        self.assertEqual(saved["ProgramArguments"][1:], [str(Path(appointment_helper.__file__).resolve())])
        self.assertTrue(saved["RunAtLoad"] and saved["KeepAlive"])


if __name__ == "__main__":
    unittest.main()
