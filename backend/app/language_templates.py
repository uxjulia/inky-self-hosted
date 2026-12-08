"""Load matching language editor snapshots from published CrossInk releases."""
from __future__ import annotations

import asyncio
from datetime import datetime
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
_release_cache: tuple[float, dict[str, str | None]] | None = None
_bundle_cache: dict[str, tuple[str, float, dict]] = {}
_release_lock = asyncio.Lock()
_bundle_lock = asyncio.Lock()


async def read_download(client: httpx.AsyncClient, url: str, limit: int) -> bytes:
    async with client.stream("GET", url, headers={"User-Agent": "Inky"}) as response:
        response.raise_for_status()
        data = bytearray()
        async for chunk in response.aiter_bytes():
            data.extend(chunk)
            if len(data) > limit:
                raise ValueError("The language download exceeds its size limit.")
        return bytes(data)


def bundle_url(release: dict) -> str | None:
    tag = release.get("tag_name")
    assets = release.get("assets")
    if not isinstance(tag, str) or not tag or not isinstance(assets, list):
        return None
    for asset in assets:
        if not isinstance(asset, dict):
            continue
        name = asset.get("name", "")
        if not isinstance(name, str) or not re.fullmatch(r"crossink-languages-[A-Za-z0-9._-]+\.zip", name):
            continue
        url = f"https://github.com/uxjulia/CrossInk/releases/download/{quote(tag, safe='')}/{name}"
        if asset.get("browser_download_url") == url:
            return url
    return None


def select_bundles(releases: object) -> dict[str, str | None]:
    if not isinstance(releases, list):
        raise ValueError("GitHub returned invalid release metadata.")
    stable = candidate = None
    for release in releases:
        if not isinstance(release, dict) or release.get("draft"):
            continue
        try:
            published = datetime.fromisoformat(release.get("published_at", "").replace("Z", "+00:00"))
        except (AttributeError, ValueError):
            continue
        if published.tzinfo is None:
            continue
        if release.get("prerelease"):
            url = bundle_url(release)
            if url and (candidate is None or published > candidate[0]):
                candidate = (published, url)
        elif stable is None or published > stable[0]:
            stable = (published, bundle_url(release))

    # A candidate superseded by a stable release is no longer current.
    return {
        "stable": stable[1] if stable else None,
        "rc": candidate[1] if candidate and (stable is None or candidate[0] > stable[0]) else None,
    }


async def release_bundles() -> dict[str, str | None]:
    global _release_cache
    async with _release_lock:
        if _release_cache and time.monotonic() - _release_cache[0] < RELEASE_CACHE_SECONDS:
            return _release_cache[1]
        try:
            async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
                releases = json.loads(await read_download(client, CROSSINK_RELEASE_API_URL, 2 * 1024 * 1024))
            result = select_bundles(releases)
        except (httpx.HTTPError, ValueError) as exc:
            raise HTTPException(status_code=502, detail="Unable to check CrossInk language releases.") from exc
        _release_cache = (time.monotonic(), result)
        return result


def unpack_bundle(data: bytes, source: str) -> dict:
    with zipfile.ZipFile(BytesIO(data)) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError("The language bundle contains duplicate files.")

        def read(name: str, limit: int) -> str:
            info = archive.getinfo(name)
            if info.file_size > limit:
                raise ValueError("A language file exceeds its size limit.")
            return archive.read(info).decode("utf-8")

        template_text = read("language-template.json", MAX_TEMPLATE_BYTES)
        template = json.loads(template_text)
        languages = template.get("languages") if isinstance(template, dict) else None
        if not isinstance(languages, list) or len(languages) > 48:
            raise ValueError("The language template has an invalid language list.")
        translations = {}
        for language in languages:
            if not isinstance(language, dict):
                raise ValueError("The language template has an invalid language entry.")
            descriptor = language.get("translation")
            if descriptor is None:
                continue
            filename = descriptor.get("filename") if isinstance(descriptor, dict) else None
            if not isinstance(filename, str) or not TRANSLATION_PATH.fullmatch(filename):
                raise ValueError("The language template has an invalid translation path.")
            translations[filename] = read(filename, MAX_TRANSLATION_BYTES)
        return {"source": source, "template": template_text, "translations": translations}


async def load_release_template(kind: str) -> dict:
    source = (await release_bundles())[kind]
    label = "RC" if kind == "rc" else "stable"
    if source is None:
        raise HTTPException(status_code=404, detail=f"No current published {label} language template is available.")
    async with _bundle_lock:
        cached = _bundle_cache.get(kind)
        if cached and cached[0] == source and time.monotonic() - cached[1] < RELEASE_CACHE_SECONDS:
            return cached[2]
        try:
            async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as client:
                data = await read_download(client, source, MAX_BUNDLE_BYTES)
            result = unpack_bundle(data, source)
        except (httpx.HTTPError, ValueError, KeyError, zipfile.BadZipFile, RuntimeError, NotImplementedError) as exc:
            raise HTTPException(status_code=502, detail=f"Unable to load the {label} language template. {exc}") from exc
        _bundle_cache[kind] = (source, time.monotonic(), result)
        return result


@router.get("/api/languages/releases")
async def language_releases() -> dict:
    return {"rcAvailable": (await release_bundles())["rc"] is not None}


@router.get("/api/languages/latest")
async def latest_language_template() -> dict:
    return await load_release_template("stable")


@router.get("/api/languages/release-candidate")
async def release_candidate_template() -> dict:
    return await load_release_template("rc")
