"""Collect native application archives into the folder recipients can copy."""

from __future__ import annotations

import hashlib
from pathlib import Path
import shutil
import tarfile
import zipfile


ROOT = Path(__file__).resolve().parent


def main():
    archives = sorted([
        *(ROOT / "dist").glob("AuctionDesk-*.zip"),
        *(ROOT / "dist").glob("AuctionDesk-*.tar.gz"),
    ])
    if not archives:
        raise SystemExit("No packages found in dist/. Build a native package first.")
    for archive in archives:
        if archive.suffix == ".zip":
            with zipfile.ZipFile(archive) as package:
                bad_file = package.testzip()
                if bad_file:
                    raise SystemExit(f"Damaged archive: {archive.name}: {bad_file}")
                names = package.namelist()
        else:
            with tarfile.open(archive, "r:gz") as package:
                names = package.getnames()
                for member in package:
                    if member.isfile():
                        with package.extractfile(member) as stream:
                            while stream.read(1024 * 1024):
                                pass
        if not any(Path(name).name == "START-HERE.txt" for name in names):
            raise SystemExit(f"Rebuild {archive.name} to include the launch guide.")
    share = ROOT / "share"
    share.mkdir(exist_ok=True)
    checksums = []
    for archive in archives:
        target = share / archive.name
        shutil.copy2(archive, target)
        with target.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        checksums.append(f"{digest}  {target.name}")
    shutil.copy2(ROOT / "START-HERE.txt", share / "START-HERE.txt")
    (share / "SHA256SUMS.txt").write_text("\n".join(checksums) + "\n", encoding="ascii")
    print(f"Shareable packages: {share}")
    for archive in archives:
        print(f"  {archive.name}")


if __name__ == "__main__":
    main()
