"""Run the separate C2B stage harness for the desktop launcher and the GitHub Pages helper."""

from __future__ import annotations

import json
import os
from pathlib import Path
import random
import re
import shutil
import subprocess
from tempfile import NamedTemporaryFile
import threading
import time
from uuid import uuid4

from stage_runner import CREATE_TIMEOUT, MAX_BATCH, PLAN_TIMEOUT, RunnerError, StageRunner, run_url


VEHICLE_FIELDS = ("make", "makeId", "model", "modelId", "variant", "variantId", "year")
REPORT_FIELDS = ("registrationStateId", "insuranceType", "carRegion")
MANUAL_FIELDS = set(VEHICLE_FIELDS + REPORT_FIELDS)
ID_ALIASES = {"makeid": "makeId", "modelid": "modelId", "variantid": "variantId"}
FORM_FIELDS = MANUAL_FIELDS | {"count", "workers", "location", "slotTime", "gsFlag"}
PREFILL_ID = "lajpat-nagar-swift-qc"
PREFILL_FIELDS = {"preset", "count", "workers"}
RANDOM_FIELDS = {"random", "appointmentType", "count", "workers"}
JOB_ID = re.compile(r"[0-9a-f]{32}")
# Stage credentials an exact-slot booking through QC needs. Without both, the private runner creates the batch.
CREDENTIAL_CHECK = """
import sys
sys.path.insert(0, sys.argv[1])
from harness import config
print(all(config.secret(name) for name in ("LEAD_SERVICE_BASIC", "INS_ENGINE_AUTHORIZATION")))
"""
OPERATOR_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@cars24\.com")


