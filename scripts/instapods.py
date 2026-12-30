"""Build Inky's frontend on a Python-only InstaPods pod."""

from __future__ import annotations

import hashlib
import os
import platform
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
from http.client import HTTPException
from pathlib import Path

NODE_VERSION = "22.24.0"
# https://nodejs.org/dist/v22.24.0/SHASUMS256.txt
NODE_SHA256 = {
    "x64": "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463",
    "arm64": "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85",
}
RAR_ARCHIVE = "rarlinux-x64-730"
RAR_SHA256 = "34831e28e6171ec02c2c099d84062740160835db0b81c9a4935d472163bfa3da"


def download_archive(url: str, sha256: str, destination: Path) -> None:
    print(f"Downloading {url}", flush=True)
    with tempfile.TemporaryFile() as archive:
        with urllib.request.urlopen(url, timeout=30) as response:
            shutil.copyfileobj(response, archive)
        archive.seek(0)
        if hashlib.file_digest(archive, "sha256").hexdigest() != sha256:
            raise ValueError(f"Checksum mismatch for {url}")
        archive.seek(0)
        with tarfile.open(fileobj=archive, mode="r:gz") as source:
            source.extractall(destination, filter="data")


def build_frontend(app_root: Path) -> None:
    architectures = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}
    arch = architectures.get(platform.machine().lower())
    if not arch or platform.system() != "Linux":
        raise RuntimeError("InstaPods frontend build requires Linux x64 or arm64.")

    cache = Path.home() / ".cache" / "inky"
    release = f"node-v{NODE_VERSION}-linux-{arch}"
    bin_dir = cache / release / "bin"
    if not (bin_dir / "node").is_file() or not (bin_dir / "npm").is_file():
        download_archive(f"https://nodejs.org/dist/v{NODE_VERSION}/{release}.tar.gz", NODE_SHA256[arch], cache)

    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}{os.pathsep}{env.get('PATH', '')}"
    frontend = app_root / "frontend"
    subprocess.run(["npm", "ci", "--include=dev"], cwd=frontend, env=env, check=True)
    subprocess.run(["npm", "run", "build"], cwd=frontend, env=env, check=True)


def ensure_rar_extractor() -> None:
    """RAR support is optional and must not prevent Inky from starting."""
    if shutil.which("unar") or shutil.which("unrar"):
        return
    if platform.system() != "Linux" or platform.machine().lower() not in {"x86_64", "amd64"}:
        return

    cache = Path.home() / ".cache" / "inky" / RAR_ARCHIVE
    unrar = cache / "rar" / "unrar"
    if not unrar.is_file():
        try:
            download_archive(f"https://www.rarlab.com/rar/{RAR_ARCHIVE}.tar.gz", RAR_SHA256, cache)
        except (OSError, HTTPException, tarfile.TarError, ValueError) as exc:
            print(f"RAR dictionary preparation unavailable: {exc}", flush=True)
            return
    os.environ["PATH"] = f"{unrar.parent}{os.pathsep}{os.environ.get('PATH', '')}"
