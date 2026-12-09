import json
import sys
import tempfile
import unittest
import zipfile
from io import BytesIO
from lxml import etree
from PIL import Image
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.optimizer.service import _unique_path, optimize_epub, preferred_output_filename
from app.optimizer.isolated import optimize_epub_isolated
from app.schemas import OptimizeRequest


class OptimizerServiceTests(unittest.TestCase):
    def test_optimizer_preserves_unicode_spacing_and_hyphenation(self):
        fixture = (Path(__file__).resolve().parents[2] / "tests/fixtures/epub-unicode-spacing.xhtml").read_bytes()

        def paragraphs(chapter):
            tree = etree.fromstring(chapter)
            return {
                element.get("id"): "".join(element.itertext())
                for element in tree.xpath('//*[local-name()="p"]')
            }

        expected = paragraphs(fixture)
        for device in ("picco", "x4-pro"):
            for cleanup in (True, False):
                with self.subTest(device=device, cleanup=cleanup), tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    source = root / "source.epub"
                    write_minimal_epub(source, "Spacing Fixture", "Author",
                                       extra_metadata="<dc:language>ru</dc:language>")
                    with zipfile.ZipFile(source) as archive:
                        files = {entry.filename: archive.read(entry) for entry in archive.infolist()}
                    files["OEBPS/chapter.xhtml"] = fixture
                    with zipfile.ZipFile(source, "w") as archive:
                        for path, data in files.items():
                            archive.writestr(path, data)
                    output, _ = optimize_epub(
                        source, root / "out", OptimizeRequest(device=device, text_cleanup=cleanup)
                    )
                    with zipfile.ZipFile(output) as archive:
                        self.assertEqual(paragraphs(archive.read("OEBPS/chapter.xhtml")), expected)
                        opf = etree.fromstring(archive.read("OEBPS/content.opf"))
                        self.assertEqual(opf.xpath('//*[local-name()="language"]/text()'), ["ru"])

    def test_optional_quote_normalization_keeps_nonbreaking_space(self):
        from text_cleaner import TextCleanOptions, clean_text_content

        source = '<html><body><p>“Bonjour&#160;!”</p></body></html>'.encode()
        result, _ = clean_text_content(source, TextCleanOptions(normalize_quotes=True))
        paragraph = etree.fromstring(result).find(".//p")
        self.assertEqual(paragraph.text, '"Bonjour\u00a0!"')

    def test_css_cleanup_preserves_renderable_styles_and_attributes(self):
        from urllib.parse import quote
        fixture = Path(__file__).resolve().parents[2] / "tests/fixtures/epub-css-cleanup"
        css_files = sorted(fixture.glob("*.css"))
        for cleanup in (True, False):
            with self.subTest(cleanup=cleanup), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                source = root / "source.epub"
                write_minimal_epub(source, "CSS Fixture", "Author")
                with zipfile.ZipFile(source) as archive:
                    container = archive.read("META-INF/container.xml").replace(b"OEBPS/", b"OPS/")
                    opf = archive.read("OEBPS/content.opf")
                css_manifest = "".join(
                    f'<item id="css{i}" href="{quote(path.name)}" media-type="text/css"/>'
                    for i, path in enumerate(css_files)
                )
                opf = opf.replace(b"</manifest>", (css_manifest + "</manifest>").encode())
                with zipfile.ZipFile(source, "w") as archive:
                    archive.writestr("mimetype", "application/epub+zip")
                    archive.writestr("META-INF/container.xml", container)
                    archive.writestr("OPS/content.opf", opf)
                    archive.writestr("OPS/chapter.xhtml", (fixture / "chapter.xhtml").read_bytes())
                    for path in css_files:
                        archive.writestr("OPS/" + path.name, path.read_bytes())
                output, _ = optimize_epub(source, root / "out", OptimizeRequest(
                    device="picco", remove_css=cleanup, remove_fonts=False
                ))
                with zipfile.ZipFile(output) as archive:
                    css = archive.read("OPS/main.css").decode()
                    original = (fixture / "main.css").read_text()
                    expected = original.replace(".dead {font-size:99px}", "").replace(
                        ".unused::first-letter {initial-letter:3}", ""
                    ) if cleanup else original
                    self.assertEqual(css, expected)
                    for name in ("chapter styles.css", "empty imported.css", "root stylesheet.css", "inline stylesheet.css"):
                        self.assertIn("OPS/" + name, archive.namelist())
                    if cleanup:
                        self.assertEqual(archive.read("OPS/empty imported.css").decode().strip(), "")
                        self.assertNotIn("OPS/dead link.css", archive.namelist())
                        self.assertNotIn("OPS/orphan.css", archive.namelist())
                        self.assertNotIn("dead%20link.css", archive.read("OPS/content.opf").decode())
                    chapter = etree.fromstring(archive.read("OPS/chapter.xhtml"))
                    for name in ("dir", "hidden", "role", "aria-label", "data-custom", "data-AmznRemoved-M8"):
                        self.assertTrue(chapter.xpath(f'//*[@{name}]'), name)
                    self.assertTrue(chapter.xpath('//*[@*[local-name()="type"]="footnote"]'))

    def test_optimizer_repairs_chapter_before_renaming_images(self):
        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            write_minimal_epub(
                epub_path, "Repair Test", "Author", chapter_image=True,
                chapter_text='<p id="start">Copyright & acknowledgments<br>Next line'
                             '<img src="picture.png"><p id="end">Last paragraph.</p>'
            )
            output, _ = optimize_epub(epub_path, tmpdir / "out", OptimizeRequest(device="x3"))
            with zipfile.ZipFile(output) as archive:
                chapter = etree.fromstring(archive.read("OEBPS/chapter.xhtml"))
                ns = "{http://www.w3.org/1999/xhtml}"
                self.assertEqual(chapter.tag, ns + "html")
                self.assertEqual(chapter.xpath('//*[@id="start"]')[0].text, "Copyright & acknowledgments")
                self.assertEqual(chapter.xpath('//*[@id="end"]')[0].text, "Last paragraph.")
                self.assertEqual(chapter.find(".//" + ns + "img").get("src"), "picture.jpg")
                self.assertIn("OEBPS/picture.jpg", archive.namelist())

    def test_optimizer_preserves_chapter_when_repair_is_declined(self):
        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            chapter = '<p>Keep this.</p><!-- open comment <p>Do not truncate</p>'
            write_minimal_epub(epub_path, "Repair Test", "Author", chapter_text=chapter)
            output, _ = optimize_epub(epub_path, tmpdir / "out", OptimizeRequest(device="x3"))
            with zipfile.ZipFile(output) as archive:
                self.assertEqual(archive.read("OEBPS/chapter.xhtml").decode(), f"<html><body>{chapter}</body></html>")

    def test_prose_font_size_defaults_on_and_respects_opt_out_and_fixed_layout(self):
        fixture = (Path(__file__).resolve().parents[2] / "tests/fixtures/epub-prose-size.xhtml").read_bytes()
        for enabled, fixed in ((None, False), (False, False), (True, False), (True, True)):
            with self.subTest(enabled=enabled, fixed=fixed), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                epub = root / "source.epub"
                write_minimal_epub(epub, "Font Size", "Author", extra_metadata=(
                    '<meta property="rendition:layout">pre-paginated</meta>' if fixed else ""
                ))
                with zipfile.ZipFile(epub) as archive:
                    files = {entry.filename: archive.read(entry) for entry in archive.infolist()}
                files["OEBPS/chapter.xhtml"] = fixture
                with zipfile.ZipFile(epub, "w") as archive:
                    for path, data in files.items():
                        archive.writestr(path, data)
                request = OptimizeRequest() if enabled is None else OptimizeRequest(normalize_body_font_size=enabled)
                output, _ = optimize_epub(epub, root / "out", request)
                with zipfile.ZipFile(output) as archive:
                    manifest = json.loads(archive.read("META-INF/crossink/optimizer-v1.json"))
                    self.assertIs(manifest["features"]["normalizeBodyFontSize"], enabled is not False)
                    doc = etree.fromstring(archive.read("OEBPS/chapter.xhtml"))
                styles = {node.get("id"): node.get("style", "") for node in doc.xpath("//*[@id]")}
                normalized = {id for id, style in styles.items() if "font-size: 1em !important" in style}
                expected = {"dialogue", "ordinary", "bigger", "cjk", "wrapped-short", "wrapped-one", "wrapped-two"}
                self.assertEqual(normalized, expected if enabled is not False and not fixed else set())
                self.assertIn("color: red", styles["bigger"])
                self.assertEqual(styles["caption"], "font-size: .8em")

    def test_optimizer_preserves_curly_quotes_by_default(self):
        text = "“Hello,” she said. ‘It’s fine.’"
        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            write_minimal_epub(epub_path, "The Book", "O'Brian", chapter_text=text)

            output_path, _result = optimize_epub(epub_path, tmpdir / "out", OptimizeRequest())

            with zipfile.ZipFile(output_path) as archive:
                chapter = archive.read("OEBPS/chapter.xhtml").decode("utf-8")
            self.assertIn(text, chapter)

    def test_embedded_fonts_are_removed_by_default_and_can_be_kept(self):
        for remove_fonts in (True, False):
            with self.subTest(remove_fonts=remove_fonts), tempfile.TemporaryDirectory() as tmp:
                tmpdir = Path(tmp)
                epub_path = tmpdir / "source.epub"
                write_minimal_epub(epub_path, "Font Book", "Author", embedded_font=True)
                request = OptimizeRequest() if remove_fonts else OptimizeRequest(remove_fonts=False)
                output_path, _result = optimize_epub(epub_path, tmpdir / "out", request)
                with zipfile.ZipFile(output_path) as archive:
                    self.assertEqual("OEBPS/fonts/publisher.ttf" in archive.namelist(), not remove_fonts)
                    opf = archive.read("OEBPS/content.opf").decode("utf-8")
                    self.assertEqual("publisher.ttf" in opf, not remove_fonts)
                    css = "\n".join(
                        archive.read(name).decode("utf-8")
                        for name in archive.namelist()
                        if name.endswith(".css")
                    )
                    self.assertEqual("@font-face" in css, not remove_fonts)

    def test_optimizer_preserves_book_metadata_by_default(self):
        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            extra_metadata = (
                '<meta name="calibre:series" content="Example Series"/>'
                '<meta name="calibre:series_index" content="2"/>'
                '<meta name="calibre:rating" content="8"/>'
            )
            write_minimal_epub(epub_path, "The Book", "O'Brian", extra_metadata=extra_metadata)

            output_path, _result = optimize_epub(epub_path, tmpdir / "out", OptimizeRequest())

            with zipfile.ZipFile(output_path) as archive:
                opf = archive.read("OEBPS/content.opf").decode("utf-8")
            self.assertIn('<meta name="calibre:series" content="Example Series"/>', opf)
            self.assertIn('<meta name="calibre:series_index" content="2"/>', opf)
            self.assertIn('<meta name="calibre:rating" content="8"/>', opf)

    def test_optimizer_repairs_missing_optional_cover_reference(self):
        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            write_minimal_epub(epub_path, "The Book", "O'Brian", missing_cover_ref=True)

            output_path, _result = optimize_epub(epub_path, tmpdir / "out", OptimizeRequest())
            with zipfile.ZipFile(output_path) as archive:
                opf = archive.read("OEBPS/content.opf").decode("utf-8")
            self.assertNotIn('itemref idref="cover"', opf)

    def test_isolated_optimizer_returns_output_from_child_process(self):
        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            write_minimal_epub(epub_path, "The Book", "O'Brian")

            progress_messages: list[str] = []
            output_path, result = optimize_epub_isolated(
                epub_path,
                tmpdir / "out",
                OptimizeRequest(),
                lambda _percent, message: progress_messages.append(message),
            )

            self.assertTrue(output_path.is_file())
            self.assertGreater(result["optimized_size"], 0)
            self.assertEqual(progress_messages[0], "Waiting for another conversion to finish")
            self.assertIn("Optimizing EPUB", progress_messages)

    def test_device_filename_does_not_use_local_collision_suffix(self):
        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            write_minimal_epub(epub_path, "The Book", "O'Brian")

            request = OptimizeRequest(filename_render_first="Book Title", filename_render_second="Author")
            device_filename = preferred_output_filename(epub_path, request)

            existing = tmpdir / device_filename
            existing.touch()
            local_cache_path = _unique_path(existing)

            self.assertEqual(device_filename, "The Book - O'Brian.epub")
            self.assertEqual(local_cache_path.name, "The Book - O'Brian-2.epub")

    def test_device_filename_can_use_original_filename(self):
        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "Original Upload.epub"
            write_minimal_epub(epub_path, "The Book", "O'Brian")

            request = OptimizeRequest(use_original_filename=True)
            device_filename = preferred_output_filename(epub_path, request)

            self.assertEqual(device_filename, "Original Upload.epub")

    def test_device_filename_can_use_custom_render_text(self):
        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            write_minimal_epub(epub_path, "The Book", "O'Brian")

            request = OptimizeRequest(filename_render_first="My Copy", filename_render_second="Author")
            device_filename = preferred_output_filename(epub_path, request)

            self.assertEqual(device_filename, "My Copy - O'Brian.epub")

    def test_use_original_filename_is_passed_to_processor(self):
        captured_options = None

        def fake_process_epub(_input_path, output_path, options, _progress):
            nonlocal captured_options
            captured_options = options
            Path(output_path).write_bytes(Path(_input_path).read_bytes())
            return SimpleNamespace(
                success=True,
                error=None,
                output_filename="Original Upload.epub",
                original_size=100,
                optimized_size=50,
                summary=lambda: "optimized",
            )

        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "Original Upload.epub"
            write_minimal_epub(epub_path, "The Book", "O'Brian")
            request = OptimizeRequest(use_original_filename=True)

            with patch("app.optimizer.service.process_epub", fake_process_epub):
                output_path, result = optimize_epub(epub_path, tmpdir / "out", request)

        self.assertIsNotNone(captured_options)
        self.assertTrue(captured_options.use_original_filename)
        self.assertEqual(output_path.name, "Original Upload.epub")
        self.assertEqual(result["device_filename"], "Original Upload.epub")

    def test_eink_quantize_is_disabled_when_grayscale_is_disabled(self):
        captured_options = None

        def fake_process_epub(_input_path, output_path, options, _progress):
            nonlocal captured_options
            captured_options = options
            Path(output_path).write_bytes(Path(_input_path).read_bytes())
            return SimpleNamespace(
                success=True,
                error=None,
                output_filename="optimized.epub",
                original_size=100,
                optimized_size=50,
                summary=lambda: "optimized",
            )

        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            write_minimal_epub(epub_path, "The Book", "O'Brian")
            request = OptimizeRequest(grayscale=False, eink_quantize=True)

            with patch("app.optimizer.service.process_epub", fake_process_epub):
                optimize_epub(epub_path, tmpdir / "out", request)

        self.assertIsNotNone(captured_options)
        self.assertFalse(captured_options.grayscale)
        self.assertFalse(captured_options.eink_quantize)

    def test_cover_color_option_is_forwarded_to_processor(self):
        captured_options = None

        def fake_process_epub(_input_path, output_path, options, _progress):
            nonlocal captured_options
            captured_options = options
            Path(output_path).write_bytes(Path(_input_path).read_bytes())
            return SimpleNamespace(
                success=True,
                error=None,
                output_filename="optimized.epub",
                original_size=100,
                optimized_size=50,
                summary=lambda: "optimized",
            )

        with tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
            tmpdir = Path(tmp)
            epub_path = tmpdir / "source.epub"
            write_minimal_epub(epub_path, "The Book", "O'Brian")

            with patch("app.optimizer.service.process_epub", fake_process_epub):
                optimize_epub(epub_path, tmpdir / "out", OptimizeRequest(preserve_cover_color=False))

        self.assertIsNotNone(captured_options)
        self.assertFalse(captured_options.preserve_cover_color)

    def test_device_targets_are_forwarded_to_processor(self):
        expected_targets = {
            "x4": (800, 480),
            "x3": (792, 528),
            "x4-pro": (800, 480),
            "sticky": (800, 480),
            "picco": (800, 480),
            "eego_a4": (768, 552),
            "metalio-eink4-plus": (1216, 684),
        }

        for device, (expected_width, expected_height) in expected_targets.items():
            with self.subTest(device=device), tempfile.TemporaryDirectory(prefix="inky_optimizer_service_") as tmp:
                captured_options = None

                def fake_process_epub(_input_path, output_path, options, _progress):
                    nonlocal captured_options
                    captured_options = options
                    Path(output_path).write_bytes(Path(_input_path).read_bytes())
                    return SimpleNamespace(
                        success=True,
                        error=None,
                        output_filename="optimized.epub",
                        original_size=100,
                        optimized_size=50,
                        summary=lambda: "optimized",
                    )

                tmpdir = Path(tmp)
                epub_path = tmpdir / "source.epub"
                write_minimal_epub(epub_path, "The Book", "O'Brian")

                with patch("app.optimizer.service.process_epub", fake_process_epub):
                    optimize_epub(epub_path, tmpdir / "out", OptimizeRequest(device=device))

                self.assertIsNotNone(captured_options)
                self.assertEqual(captured_options.target_device, device)
                self.assertEqual(captured_options.max_width, expected_width)
                self.assertEqual(captured_options.max_height, expected_height)