def read_json(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def write_json(path, result):
    with NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as out:
        json.dump(result, out)
    os.replace(out.name, path)


class AppointmentJobs:
    def __init__(self, harness=None, state_dir=None, python=None):
        default_harness = Path.home() / "Desktop" / "c2b-stage-harness"
        self.harness = Path(harness or os.environ.get("C2B_STAGE_HARNESS_DIR") or default_harness).expanduser().resolve()
        default_state = Path.home() / ".local" / "state" / "c2b-stage-harness"
        self.state = Path(state_dir or os.environ.get("C2B_STAGE_STATE") or default_state).expanduser().resolve()
        self.jobs = self.state / "auction-desk"
        self.python = shutil.which(python or os.environ.get("C2B_STAGE_PYTHON") or "python3")
        self.script = self.harness / "tools" / "dashboard_appointments.py"
        self.runner = StageRunner(self.harness)
        self.plan_lock = threading.Lock()
        self.reviewed = None
        self.operator = self._operator() if self.script.is_file() else ""

    def _operator(self):
        email = os.environ.get("C2B_STAGE_EMAIL", "")
        if not email and shutil.which("git"):
            try:
                process = subprocess.run(["git", "config", "user.email"], cwd=self.harness, text=True,
                                         capture_output=True, check=False, timeout=5)
                email = process.stdout.strip()
            except (OSError, subprocess.TimeoutExpired):
                return ""
        return email if OPERATOR_EMAIL.fullmatch(email) else ""

    def _setup_error(self):
        if os.name != "posix":
            return "Open Auction Desk on macOS or Linux to use the stage appointment harness."
        if not self.python or not self.script.is_file() or not (self.harness / "c2b-stage").is_file():
            return "Set C2B_STAGE_HARNESS_DIR to the updated C2B stage harness checkout and run the launcher with Python 3.11 or later."
        return None

    def _prefill(self):
        fixtures = self.harness / "fixtures" / "stage"
        presets = read_json(fixtures / "dashboard-presets.json") or {}
        preset = presets.get(PREFILL_ID, {})
        profiles = read_json(fixtures / "cars.json") or {}
        vehicle = profiles.get("cars", {}).get(preset.get("car"), {})
        report = preset.get("expect", {})
        if (preset.get("until") != "qc-done" or preset.get("verifyViz") is not True
                or "location" not in preset or not set(VEHICLE_FIELDS) <= vehicle.keys()
                or not set(REPORT_FIELDS) <= report.keys()):
            return None
        fields = {key: vehicle[key] for key in VEHICLE_FIELDS}
        fields.update({key: report[key] for key in REPORT_FIELDS},
                      location=preset["location"], slotTime=preset.get("slotTime", ""))
        return {"id": PREFILL_ID, "fields": fields}

    def _cars(self):
        """The cars to pick from, and the store and car region each appointment type books."""
        listed = read_json(self.harness / "fixtures" / "stage" / "dashboard-cars.json") or {}
        return (listed["types"], listed["cars"]) if listed.get("types") and listed.get("cars") else ({}, {})

    def _region(self, kind, types):
        if not isinstance(kind, str) or kind not in types:
            raise ValueError("Choose an available appointment type.")
        return types[kind]["carRegion"]

    def _random_payload(self, data):
        types, cars = self._cars()
        self._region(data.get("appointmentType"), types)
        count = data.get("count")
        if data["random"] is not True or data.keys() != RANDOM_FIELDS or type(count) is not int or not 1 <= count <= 1000:
            raise ValueError("Random cars need an appointment type, a count and parallel workers.")
        names = []
        while len(names) < count:  # repeat a car only after every car has been used
            names += random.sample(sorted(cars), min(len(cars), count - len(names)))
        return {"action": "create", "appointmentType": data["appointmentType"], "cars": names,
                "count": count, "workers": data["workers"]}

    def _local_credentials(self):
        """Report whether this computer holds the stage credentials. Their values never leave the harness."""
        try:
            process = subprocess.run([self.python, "-I", "-c", CREDENTIAL_CHECK, str(self.harness)], text=True,
                                     capture_output=True, check=False, timeout=20)
        except (OSError, subprocess.TimeoutExpired):
            return False
        return process.stdout.strip() == "True"

    def config(self):
        unavailable = self._setup_error()
        if unavailable:
            return {"available": False, "message": unavailable}
        message = "" if self.operator else "Set C2B_STAGE_EMAIL to your CARS24 email, then restart to create appointments."
        types, cars = self._cars()
        result = {"available": True, "prefill": self._prefill(), "types": types, "carCount": len(cars)}
        listed = read_json(self.harness / "fixtures" / "stage" / "dashboard-cars.json") or {}
        if "gsFlag" in listed:  # older harness checkouts refuse the field
            result["gsFlag"] = listed["gsFlag"]
        if not self._local_credentials():
            message = message or self.runner.setup_error() or ""
            result["maxCount"] = MAX_BATCH
        return {**result, "canCreate": not message, "message": message}

    def _run(self, payload, *args, timeout=None, lease=None):
        interpreter_path = str(Path(self.python).parent)
        env = {**os.environ, "C2B_STAGE_STATE": str(self.state), "C2B_STAGE_EMAIL": self.operator,
               "PATH": interpreter_path + os.pathsep + os.environ.get("PATH", os.defpath)}
        command = [self.python, "-I", str(self.script), *map(str, args)]
        try:
            process = subprocess.run(command, input=json.dumps(payload), text=True, encoding="utf-8",
                                     errors="replace", capture_output=True, cwd=self.harness, env=env,
                                     timeout=timeout, pass_fds=(lease.fileno(),) if lease else ())
            result = json.loads(process.stdout)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return None
        return result if isinstance(result, dict) and "status" in result else None

    def plan(self, data):
        if error := self._setup_error():
            raise RuntimeError(error)
        kind = None
        if "preset" in data:
            if data["preset"] != PREFILL_ID or data.keys() - PREFILL_FIELDS or not self._prefill():
                raise ValueError("Choose the available prefilled appointment or use manual entry to change its fields.")
            payload = {**data, "action": "create"}
        elif "random" in data:
            kind = data.get("appointmentType")
            payload = self._random_payload(data)
        else:
            fields = dict(data)
            if "appointmentType" in fields:
                kind = fields.pop("appointmentType")
                region = self._region(kind, self._cars()[0])
                if str(fields.get("carRegion")) != str(region):
                    raise ValueError(f"{kind} appointments use car region {region}.")
            manual = {}
            for name, value in fields.items():
                key = ID_ALIASES.get(name, name)
                if key in manual:
                    raise ValueError(f"Duplicate manual field {key}.")
                manual[key] = value
            if not (MANUAL_FIELDS | {"location"}) <= manual.keys() or manual.keys() - FORM_FIELDS:
                raise ValueError("Supply all manual vehicle, registration, insurance, region, and booking location fields.")
            payload = {**manual, "action": "create", "until": "qc-done", "verifyViz": True}
        result = self._run(payload, "--plan", timeout=90)
        if not result or result["status"] != "PLANNED":
            raise ValueError((result or {}).get("error") or "The stage harness could not complete the plan.")
        result["planId"] = uuid4().hex
        if kind:
            result["appointmentType"] = kind
        with self.plan_lock:
            self.reviewed = (result["planId"], time.monotonic() + 600, payload, result)
        return result

    def _lease(self):
        import fcntl

        self.jobs.mkdir(mode=0o700, parents=True, exist_ok=True)
        lease = (self.jobs / "worker.lock").open("a")
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            lease.close()
            raise
        return lease

    def busy(self):
        if os.name != "posix" or not self.jobs.is_dir():
            return False
        try:
            with self._lease():
                return False
        except BlockingIOError:
            return True

    def _claim(self):
        try:
            return self._lease()
        except BlockingIOError as exc:
            raise RuntimeError("An appointment job is already running. Wait for its results.") from exc

    def _start(self, lease, target, *args):
        try:
            threading.Thread(target=target, args=(lease, *args), daemon=True).start()
        except BaseException:
            lease.close()
            raise

    def start(self, data):
        plan_id = data.get("planId")
        if set(data) != {"planId"} or not isinstance(plan_id, str) or not JOB_ID.fullmatch(plan_id):
            raise ValueError("Check availability before creating appointments.")
        if error := self._setup_error():
            raise RuntimeError(error)
        if not self.operator:
            raise ValueError("Set C2B_STAGE_EMAIL to your CARS24 email, then restart to create appointments.")
        directory = self.jobs / plan_id
        with self.plan_lock:
            if directory.is_dir():
                return self.get(plan_id)
            if not self.reviewed or self.reviewed[0] != plan_id or self.reviewed[1] <= time.monotonic():
                raise ValueError("The plan has expired. Check availability again.")
            _, _, payload, plan = self.reviewed
            if plan["planned"] != plan["requested"]:
                raise ValueError("There are too few available slots for this batch. Adjust the count or booking location.")
            # Only the runner can check a car that this computer could not look up in the stage catalogue.
            local = not plan.get("vehicleUnchecked") and self._local_credentials()
            if not local:
                if error := self.runner.setup_error():
                    raise RuntimeError(error)
                if plan["requested"] > MAX_BATCH:
                    raise ValueError(f"Create up to {MAX_BATCH} appointments at a time through the stage runner.")
            lease = self._claim()
            try:
                directory.mkdir(mode=0o700)
                write_json(directory / "job.json", self._new_job(plan))
            except OSError:
                lease.close()
                raise
            self._start(lease, self._create if local else self._create_remote, directory, payload, plan)
        return self.get(plan_id)

    @staticmethod
    def _new_job(plan):
        kind = {"appointmentType": plan["appointmentType"]} if "appointmentType" in plan else {}
        return {"status": "RUNNING", "rows": [], "requested": plan["requested"], **kind}

    def _create(self, lease, directory, payload, plan):
        with lease:
            checkpoint = directory / "checkpoint.json"
            result = self._run(payload, "--output", checkpoint, lease=lease)
            if not result:
                result = read_json(checkpoint) or {"rows": []}
                result.update(status="INTERRUPTED", error="The harness stopped before returning a result. Check any in-flight bookings before retrying.")
            write_json(directory / "job.json", {**self._new_job(plan), **result})

    def _create_remote(self, lease, directory, payload, plan):
        """Book through the private runner. It checks the slots again before it accepts a batch."""
        with lease:
            job_id = directory.name
            job = {**self._new_job(plan), "runUrl": run_url(job_id)}
            # The runner sets these itself and refuses requests that supply them.
            fields = {key: value for key, value in payload.items() if key not in ("action", "until", "verifyViz")}
            request = self.runner.request("plan", self.operator, payload=fields)
            job["remote"] = {"operation": "plan", "requestId": request["requestId"]}
            write_json(directory / "job.json", job)
            submitted = False
            try:
                self.runner.submit(job_id, request, "c2b-stage request: appointment plan", start=True)
                checked = self.runner.wait(job_id, request["requestId"], PLAN_TIMEOUT)
                if not checked:
                    raise RunnerError("The stage runner did not check the slots in time.")
                if checked["status"] != "PLANNED":
                    raise RunnerError(checked.get("error") or "The stage runner could not plan this batch.")
                if checked.get("vehicleUnchecked"):
                    raise RunnerError("This car has no saved profile, and the stage runner has no vehicle catalogue login to check it.")
                if checked.get("planned") != plan["requested"] or checked.get("slots") != plan.get("slots"):
                    raise RunnerError("The available slots changed after your review. Check availability again.")
                request = self.runner.request("create", self.operator, previous=request["requestId"])
                job["remote"] = {"operation": "create", "requestId": request["requestId"]}
                write_json(directory / "job.json", job)
                submitted = True
                self.runner.submit(job_id, request, f"c2b-stage request: batch of {plan['requested']}")
            except RunnerError as exc:
                if submitted:
                    job.update(status="INTERRUPTED", error=f"{exc} Check the Actions run before retrying.")
                else:
                    job.update(status="FAIL", error=f"{exc} Nothing was booked.")
                write_json(directory / "job.json", job)
                self.runner.forget(job_id)
                return
            self._finish_remote(directory, job)

    def _finish_remote(self, directory, job):
        result = self.runner.wait(directory.name, job["remote"]["requestId"], CREATE_TIMEOUT)
        job.update(result or {"status": "INTERRUPTED", "error": "The stage runner did not finish in time. Check its Actions run before retrying."})
        write_json(directory / "job.json", job)
        self.runner.forget(directory.name)

    def _resume_remote(self, lease, directory, job):
        """Pick up a batch the runner kept working on while this helper was closed. This only reads."""
        with lease:
            try:
                sent = job["remote"]["operation"] == "create" and self.runner.submitted(directory.name, job["remote"]["requestId"])
            except RunnerError:
                return  # Offline. The next status check tries again.
            if sent:
                self._finish_remote(directory, job)
                return
            job.update(status="INTERRUPTED", error="The helper closed before this batch was submitted. Nothing was booked.")
            write_json(directory / "job.json", job)

    def get(self, job_id=None):
        if job_id is None:
            directories = [item for item in self.jobs.iterdir() if JOB_ID.fullmatch(item.name) and item.is_dir()] if self.jobs.is_dir() else []
            if not directories:
                return {"job": None}
            job_id = max(directories, key=lambda item: (item.stat().st_mtime_ns, item.name)).name
        if not JOB_ID.fullmatch(job_id):
            raise KeyError(job_id)
        directory = self.jobs / job_id
        if not directory.is_dir():
            raise KeyError(job_id)
        busy = self.busy()
        job = read_json(directory / "job.json") or {"status": "RUNNING", "rows": []}
        if job["status"] == "RUNNING":
            checkpoint = read_json(directory / "checkpoint.json")
            if checkpoint:
                job.update(checkpoint)
            if not busy and "remote" in job:
                try:
                    self._start(self._lease(), self._resume_remote, directory, job)
                except BlockingIOError:
                    pass  # Another request resumed it first.
                busy = True
            elif not busy and job["status"] == "RUNNING":
                job.update(status="INTERRUPTED", error="The job stopped before completion. Check any in-flight bookings before retrying.")
        rows = []
        for row in job.get("rows", []):
            viz = row.get("viz", {})
            rows.append({**{key: row.get(key) for key in ("index", "appointmentId", "carId", "status", "reached", "error")},
                         **({"vehicle": row["vehicle"]} if row.get("vehicle") else {}),
                         "viz": {"status": viz.get("status", "NOT_CHECKED"), "fields": viz.get("fields", [])}})
        return {**{key: job[key] for key in ("status", "appointmentType", "requested", "planned", "unallocated", "unstarted", "inFlight", "error", "vizError", "runUrl") if job.get(key) is not None},
                "id": job_id, "busy": busy, "rows": rows}

    def refresh_viz(self, job_id):
        if error := self._setup_error():
            raise RuntimeError(error)
        job = self.get(job_id)
        if job["busy"]:
            raise RuntimeError("Wait for the current appointment job to finish.")
        directory = self.jobs / job_id
        saved = read_json(directory / "job.json")
        if not saved or saved["status"] == "RUNNING":
            saved = read_json(directory / "checkpoint.json")
        if not saved or "expectedViz" not in saved:
            raise ValueError("There are no QC reports to verify for this job.")
        expected = {row.get("appointmentId"): {"expect": row["expectedViz"]} for row in saved.get("rows", []) if "expectedViz" in row}
        appointments = {row["appointmentId"]: {"appointmentId": row["appointmentId"], "carId": row.get("carId"),
                                               **expected.get(row["appointmentId"], {})}
                        for row in job["rows"] if row["appointmentId"] and row["reached"] == "qc-done"
                        and row["viz"]["status"] != "VERIFIED"}
        if not appointments:
            return job
        saved["status"] = job["status"]
        payload = {"action": "verify", "appointments": list(appointments.values()), "expect": saved["expectedViz"]}
        self._start(self._claim(), self._refresh, directory, saved, payload)
        return self.get(job_id)

    def _refresh(self, lease, directory, job, payload):
        with lease:
            result = self._run(payload, lease=lease)
            if not result or result["status"] not in {"PASS", "PARTIAL"}:
                job["vizError"] = (result or {}).get("error") or "Viz verification could not finish. Refresh Viz to try again."
            else:
                job.pop("vizError", None)
                verified = {row["appointmentId"]: row for row in result["rows"]}
                for row in job["rows"]:
                    if updated := verified.get(row.get("appointmentId")):
                        row.update(viz=updated["viz"], carId=updated.get("carId") or row.get("carId"))
                if (job["status"] == "PARTIAL" and len(job["rows"]) == job["requested"]
                        and all(row["status"] == "PASS" and row["viz"]["status"] == "VERIFIED" for row in job["rows"])):
                    job["status"] = "PASS"
            write_json(directory / "job.json", job)
