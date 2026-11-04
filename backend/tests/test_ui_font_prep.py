import io
import asyncio
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fontTools.fontBuilder import FontBuilder
from fontTools.misc.psCharStrings import T2CharString
from fontTools.pens.recordingPen import RecordingPen
from fontTools.pens.t2CharStringPen import T2CharStringPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables._c_m_a_p import CmapSubtable

from app.config import get_settings
from app.ui_font_prep import UiFontPrepError, _family_folder, prepare_ui_font, prepare_ui_font_isolated


def make_font(path: Path, *, cff=False, weight=400, italic=False, family="Test UI") -> None:
    builder = FontBuilder(1000, isTTF=not cff)
    glyphs = [".notdef", "A", "uni4E2D", "unencoded"]
    builder.setupGlyphOrder(glyphs)
    builder.setupCharacterMap({65: "A", 0x4E2D: "uni4E2D"})
    outlines = {}
    for glyph in glyphs:
        pen = T2CharStringPen(600, None) if cff else TTGlyphPen(None)
        pen.moveTo((50, 0))
        pen.lineTo((300, 700))
        pen.lineTo((550, 0))
        pen.closePath()
        outlines[glyph] = pen.getCharString() if cff else pen.glyph()
    if cff:
        builder.setupCFF("TestUI-Regular", {"FullName": family, "FamilyName": family, "Weight": "Regular"}, outlines, {})
    else:
        builder.setupGlyf(outlines)
    builder.setupHorizontalMetrics({glyph: (600, 50) for glyph in glyphs})
    builder.setupHorizontalHeader(ascent=800, descent=-200)
    builder.setupNameTable({"familyName": family, "styleName": "Regular", "psName": "TestUI-Regular", "fullName": family})
    builder.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200,
                    usWeightClass=weight, fsSelection=1 if italic else (0x20 if weight >= 600 else 0x40))
    builder.setupPost()
    builder.font["head"].macStyle = (1 if weight >= 600 else 0) | (2 if italic else 0)
    builder.font["name"].setName("Fixture copyright", 0, 3, 1, 0x409)
    builder.font["name"].setName("Fixture license notice", 13, 3, 1, 0x409)
    variations = CmapSubtable.newSubtable(14)
    variations.platformID, variations.platEncID, variations.language = 0, 5, 0xFF
    variations.cmap = {}
    variations.uvsDict = {0xFE00: [(0x4E2D, None)]}
    builder.font["cmap"].tables.append(variations)
    if cff:
        cff_font = builder.font["CFF "].cff
        # A real shared subroutine, used by all four glyphs. Preserve even the
        # unencoded glyph so this test catches accidental character subsetting.
        subr = T2CharString(program=[50, 0, "rmoveto", 250, 700, 250, -700, "rlineto", "return"])
        cff_font.GlobalSubrs.append(subr)
        top = cff_font.topDictIndex[0]
        for glyph in glyphs:
            charstring = top.CharStrings[glyph]
            charstring.program = [600, -107, "callgsubr", "endchar"]
            charstring.globalSubrs = cff_font.GlobalSubrs
    builder.save(path)


class UiFontPreparationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="inky-font-test-")
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_cff_repacking_preserves_outlines_unencoded_glyphs_variations_and_notices(self):
        source = self.root / "font.otf"
        make_font(source, cff=True)
        original = source.read_bytes()
        result = prepare_ui_font(source, self.root / "out")
        self.assertTrue(result["repacked"])
        self.assertTrue(result["coverage_preserved"])
        self.assertFalse(result["device_verified"])
        self.assertEqual(result["unicode_characters"], 2)
        self.assertEqual(result["variation_sequences"], 1)
        self.assertEqual(source.read_bytes(), original)
        with zipfile.ZipFile(self.root / "out/prepared.zip") as archive:
            self.assertIn("Test UI/Regular.otf", archive.namelist())
            self.assertIn(b"/.crosspoint/languages/fonts/", archive.read("INSTALL.txt"))
            self.assertIn(b"Fixture license notice", archive.read("Test UI/FONT-NOTICES.txt"))
            output = archive.read("Test UI/Regular.otf")
            self.assertEqual(json.loads(archive.read("font-info.json")), result)
        with TTFont(io.BytesIO(original)) as before, TTFont(io.BytesIO(output)) as after:
            self.assertGreater(len(before["CFF "].cff.GlobalSubrs), 0)
            self.assertEqual(len(after["CFF "].cff.GlobalSubrs), 0)
            self.assertEqual(before.getGlyphOrder(), after.getGlyphOrder())
            for glyph in before.getGlyphOrder():
                a, b = RecordingPen(), RecordingPen()
                before.getGlyphSet()[glyph].draw(a)
                after.getGlyphSet()[glyph].draw(b)
                self.assertEqual(a.value, b.value)
                self.assertEqual(before["hmtx"][glyph], after["hmtx"][glyph])

    def test_truetype_is_packaged_byte_for_byte_unchanged_even_with_otf_extension(self):
        source = self.root / "font.otf"
        make_font(source)
        result = prepare_ui_font(source, self.root / "out")
        self.assertFalse(result["repacked"])
        self.assertEqual(result["format"], "TrueType")
        with zipfile.ZipFile(self.root / "out/prepared.zip") as archive:
            self.assertEqual(archive.read("Test UI/Regular.ttf"), source.read_bytes())

    def test_bold_italic_and_variable_fonts_are_rejected(self):
        for weight, italic in [(700, False), (400, True)]:
            with self.subTest(weight=weight, italic=italic):
                source = self.root / "font.ttf"
                make_font(source, weight=weight, italic=italic)
                with self.assertRaisesRegex(UiFontPrepError, "regular font"):
                    prepare_ui_font(source, self.root / "out")
        make_font(source)
        with TTFont(source) as font:
            font["fvar"] = newTable("fvar")
            font["fvar"].axes, font["fvar"].instances = [], []
            font.save(self.root / "variable.ttf")
        with self.assertRaisesRegex(UiFontPrepError, "Variable fonts"):
            prepare_ui_font(self.root / "variable.ttf", self.root / "out")

    def test_malformed_tables_collections_and_empty_fonts_are_rejected(self):
        for data in [b"", b"ttcf" + bytes(20), b"wOFF" + bytes(20), b"not-a-font"]:
            with self.subTest(signature=data[:4]):
                source = self.root / "bad.ttf"
                source.write_bytes(data)
                with self.assertRaises(UiFontPrepError):
                    prepare_ui_font(source, self.root / "out")
        make_font(source)
        data = bytearray(source.read_bytes())
        struct.pack_into(">I", data, 20, 0xFFFFFFFF)
        source.write_bytes(data)
        with self.assertRaisesRegex(UiFontPrepError, "invalid or duplicate"):
            prepare_ui_font(source, self.root / "out")

    def test_output_limit_and_coverage_failure_do_not_return_a_zip(self):
        source = self.root / "font.otf"
        make_font(source, cff=True)
        save = TTFont.save

        def oversized(font, path, *args, **kwargs):
            save(font, path, *args, **kwargs)
            with Path(path).open("ab") as f:
                f.write(bytes(2000))

        with patch("app.ui_font_prep.MAX_UI_FONT_BYTES", source.stat().st_size + 1000), patch.object(TTFont, "save", oversized):
            with self.assertRaisesRegex(UiFontPrepError, "prepared font exceeds"):
                prepare_ui_font(source, self.root / "out")
        self.assertFalse((self.root / "out/prepared.zip").exists())
        with patch("app.ui_font_prep._coverage", side_effect=[({65}, set()), (set(), set())]):
            with self.assertRaisesRegex(UiFontPrepError, "coverage changed"):
                prepare_ui_font(source, self.root / "out")

    def test_folder_names_are_safe_and_fit_firmware_byte_limit(self):
        for value in ["../bad/name", "...", "CON", "AUX.ttf", "中文" * 50, "Test UI"]:
            with self.subTest(value=value):
                folder = _family_folder(value)
                self.assertTrue(folder)
                self.assertLess(len(folder.encode()), 64)
                self.assertNotIn("/", folder)
                self.assertNotIn("\\", folder)
                self.assertNotIn(folder, (".", "..", "CON", "AUX.ttf"))

    def test_worker_runs_in_a_separate_process_and_timeout_is_clear(self):
        source = self.root / "font.ttf"
        make_font(source)
        output = self.root / "out"
        output.mkdir()
        result = prepare_ui_font_isolated(source, output)
        self.assertEqual(result["family"], "Test UI")
        with patch("app.ui_font_prep.subprocess.run", side_effect=subprocess.TimeoutExpired("font-worker", 180)):
            with self.assertRaisesRegex(UiFontPrepError, "time limit"):
                prepare_ui_font_isolated(source, output)

    def test_frozen_worker_command_uses_the_desktop_dispatch(self):
        source = self.root / "font.ttf"
        make_font(source)
        output = self.root / "out"
        output.mkdir()
        result = prepare_ui_font(source, output)
        (output / "result.json").write_text(json.dumps(result))
        with patch("app.ui_font_prep.sys.frozen", True, create=True), patch("app.ui_font_prep.subprocess.run") as run:
            run.return_value.returncode = 0
            prepare_ui_font_isolated(source, output)
            self.assertEqual(run.call_args.args[0][:2], [sys.executable, "--prepare-ui-font-worker"])


class UiFontApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="inky-font-api-")
        self.root = Path(self.temp.name)
        self.env = patch.dict(os.environ, {
            "INKY_DATABASE_URL": f"sqlite:///{self.root / 'test.db'}", "INKY_DATA_DIR": str(self.root / "data"),
            "INKY_AUTH_USERNAME": "", "INKY_AUTH_PASSWORD": "", "INKY_PUBLIC_READ_ONLY": "true",
        })
        self.env.start()
        get_settings.cache_clear()
        self.init_db_patch = patch("app.main.init_db")
        self.init_db_patch.start()

    def tearDown(self):
        import app.db as db_module

        db_module.engine.dispose()
        self.init_db_patch.stop()
        self.env.stop()
        get_settings.cache_clear()
        self.temp.cleanup()

    def client(self):
        from fastapi.testclient import TestClient
        from app.main import app
        return TestClient(app)

    def test_public_upload_returns_a_download_and_cleans_temporary_files(self):
        source = self.root / "regular.ttf"
        make_font(source)
        directories = []

        def prepare(source, output):
            directories.append(output)
            return prepare_ui_font(source, output)

        with patch("app.ui_font_routes.prepare_ui_font_isolated", side_effect=prepare), self.client() as client:
            response = client.post("/api/fonts/prepare", files={"file": ("regular.ttf", source.read_bytes())}, headers={"Origin": "http://localhost:5173"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["content-type"], "application/zip")
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertIn("X-Inky-Ui-Font", response.headers["access-control-expose-headers"])
        result = json.loads(response.headers["X-Inky-Ui-Font"])
        self.assertTrue(result["coverage_preserved"])
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            self.assertEqual(archive.read("Test UI/Regular.ttf"), source.read_bytes())
        self.assertTrue(directories)
        self.assertTrue(all(not d.exists() for d in directories))

    def test_invalid_extension_oversize_and_worker_errors_have_clear_statuses(self):
        with self.client() as client:
            response = client.post("/api/fonts/prepare", files={"file": ("archive.zip", b"bad")})
            self.assertEqual(response.status_code, 400)
            with patch("app.ui_font_routes.MAX_UI_FONT_BYTES", 8):
                response = client.post("/api/fonts/prepare", files={"file": ("font.otf", bytes(9))})
                self.assertEqual(response.status_code, 413)
            with patch("app.ui_font_routes.prepare_ui_font_isolated", side_effect=UiFontPrepError("Choose a regular font.")):
                response = client.post("/api/fonts/prepare", files={"file": ("bold.ttf", b"font")})
                self.assertEqual(response.status_code, 422)
                self.assertEqual(response.json()["detail"], "Choose a regular font.")

    def test_authentication_is_still_required_on_private_instances(self):
        with patch.dict(os.environ, {"INKY_AUTH_USERNAME": "test", "INKY_AUTH_PASSWORD": "test"}):
            get_settings.cache_clear()
            with self.client() as client:
                response = client.post("/api/fonts/prepare", files={"file": ("regular.ttf", b"font")})
                self.assertEqual(response.status_code, 401)

    def test_busy_preparation_does_not_accept_another_upload(self):
        with self.client() as client, patch("app.ui_font_routes._preparing.locked", return_value=True):
            response = client.post("/api/fonts/prepare", files={"file": ("regular.ttf", b"font")})
            self.assertEqual(response.status_code, 429)
            self.assertIn("Try again shortly", response.json()["detail"])

    def test_unicode_family_metadata_and_failure_cleanup(self):
        source = self.root / "regular.ttf"
        make_font(source, family="中文 UI")
        directories = []

        def prepare(source, output):
            directories.append(output)
            return prepare_ui_font(source, output)

        with patch("app.ui_font_routes.prepare_ui_font_isolated", side_effect=prepare), self.client() as client:
            response = client.post("/api/fonts/prepare", files={"file": ("regular.ttf", source.read_bytes())})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(json.loads(response.headers["X-Inky-Ui-Font"])["family"], "中文 UI")

        def fail(source, output):
            directories.append(output)
            raise UiFontPrepError("The font is damaged.")

        with patch("app.ui_font_routes.prepare_ui_font_isolated", side_effect=fail), self.client() as client:
            response = client.post("/api/fonts/prepare", files={"file": ("regular.ttf", b"font")})
            self.assertEqual(response.status_code, 422)
        self.assertTrue(all(not directory.exists() for directory in directories))

    def test_disconnected_download_still_removes_its_temporary_folder(self):
        from app.ui_font_routes import _TemporaryFontResponse

        output = self.root / "download"
        output.mkdir()
        archive = output / "prepared.zip"
        archive.write_bytes(b"test download")

        async def disconnected(_message):
            raise OSError("client disconnected")

        async def run():
            response = _TemporaryFontResponse(archive)
            with self.assertRaisesRegex(OSError, "client disconnected"):
                await response({"type": "http", "method": "POST", "headers": []}, None, disconnected)

        asyncio.run(run())
        self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
