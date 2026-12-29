import asyncio
import base64
import hashlib
import json
import struct
import sys
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote
from fastapi import HTTPException

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.crossink_assets import asset_download_urls, proxy_asset_download
from app.crossink_dictionaries import (
    DICTIONARY_SOURCES,
    clear_dictionary_cache,
    get_crossink_dictionaries,
)
from app.crossink_fonts import FONT_CATALOGS, CrossInkFontsError, clear_font_cache, get_crossink_fonts, parse_fonts
from app.main import download_crossink_dictionary, download_crossink_dictionary_font, download_crossink_font
from app import crossink_assets as a
from app.asset_validation import AssetValidationError, validate_hyphenation


def pack(payload=b'\x00', root=0, code='fr'):
    return struct.pack('<4sB2sBBBHIII', b'CPHY', 1, code.encode(), 2, 2, 0, 0,
                       root, len(payload), zlib.crc32(payload)) + payload


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def catalog(kind='hyphenation'):
    c = dict(schema=1, kind=kind, channel='stable', revision='a'*40, format=1,
             requires=0, notices='notices.json', sources='sources.json',
             entries=[dict(code='fr', bytes=len(pack()), sha256=hashlib.sha256(pack()).hexdigest())])
    if kind == 'translation':
        c.update(source='b'*64, keyset='c'*64)
        c['entries'][0].update(code='FR', name='Français')
    return c


class CatalogTests(unittest.TestCase):
    def parse(self, c):
        return a.parse_catalog(encoded(c), c['kind'], 'stable', 'b'*64, 'c'*64)

    def test_valid_kinds_empty_and_previous(self):
        for kind in ('hyphenation', 'translation'):
            c = catalog(kind)
            c['entries'][0]['previous'] = 'd'*64
            self.assertEqual(self.parse(c), c)
            c['entries'] = []
            self.assertEqual(self.parse(c)['entries'], [])

    def test_language_download_list_needs_no_template_or_contract_selection(self):
        c = catalog('translation')
        self.assertEqual(a.catalog_path('translation', 'stable'), 'catalogs/stable/translation.json')
        self.assertEqual(a.parse_catalog(encoded(c), 'translation', 'stable'), c)
        self.assertEqual(a.catalog_path('translation', 'rc'), 'catalogs/rc/translation.json')
        c['source'] = 'bad'
        with self.assertRaises(a.AssetCatalogError):
            a.parse_catalog(encoded(c), 'translation', 'stable')

    def test_rejects_schema_types_unknown_fields_channels_and_contracts(self):
        for field, value in [('schema', True), ('schema', 2), ('format', 2), ('requires', 1),
                             ('schema', 1.0), ('channel', 'rc'), ('revision', '../bad'),
                             ('extra', {}), ('notices', '../notices.json')]:
            with self.subTest(field=field, value=value), self.assertRaises(a.AssetCatalogError):
                c = catalog(); c[field] = value; self.parse(c)
        c = catalog('translation'); c['source'] = 'd'*64
        with self.assertRaises(a.AssetCatalogError): self.parse(c)

    def test_entry_bounds_identity_and_control_characters(self):
        for kind, field, value in [('hyphenation','code','en'), ('hyphenation','code','../fr'),
                                  ('hyphenation','bytes',True), ('hyphenation','bytes',262145),
                                  ('hyphenation','sha256','A'*64), ('hyphenation','previous',[]),
                                  ('translation','code','ZZ'), ('translation','name','a\u0080')]:
            with self.subTest(field=field, value=value), self.assertRaises(a.AssetCatalogError):
                c = catalog(kind); c['entries'][0][field] = value; self.parse(c)
        for count in (2, 10):
            c = catalog(); c['entries'] *= count
            with self.assertRaises(a.AssetCatalogError): self.parse(c)

    def test_json_caps_duplicates_utf8_depth_and_nonfinite(self):
        valid = encoded(catalog())
        for data in [valid.replace(b'"schema":1', b'"schema":1,"schema":1'), b'\xff',
                     valid + b' '*8192, valid+b'{}', b'['*1000+b']'*1000,
                     valid.replace(b'"schema":1', b'"schema":NaN')]:
            with self.subTest(data=data[:30]), self.assertRaises(a.AssetCatalogError):
                a.parse_catalog(data, 'hyphenation', 'stable')


