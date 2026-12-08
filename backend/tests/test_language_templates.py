import asyncio
from io import BytesIO
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
import zipfile

import httpx
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import language_templates as templates


FILENAME = "translations/" + "a" * 64 + ".yaml"
SOURCE = "https://github.com/uxjulia/CrossInk/releases/download/v2.0.0-rc/crossink-languages-rc.zip"


STABLE = "https://github.com/uxjulia/CrossInk/releases/download/v1.9.0/crossink-languages-1.9.0.zip"


def release(**changes):
    value = {"draft": False, "prerelease": True, "tag_name": "v2.0.0-rc",
             "published_at": "2026-11-20T12:00:00Z", "assets": [
                 {"name": "crossink-languages-rc.zip", "browser_download_url": SOURCE}
             ]}
    return {**value, **changes}


def stable(**changes):
    return release(**{**{"prerelease": False, "tag_name": "v1.9.0", "published_at": "2026-11-01T12:00:00Z",
        "assets": [{"name": "crossink-languages-1.9.0.zip", "browser_download_url": STABLE}]}, **changes})


def bundle(files=None):
    output = BytesIO()
    if files is None:
        files = {"language-template.json": json.dumps({"languages": [
            {"code": "ES", "translation": {"filename": FILENAME}}, {"code": "EN"}
        ]}), FILENAME: 'STR_SETTINGS_TITLE: "Ajustes"\n'}
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return output.getvalue()


class LanguageTemplateTests(unittest.TestCase):
    def test_selects_stable_and_newer_public_rc_with_official_assets(self):
        self.assertEqual(templates.select_bundles([
            release(draft=True), release(published_at=None), release(assets=[]),
            release(), stable()
        ]), {"stable": STABLE, "rc": SOURCE})

    def test_stable_supersedes_older_rc_even_without_stable_bundle(self):
        self.assertEqual(templates.select_bundles([
            stable(), release(), stable(published_at="2026-11-25T12:00:00Z", assets=[])
        ]), {"stable": None, "rc": None})

    def test_rejects_foreign_or_missing_bundle(self):
        self.assertEqual(templates.select_bundles([release(assets=[{
            "name": "crossink-languages-rc.zip", "browser_download_url": "https://example.com/bundle.zip"
        }])]), {"stable": None, "rc": None})

    def test_reads_template_and_only_its_registered_translations(self):
        result = templates.unpack_bundle(bundle(), SOURCE)
        self.assertEqual(result["source"], SOURCE)
        self.assertEqual(set(result["translations"]), {FILENAME})
        self.assertIn("Ajustes", result["translations"][FILENAME])

    def test_missing_unsafe_and_oversized_files_fail(self):
        with self.assertRaises(KeyError):
            templates.unpack_bundle(bundle({"language-template.json": json.dumps({"languages": [
                {"translation": {"filename": FILENAME}}
            ]})}), SOURCE)
        with self.assertRaisesRegex(ValueError, "invalid translation path"):
            templates.unpack_bundle(bundle({"language-template.json": json.dumps({"languages": [
                {"translation": {"filename": "../translation.yaml"}}
            ]})}), SOURCE)
        with patch.object(templates, "MAX_TRANSLATION_BYTES", 4):
            with self.assertRaisesRegex(ValueError, "size limit"):
                templates.unpack_bundle(bundle(), SOURCE)

    def test_legacy_template_without_translation_descriptors(self):
        result = templates.unpack_bundle(bundle({
            "language-template.json": '{"languages": [{"code": "ES"}]}'
        }), SOURCE)
        self.assertEqual(result["translations"], {})


class LanguageTemplateDownloadTests(unittest.IsolatedAsyncioTestCase):
    async def test_download_limit(self):
        async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda request: httpx.Response(200, content=b"12345")
        )) as client:
            with self.assertRaisesRegex(ValueError, "size limit"):
                await templates.read_download(client, SOURCE, 4)

    async def test_metadata_does_not_download_zip_and_snapshots_are_cached_separately(self):
        requests = []

        def respond(request):
            requests.append(str(request.url))
            if str(request.url) == templates.CROSSINK_RELEASE_API_URL:
                return httpx.Response(200, json=[stable(), release()])
            return httpx.Response(200, content=bundle())

        client_class = httpx.AsyncClient
        with patch.object(templates, "_release_cache", None), patch.object(templates, "_bundle_cache", {}), \
             patch.object(templates, "_release_lock", asyncio.Lock()), patch.object(templates, "_bundle_lock", asyncio.Lock()), \
             patch.object(templates.httpx, "AsyncClient", side_effect=lambda **kwargs: client_class(
                 **kwargs, transport=httpx.MockTransport(respond)
             )):
            self.assertEqual(await templates.language_releases(), {"rcAvailable": True})
            self.assertEqual(requests, [templates.CROSSINK_RELEASE_API_URL])
            for _ in range(2):
                self.assertEqual((await templates.latest_language_template())["source"], STABLE)
                self.assertEqual((await templates.release_candidate_template())["source"], SOURCE)
            self.assertEqual(requests, [templates.CROSSINK_RELEASE_API_URL, STABLE, SOURCE])

    async def test_missing_rc_is_distinct_from_metadata_failure(self):
        client_class = httpx.AsyncClient
        with patch.object(templates, "_release_cache", None), patch.object(templates, "_release_lock", asyncio.Lock()):
            with patch.object(templates.httpx, "AsyncClient", side_effect=lambda **kwargs: client_class(
                **kwargs, transport=httpx.MockTransport(lambda request: httpx.Response(200, json=[stable()]))
            )):
                self.assertEqual(await templates.language_releases(), {"rcAvailable": False})
                with self.assertRaises(HTTPException) as missing:
                    await templates.release_candidate_template()
                self.assertEqual(missing.exception.status_code, 404)
            templates._release_cache = None
            with patch.object(templates.httpx, "AsyncClient", side_effect=lambda **kwargs: client_class(
                **kwargs, transport=httpx.MockTransport(lambda request: httpx.Response(503))
            )):
                with self.assertRaises(HTTPException) as unavailable:
                    await templates.language_releases()
                self.assertEqual(unavailable.exception.status_code, 502)
                self.assertIsNone(templates._release_cache)


if __name__ == "__main__":
    unittest.main()
