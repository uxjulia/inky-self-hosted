"""Build Inky's Vite frontend on a Python-only InstaPods pod."""

from __future__ import annotations

import os
import platform
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
from pathlib import Path

NODE_VERSION = "22.14.0"
UNRAR_VERSION = "7.23"


def node_platform() -> str:
    architectures = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}
    architecture = architectures.get(platform.machine().lower())
    if architecture is None or platform.system() != "Linux":
        raise RuntimeError("InstaPods frontend bootstrap requires Linux x64 or arm64.")
    return f"linux-{architecture}"


def node_binary() -> Path:
    cache_dir = Path(os.environ.get("INKY_NODE_CACHE_DIR", Path.home() / ".cache" / "inky"))
    return cache_dir / f"node-v{NODE_VERSION}-{node_platform()}" / "bin" / "node"


def install_node(node: Path) -> None:
    node.parent.parent.mkdir(parents=True, exist_ok=True)
    archive_name = f"node-v{NODE_VERSION}-{node_platform()}.tar.gz"
    archive_url = f"https://nodejs.org/dist/v{NODE_VERSION}/{archive_name}"

    print(f"Downloading Node.js {NODE_VERSION} for the frontend build...")
    with tempfile.TemporaryDirectory() as temp_dir:
        archive = Path(temp_dir) / archive_name
        urllib.request.urlretrieve(archive_url, archive)
        with tarfile.open(archive, "r:gz") as source:
            source.extractall(node.parent.parent.parent, filter="data")


def build_frontend(app_root: Path) -> None:
    node = node_binary()
    if not node.exists():
        install_node(node)

    npm = node.parent / "npm"
    if not npm.exists():
        raise RuntimeError(f"Node.js bootstrap did not produce npm at {npm}.")

    frontend = app_root / "frontend"
    env = os.environ.copy()
    env["PATH"] = f"{node.parent}:{env.get('PATH', '')}"
    subprocess.run([str(npm), "ci"], cwd=frontend, env=env, check=True)
    subprocess.run([str(npm), "run", "build"], cwd=frontend, env=env, check=True)


def ensure_rar_extractor() -> Path | None:
    """Return a directory containing an available RAR extractor.

    InstaPods Python pods do not provide root access for ``apt install unar``.
    rarfile supports RARLAB's ``unrar`` as well, so cache its official Linux
    x64 distribution when neither extractor is already installed.
    """

    if shutil.which("unar") or shutil.which("unrar"):
        return None
    if platform.system() != "Linux" or node_platform() != "linux-x64":
        print("RAR dictionary preparation is unavailable: no unar/unrar extractor for this platform.")
        return None

    cache_dir = Path(os.environ.get("INKY_RAR_CACHE_DIR", Path.home() / ".cache" / "inky"))
    unrar = cache_dir / f"rarlinux-x64-{UNRAR_VERSION.replace('.', '')}" / "rar" / "unrar"
    if not unrar.exists():
        archive_name = f"rarlinux-x64-{UNRAR_VERSION.replace('.', '')}.tar.gz"
        archive_url = f"https://www.rarlab.com/rar/{archive_name}"
        print(f"Downloading RARLAB unrar {UNRAR_VERSION} for dictionary preparation...")
        with tempfile.TemporaryDirectory() as temp_dir:
            archive = Path(temp_dir) / archive_name
            urllib.request.urlretrieve(archive_url, archive)
            with tarfile.open(archive, "r:gz") as source:
                source.extractall(unrar.parent.parent, filter="data")
        unrar.chmod(0o755)

    return unrar.parent


if __name__ == "__main__":
    build_frontend(Path(__file__).resolve().parents[1])
