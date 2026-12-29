"""Repository delivery for shared CrossInk catalogs (independent of device S3)."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import re
from collections.abc import AsyncIterator
from dataclasses import dataclass
from urllib.parse import quote

import httpx
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask

from .asset_validation import MAX_ASSET_BYTES, HYPHENATION_CODES, validate_hyphenation


def asset_download_urls(filename: str, prefixes: tuple[str, ...], preferred_url: str) -> tuple[str, ...]:
    """Only retry known locations for this package, including its cached source."""
    urls = tuple(f"{prefix}{quote(filename)}" for prefix in prefixes)
    if preferred_url in urls:
        return (preferred_url, *(url for url in urls if url != preferred_url))
    return urls


async def proxy_asset_download(filename: str, urls: tuple[str, ...], error_detail: str) -> StreamingResponse:
    client = httpx.AsyncClient(timeout=httpx.Timeout(30.0, read=None), follow_redirects=True)
    last_error = None
    for url in urls:
        upstream = None
        try:
            upstream = await client.send(
                client.build_request("GET", url, headers={"Accept-Encoding": "identity", "User-Agent": "Inky"}),
                stream=True,
            )
            upstream.raise_for_status()
        except httpx.HTTPError as exc:
            if upstream is not None:
                await upstream.aclose()
            last_error = exc
            continue
        break
    else:
        await client.aclose()
        raise HTTPException(status_code=502, detail=error_detail) from last_error

    async def close_download() -> None:
        await upstream.aclose()
        await client.aclose()

    async def stream_download() -> AsyncIterator[bytes]:
        try:
            async for chunk in upstream.aiter_bytes():
                yield chunk
        finally:
            await close_download()

    # A fallback copy may differ in size from the cached catalog entry.
    return StreamingResponse(
        stream_download(),
        media_type="application/zip",
        headers=proxied_download_headers(filename, upstream.headers.get("Content-Length")),
        background=BackgroundTask(close_download),
    )


def proxied_download_headers(filename: str, upstream_content_length: str | None) -> dict[str, str]:
    """Use the source response size, not potentially stale catalog metadata."""
    headers = {
        "Content-Disposition": f'attachment; filename="{filename}"',
        "Cache-Control": "public, max-age=300",
    }
    if upstream_content_length and upstream_content_length.isdecimal():
        headers["Content-Length"] = upstream_content_length
    return headers


REPOSITORY_ROOT = "https://raw.githubusercontent.com/uxjulia/crossink-assets/main/assets/"
MAX_CATALOG_BYTES = 8192
MAX_COMPANION_BYTES = 2 * 1024 * 1024
MAX_BUNDLE_WIRE_BYTES = 18 * 1024 * 1024
HASH = re.compile(r"[a-f0-9]{64}\Z")
REVISION = re.compile(r"[a-f0-9]{40}\Z")
CODE = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,30}\Z")
KINDS = {"hyphenation": "cphyph", "translation": "yaml"}
# Registered downloadable languages. New identities require an explicit update.
TRANSLATION_CODES = frozenset(("ES", "FR", "DE", "CS", "PT", "RU", "SV", "RO", "CA", "UK", "BE", "IT", "PL",
                               "FI", "DA", "NL", "TR", "KK", "HU", "LT", "SI", "CAV", "HE", "VI", "SK", "PT2", "AR"))


class AssetCatalogError(ValueError):
    pass


def require(condition: object, message: str) -> None:
    if not condition:
        raise AssetCatalogError(message)


def is_hash(value: object) -> bool:
    return isinstance(value, str) and bool(HASH.fullmatch(value))


def parse_json(data: bytes, limit: int) -> object:
    require(0 < len(data) <= limit, "Repository document exceeds its byte limit.")

    def unique_pairs(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result, "Duplicate JSON field.")
            result[key] = value
        return result

    try:
        return json.loads(data.decode("utf-8"), object_pairs_hook=unique_pairs,
                          parse_constant=lambda _: require(False, "Invalid JSON number."))
    except (UnicodeError, ValueError, RecursionError) as exc:
        raise AssetCatalogError("Invalid repository JSON: " + str(exc)) from exc


def parse_catalog(data: bytes, kind: str, channel: str, source: str = "", keyset: str = "") -> dict:
    require(kind in KINDS and channel in ("stable", "rc"), "Unsupported catalog selection.")
    cat = parse_json(data, MAX_CATALOG_BYTES)
    fields = {"schema", "kind", "channel", "revision", "format", "requires", "notices", "sources", "entries"}
    if kind == "translation":
        fields |= {"source", "keyset"}
    require(type(cat) is dict and set(cat) == fields, "Unsupported catalog fields.")
    for field, expected in (("schema", 1), ("format", 1), ("requires", 0)):
        require(type(cat[field]) is int and cat[field] == expected, "Unsupported catalog " + field + ".")
    require(cat["kind"] == kind and cat["channel"] == channel, "Catalog kind or channel does not match.")
    require(isinstance(cat["revision"], str) and REVISION.fullmatch(cat["revision"]), "Invalid snapshot revision.")
    require(cat["notices"] == "notices.json" and cat["sources"] == "sources.json", "Invalid companion references.")
    if kind == "translation":
        require(is_hash(cat["source"]) and is_hash(cat["keyset"]), "Invalid language catalog identity.")
        if source or keyset:
            require(is_hash(source) and is_hash(keyset) and cat["source"] == source and cat["keyset"] == keyset,
                    "Languages require a matching source/string contract.")
    entries = cat["entries"]
    require(type(entries) is list and len(entries) <= (9 if kind == "hyphenation" else 48), "Catalog entry limit exceeded.")
    seen = set()
    for entry in entries:
        required = {"code", "bytes", "sha256"} | ({"name"} if kind == "translation" else set())
        require(type(entry) is dict and required <= set(entry) <= required | {"previous"}, "Invalid asset fields.")
        code = entry["code"]
        require(isinstance(code, str) and CODE.fullmatch(code) and code.lower() not in seen, "Invalid or duplicate asset identity.")
        seen.add(code.lower())
        if kind == "hyphenation":
            require(code in HYPHENATION_CODES, "Unsupported hyphenation language.")
        else:
            require(code in TRANSLATION_CODES, "Unsupported translation identity.")
            name = entry["name"]
            try:
                require(isinstance(name, str) and 0 < len(name.encode("utf-8")) <= 95
                        and all(ord(c) >= 32 and not 127 <= ord(c) <= 159 for c in name), "Invalid language name.")
            except UnicodeError as exc:
                raise AssetCatalogError("Invalid language name encoding.") from exc
        require(type(entry["bytes"]) is int and 0 < entry["bytes"] <= MAX_ASSET_BYTES, "Invalid asset byte count.")
        require(is_hash(entry["sha256"]), "Invalid asset digest.")
        if "previous" in entry:
            require(is_hash(entry["previous"]) and entry["previous"] != entry["sha256"], "Invalid previous digest.")
    return cat


async def fetch_repository(path: str, limit: int) -> bytes:
    try:
        return await asyncio.wait_for(_fetch_repository(path, limit), timeout=45.0)
    except asyncio.TimeoutError as exc:
        raise AssetCatalogError("Repository request timed out. Check your connection and retry.") from exc


async def _fetch_repository(path: str, limit: int) -> bytes:
    # Paths are derived by this module. Redirects (including repository renames)
    # fail closed until the official endpoint policy is deliberately updated.
    validate_repository_path(path)
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(30.0), follow_redirects=False, trust_env=False) as client:
            async with client.stream("GET", REPOSITORY_ROOT + path,
                                     headers={"Accept-Encoding": "identity", "User-Agent": "Inky"}) as response:
                require(response.status_code == 200, "Repository asset unavailable. Retry after publication or check your connection.")
                length = response.headers.get("content-length")
                require(length is None or (length.isdecimal() and int(length) <= limit), "Repository response exceeds its byte limit.")
                require(response.headers.get("content-encoding", "identity") == "identity", "Unexpected repository encoding.")
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    require(len(body) + len(chunk) <= limit, "Repository response exceeds its byte limit.")
                    body.extend(chunk)
                return bytes(body)
    except httpx.HTTPError as exc:
        raise AssetCatalogError("Unable to read the CrossInk asset repository. Check your connection and retry.") from exc


def validate_repository_path(path: str) -> None:
    require(isinstance(path, str) and len(path) <= 240 and re.fullmatch(r"[A-Za-z0-9_./-]+", path)
            and not path.startswith("/") and all(p not in ("", ".", "..") for p in path.split("/")),
            "Invalid repository path.")


def catalog_path(kind: str, channel: str, source: str = "", keyset: str = "") -> str:
    require(kind in KINDS and channel in ("stable", "rc"), "Unsupported catalog selection.")
    if kind == "translation" and (source or keyset):
        require(is_hash(source) and is_hash(keyset), "Invalid language catalog selection.")
    return f"catalogs/{channel}/{kind}.json"


async def get_catalog(kind: str, channel: str, source: str = "", keyset: str = "") -> dict:
    body = await fetch_repository(catalog_path(kind, channel, source, keyset), MAX_CATALOG_BYTES)
    cat = parse_catalog(body, kind, channel, source, keyset)
    return {"catalog": cat, "digest": hashlib.sha256(body).hexdigest()}


@dataclass(frozen=True)
class AssetDownload:
    data: bytes
    filename: str
    media_type: str = "application/octet-stream"


async def download_asset(kind: str, channel: str, revision: str, digest: str, code: str,
                         source: str = "", keyset: str = "") -> AssetDownload:
    require(kind in KINDS and channel in ("stable", "rc") and REVISION.fullmatch(revision)
            and is_hash(digest), "Invalid snapshot selection.")
    # The official channel catalog is the publisher's release-admission marker.
    # Snapshot candidates (including local fixtures) are not publication proof.
    # Recheck it before each attempt; a moved channel fails rather than mixing
    # the selected asset with a newer snapshot or accepting an unpromoted one.
    current = await get_catalog(kind, channel, source, keyset)
    require(current["digest"] == digest and current["catalog"]["revision"] == revision,
            "The published catalog changed. Refresh the list before retrying.")
    prefix = f"snapshots/{revision}/"
    body = await fetch_repository(prefix + f"catalogs/{channel}/{kind}.json", MAX_CATALOG_BYTES)
    require(hashlib.sha256(body).hexdigest() == digest, "Catalog snapshot changed. Refresh the list before downloading.")
    cat = parse_catalog(body, kind, channel, source, keyset)
    require(cat["revision"] == revision, "Mixed catalog snapshot.")
    entry = next((e for e in cat["entries"] if e["code"] == code), None)
    require(entry is not None, "Asset is not in the selected snapshot.")
    companions = await verify_companions(cat, entry)
    data = await fetch_repository(prefix + f"{kind}/{entry['sha256']}.{KINDS[kind]}", entry["bytes"])
    require(len(data) == entry["bytes"] and hashlib.sha256(data).hexdigest() == entry["sha256"],
            "Asset size or SHA-256 does not match the selected snapshot.")
    if kind == "hyphenation":
        validate_hyphenation(data, code)
        # The browser creates a portable ZIP from this bounded, verified collection.
        # It never extracts an untrusted ZIP or saves a bare pack without sources.
        files = {prefix + f"catalogs/{channel}/{kind}.json": body, **companions,
                 f"hyph-{code}.cphyph": data}
        collection = dict(schema=1, kind=kind, revision=revision, code=code, catalogDigest=digest,
                          files=[dict(path=path, bytes=len(content), sha256=hashlib.sha256(content).hexdigest(),
                                      data=base64.b64encode(content).decode('ascii'))
                                 for path, content in sorted(files.items())])
        bundle = json.dumps(collection, separators=(',', ':')).encode()
        require(len(bundle) <= MAX_BUNDLE_WIRE_BYTES, "Source bundle exceeds its byte limit.")
        return AssetDownload(bundle, f"hyph-{code}.bundle.json", "application/json")
    # Files are generated and validated by the publisher. Check their identity
    # here without asking the person downloading a language for editor templates.
    try:
        text = data.decode("utf-8")
        require(not text.startswith("\ufeff"), "Language YAML must be UTF-8 without a byte-order mark.")
        metadata = text.split("\nSTR_", 1)[0]
        for name, expected in (("_language_code", code), ("_language_name", entry["name"]),
                               ("_template_source_sha256", cat["source"]),
                               ("_template_keyset_sha256", cat["keyset"])):
            matches = re.findall(r'^' + name + r':\s*("(?:[^"\\]|\\.)*")\s*$', metadata, re.M)
            require(len(matches) == 1 and json.loads(matches[0]) == expected,
                    "Downloaded language does not match the selected file.")
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise AssetCatalogError("Invalid language YAML metadata.") from exc
    return AssetDownload(data, f"{code}.yaml")


async def verify_companions(cat: dict, entry: dict) -> dict[str, bytes]:
    prefix = f"snapshots/{cat['revision']}/"
    total_bytes = 0
    files = {}
    for name in ("notices.json", "sources.json"):
        index_bytes = await fetch_repository(prefix + name, MAX_COMPANION_BYTES)
        index = parse_json(index_bytes, MAX_COMPANION_BYTES)
        files[prefix + name] = index_bytes
        bucket = index.get(cat["kind"]) if type(index) is dict else None
        item = bucket.get(entry["code"]) if type(bucket) is dict else None
        require(type(item) is dict and type(item.get("files")) is list and 0 < len(item["files"]) <= 16,
                "Required attribution or source material is missing.")
        if name == "notices.json":
            if cat["kind"] == "translation":
                require(isinstance(item.get("license"), str) and item["license"], "Required license metadata is missing.")
            else:
                require(type(item.get("licenses")) is list and 0 < len(item["licenses"]) <= 16
                        and all(isinstance(license, str) and license for license in item["licenses"])
                        and isinstance(item.get("licenseDeclaration"), str) and item["licenseDeclaration"],
                        "Required pattern license declarations are missing.")
        # Notice review is attested in the publisher's promotion receipt, not
        # inferred from immutable per-source review reminders. Only a promoted
        # channel catalog admits these assets (checked above).
        for ref in item["files"]:
            require(type(ref) is dict and set(ref) == {"path", "bytes", "sha256"}
                    and isinstance(ref["path"], str) and ref["path"].startswith(prefix)
                    and type(ref["bytes"]) is int and 0 < ref["bytes"] <= MAX_COMPANION_BYTES
                    and is_hash(ref["sha256"]), "Invalid attribution or source reference.")
            validate_repository_path(ref['path'])
            require(ref['path'] not in (prefix+'notices.json', prefix+'sources.json')
                    and not ref['path'].startswith(prefix+'catalogs/'), "Companion overlaps a bundle index.")
            total_bytes += ref["bytes"]
            require(total_bytes <= 4 * MAX_COMPANION_BYTES, "Required companion material exceeds the download budget.")
            data = await fetch_repository(ref["path"], ref["bytes"])
            require(len(data) == ref["bytes"] and hashlib.sha256(data).hexdigest() == ref["sha256"],
                    "Required attribution or source material failed verification.")
            require(ref['path'] not in files or files[ref['path']] == data, "Conflicting companion bytes.")
            files[ref['path']] = data
    require(len({path.lower() for path in files}) == len(files), "Case-colliding companion paths.")
    folded = {path.lower() for path in files}
    require(not any('/'.join(path.split('/')[:i]) in folded
                    for path in folded for i in range(1, len(path.split('/')))),
            "Companion file/directory paths conflict.")
    return files
