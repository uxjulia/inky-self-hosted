import json
import shutil
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from lxml import etree


PIPELINE_DIR = Path(__file__).resolve().parents[1] / 'app' / 'optimizer' / 'epubkit_pipeline'
sys.path.insert(0, str(PIPELINE_DIR))

from epub_structure import (  # noqa: E402
    collapse_reader_empty_spine_items,
    fix_toc,
    split_long_sections,
    write_crossink_optimizer_manifest,
    write_x_location_manifest,
)


class XLocationManifestTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = Path(tempfile.mkdtemp(prefix='inky_split_test_'))

    def tearDown(self):
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def test_location_manifest_uses_custom_characters_per_reference_page(self):
        opf_dir = self.tmpdir / 'OEBPS'
        opf_dir.mkdir()
        opf_path = opf_dir / 'content.opf'
        chapter_path = opf_dir / 'chapter.xhtml'
        chapter_path.write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml"><body>'
            f'<p>{"a" * 250}</p>'
            '</body></html>',
            encoding='utf-8',
        )
        opf_path.write_text(
            textwrap.dedent(
                """
                <?xml version="1.0" encoding="utf-8"?>
                <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
                  <manifest>
                    <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
                  </manifest>
                  <spine>
                    <itemref idref="chapter"/>
                  </spine>
                </package>
                """
            ).strip(),
            encoding='utf-8',
        )

        locations, reference_pages = write_x_location_manifest(str(self.tmpdir), str(opf_path), 100)

        manifest = json.loads((self.tmpdir / 'META-INF' / 'x-locations.json').read_text(encoding='utf-8'))
        self.assertEqual(manifest['charactersPerReferencePage'], 100)
        self.assertEqual(manifest['totalCharacters'], 250)
        self.assertEqual(reference_pages, 3)
        self.assertEqual(locations, manifest['totalLocations'])

    def test_optimizer_manifest_uses_selected_device_target(self):
        opf_dir = self.tmpdir / 'OEBPS'
        opf_dir.mkdir()
        opf_path = opf_dir / 'content.opf'
        opf_path.write_text(
            '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
            '<manifest/><spine/></package>',
            encoding='utf-8',
        )

        write_crossink_optimizer_manifest(
            str(self.tmpdir),
            str(opf_path),
            [],
            target={
                'device': 'sticky',
                'width': 800,
                'height': 480,
                'grayscaleLevels': 4,
            },
        )

        manifest = json.loads(
            (self.tmpdir / 'META-INF' / 'crossink' / 'optimizer-v1.json').read_text(encoding='utf-8')
        )
        self.assertEqual(
            manifest['target'],
            {'device': 'sticky', 'width': 800, 'height': 480, 'grayscaleLevels': 4},
        )

    def test_large_spine_section_is_split_by_uncompressed_size(self):
        opf_dir = self.tmpdir / 'OEBPS'
        opf_dir.mkdir()
        opf_path = opf_dir / 'content.opf'
        chapter_path = opf_dir / 'chapter.xhtml'
        chapter_path.write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml"><body>'
            '<div class="chapter">'
            f'<p>{"a" * 12000}</p>'
            f'<div class="table"><table><tr><td>{"b" * 12000}</td></tr></table></div>'
            f'<p>{"c" * 12000}</p>'
            '</div>'
            '</body></html>',
            encoding='utf-8',
        )
        (opf_dir / 'cover.svg').write_text('<svg xmlns="http://www.w3.org/2000/svg"/>', encoding='utf-8')
        opf_path.write_text(
            textwrap.dedent(
                """
                <?xml version="1.0" encoding="utf-8"?>
                <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
                  <manifest>
                    <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
                    <item id="cover" href="cover.svg" media-type="image/svg+xml"/>
                  </manifest>
                  <spine>
                    <itemref idref="chapter"/>
                    <itemref idref="cover"/>
                  </spine>
                </package>
                """
            ).strip(),
            encoding='utf-8',
        )

        source_spine_map = {}
        sections_split, split_parts = split_long_sections(str(opf_path), source_spine_map=source_spine_map)

        self.assertEqual(sections_split, 1)
        self.assertEqual(split_parts, 2)
        self.assertTrue((opf_dir / 'chapter__ci_section_002.xhtml').exists())
        self.assertFalse((opf_dir / 'chapter__ci_section_003.xhtml').exists())
        for name in ('chapter.xhtml', 'chapter__ci_section_002.xhtml'):
            part_path = opf_dir / name
            self.assertIn('class="chapter"', part_path.read_text(encoding='utf-8'))
            self.assertLessEqual(part_path.stat().st_size, 32768)
        self.assertIn('<table>', chapter_path.read_text(encoding='utf-8'))
        self.assertNotIn('<table>', (opf_dir / 'chapter__ci_section_002.xhtml').read_text(encoding='utf-8'))
        updated_opf = opf_path.read_text(encoding='utf-8')
        self.assertIn('href="chapter__ci_section_002.xhtml"', updated_opf)
        self.assertNotIn('href="chapter__ci_section_003.xhtml"', updated_opf)
        self.assertEqual(updated_opf.count('<itemref'), 3)
        write_x_location_manifest(str(self.tmpdir), str(opf_path), source_spine_map=source_spine_map)
        manifest = json.loads((self.tmpdir / 'META-INF' / 'x-locations.json').read_text(encoding='utf-8'))
        self.assertEqual(manifest['sourceSpineMap']['spineCount'], 2)
        self.assertEqual([entry['sourceSpineIndex'] for entry in manifest['sourceSpineMap']['spine']], [0, 0, 1])
        self.assertEqual(manifest['sourceSpineMap']['spine'][1]['containerDepth'], 1)

    def test_split_prefers_nearby_authored_page_boundary(self):
        opf_dir = self.tmpdir / 'OEBPS'
        opf_dir.mkdir()
        opf_path = opf_dir / 'content.opf'
        (opf_dir / 'chapter.xhtml').write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml" '
            'xmlns:epub="http://www.idpf.org/2007/ops"><body><div>'
            '<p>one two three four five six seven eight</p>'
            '<p>nine ten eleven twelve thirteen fourteen fifteen sixteen</p>'
            '<p>seventeen <span epub:type="pagebreak"/>eighteen nineteen twenty twentyone twentytwo twentythree twentyfour</p>'
            '</div></body></html>',
            encoding='utf-8',
        )
        opf_path.write_text(
            '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest>'
            '<item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>'
            '</manifest><spine><itemref idref="chapter"/></spine></package>',
            encoding='utf-8',
        )

        sections_split, split_parts = split_long_sections(
            str(opf_path), word_threshold=10, byte_threshold=4096, hard_byte_limit=8192,
        )

        self.assertEqual((sections_split, split_parts), (1, 2))
        first_part = (opf_dir / 'chapter.xhtml').read_text(encoding='utf-8')
        second_part = (opf_dir / 'chapter__ci_section_002.xhtml').read_text(encoding='utf-8')
        self.assertIn('nine ten eleven twelve', first_part)
        self.assertNotIn('epub:type="pagebreak"', first_part)
        self.assertIn('epub:type="pagebreak"', second_part)

    def test_split_moves_a_trailing_heading_into_the_next_section(self):
        opf_dir = self.tmpdir / 'OEBPS'
        opf_dir.mkdir()
        opf_path = opf_dir / 'content.opf'
        (opf_dir / 'chapter.xhtml').write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml"><body><div>'
            '<p>one two three four five six seven eight</p>'
            '<h2>New scene</h2>'
            '<p>nine ten eleven twelve thirteen fourteen fifteen sixteen</p>'
            '</div></body></html>',
            encoding='utf-8',
        )
        opf_path.write_text(
            '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest>'
            '<item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>'
            '</manifest><spine><itemref idref="chapter"/></spine></package>',
            encoding='utf-8',
        )

        sections_split, split_parts = split_long_sections(
            str(opf_path), word_threshold=10, byte_threshold=4096, hard_byte_limit=8192,
        )

        self.assertEqual((sections_split, split_parts), (1, 2))
        self.assertNotIn('<h2>New scene</h2>', (opf_dir / 'chapter.xhtml').read_text(encoding='utf-8'))
        self.assertIn(
            '<h2>New scene</h2>',
            (opf_dir / 'chapter__ci_section_002.xhtml').read_text(encoding='utf-8'),
        )

    def test_split_does_not_choose_a_distant_heading(self):
        opf_dir = self.tmpdir / 'OEBPS'
        opf_dir.mkdir()
        opf_path = opf_dir / 'content.opf'
        paragraphs = ''.join(f'<p>{"word " * 350}</p>' for _ in range(24))
        (opf_dir / 'chapter.xhtml').write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml"><body><div>'
            '<p>Start</p><h2>Early scene</h2>'
            f'{paragraphs}'
            '</div></body></html>',
            encoding='utf-8',
        )
        opf_path.write_text(
            '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest>'
            '<item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>'
            '</manifest><spine><itemref idref="chapter"/></spine></package>',
            encoding='utf-8',
        )

        sections_split, split_parts = split_long_sections(
            str(opf_path), word_threshold=50000, byte_threshold=32768, hard_byte_limit=49152,
        )

        self.assertEqual((sections_split, split_parts), (1, 2))
        self.assertIn('<h2>Early scene</h2>', (opf_dir / 'chapter.xhtml').read_text(encoding='utf-8'))

    def test_collapses_kindles_decorative_empty_spine_stub_and_rewrites_ncx(self):
        opf_dir = self.tmpdir / 'OEBPS'
        text_dir = opf_dir / 'text'
        text_dir.mkdir(parents=True)
        opf_path = opf_dir / 'content.opf'
        stub_path = text_dir / 'chapter_split_000.xhtml'
        chapter_path = text_dir / 'chapter_split_001.xhtml'
        stub_path.write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter 1</title></head>'
            '<body id="chapter-1"><div data-AmznRemoved-M8="true"><img src="old.gif"/></div></body></html>',
            encoding='utf-8',
        )
        chapter_path.write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter 1</title></head>'
            '<body id="chapter-1"><h1>Chapter 1</h1><p>Readable chapter text.</p></body></html>',
            encoding='utf-8',
        )
        (opf_dir / 'toc.ncx').write_text(
            '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint>'
            '<content src="text/chapter_split_000.xhtml#chapter-1"/></navPoint></navMap></ncx>',
            encoding='utf-8',
        )
        opf_path.write_text(
            '<package xmlns="http://www.idpf.org/2007/opf" version="2.0"><manifest>'
            '<item id="stub" href="text/chapter_split_000.xhtml" media-type="application/xhtml+xml"/>'
            '<item id="chapter" href="text/chapter_split_001.xhtml" media-type="application/xhtml+xml"/>'
            '</manifest><spine><itemref idref="stub"/><itemref idref="chapter"/></spine></package>',
            encoding='utf-8',
        )

        self.assertEqual(collapse_reader_empty_spine_items(str(opf_path)), 1)
        updated_opf = opf_path.read_text(encoding='utf-8')
        self.assertNotIn('<itemref idref="stub"', updated_opf)
        self.assertIn('<itemref idref="chapter"', updated_opf)
        self.assertIn(
            'text/chapter_split_001.xhtml#chapter-1',
            (opf_dir / 'toc.ncx').read_text(encoding='utf-8'),
        )

    def test_section_split_ignores_processing_instructions_in_location_map(self):
        opf_dir = self.tmpdir / 'OEBPS'
        opf_dir.mkdir()
        opf_path = opf_dir / 'content.opf'
        (opf_dir / 'chapter.xhtml').write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml"><body>'
            f'<p>{"a" * 18000}</p><?custom keep?><p>{"b" * 18000}</p>'
            '</body></html>',
            encoding='utf-8',
        )
        opf_path.write_text(
            '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
            '<manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>'
            '</manifest><spine><itemref idref="chapter"/></spine></package>',
            encoding='utf-8',
        )

        source_spine_map = {}
        sections_split, split_parts = split_long_sections(str(opf_path), source_spine_map=source_spine_map)

        self.assertEqual((sections_split, split_parts), (1, 2))
        self.assertTrue((opf_dir / 'chapter__ci_section_002.xhtml').exists())
        self.assertIn('<?custom keep?>', (opf_dir / 'chapter.xhtml').read_text(encoding='utf-8'))
        self.assertEqual(
            [entry['name'] for entry in source_spine_map['sourceByHref']['chapter.xhtml']['childRanges']],
            ['p'],
        )


class SectionSplitLinkTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='inky_split_links_')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'OEBPS'
        (self.root / 'text').mkdir(parents=True)
        (self.root / 'nav').mkdir()
        self.opf = self.root / 'content.opf'
        self.first = 'chapter #1%.xhtml'
        self.second = 'chapter two.xhtml'
        self._write_chapter(self.first, self.second)
        self._write_chapter(self.second, self.first)
        first_uri = quote(self.first)
        (self.root / 'nav' / 'nav.xhtml').write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml" '
            'xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc">'
            f'<a id="toc" href="../text/{first_uri}?view=notes#note">note</a></nav>'
            '<nav epub:type="page-list">'
            f'<a id="page" href="../text/{first_uri}#note-caf%C3%A9">page</a></nav>'
            f'<a id="named" href="../text/{first_uri}#named-note">named</a>'
            f'<a id="xml" href="../text/{first_uri}#xml-note">XML ID</a>'
            f'<a id="first" href="../text/{first_uri}#ref">first part</a>'
            f'<a id="bare" href="../text/{first_uri}">chapter</a>'
            '</body></html>', encoding='utf-8',
        )
        (self.root / 'nav' / 'toc.ncx').write_text(
            '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint>'
            f'<content src="../text/{first_uri}#note"/>'
            '</navPoint></navMap></ncx>', encoding='utf-8',
        )
        self.opf.write_text(
            '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest>'
            f'<item id="one" href="text/{first_uri}" media-type="application/xhtml+xml"/>'
            f'<item id="two" href="text/{quote(self.second)}" media-type="application/xhtml+xml"/>'
            '<item id="nav" href="nav/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
            '<item id="ncx" href="nav/toc.ncx" media-type="application/x-dtbncx+xml"/>'
            '</manifest><spine><itemref idref="one"/><itemref idref="two"/></spine><guide>'
            f'<reference type="notes" href="text/{first_uri}#note"/>'
            '</guide></package>', encoding='utf-8',
        )

    def _write_chapter(self, name, other):
        (self.root / 'text' / name).write_text(
            '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Fixture</title></head>'
            '<body id="body"><div id="wrapper"><p id="ref">'
            '<a id="forward" href="#note">note</a>'
            f'<a id="cross" href="{quote(other)}#note">other chapter</a>'
            '<a id="external" href="https://example.org/book#note">external</a>'
            '<a id="network" href="//example.org/book#note">network</a>'
            '<a id="email" href="mailto:reader@example.org">email</a>'
            + 'a' * 12000 + '</p><p>' + 'b' * 12000 + '</p><p id="note">'
            '<a id="back" href="#ref">return</a>'
            '<a id="self" href="#note">same note</a>'
            f'<a id="explicit-self" href="{quote(name)}#note">explicit self</a>'
            '<a id="wrapper-link" href="#wrapper">chapter start</a>'
            '<a id="missing" href="#already-missing">missing input target</a>'
            '<span id="note-café"/><a name="named-note"/><span xml:id="xml-note"/>'
            + 'c' * 12000 + '</p></div></body></html>', encoding='utf-8',
        )

    def _part(self, name):
        return Path(name).stem + '__ci_section_002.xhtml'

    def _hrefs(self, path):
        tree = etree.ElementTree(etree.fromstring(path.read_bytes()))
        return {el.get('id'): el.get('href') for el in tree.iter() if el.get('href') is not None}

    def _assert_destination(self, source, href, expected_path, anchor):
        uri = urlsplit(href)
        path = (source.parent / unquote(uri.path)).resolve() if uri.path else source.resolve()
        self.assertEqual(path, expected_path.resolve())
        self.assertEqual(unquote(uri.fragment), anchor)
        tree = etree.ElementTree(etree.fromstring(path.read_bytes()))
        self.assertTrue(any(
            anchor in (el.get('id'), el.get('name'), el.get('{http://www.w3.org/XML/1998/namespace}id'))
            for el in tree.iter()
        ), href)

    def test_preserves_forward_back_self_and_cross_document_links(self):
        self.assertEqual(split_long_sections(str(self.opf)), (2, 4))
        for name, other in ((self.first, self.second), (self.second, self.first)):
            first = self.root / 'text' / name
            later = self.root / 'text' / self._part(name)
            links = self._hrefs(first)
            self._assert_destination(first, links['forward'], later, 'note')
            self._assert_destination(first, links['cross'], self.root / 'text' / self._part(other), 'note')
            links = self._hrefs(later)
            self._assert_destination(later, links['back'], first, 'ref')
            self._assert_destination(later, links['self'], later, 'note')
            self._assert_destination(later, links['explicit-self'], later, 'note')
            self._assert_destination(later, links['wrapper-link'], first, 'wrapper')
            self.assertEqual(links['self'], '#note')
            self.assertEqual(links['missing'], '#already-missing')

    def test_rewrites_encoded_relative_navigation_and_guide_references(self):
        split_long_sections(str(self.opf))
        nav = self.root / 'nav' / 'nav.xhtml'
        links = self._hrefs(nav)
        later = self.root / 'text' / self._part(self.first)
        for link, anchor in [('toc', 'note'), ('page', 'note-café'), ('named', 'named-note'), ('xml', 'xml-note')]:
            self._assert_destination(nav, links[link], later, anchor)
        self.assertIn('?view=notes#note', links['toc'])
        self.assertIn('#note-caf%C3%A9', links['page'])
        self.assertIn('chapter%20%231%25__ci_section_002.xhtml', links['toc'])
        self.assertEqual(links['first'], f'../text/{quote(self.first)}#ref')
        self.assertEqual(links['bare'], f'../text/{quote(self.first)}')
        ncx = self.root / 'nav' / 'toc.ncx'
        src = etree.parse(str(ncx)).xpath('//*[local-name()="content"]')[0].get('src')
        self._assert_destination(ncx, src, later, 'note')
        guide = etree.parse(str(self.opf)).xpath('//*[local-name()="reference"]')[0].get('href')
        self._assert_destination(self.opf, guide, later, 'note')

    def test_preserves_external_links_and_does_not_rewrite_when_unsplit(self):
        before = {p: p.read_bytes() for p in self.root.rglob('*') if p.is_file()}
        self.assertEqual(split_long_sections(str(self.opf), enabled=False), (0, 0))
        self.assertEqual(split_long_sections(str(self.opf), word_threshold=50000, byte_threshold=1000000), (0, 0))
        self.assertEqual(before, {p: p.read_bytes() for p in before})
        split_long_sections(str(self.opf))
        links = self._hrefs(self.root / 'text' / self.first)
        self.assertEqual(links['external'], 'https://example.org/book#note')
        self.assertEqual(links['network'], '//example.org/book#note')
        self.assertEqual(links['email'], 'mailto:reader@example.org')

    def test_empty_ncx_remains_available_for_existing_toc_repair(self):
        ncx = self.root / 'nav' / 'toc.ncx'
        ncx.write_bytes(b'')
        self.assertEqual(split_long_sections(str(self.opf)), (2, 4))
        self.assertEqual(ncx.read_bytes(), b'')
        fixed, _message = fix_toc(str(self.root.parent), str(self.opf))
        self.assertTrue(fixed)
        self.assertEqual(len(etree.parse(str(ncx)).xpath('//*[local-name()="content"]')), 4)


if __name__ == '__main__':
    unittest.main()
