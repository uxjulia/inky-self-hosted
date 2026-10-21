import sys
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote

import httpx
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.crossink_assets import asset_download_urls, proxy_asset_download
from app.crossink_dictionaries import (
    DICTIONARY_SOURCES,
    clear_dictionary_cache,
    get_crossink_dictionaries,
)
from app.crossink_fonts import FONT_CATALOGS, CrossInkFontsError, clear_font_cache, get_crossink_fonts, parse_fonts
from app.main import download_crossink_dictionary, download_crossink_dictionary_font, download_crossink_font


class AssetTransitionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        clear_font_cache()
        clear_dictionary_cache()
        self.requests = []
        self.clients = []
        self.responses = []
        self.handler = lambda request: httpx.Response(404)
        original_client = httpx.AsyncClient

        def handle(request):
            self.requests.append(str(request.url))
            response = self.handler(request)
            self.responses.append(response)
            return response

        def create_client(**kwargs):
            client = original_client(transport=httpx.MockTransport(handle), **kwargs)
            self.clients.append(client)
            return client

        patcher = patch("httpx.AsyncClient", side_effect=create_client)
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        clear_font_cache()
        clear_dictionary_cache()
        self.assertTrue(all(client.is_closed for client in self.clients))
        self.assertTrue(all(response.is_closed for response in self.responses))

    @staticmethod
    def font_payload(prefix, filename="Lexend Deca.zip"):
        return [{"type": "file", "name": filename, "size": 999, "download_url": prefix + quote(filename)}]

    async def read_download(self, response):
        try:
            return b"".join([chunk async for chunk in response.body_iterator])
        finally:
            await response.background()

    async def test_fonts_load_at_each_rename_and_folder_move_stage(self):
        for name, catalog in FONT_CATALOGS.items():
            for index, url in enumerate(catalog.contents_api_urls):
                with self.subTest(catalog=name, source=url):
                    clear_font_cache()
                    self.requests.clear()
                    self.handler = lambda request: (
                        httpx.Response(200, json=self.font_payload(catalog.download_url_prefixes[index]))
                        if str(request.url) == url else httpx.Response(404)
                    )
                    fonts = await get_crossink_fonts(name)
                    self.assertEqual(fonts[0].filename, "Lexend Deca.zip")
                    self.assertEqual(self.requests, list(catalog.contents_api_urls[:index + 1]))

    async def test_renamed_font_repository_can_redirect_to_a_trusted_download_url(self):
        catalog = FONT_CATALOGS["reader"]
        old_url = catalog.contents_api_urls[-1]
        new_url = catalog.contents_api_urls[1]

        def handle(request):
            if str(request.url) == old_url:
                return httpx.Response(301, headers={"Location": new_url})
            if str(request.url) == new_url:
                # Simulate this endpoint appearing only after the old URL redirects.
                if old_url not in self.requests:
                    return httpx.Response(404)
                return httpx.Response(200, json=self.font_payload(catalog.download_url_prefixes[1]))
            return httpx.Response(404)

        self.handler = handle
        fonts = await get_crossink_fonts()
        self.assertTrue(fonts[0].download_url.startswith(catalog.download_url_prefixes[1]))

    async def test_fonts_fall_back_on_network_errors_bad_json_and_empty_catalogs(self):
        catalog = FONT_CATALOGS["reader"]
        for failure in ("timeout", "server", "json", "empty", "untrusted"):
            with self.subTest(failure=failure):
                clear_font_cache()

                def handle(request):
                    if str(request.url) != catalog.contents_api_urls[0]:
                        return httpx.Response(200, json=self.font_payload(catalog.download_url_prefixes[1]))
                    if failure == "timeout":
                        raise httpx.ConnectTimeout("test timeout", request=request)
                    if failure == "server":
                        return httpx.Response(503)
                    if failure == "json":
                        return httpx.Response(200, text="not json")
                    if failure == "untrusted":
                        return httpx.Response(200, json=self.font_payload("https://example.com/"))
                    return httpx.Response(200, json=[])

                self.handler = handle
                fonts = await get_crossink_fonts()
                self.assertTrue(fonts[0].download_url.startswith(catalog.download_url_prefixes[1]))

    async def test_dictionary_manifests_keep_their_matching_package_location(self):
        for index, (url, prefix) in enumerate(DICTIONARY_SOURCES):
            with self.subTest(source=url):
                clear_dictionary_cache()
                self.requests.clear()
                self.handler = lambda request: (
                    httpx.Response(200, json={"dictionaries": [{"filename": "Oxford English.zip", "size": 999}]})
                    if str(request.url) == url else httpx.Response(404)
                )
                dictionaries = await get_crossink_dictionaries()
                self.assertEqual(dictionaries[0].download_url, prefix + "Oxford%20English.zip")
                self.assertEqual(self.requests, [source[0] for source in DICTIONARY_SOURCES[:index + 1]])

    async def test_bad_dictionary_manifests_fall_back(self):
        for failure in ("timeout", "json", "empty"):
            with self.subTest(failure=failure):
                clear_dictionary_cache()

                def handle(request):
                    if str(request.url) == DICTIONARY_SOURCES[0][0]:
                        if failure == "timeout":
                            raise httpx.ConnectTimeout("test timeout", request=request)
                        if failure == "json":
                            return httpx.Response(200, text="not json")
                        return httpx.Response(200, json={"dictionaries": []})
                    return httpx.Response(200, json={"dictionaries": [{"filename": "Cambridge.zip", "size": 999}]})

                self.handler = handle
                dictionaries = await get_crossink_dictionaries()
                self.assertTrue(dictionaries[0].download_url.startswith(DICTIONARY_SOURCES[1][1]))

    async def test_cached_catalog_downloads_survive_a_move_in_either_direction(self):
        for kind, route in (
            ("reader", download_crossink_font),
            ("dictionary", download_crossink_dictionary_font),
            ("english", download_crossink_dictionary),
        ):
            if kind == "english":
                metadata_urls = tuple(url for url, _ in DICTIONARY_SOURCES)
                prefixes = tuple(prefix for _, prefix in DICTIONARY_SOURCES)
                get_catalog = get_crossink_dictionaries
            else:
                catalog = FONT_CATALOGS[kind]
                metadata_urls = catalog.contents_api_urls
                prefixes = catalog.download_url_prefixes

                async def get_catalog():
                    return await get_crossink_fonts(kind)

            for cached_index, available_index in ((0, len(prefixes) - 1), (len(prefixes) - 1, 0)):
                with self.subTest(kind=kind, cached=cached_index, available=available_index):
                    clear_font_cache()
                    clear_dictionary_cache()
                    filename = "Oxford English.zip"
                    metadata_url = metadata_urls[cached_index]

                    def metadata(request):
                        if str(request.url) != metadata_url:
                            return httpx.Response(404)
                        payload = (
                            {"dictionaries": [{"filename": filename, "size": 999}]}
                            if kind == "english" else self.font_payload(prefixes[cached_index], filename)
                        )
                        return httpx.Response(200, json=payload)

                    self.handler = metadata
                    await get_catalog()
                    self.requests.clear()
                    available_url = prefixes[available_index] + quote(filename)
                    self.handler = lambda request: (
                        httpx.Response(200, content=b"zip content")
                        if str(request.url) == available_url else httpx.Response(404)
                    )
                    response = await route(filename)
                    self.assertEqual(await self.read_download(response), b"zip content")
                    self.assertEqual(response.headers["Content-Length"], "11")
                    self.assertEqual(self.requests[0], prefixes[cached_index] + quote(filename))
                    self.assertEqual(self.requests[-1], available_url)
                    self.assertFalse(set(metadata_urls) & set(self.requests))

    async def test_downloads_retry_network_failures_and_close_failed_responses(self):
        urls = ("https://example.com/timeout", "https://example.com/error", "https://example.com/good")

        class Stream(httpx.AsyncByteStream):
            closed = False

            async def __aiter__(self):
                yield b"zip"

            async def aclose(self):
                self.closed = True

        streams = []

        def handle(request):
            if request.url.path == "/timeout":
                raise httpx.ConnectTimeout("test timeout", request=request)
            stream = Stream()
            streams.append(stream)
            return httpx.Response(503 if request.url.path == "/error" else 200, stream=stream)

        self.handler = handle
        response = await proxy_asset_download("Test.zip", urls, "unavailable")
        self.assertNotIn("Content-Length", response.headers)
        self.assertTrue(streams[0].closed)
        self.assertFalse(streams[1].closed)
        self.assertEqual(await self.read_download(response), b"zip")
        self.assertEqual(self.requests, list(urls))
        self.assertTrue(all(stream.closed for stream in streams))

    async def test_midstream_failure_closes_connections_without_restarting_the_download(self):
        class BrokenStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b"partial zip"
                raise httpx.ReadError("connection lost")

            async def aclose(self):
                pass

        self.handler = lambda request: httpx.Response(200, stream=BrokenStream())
        response = await proxy_asset_download(
            "Test.zip", ("https://example.com/a", "https://example.com/b"), "unavailable"
        )
        with self.assertRaises(httpx.ReadError):
            async for _ in response.body_iterator:
                pass
        self.assertEqual(self.requests, ["https://example.com/a"])
        self.assertTrue(self.clients[0].is_closed)

    async def test_all_catalog_locations_unavailable_produce_domain_errors(self):
        from app.crossink_dictionaries import CrossInkDictionariesError

        with self.assertRaises(CrossInkFontsError):
            await get_crossink_fonts()
        with self.assertRaises(CrossInkDictionariesError):
            await get_crossink_dictionaries()

    async def test_all_download_locations_unavailable_produce_502(self):
        with self.assertRaises(HTTPException) as raised:
            await proxy_asset_download("Test.zip", ("https://example.com/a", "https://example.com/b"), "unavailable")
        self.assertEqual(raised.exception.status_code, 502)

    def test_untrusted_urls_and_other_font_categories_are_rejected(self):
        for prefix in ("https://example.com/", FONT_CATALOGS["dictionary"].download_url_prefixes[0]):
            with self.subTest(prefix=prefix), self.assertRaises(CrossInkFontsError):
                parse_fonts(self.font_payload(prefix))
        urls = asset_download_urls("A B.zip", FONT_CATALOGS["reader"].download_url_prefixes, "https://example.com/A.zip")
        self.assertTrue(all(url.endswith("A%20B.zip") for url in urls))
        self.assertFalse(any("example.com" in url for url in urls))


if __name__ == "__main__":
    unittest.main()
