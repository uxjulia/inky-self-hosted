from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from urllib.parse import quote

import httpx


FONT_CACHE_SECONDS = 300


class CrossInkFontsError(RuntimeError):
    pass


@dataclass(frozen=True)
class CrossInkFont:
    filename: str
    size: int
    download_url: str


@dataclass(frozen=True)
class CrossInkFontCatalog:
    contents_api_urls: tuple[str, ...]
    download_url_prefixes: tuple[str, ...]


def _font_catalog(directory: str) -> CrossInkFontCatalog:
    locations = (
        ("crossink-assets", f"fonts/{directory}"),
        ("crossink-assets", directory),
        ("crossink-fonts", f"fonts/{directory}"),
        ("crossink-fonts", directory),
    )
    return CrossInkFontCatalog(
        contents_api_urls=tuple(
            f"https://api.github.com/repos/uxjulia/{repo}/contents/{path}" for repo, path in locations
        ),
        download_url_prefixes=tuple(
            f"https://raw.githubusercontent.com/uxjulia/{repo}/main/{path}/" for repo, path in locations
        ),
    )


FONT_CATALOGS = {
    "reader": _font_catalog("cpfonts"),
    "dictionary": _font_catalog("dictionary-fonts"),
}


_font_cache: dict[str, tuple[float, tuple[CrossInkFont, ...]]] = {}
_font_cache_lock = asyncio.Lock()


def parse_fonts(payload: object, catalog: CrossInkFontCatalog | None = None) -> tuple[CrossInkFont, ...]:
    catalog = catalog or FONT_CATALOGS["reader"]
    if not isinstance(payload, list):
        raise CrossInkFontsError("GitHub returned invalid font metadata.")

    fonts: list[CrossInkFont] = []
    for item in payload:
        if not isinstance(item, dict):
            continue
        filename = item.get("name")
        size = item.get("size")
        download_url = item.get("download_url")
        if (
            item.get("type") != "file"
            or not isinstance(filename, str)
            or not filename.endswith(".zip")
            or "/" in filename
            or type(size) is not int
            or size <= 0
            or not isinstance(download_url, str)
            or download_url not in tuple(f"{prefix}{quote(filename)}" for prefix in catalog.download_url_prefixes)
        ):
            continue
        fonts.append(CrossInkFont(filename=filename, size=size, download_url=download_url))

    if not fonts:
        raise CrossInkFontsError("No downloadable CrossInk font packages are available.")
    return tuple(sorted(fonts, key=lambda font: font.filename.casefold()))


async def get_crossink_fonts(catalog_name: str = "reader") -> tuple[CrossInkFont, ...]:
    catalog = FONT_CATALOGS.get(catalog_name)
    if not catalog:
        raise CrossInkFontsError("Unknown CrossInk font catalog.")

    now = time.monotonic()
    cached = _font_cache.get(catalog_name)
    if cached and now - cached[0] < FONT_CACHE_SECONDS:
        return cached[1]

    async with _font_cache_lock:
        now = time.monotonic()
        cached = _font_cache.get(catalog_name)
        if cached and now - cached[0] < FONT_CACHE_SECONDS:
            return cached[1]

        last_error = None
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
            for url in catalog.contents_api_urls:
                try:
                    response = await client.get(
                        url,
                        headers={
                            "Accept": "application/vnd.github+json",
                            "User-Agent": "Inky",
                            "X-GitHub-Api-Version": "2022-11-28",
                        },
                    )
                    response.raise_for_status()
                    fonts = parse_fonts(response.json(), catalog)
                except (httpx.HTTPError, ValueError, CrossInkFontsError) as exc:
                    last_error = exc
                    continue
                break
            else:
                raise CrossInkFontsError("Unable to load CrossInk font packages from GitHub.") from last_error

        _font_cache[catalog_name] = (time.monotonic(), fonts)
        return fonts


def clear_font_cache() -> None:
    _font_cache.clear()
