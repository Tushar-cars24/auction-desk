"""Send appointment batches to the private stage runner with this computer's own git login.

The runner is a GitHub Actions workflow in the private harness repository. It holds the stage credentials, reads a
request file pushed on a request branch, and commits the result to the same branch. Nobody supplies a token here:
git uses the login that already lets this computer push to that repository.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import time
from uuid import uuid4


REPOSITORY = "CSPL-CARS24/c2b-inspection-service"
RUNNER_BRANCH = "codex/auction-desk-stage-runner"
REQUEST_FILE = ".c2b-stage-request.json"
RESULT_FILE = ".c2b-stage-result.json"
MAX_BATCH = 25  # the runner refuses larger batches
PLAN_TIMEOUT = 600
CREATE_TIMEOUT = 3300  # the workflow stops itself after 50 minutes
IDENTITY = {f"GIT_{role}_{field}": value for role in ("AUTHOR", "COMMITTER")
            for field, value in (("NAME", "c2b-stage"), ("EMAIL", "c2b-stage@users.noreply.github.com"))}


class RunnerError(RuntimeError):
    pass


def branch(job_id):
    return "c2b-stage-requests/auction-desk-" + job_id


def run_url(job_id):
    return f"https://github.com/{REPOSITORY}/actions?query=branch%3A" + branch(job_id).replace("/", "%2F")


class StageRunner:
    def __init__(self, checkout, poll_seconds=6):
        self.checkout = Path(checkout)
        self.poll_seconds = poll_seconds

    def _git(self, *args, env=None, stdin="", timeout=60):
        try:
            process = subprocess.run(["git", "-C", str(self.checkout), *args], input=stdin, capture_output=True,
                                     text=True, timeout=timeout,
                                     env={**os.environ, "GIT_TERMINAL_PROMPT": "0", **(env or {})})
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise RunnerError("Git did not respond while contacting the stage runner.") from exc
        if process.returncode:
            raise RunnerError("Git could not reach the private stage runner. Check that this computer can push to "
                              + REPOSITORY + ".")
        return process.stdout.strip()

    def setup_error(self):
        try:
            origin = self._git("config", "--get", "remote.origin.url")
        except RunnerError:
            origin = ""
        if not re.search(r"github\.com[:/]" + re.escape(REPOSITORY) + r"(\.git)?/?$", origin, re.IGNORECASE):
            return "The stage harness folder must be a git checkout of " + REPOSITORY + " to create appointments."
        return None

    def _fetch(self, name, job_id):
        ref = "refs/auction-desk/" + job_id
        self._git("fetch", "-q", "--no-write-fetch-head", "--no-tags", "origin", f"+refs/heads/{name}:{ref}")
        return self._git("rev-parse", ref)

    def _file(self, commit, name):
        try:
            data = json.loads(self._git("show", f"{commit}:{name}"))
        except (RunnerError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def submit(self, job_id, request, message, start=False):
        """Commit one request without touching the harness working tree, then push it to its own branch."""
        parent = self._fetch(RUNNER_BRANCH if start else branch(job_id), job_id)
        with TemporaryDirectory() as folder:
            index = {"GIT_INDEX_FILE": str(Path(folder) / "index")}
            blob = self._git("hash-object", "-w", "--stdin", stdin=json.dumps(request))
            self._git("read-tree", parent, env=index)
            self._git("update-index", "--add", "--cacheinfo", f"100644,{blob},{REQUEST_FILE}", env=index)
            tree = self._git("write-tree", env=index)
        commit = self._git("commit-tree", tree, "-p", parent, "-m", message, env=IDENTITY)
        try:
            self._git("push", "-q", "origin", f"{commit}:refs/heads/{branch(job_id)}", timeout=120)
        except RunnerError:
            # The push may have landed even though its reply was lost. Never send a second one.
            if not self.submitted(job_id, request["requestId"]):
                raise

    def submitted(self, job_id, request_id):
        return self._file(self._fetch(branch(job_id), job_id), REQUEST_FILE).get("requestId") == request_id

    def wait(self, job_id, request_id, timeout):
        """Return the result for this exact request, or None when the runner has not finished in time."""
        deadline = time.monotonic() + timeout
        while True:
            try:
                result = self._file(self._fetch(branch(job_id), job_id), RESULT_FILE)
            except RunnerError:
                result = {}  # A dropped connection does not change the job. Read again.
            if result.get("overall") == "CRASH":
                return {"status": "INTERRUPTED", "rows": [], "error": "The stage runner stopped early. Check its Actions run before retrying."}
            if result.get("requestId") == request_id and result.get("status") not in (None, "RUNNING"):
                return result
            if time.monotonic() >= deadline:
                return None
            time.sleep(self.poll_seconds)

    def forget(self, job_id):
        try:
            self._git("update-ref", "-d", "refs/auction-desk/" + job_id)
        except RunnerError:
            pass

    @staticmethod
    def request(operation, email, **fields):
        return {"action": "dashboard", "operation": operation, "requestId": uuid4().hex, "email": email, **fields}