def write_minimal_epub(
    path: Path, title: str, author: str, *, missing_cover_ref: bool = False,
    extra_metadata: str = "", chapter_text: str = "Complete", embedded_font: bool = False,
    chapter_image: bool = False
) -> None:
    font_items = ""
    if embedded_font:
        font_items = (
            '<item id="publisher-font" href="fonts/publisher.ttf" media-type="font/ttf"/>'
            '<item id="style" href="style.css" media-type="text/css"/>'
        )
    image_item = (
        '<item id="picture" href="picture.png" media-type="image/png"/>' if chapter_image else ""
    )
    spine_refs = '<itemref idref="cover"/>' if missing_cover_ref else ""
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("mimetype", "application/epub+zip")
        archive.writestr(
            "META-INF/container.xml",
            """<?xml version="1.0"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>""",
        )
        archive.writestr(
            "OEBPS/content.opf",
            f"""<?xml version="1.0"?>
<package xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>{title}</dc:title><dc:creator>{author}</dc:creator>{extra_metadata}</metadata>
  <manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>{font_items}{image_item}</manifest>
  <spine>{spine_refs}<itemref idref="chapter"/></spine>
</package>""",
        )
        chapter = (
            '<html><head><link rel="stylesheet" href="style.css"/></head>'
            f'<body><p>{chapter_text}</p></body></html>'
            if embedded_font else f"<html><body>{chapter_text}</body></html>"
        )
        archive.writestr("OEBPS/chapter.xhtml", chapter)
        if chapter_image:
            image = BytesIO()
            Image.new("RGBA", (64, 64), (30, 80, 150, 255)).save(image, format="PNG")
            archive.writestr("OEBPS/picture.png", image.getvalue())
        if embedded_font:
            archive.writestr("OEBPS/fonts/publisher.ttf", b"publisher font fixture")
            archive.writestr(
                "OEBPS/style.css",
                '@font-face { font-family: Publisher; src: url("fonts/publisher.ttf"); }'
                'p { font-family: Publisher; }',
            )


if __name__ == "__main__":
    unittest.main()
