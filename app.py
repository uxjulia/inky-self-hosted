"""InstaPods entry point for the combined Inky web application."""

from __future__ import annotations

import os
import sys
from argparse import ArgumentParser
from pathlib import Path

from dotenv import load_dotenv

from scripts.instapods import build_frontend, ensure_rar_extractor

APP_ROOT = Path(__file__).resolve().parent


def main() -> None:
    parser = ArgumentParser()
    parser.add_argument("--build", action="store_true", help="build the frontend and exit")
    arguments = parser.parse_args()

    load_dotenv(APP_ROOT / ".env")
    # The pod has a public URL. Keep the shared library read-only by default.
    mode = os.environ.setdefault("VITE_INKY_APP_MODE", "public")
    if mode not in {"public", "self-hosted"}:
        parser.error("VITE_INKY_APP_MODE must be public or self-hosted on InstaPods")
    os.environ.setdefault("INKY_PUBLIC_READ_ONLY", "1" if mode == "public" else "0")
    static_dir = APP_ROOT / "frontend" / "dist"
    # Vite embeds the mode at build time. Changing pod variables can restart
    # the service without running the Git build step again.
    mode_file = static_dir / f".inky-{mode}"
    if arguments.build or not mode_file.is_file() or not (static_dir / "index.html").is_file():
        build_frontend(APP_ROOT)
        mode_file.touch()
    if arguments.build:
        return

    # Keep private sources and files separate if the pod switches back to public mode.
    folder = "inky-data" if mode == "public" else "inky-private"
    data_dir = Path(os.environ.setdefault("INKY_DATA_DIR", str(Path.home() / folder)))
    os.environ.setdefault("INKY_DATABASE_URL", f"sqlite:///{data_dir / 'inky.db'}")
    os.environ["INKY_STATIC_DIR"] = str(static_dir)
    sys.path.insert(0, str(APP_ROOT / "backend"))

    import uvicorn
    from app.config import get_settings

    settings = get_settings()
    if settings.public_read_only != (mode == "public"):
        parser.error("INKY_PUBLIC_READ_ONLY must match VITE_INKY_APP_MODE. Remove it to use the mode default.")
    if bool(settings.auth_username) != bool(settings.auth_password):
        parser.error("Set both INKY_AUTH_USERNAME and INKY_AUTH_PASSWORD to enable sign-in")
    if not settings.public_read_only and not settings.auth_enabled:
        parser.error("Set INKY_AUTH_USERNAME and INKY_AUTH_PASSWORD for a private library on InstaPods")

    ensure_rar_extractor()
    from app.main import app

    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")), access_log=False)


if __name__ == "__main__":
    main()
