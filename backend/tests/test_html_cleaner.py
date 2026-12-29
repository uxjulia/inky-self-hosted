import sys
import unittest
from lxml import etree
from pathlib import Path


PIPELINE_DIR = Path(__file__).resolve().parents[1] / 'app' / 'optimizer' / 'epubkit_pipeline'
sys.path.insert(0, str(PIPELINE_DIR))

from html_cleaner import repair_html, remove_oceanofpdf_containers, strip_unnecessary_attributes  # noqa: E402


class HtmlCleanerTests(unittest.TestCase):
    def test_repair_html_round_trips_common_markup_to_strict_xhtml(self):
        source = (
            '<?xml version="1.0" encoding="windows-1252"?>'
            '<html xmlns:epub="http://www.idpf.org/2007/ops"><head><title/>'
            '<style><![CDATA[p > span { color: black; }]]></style></head>'
            '<body><p id="first">Café & thé<br><img src="pic.png">'
            '<p epub:type="footnote" id="note"><![CDATA[Literal <text> & more.]]></p>'
            '<pre>\nOne\n  Two</pre></body></html>'
        ).encode('cp1252')
        result = repair_html(source)
        self.assertIn(b"utf-8", result.splitlines()[0])
        root = etree.fromstring(result)
        ns = '{http://www.w3.org/1999/xhtml}'
        self.assertEqual(root.tag, ns + 'html')
        self.assertEqual(root.find('.//' + ns + 'p').text, 'Café & thé')
        self.assertEqual(root.find('.//' + ns + 'img').get('src'), 'pic.png')
        self.assertIsNotNone(root.find('.//' + ns + 'br'))
        self.assertEqual(root.find('.//' + ns + 'style').text, 'p > span { color: black; }')
        note = root.xpath('//*[@id="note"]')[0]
        self.assertEqual(note.text, 'Literal <text> & more.')
        self.assertEqual(note.get('{http://www.idpf.org/2007/ops}type'), 'footnote')
        self.assertEqual(root.find('.//' + ns + 'pre').text, '\nOne\n  Two')

    def test_repair_leaves_valid_and_unsafe_chapters_unchanged(self):
        for chapter in [
            b'<html><body><pre>  Keep whitespace &amp; text.</pre></body></html>',
            b'<html><body><p>Keep this</p><!-- open comment <p>Text</p>',
            b'<html><head><title>Unclosed<body><p>A & B</p></body></html>',
            b'<html><body><script src="test.js"/><p>A & B</p></body></html>',
            b'<html><body><svg/><p>A & B</p></body></html>',
            b'<html><body><p attr:name="1">A & B</p></body></html>',
        ]:
            with self.subTest(chapter=chapter):
                self.assertEqual(repair_html(chapter), chapter)

    def test_removes_outermost_oceanofpdf_wrapper(self):
        xhtml = (
            '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Chapter text</p>'
            '<div style="text-align: center"><p><a href="https://oceanofpdf.com">'
            '<i>OceanofPDF.com</i></a></p></div></body></html>'
        ).encode('utf-8')

        cleaned, removed = remove_oceanofpdf_containers(xhtml)

        self.assertEqual(removed, 1)
        self.assertIn(b'Chapter text', cleaned)
        self.assertNotIn(b'OceanofPDF', cleaned)
        self.assertNotIn(b'text-align: center', cleaned)

    def test_keeps_oceanofpdf_words_inside_chapter_text(self):
        xhtml = (
            '<html xmlns="http://www.w3.org/1999/xhtml"><body>'
            '<p>The ocean of PDF files was only a metaphor.</p></body></html>'
        ).encode('utf-8')

        cleaned, removed = remove_oceanofpdf_containers(xhtml)

        self.assertEqual(removed, 0)
        self.assertIn(b'The ocean of PDF files was only a metaphor.', cleaned)

    def test_removes_footer_without_removing_image_only_cover_page(self):
        xhtml = (
            '<html xmlns="http://www.w3.org/1999/xhtml"><body><div id="Cover">'
            '<img alt="Book cover" src="../images/cover.jpg"/></div>'
            '<div><p><a href="https://oceanofpdf.com"><i>OceanofPDF.com</i></a></p></div>'
            '</body></html>'
        ).encode('utf-8')

        cleaned, removed = remove_oceanofpdf_containers(xhtml)

        self.assertEqual(removed, 1)
        self.assertIn(b'<img', cleaned)
        self.assertIn(b'../images/cover.jpg', cleaned)
        self.assertNotIn(b'OceanofPDF', cleaned)

    def test_keeps_cover_image_wrapped_in_oceanofpdf_link(self):
        xhtml = (
            '<html xmlns="http://www.w3.org/1999/xhtml"><body><div>'
            '<a href="https://oceanofpdf.com"><img src="cover.jpg"/></a>'
            '</div></body></html>'
        ).encode('utf-8')

        cleaned, removed = remove_oceanofpdf_containers(xhtml)

        self.assertEqual(removed, 0)
        self.assertIn(b'<img', cleaned)
        self.assertIn(b'cover.jpg', cleaned)

    def test_pagebreak_keeps_crossink_page_label_attributes(self):
        xhtml = (
            '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
            '<body><span aria-label="3" data-extra="x" epub:type="pagebreak" id="pg_3" '
            'role="doc-pagebreak" tabindex="0"/></body></html>'
        ).encode('utf-8')

        cleaned, removed = strip_unnecessary_attributes(xhtml)
        result = cleaned.decode('utf-8')

        self.assertEqual(removed, 1)
        self.assertIn('aria-label="3"', result)
        self.assertIn('epub:type="pagebreak"', result)
        self.assertIn('role="doc-pagebreak"', result)
        self.assertIn('id="pg_3"', result)
        self.assertIn('data-extra', result)
        self.assertNotIn('tabindex', result)

    def test_role_only_pagebreak_keeps_label_and_role(self):
        xhtml = (
            '<html xmlns="http://www.w3.org/1999/xhtml">'
            '<body><span aria-label="iv" id="pg_iv" role="doc-pagebreak"/></body></html>'
        ).encode('utf-8')

        cleaned, removed = strip_unnecessary_attributes(xhtml)
        result = cleaned.decode('utf-8')

        self.assertEqual(removed, 0)
        self.assertIn('aria-label="iv"', result)
        self.assertIn('role="doc-pagebreak"', result)

    def test_semantic_attributes_are_preserved(self):
        xhtml = (
            '<html xmlns="http://www.w3.org/1999/xhtml">'
            '<body><span aria-label="decorative" id="note" role="note">Text</span>'
            '<p dir="rtl" hidden="hidden">Hidden</p><img data-AmznRemoved-M8="true" src="x.jpg"/>'
            '<span data-custom="value" aria-hidden="true" tabindex="0">Custom</span></body></html>'
        ).encode('utf-8')

        cleaned, removed = strip_unnecessary_attributes(xhtml)
        result = cleaned.decode('utf-8')

        self.assertEqual(removed, 1)
        self.assertIn('id="note"', result)
        for attribute in ('aria-label="decorative"', 'role="note"', 'dir="rtl"', 'hidden="hidden"',
                          'data-AmznRemoved-M8="true"', 'data-custom="value"', 'aria-hidden="true"'):
            self.assertIn(attribute, result)
        self.assertNotIn('tabindex', result)


if __name__ == '__main__':
    unittest.main()
