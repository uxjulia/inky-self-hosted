"""InstaPods entry point for the combined Inky web application."""

from __future__ import annotations

import os
import sys
from argparse import ArgumentParser
from pathlib import Path

APP_ROOT = Path(__file__).resolve().parent
BACKEND_ROOT = APP_ROOT / "backend"

sys.path.insert(0, str(BACKEND_ROOT))


def configure_environment() -> None:
    data_dir = Path(os.environ.setdefault("INKY_DATA_DIR", str(Path.home() / "inky-data")))
    data_dir.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("INKY_DATABASE_URL", f"sqlite:///{data_dir / 'inky.db'}")
    os.environ.setdefault("INKY_STATIC_DIR", str(APP_ROOT / "frontend" / "dist"))
    os.environ.setdefault("INKY_APP_ROOT", str(APP_ROOT))
    os.environ.setdefault("PORT", "8000")


def main() -> None:
    configure_environment()

    parser = ArgumentParser()
    parser.add_argument("--build", action="store_true", help="build deployment assets and exit")
    arguments = parser.parse_args()

    from scripts.instapods import build_frontend, ensure_rar_extractor

    extractor_dir = ensure_rar_extractor()
    if extractor_dir is not None:
        os.environ["PATH"] = f"{extractor_dir}:{os.environ.get('PATH', '')}"
    static_index = Path(os.environ["INKY_STATIC_DIR"]) / "index.html"
    if arguments.build or not static_index.exists():
        build_frontend(APP_ROOT)

    if arguments.build:
        return

    import uvicorn
    from app.main import app

    uvicorn.run(app, host="0.0.0.0", port=int(os.environ["PORT"]), log_level="info")


if __name__ == "__main__":
    main()
