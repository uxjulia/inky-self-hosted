from __future__ import annotations

from collections.abc import AsyncIterator
from urllib.parse import quote

import httpx
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask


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