class CphyTests(unittest.TestCase):
    def test_accepts_read_only_full_trie_and_all_registry_headers(self):
        for code in a.HYPHENATION_CODES:
            validate_hyphenation(pack(code=code), code)
        # one level byte, leaf referencing it, parent with backward edge
        validate_hyphenation(pack(b'\x01\x80\x00\x41\x21a\xfd', 4), 'fr')

    def test_header_length_crc_and_identity(self):
        for offset in (0, 4, 5, 7, 8, 9, 10, 11, 12, 16, 20, 24):
            bad = bytearray(pack()); bad[offset] ^= 1
            with self.subTest(offset=offset), self.assertRaises(AssetValidationError):
                validate_hyphenation(bytes(bad), 'fr')
        for bad in (pack()+b'\x00', pack()[:-1], b'x'*262145):
            with self.assertRaises(AssetValidationError): validate_hyphenation(bad, 'fr')

    def test_full_structure_with_valid_crc(self):
        for payload, root in [(b'\xff\x00',1), (b'\x21a\x00',0), (b'\x21a\x7f',0),
                              (b'\x80\x00\x01',0), (b'\x1f',0), (b'\x00\x00',0),
                              (b'\x00\x22aa\xff\xff',1)]:
            with self.subTest(payload=payload), self.assertRaises(AssetValidationError):
                validate_hyphenation(pack(payload,root), 'fr')

    def test_shared_subtree_does_not_hide_excessive_depth(self):
        payload = bytearray(b'\0')
        addresses = [0]
        for _ in range(160):
            address = len(payload); delta = addresses[-1]-address
            payload.extend(bytes([0x21,97,delta & 255])); addresses.append(address)
        root = len(payload)
        payload.extend(bytes([0x42,97,98]))
        for target in (addresses[-1],addresses[80]):
            payload.extend((target-root).to_bytes(2,'big',signed=True))
        with self.assertRaises(AssetValidationError): validate_hyphenation(pack(bytes(payload),root),'fr')


class TransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_companion_bounds_and_nonportable_path_conflicts(self):
        c = catalog(); prefix = 'snapshots/' + c['revision'] + '/'
        def ref(path, size=2):
            return dict(path=prefix+path, bytes=size, sha256=hashlib.sha256(b'ok').hexdigest())
        for refs in ([ref('source/a'),ref('source/a/b.txt')],
                     [ref('source/A'),ref('source/a/b.txt')],
                     [ref('source/a'),ref('source/A')],
                     [ref('source/../a')], [ref('sources.json')],
                     [ref('source/a',a.MAX_COMPANION_BYTES+1)], [ref('source/a')]*17):
            index = {'hyphenation':{'fr':{'files':refs,'licenses':['MIT'],'licenseDeclaration':'fixture'}}}
            async def fetch(path, limit):
                return encoded(index) if path.endswith(('notices.json','sources.json')) else b'ok'
            with self.subTest(refs=refs), patch.object(a,'fetch_repository',fetch):
                with self.assertRaises(a.AssetCatalogError): await a.verify_companions(c,c['entries'][0])

    async def test_companion_aggregate_boundary_counts_repeated_references(self):
        c = catalog(); prefix = 'snapshots/' + c['revision'] + '/'
        data = b'x' * a.MAX_COMPANION_BYTES
        ref = dict(path=prefix+'source/a',bytes=len(data),sha256=hashlib.sha256(data).hexdigest())
        for count in (2,3):
            index = {'hyphenation':{'fr':{'files':[ref]*count,'licenses':['MIT'],'licenseDeclaration':'fixture'}}}
            async def fetch(path, limit):
                return encoded(index) if path.endswith(('notices.json','sources.json')) else data
            with patch.object(a,'fetch_repository',fetch):
                if count == 2: self.assertEqual((await a.verify_companions(c,c['entries'][0]))[ref['path']],data)
                else:
                    with self.assertRaisesRegex(a.AssetCatalogError,'budget'): await a.verify_companions(c,c['entries'][0])

    async def test_http_policy_bounds_redirects_errors_and_chunks(self):
        real_client = httpx.AsyncClient
        for response, succeeds in [(httpx.Response(200,content=b'abc'),True),
                                   (httpx.Response(302,headers={'location':'https://evil.example'}),False),
                                   (httpx.Response(404),False),
                                   (httpx.Response(200,content=b'abcd'),False),
                                   (httpx.Response(200,headers={'content-length':'no'},content=b'abc'),False)]:
            visited=[]
            def handler(request):
                visited.append(str(request.url)); return response
            def client(**kwargs):
                self.assertFalse(kwargs['follow_redirects']); self.assertFalse(kwargs['trust_env'])
                return real_client(transport=httpx.MockTransport(handler),**kwargs)
            with patch.object(a.httpx,'AsyncClient',client):
                if succeeds: self.assertEqual(await a.fetch_repository('catalogs/stable/hyphenation.json',3),b'abc')
                else:
                    with self.assertRaises(a.AssetCatalogError): await a.fetch_repository('catalogs/stable/hyphenation.json',3)
            self.assertEqual(len(visited),1)
            self.assertTrue(visited[0].startswith(a.REPOSITORY_ROOT))
        for path in ('../x','/x','a/%2f/b','a//b','a/./b','https://evil.example'):
            with self.assertRaises(a.AssetCatalogError): await a.fetch_repository(path,3)

    async def test_unknown_length_body_is_bounded_and_interruption_fails(self):
        real_client = httpx.AsyncClient
        class Stream(httpx.AsyncByteStream):
            def __init__(self, interrupted): self.interrupted = interrupted
            async def __aiter__(self):
                yield b'ab'
                if self.interrupted: raise httpx.ReadError('connection lost')
                yield b'cd'
        for interrupted in (False, True):
            def client(**kwargs):
                return real_client(transport=httpx.MockTransport(
                    lambda _: httpx.Response(200, stream=Stream(interrupted))), **kwargs)
            with patch.object(a.httpx, 'AsyncClient', client):
                with self.assertRaises(a.AssetCatalogError): await a.fetch_repository('catalogs/stable/hyphenation.json', 3)

    async def test_snapshot_digest_payload_and_companions_fail_closed(self):
        c=catalog()
        # A recipe digest is an opaque snapshot ID, not a Git commit or source contract.
        c['revision']=hashlib.sha256(b'source + eligibility + history recipe').hexdigest()[:40]
        body=encoded(c); token=hashlib.sha256(body).hexdigest()
        prefix='snapshots/'+c['revision']+'/'
        ref=dict(path=prefix+'notice.txt',bytes=2,sha256=hashlib.sha256(b'ok').hexdigest())
        index={'hyphenation':{'fr':{'files':[ref], 'licenses':['MIT'],'licenseDeclaration':'MIT declaration','review':'required'}}}
        files={'catalogs/stable/hyphenation.json':body, prefix+'catalogs/stable/hyphenation.json':body,
               prefix+'notices.json':encoded(index),prefix+'sources.json':encoded(index),ref['path']:b'ok',
               prefix+'hyphenation/'+c['entries'][0]['sha256']+'.cphyph':pack()}
        async def fetch(path,limit):
            if path not in files: raise a.AssetCatalogError('missing')
            return files[path]
        with patch.object(a,'fetch_repository',fetch):
            result=await a.download_asset('hyphenation','stable',c['revision'],token,'fr')
            bundle=json.loads(result.data)
            delivered={f['path']:base64.b64decode(f['data']) for f in bundle['files']}
            self.assertEqual(delivered['hyph-fr.cphyph'],pack())
            self.assertEqual(delivered[ref['path']],b'ok')
            for name in ('notices.json','sources.json','catalogs/stable/hyphenation.json'):
                self.assertEqual(delivered[prefix+name], files[prefix+name])
            self.assertEqual(result.media_type,'application/json')
            self.assertEqual(bundle['catalogDigest'],token)
            for file in bundle['files']:
                self.assertEqual(file['bytes'],len(delivered[file['path']]))
                self.assertEqual(file['sha256'],hashlib.sha256(delivered[file['path']]).hexdigest())
            removed=files.pop(ref['path'])
            with self.assertRaises(a.AssetCatalogError): await a.download_asset('hyphenation','stable',c['revision'],token,'fr')
            files[ref['path']]=removed
            with self.assertRaises(a.AssetCatalogError):
                await a.download_asset('hyphenation','stable',c['revision'],'d'*64,'fr')
            for bad in ({'hyphenation':[]}, {}, {'hyphenation':{'fr':{'files':[ref],'review':'required'}}}):
                files[prefix+'notices.json']=encoded(bad)
                with self.assertRaises(a.AssetCatalogError): await a.download_asset('hyphenation','stable',c['revision'],token,'fr')
            files[prefix+'notices.json']=encoded(index)
            files[ref['path']]=b'NO'
            with self.assertRaises(a.AssetCatalogError): await a.download_asset('hyphenation','stable',c['revision'],token,'fr')
            files[ref['path']]=b'ok'
            payload_path=prefix+'hyphenation/'+c['entries'][0]['sha256']+'.cphyph'
            for payload in (pack()+b'\0',pack()[:-1],b'x'*len(pack())):
                files[payload_path]=payload
                with self.assertRaises(a.AssetCatalogError): await a.download_asset('hyphenation','stable',c['revision'],token,'fr')

    async def test_full_withdrawal_lists_empty_and_blocks_old_or_absent_selection(self):
        for kind in ('hyphenation', 'translation'):
            old = catalog(kind)
            withdrawn = catalog(kind)
            withdrawn['revision'] = hashlib.sha256(b'withdrawal recipe').hexdigest()[:40]
            withdrawn['entries'] = []
            body = encoded(withdrawn)
            digest = hashlib.sha256(body).hexdigest()
            visited = []
            async def fetch(path, limit):
                visited.append(path)
                return body
            with patch.object(a, 'fetch_repository', fetch):
                result = await a.get_catalog(kind, 'stable', 'b'*64, 'c'*64)
                self.assertEqual(result['catalog'], withdrawn)
                self.assertEqual(result['digest'], digest)
                with self.assertRaisesRegex(a.AssetCatalogError, 'published catalog changed'):
                    await a.download_asset(kind, 'stable', old['revision'],
                                           hashlib.sha256(encoded(old)).hexdigest(),
                                           old['entries'][0]['code'], 'b'*64, 'c'*64)
                with self.assertRaisesRegex(a.AssetCatalogError, 'not in the selected snapshot'):
                    await a.download_asset(kind, 'stable', withdrawn['revision'], digest,
                                           old['entries'][0]['code'], 'b'*64, 'c'*64)
            self.assertTrue(all(path.endswith(f'catalogs/stable/{kind}.json') for path in visited))




