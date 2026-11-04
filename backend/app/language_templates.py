"""Load the latest public RC's complete language editor snapshot."""
from __future__ import annotations

import asyncio
from io import BytesIO
import json
import re
import time
from urllib.parse import quote
import zipfile

import httpx
from fastapi import APIRouter, HTTPException

from .crossink_firmware import CROSSINK_RELEASE_API_URL, RELEASE_CACHE_SECONDS

router = APIRouter()
MAX_BUNDLE_BYTES = 18 * 1024 * 1024
MAX_TEMPLATE_BYTES = 1024 * 1024
MAX_TRANSLATION_BYTES = 256 * 1024
TRANSLATION_PATH = re.compile(r"translations/[a-f0-9]{64}\.yaml\Z")
_cache: tuple[float, dict] | None = None
_lock = asyncio.Lock()


async def read_download(client: httpx.AsyncClient, url: str, limit: int) -> bytes:
    async with client.stream("GET", url, headers={"User-Agent": "Inky"}) as response:
        response.raise_for_status()
        data = bytearray()
        async for chunk in response.aiter_bytes():
            data.extend(chunk)
            if len(data) > limit:
                raise ValueError("The RC language download exceeds its size limit.")
        return bytes(data)


def select_bundle(releases: object) -> str:
    if not isinstance(releases, list):
        raise ValueError("GitHub returned invalid release metadata.")
    for release in releases:
        if not isinstance(release, dict) or release.get("draft") or not release.get("prerelease"):
            continue
        tag = release.get("tag_name")
        assets = release.get("assets")
        if not isinstance(tag, str) or not tag or not isinstance(assets, list):
            continue
        for asset in assets:
            if not isinstance(asset, dict):
                continue
            name = asset.get("name", "")
            if not isinstance(name, str) or not re.fullmatch(r"crossink-languages-[A-Za-z0-9._-]+\.zip", name):
                continue
            url = f"https://github.com/uxjulia/CrossInk/releases/download/{quote(tag, safe='')}/{name}"
            if asset.get("browser_download_url") == url:
                return url
    raise ValueError("No public release candidate with a language template is available yet.")


def unpack_bundle(data: bytes, source: str) -> dict:
    with zipfile.ZipFile(BytesIO(data)) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError("The RC language bundle contains duplicate files.")

        def read(name: str, limit: int) -> str:
            info = archive.getinfo(name)
            if info.file_size > limit:
                raise ValueError("An RC language file exceeds its size limit.")
            return archive.read(info).decode("utf-8")

        template_text = read("language-template.json", MAX_TEMPLATE_BYTES)
        template = json.loads(template_text)
        languages = template.get("languages") if isinstance(template, dict) else None
        if not isinstance(languages, list) or len(languages) > 48:
            raise ValueError("The RC language template has an invalid language list.")
        translations = {}
        for language in languages:
            if not isinstance(language, dict):
                raise ValueError("The RC language template has an invalid language entry.")
            descriptor = language.get("translation")
            if descriptor is None:
                continue
            filename = descriptor.get("filename") if isinstance(descriptor, dict) else None
            if not isinstance(filename, str) or not TRANSLATION_PATH.fullmatch(filename):
                raise ValueError("The RC language template has an invalid translation path.")
            translations[filename] = read(filename, MAX_TRANSLATION_BYTES)
        return {"source": source, "template": template_text, "translations": translations}


@router.get("/api/languages/release-candidate")
async def release_candidate_template() -> dict:
    global _cache
    async with _lock:
        if _cache and time.monotonic() - _cache[0] < RELEASE_CACHE_SECONDS:
            return _cache[1]
        try:
            async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as client:
                releases = json.loads(await read_download(client, CROSSINK_RELEASE_API_URL, 2 * 1024 * 1024))
                source = select_bundle(releases)
                data = await read_download(client, source, MAX_BUNDLE_BYTES)
            result = unpack_bundle(data, source)
        except (httpx.HTTPError, ValueError, KeyError, zipfile.BadZipFile, RuntimeError, NotImplementedError) as exc:
            raise HTTPException(status_code=502, detail=f"Unable to load the RC language template. {exc}") from exc
        _cache = (time.monotonic(), result)
        return result
