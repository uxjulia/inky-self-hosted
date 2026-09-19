"""Run memory-intensive dictionary preparation outside the web-server process."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable

from .config import get_settings
from .heavy_work import HEAVY_WORK_LOCK, WAITING_FOR_HEAVY_WORK_MESSAGE


ProgressCallback = Callable[[int, str], None]


def prepare_dictionary_zip_isolated(
    source_path: Path,
    output_dir: Path,
    progress: ProgressCallback | None = None,
) -> dict[str, object]:
    """Prepare one dictionary in a child process and return its small result."""

    output_dir.mkdir(parents=True, exist_ok=True)
    result_file = tempfile.NamedTemporaryFile(
        prefix=".inky-dictionary-worker-result-", suffix=".json", dir=output_dir, delete=False
    )
    result_path = Path(result_file.name)
    result_file.close()

    try:
        if progress:
            progress(0, WAITING_FOR_HEAVY_WORK_MESSAGE)
        with HEAVY_WORK_LOCK:
            if progress:
                progress(2, "Preparing dictionary")
            try:
                completed = subprocess.run(
                    [
                        sys.executable,
                        "-m",
                        "app.dictionary_worker",
                        str(source_path),
                        str(output_dir),
                        str(result_path),
                    ],
                    cwd=Path(__file__).resolve().parents[1],
                    env=os.environ.copy(),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    text=True,
                    timeout=get_settings().dictionary_prepare_timeout_seconds,
                    check=False,
                )
            except subprocess.TimeoutExpired as exc:
                raise RuntimeError("Dictionary preparation exceeded the server time limit") from exc

        if completed.returncode != 0:
            detail = _worker_error_detail(completed.stderr)
            raise RuntimeError(detail or "Dictionary preparation worker exited without an error message")

        try:
            result = json.loads(result_path.read_text())
            prepared_path = Path(result["output_path"]).resolve()
        except (OSError, KeyError, TypeError, json.JSONDecodeError) as exc:
            raise RuntimeError("Dictionary preparation worker returned an invalid result") from exc

        output_root = output_dir.resolve()
        if (
            not isinstance(result, dict)
            or not prepared_path.is_relative_to(output_root)
            or not prepared_path.is_file()
        ):
            raise RuntimeError("Dictionary preparation worker did not produce a dictionary archive")
        if progress:
            progress(95, "Finishing dictionary preparation")
        return result
    finally:
        result_path.unlink(missing_ok=True)


def _worker_error_detail(stderr: str) -> str:
    """Return the worker's final exception message without its traceback."""

    error_line = next((line.strip() for line in reversed(stderr.splitlines()) if line.strip()), "")
    _exception, separator, message = error_line.partition(": ")
    return message if separator else error_line