class RouteTests(unittest.IsolatedAsyncioTestCase):
    async def test_bundle_response_hash_is_exposed_to_cross_origin_browser(self):
        from app import main
        async def success(*args): return a.AssetDownload(b'{"schema":1}', 'hyph-fr.bundle.json', 'application/json')
        with patch.object(main,'download_asset',success):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app),base_url='http://inky.test') as client:
                response = await client.get('/api/assets/hyphenation/'+'a'*40+'/fr?digest='+'b'*64,
                                            headers={'Origin':'http://localhost:5173'})
        self.assertEqual(response.status_code,200)
        self.assertEqual(response.headers['x-asset-body-sha256'],hashlib.sha256(response.content).hexdigest())
        self.assertIn('X-Asset-Body-SHA256',response.headers['access-control-expose-headers'])
        self.assertIn('application/json',response.headers['content-type'])

    async def test_client_disconnect_cancels_upstream(self):
        from app import main
        stopped = asyncio.Event()
        started = asyncio.Event()
        async def waiting(*args):
            started.set()
            try: await asyncio.Event().wait()
            finally: stopped.set()
        class Request:
            async def is_disconnected(self):
                return started.is_set()
        with patch.object(main, 'download_asset', waiting):
            with self.assertRaises(asyncio.CancelledError):
                await main.crossink_asset_download(Request(), 'hyphenation', 'a'*40, 'fr', 'b'*64)
        self.assertTrue(stopped.is_set())

    async def test_total_deadline_cancels_and_reports_retryable_timeout(self):
        from app import main
        stopped = asyncio.Event()
        real_wait_for = asyncio.wait_for
        class Request:
            async def is_disconnected(self): return False
        async def waiting(*args):
            try: await asyncio.Event().wait()
            finally: stopped.set()
        async def fast_deadline(coro, timeout):
            self.assertEqual(timeout, 120.0)
            return await real_wait_for(coro, 0.001)
        with patch.object(main, 'download_asset', waiting), patch.object(main.asyncio, 'wait_for', fast_deadline):
            with self.assertRaises(main.HTTPException) as caught:
                await main.crossink_asset_download(Request(), 'hyphenation', 'a'*40, 'fr', 'b'*64)
            self.assertEqual(caught.exception.status_code, 504)
        self.assertTrue(stopped.is_set())

    async def test_verified_response_and_validation_error(self):
        from app import main
        class Request:
            async def is_disconnected(self): return False
        async def success(*args): return a.AssetDownload(pack(), 'hyph-fr.cphyph')
        with patch.object(main, 'download_asset', success):
            result = await main.crossink_asset_download(Request(), 'hyphenation', 'a'*40, 'fr', 'b'*64)
            self.assertEqual(result.body, pack())
            self.assertEqual(result.headers['cache-control'], 'no-store')
        async def failure(*args): raise a.AssetCatalogError('mixed snapshot')
        with patch.object(main, 'download_asset', failure):
            with self.assertRaises(main.HTTPException) as caught:
                await main.crossink_asset_download(Request(), 'hyphenation', 'a'*40, 'fr', 'b'*64)
            self.assertEqual(caught.exception.status_code, 502)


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


if __name__ == '__main__': unittest.main()
