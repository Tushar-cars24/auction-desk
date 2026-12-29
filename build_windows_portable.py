"""Assemble a Windows x64 portable folder on any OS, without cross-compiling.

The runtime is the official CPython embeddable distribution. Its exact SHA256 is
pinned from the Python release manifest, rather than trusting a supplied ZIP.
This packages Windows binaries; it cannot execute their Windows smoke test on a
Mac or Linux build machine.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
from urllib.request import urlopen
import zipfile


ROOT = Path(__file__).resolve().parent
PYTHON_VERSION = "3.14.11"
RUNTIME_NAME = f"python-{PYTHON_VERSION}-embeddable-amd64.zip"
RUNTIME_URL = f"https://www.python.org/ftp/python/{PYTHON_VERSION}/{RUNTIME_NAME}"
RUNTIME_MANIFEST_URL = f"https://www.python.org/ftp/python/{PYTHON_VERSION}/windows-{PYTHON_VERSION}.json"
# Official manifest entry: pythonembed-3.14-64, not pythoncore-3.14-64.
RUNTIME_SHA256 = "516a66eb4ac3e0ae7d3ec16ae637f7857b4e7e50bfd7655a66a3c483cfbc8c47"
MAX_RUNTIME_BYTES = 64 * 1024 * 1024

LAUNCHER = """@echo off
setlocal
cd /d "%~dp0"
"%~dp0runtime\\python.exe" "%~dp0app.py" %*
set "auction_exit=%errorlevel%"
if not "%auction_exit%"=="0" (
    echo.
    echo Auction Desk closed with an error. Review the message above.
    pause
)
exit /b %auction_exit%
"""


def verified_runtime(runtime_zip: Path | None) -> Path:
    if runtime_zip is None:
        runtime_zip = ROOT / "build" / RUNTIME_NAME
        runtime_zip.parent.mkdir(parents=True, exist_ok=True)
        if not runtime_zip.exists():
            temporary = runtime_zip.with_suffix(".download")
            try:
                with urlopen(RUNTIME_URL, timeout=60) as response, temporary.open("wb") as target:
                    total = 0
                    while chunk := response.read(1024 * 1024):
                        total += len(chunk)
                        if total > MAX_RUNTIME_BYTES:
                            raise ValueError("Runtime download exceeds the size limit.")
                        target.write(chunk)
                temporary.replace(runtime_zip)
            finally:
                temporary.unlink(missing_ok=True)
    runtime_zip = runtime_zip.resolve(strict=True)
    if runtime_zip.stat().st_size > MAX_RUNTIME_BYTES:
        raise ValueError("Runtime ZIP exceeds the size limit.")
    with runtime_zip.open("rb") as source:
        actual = hashlib.file_digest(source, "sha256").hexdigest()
    if actual != RUNTIME_SHA256:
        raise ValueError(
            f"Runtime SHA256 mismatch. Expected {RUNTIME_SHA256}, received {actual}. "
            f"Use the exact official runtime: {RUNTIME_URL}"
        )
    return runtime_zip


def extract_runtime(runtime_zip: Path, target: Path) -> None:
    with zipfile.ZipFile(runtime_zip) as package:
        if len(package.infolist()) > 1000 or sum(item.file_size for item in package.infolist()) > 256 * 1024 * 1024:
            raise ValueError("Runtime ZIP contains too many files or is too large.")
        for item in package.infolist():
            path = PurePosixPath(item.filename)
            if path.is_absolute() or ".." in path.parts or "\\" in item.filename or ":" in item.filename:
                raise ValueError("Runtime ZIP contains an unsafe path.")
        package.extractall(target)

    required = ("python.exe", "python314.dll", "python314.zip", "python314._pth", "_ssl.pyd")
    for filename in required:
        if not (target / filename).is_file():
            raise ValueError(f"Official runtime is missing expected file: {filename}")
    pth_file = target / "python314._pth"
    paths = pth_file.read_text(encoding="utf-8").splitlines()
    if ".." not in paths:
        paths.append("..")
    # _pth enables isolated import paths. Add only the application directory;
    # retain the distribution's commented-out import site and ignore PYTHONPATH.
    pth_file.write_text("\n".join(paths) + "\n", encoding="utf-8")


def build(runtime_zip: Path | None, output: Path) -> dict:
    for required in ("app.py", "backend.py", "catalog.py", "presets.json", "web/index.html", "START-HERE.txt"):
        if not (ROOT / required).is_file():
            raise ValueError(f"Missing application file: {required}")
    runtime_zip = verified_runtime(runtime_zip)
    try:
        import certifi
    except ImportError as error:
        raise ValueError("Install requirements-build.txt in the build environment to bundle trusted TLS roots.") from error
    stage = ROOT / "build" / "windows-portable" / "AuctionDesk"
    if stage.exists():
        shutil.rmtree(stage)
    stage.mkdir(parents=True)
    extract_runtime(runtime_zip, stage / "runtime")
    for filename in ("app.py", "backend.py", "catalog.py", "stage_appointments.py", "stage_runner.py", "presets.json"):
        shutil.copy2(ROOT / filename, stage / filename)
    shutil.copy2(certifi.where(), stage / "cacert.pem")
    # Certifi wheels retain their license in the dist-info directory. Preserve
    # that notice beside the CA bundle without depending on a runtime package.
    from importlib.metadata import distribution
    certificate_distribution = distribution("certifi")
    certificate_notice_copied = False
    for file in certificate_distribution.files or ():
        if "license" in str(file).lower() and str(file).lower().endswith(("license", "license.txt", "license.md")):
            notice = certificate_distribution.locate_file(file)
            if notice.is_file():
                shutil.copy2(notice, stage / "CA-BUNDLE-LICENSE.txt")
                certificate_notice_copied = True
                break
    if not certificate_notice_copied:
        raise ValueError("Could not locate the Certifi distribution license for packaging.")
    shutil.copytree(ROOT / "web", stage / "web", ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store"))
    (stage / "Start Auction Desk.cmd").write_bytes(LAUNCHER.replace("\n", "\r\n").encode("ascii"))
    guide = (ROOT / "START-HERE.txt").read_text(encoding="utf-8")
    (stage / "START-HERE.txt").write_bytes(guide.replace("\n", "\r\n").encode("utf-8"))
    metadata = {
        "pythonVersion": PYTHON_VERSION,
        "architecture": "x86_64",
        "runtimeUrl": RUNTIME_URL,
        "runtimeSha256": RUNTIME_SHA256,
        "runtimeManifestUrl": RUNTIME_MANIFEST_URL,
        "caBundle": f"certifi {certificate_distribution.version}",
    }
    (stage / "runtime-source.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")

    if sys.platform == "win32":
        subprocess.run([str(stage / "runtime" / "python.exe"), str(stage / "app.py"), "--self-test"], check=True, timeout=120)
        smoke_test = "passed"
    else:
        # A source self-test still validates our assets and presets on the host.
        subprocess.run([sys.executable, str(stage / "app.py"), "--self-test"], check=True, timeout=120)
        smoke_test = "host source self-test passed; Windows runtime execution requires Windows"

    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as package:
        for file in sorted(stage.rglob("*")):
            if file.is_file() and "__pycache__" not in file.parts and file.suffix != ".pyc":
                package.write(file, Path("AuctionDesk") / file.relative_to(stage))
    with output.open("rb") as source:
        archive_sha256 = hashlib.file_digest(source, "sha256").hexdigest()
    return {
        "archive": str(output), "archiveSha256": archive_sha256,
        "runtimeSha256": RUNTIME_SHA256, "smokeTest": smoke_test,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime-zip", type=Path, help="Use a previously downloaded, hash-verified official runtime ZIP.")
    parser.add_argument("--output", type=Path, default=ROOT / "dist" / "AuctionDesk-windows-x86_64-portable.zip", help="Destination ZIP path.")
    options = parser.parse_args()
    try:
        result = build(options.runtime_zip, options.output)
    except (OSError, ValueError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        parser.exit(1, f"Build failed: {error}\n")
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
