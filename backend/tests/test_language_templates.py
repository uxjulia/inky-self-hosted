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


def release(**changes):
    value = {"draft": False, "prerelease": True, "tag_name": "v2.0.0-rc", "assets": [
        {"name": "crossink-languages-rc.zip", "browser_download_url": SOURCE}
    ]}
    return {**value, **changes}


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
    def test_selects_public_rc_with_matching_official_bundle(self):
        self.assertEqual(templates.select_bundle([
            release(draft=True), release(prerelease=False), release(assets=[]), release()
        ]), SOURCE)

    def test_rejects_foreign_or_missing_bundle(self):
        with self.assertRaisesRegex(ValueError, "No public release candidate"):
            templates.select_bundle([release(assets=[{
                "name": "crossink-languages-rc.zip", "browser_download_url": "https://example.com/bundle.zip"
            }])])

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

    async def test_endpoint_caches_complete_snapshot_and_reports_failures(self):
        requests = []

        def respond(request):
            requests.append(str(request.url))
            if str(request.url) == templates.CROSSINK_RELEASE_API_URL:
                return httpx.Response(200, json=[release()])
            return httpx.Response(200, content=bundle())

        client_class = httpx.AsyncClient
        with patch.object(templates, "_cache", None), patch.object(templates, "_lock", asyncio.Lock()):
            with patch.object(templates.httpx, "AsyncClient", side_effect=lambda **kwargs: client_class(
                **kwargs, transport=httpx.MockTransport(respond)
            )):
                result = await templates.release_candidate_template()
                self.assertEqual(await templates.release_candidate_template(), result)
                self.assertEqual(len(requests), 2)
            templates._cache = None
            with patch.object(templates.httpx, "AsyncClient", side_effect=lambda **kwargs: client_class(
                **kwargs, transport=httpx.MockTransport(lambda request: httpx.Response(503))
            )):
                with self.assertRaises(HTTPException) as caught:
                    await templates.release_candidate_template()
                self.assertEqual(caught.exception.status_code, 502)
                self.assertIsNone(templates._cache)


if __name__ == "__main__":
    unittest.main()
