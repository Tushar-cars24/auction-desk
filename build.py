"""Build and smoke-test a self-contained native Auction Desk distribution.

Run with the Python environment containing requirements-build.txt. Build on each
target OS: PyInstaller does not cross-compile native launchers.
"""

from __future__ import annotations

import json
from importlib.metadata import distribution
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import zipfile

import certifi


ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
BUILD = ROOT / "build"
NAME = "AuctionDesk"


def main() -> int:
    system = platform.system()
    if system not in {"Darwin", "Windows", "Linux"}:
        raise SystemExit(f"Unsupported build operating system: {system}")

    for required in ("app.py", "backend.py", "catalog.py", "presets.json", "web/index.html", "START-HERE.txt"):
        if not (ROOT / required).is_file():
            raise SystemExit(f"Missing application file: {required}")

    DIST.mkdir(exist_ok=True)
    BUILD.mkdir(exist_ok=True)
    certificate_distribution = distribution("certifi")
    certificate_notice = None
    for file in certificate_distribution.files or ():
        if "license" in str(file).lower() and str(file).lower().endswith(("license", "license.txt", "license.md")):
            notice = certificate_distribution.locate_file(file)
            if notice.is_file():
                certificate_notice = BUILD / "CA-BUNDLE-LICENSE.txt"
                shutil.copy2(notice, certificate_notice)
                break
    if certificate_notice is None:
        raise SystemExit("Could not locate the Certifi distribution license for packaging.")
    build_env = os.environ.copy()
    build_env["PYINSTALLER_CONFIG_DIR"] = str(BUILD / "pyinstaller-cache")
    command = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean", "--name", NAME,
        "--distpath", str(DIST),
        "--workpath", str(BUILD / "pyinstaller"),
        "--specpath", str(BUILD),
        "--paths", str(ROOT),
        "--add-data", f"{ROOT / 'presets.json'}:.",
        "--add-data", f"{ROOT / 'web'}:web",
        "--add-data", f"{certifi.where()}:.",
        "--add-data", f"{certificate_notice}:.",
    ]
    if system == "Darwin":
        command.extend([
            "--onedir", "--windowed",
            "--osx-bundle-identifier", "dev.auctiondesk.local",
        ])
    else:
        # The console supplies a visible launcher lifecycle and Ctrl+C to quit.
        command.extend(["--onefile", "--console"])
    command.append(str(ROOT / "app.py"))
    subprocess.run(command, cwd=ROOT, env=build_env, check=True)

    if system == "Darwin":
        artifact = DIST / f"{NAME}.app"
        executable = artifact / "Contents" / "MacOS" / NAME
    else:
        executable = DIST / (f"{NAME}.exe" if system == "Windows" else NAME)
        artifact = executable

    # This mode validates bundled assets and presets without calling the API.
    subprocess.run([str(executable), "--self-test"], cwd=DIST, check=True, timeout=120)

    system_label = {"Darwin": "macos", "Windows": "windows", "Linux": "linux"}[system]
    architecture = platform.machine().lower()
    architecture = {"amd64": "x86_64", "aarch64": "arm64"}.get(architecture, architecture)
    archive_name = f"{NAME}-{system_label}-{architecture}"

    if system == "Darwin":
        # ditto preserves the executable bits and symlinks inside the .app.
        archive = DIST / f"{archive_name}.zip"
        archive.unlink(missing_ok=True)
        subprocess.run([
            "ditto", "-c", "-k", "--sequesterRsrc", "--keepParent",
            str(artifact), str(archive),
        ], check=True)
        with zipfile.ZipFile(archive, "a", compression=zipfile.ZIP_DEFLATED) as package:
            package.write(ROOT / "START-HERE.txt", "START-HERE.txt")
    elif system == "Windows":
        archive = DIST / f"{archive_name}.zip"
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as package:
            package.write(executable, executable.name)
            package.write(ROOT / "START-HERE.txt", "START-HERE.txt")
    else:
        archive = DIST / f"{archive_name}.tar.gz"
        with tarfile.open(archive, "w:gz") as package:
            package.add(executable, arcname=executable.name)
            package.add(ROOT / "START-HERE.txt", arcname="START-HERE.txt")

    print(json.dumps({
        "executable": str(executable),
        "artifact": str(artifact),
        "archive": str(archive),
        "platform": system_label,
        "architecture": architecture,
        "smokeTest": "passed",
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
