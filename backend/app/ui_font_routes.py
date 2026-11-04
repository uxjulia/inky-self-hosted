from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from starlette.concurrency import run_in_threadpool

from .ui_font_prep import MAX_UI_FONT_BYTES, UiFontPrepError, prepare_ui_font_isolated


router = APIRouter()
_preparing = asyncio.Semaphore(1)


class _TemporaryFontResponse(FileResponse):
    async def __call__(self, scope, receive, send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            # A client can disconnect before FileResponse runs background tasks.
            await run_in_threadpool(shutil.rmtree, Path(self.path).parent, ignore_errors=True)


@router.post("/api/fonts/prepare")
async def prepare_font(file: UploadFile = File(...)) -> FileResponse:
    work_dir: Path | None = None
    try:
        suffix = Path(file.filename or "").suffix.lower()
        if suffix not in (".ttf", ".otf"):
            raise HTTPException(status_code=400, detail="Choose a static regular .ttf or .otf font.")
        if _preparing.locked():
            raise HTTPException(status_code=429, detail="Another UI font is being prepared. Try again shortly.")
        async with _preparing:
            work_dir = Path(tempfile.mkdtemp(prefix="inky-ui-font-"))
            source = work_dir / f"upload{suffix}"
            size = 0
            with source.open("wb") as destination:
                while chunk := await file.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_UI_FONT_BYTES:
                        raise HTTPException(status_code=413, detail="UI font files must be no larger than 32 MiB.")
                    destination.write(chunk)
            try:
                result = await run_in_threadpool(prepare_ui_font_isolated, source, work_dir)
            except UiFontPrepError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        source.unlink()
        response = _TemporaryFontResponse(
            work_dir / "prepared.zip",
            media_type="application/zip",
            filename=result["filename"],
            headers={"X-Inky-Ui-Font": json.dumps(result, ensure_ascii=True), "Cache-Control": "no-store"},
        )
        work_dir = None  # The response owns cleanup once its download finishes.
        return response
    finally:
        await file.close()
        if work_dir is not None:
            shutil.rmtree(work_dir, ignore_errors=True)
