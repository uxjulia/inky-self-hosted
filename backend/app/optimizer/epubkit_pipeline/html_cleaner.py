"""
HTML cleaner for Xteink X4 EPUB Optimizer.
Handles: HTML repair, unused CSS removal, embedded font removal, whitespace/page-break normalization.
"""

import re
from pathlib import Path
from typing import Optional

from lxml import etree
import cssutils
import logging
from xml.sax.saxutils import escape

# Suppress cssutils noisy logging
cssutils.log.setLevel(logging.CRITICAL)

XHTML_NS = 'http://www.w3.org/1999/xhtml'
FONT_EXTENSIONS = {'.ttf', '.otf', '.woff', '.woff2', '.eot'}
FONT_MEDIA_TYPES = {
    'application/font-woff', 'application/font-woff2',
    'font/woff', 'font/woff2', 'font/ttf', 'font/otf',
    'application/vnd.ms-opentype', 'application/x-font-ttf',
    'application/x-font-otf', 'application/font-sfnt',
}
HORIZONTAL_WHITESPACE = frozenset({' ', '\t', '\u00a0'})
OCEAN_OF_PDF_URL_RE = re.compile(
    r'(?:^|[/:.@])(?:www\.)?oceanofpdf(?:\.com)?(?:[/:?#]|$)', re.IGNORECASE
)
OCEAN_OF_PDF_TEXT_RE = re.compile(r'^oceanofpdf(?:com)?$', re.IGNORECASE)


# Like CrossInk's browser repair, do not attempt HTML recovery on markup
# whose meaning depends on XML-only or special HTML parsing rules.
_UNSAFE_HTML_RECOVERY = re.compile(
    rb'<\?(?!xml\s)|<!doctype[^>]*\[|</?(?:script|plaintext|frameset|noscript|select|form|template|svg|math)\b',
    re.IGNORECASE,
)
_UNCLOSED_COMMENT_OR_CDATA = re.compile(rb'<!--(?:(?!\-\->)[\s\S])*\Z|<!\[CDATA\[(?:(?!\]\]>)[\s\S])*\Z')
_RAW_HTML = re.compile(rb'<(title|textarea|style|xmp|iframe|noembed|noframes)\b[^>]*>', re.IGNORECASE)
_CDATA = re.compile(r'<!\[CDATA\[(.*?)\]\]>', re.DOTALL)
_XML_SELF_CLOSING_RAW = re.compile(
    rb'<(title|textarea|style|xmp|iframe|noembed|noframes)(\s+(?:"[^"]*"|\'[^\']*\'|[^>"\'])*?)?\s*/>',
    re.IGNORECASE,
)


def repair_html(html_bytes: bytes) -> bytes:
    """Recover common malformed chapter markup only if it yields strict XHTML."""
    try:
        etree.fromstring(html_bytes, etree.XMLParser(resolve_entities=False, no_network=True))
        return html_bytes
    except etree.XMLSyntaxError:
        pass

    if _UNSAFE_HTML_RECOVERY.search(html_bytes) or _UNCLOSED_COMMENT_OR_CDATA.search(html_bytes):
        return html_bytes

    source = _XML_SELF_CLOSING_RAW.sub(lambda m: b'<%s%s></%s>' % (m[1], m[2] or b'', m[1]), html_bytes)
    for opening in _RAW_HTML.finditer(source):
        if not re.search(rb'</' + opening[1] + rb'\s*>', source[opening.end():], re.IGNORECASE):
            return html_bytes

    # lxml's HTML serializer emits bare void elements. Serialize the recovered
    # DOM in XML mode and keep declared prefixes (e.g. epub:type) intact.
    declared = re.match(rb'\s*<\?xml\s[^?]*?encoding\s*=\s*(["\'])([^"\']+)\1', source, re.IGNORECASE)
    encoding = declared[2].decode('ascii', 'ignore') if declared else 'utf-8'
    try:
        # Decode before recovery so an unknown or lossy legacy encoding cannot
        # silently replace original chapter text.
        decoded = source.decode(encoding)
        decoded = re.sub(r'^\ufeff?\s*<\?xml\s[^?]*\?>', '', decoded, count=1)
        # HTML recovery does not understand XML CDATA. Shield its literal
        # text until after parsing, including payloads inside stylesheet tags.
        marker = 'INKY_CDATA_'
        while marker in decoded:
            marker += '_'
        payloads = []

        def protect_cdata(match):
            token = f'{marker}{len(payloads)}_END'
            payloads.append((token, match[1]))
            return token

        protected = _CDATA.sub(protect_cdata, decoded)
        parser = etree.HTMLParser(recover=True, encoding='utf-8', no_network=True)
        tree = etree.fromstring(protected.encode('utf-8'), parser)
        if tree is None or tree.tag != 'html':
            return html_bytes
        if 'xmlns' not in tree.attrib:
            tree.set('xmlns', XHTML_NS)
        result = etree.tostring(tree, encoding='utf-8', method='xml', xml_declaration=bool(declared))
        if payloads:
            replacements = {token.encode(): escape(payload).encode('utf-8') for token, payload in payloads}
            occurrences = []
            def restore_cdata(match):
                occurrences.append(match[0])
                return replacements.get(match[0], match[0])
            result = re.sub(marker.encode() + rb'\d+_END', restore_cdata, result)
            if len(occurrences) != len(replacements) or set(occurrences) != set(replacements):
                return html_bytes
        checked = etree.fromstring(result, etree.XMLParser(resolve_entities=False, no_network=True))
        if checked.tag != f'{{{XHTML_NS}}}html':
            return html_bytes
        return result
    except (UnicodeError, LookupError, ValueError, etree.LxmlError):
        return html_bytes


def remove_oceanofpdf_containers(xhtml_bytes: bytes) -> tuple[bytes, int]:
    """Remove standalone Ocean of PDF link/text containers from XHTML."""
    try:
        tree = etree.fromstring(xhtml_bytes)
    except etree.XMLSyntaxError:
        parser = etree.HTMLParser(recover=True)
        tree = etree.fromstring(xhtml_bytes, parser)
        if tree is None:
            return xhtml_bytes, 0

    def local_name(element) -> str:
        return element.tag.split('}')[-1] if isinstance(element.tag, str) else ''

    def is_marker_text(element) -> bool:
        # A cover page can contain an image plus an OceanofPDF footer.  Image
        # alt text is not part of itertext(), so without this guard its body
        # looks like it contains only the footer and gets removed wholesale.
        if any(
            local_name(child) in {'img', 'image', 'svg', 'video', 'audio'}
            for child in element.iter()
        ):
            return False
        text = ''.join(element.itertext())
        normalized = re.sub(r'[^a-z0-9]+', '', text.casefold())
        return bool(OCEAN_OF_PDF_TEXT_RE.fullmatch(normalized))

    def contains_media(element) -> bool:
        return any(
            local_name(child) in {'img', 'image', 'svg', 'video', 'audio'}
            for child in element.iter()
        )

    def removable_container(element):
        closest_block = None
        outermost_marker_container = element if is_marker_text(element) else None
        parent = element.getparent()
        while parent is not None and local_name(parent) not in ('body', 'html'):
            if closest_block is None and local_name(parent) in {
                'p', 'div', 'section', 'aside', 'li', 'blockquote', 'figure'
            }:
                closest_block = parent
            if is_marker_text(parent):
                outermost_marker_container = parent
            parent = parent.getparent()
        if outermost_marker_container is not None:
            return outermost_marker_container
        return closest_block if closest_block is not None else element

    candidates = set()
    for element in tree.iter():
        if not isinstance(element.tag, str):
            continue
        href = element.get('href') or ''
        if OCEAN_OF_PDF_URL_RE.search(href) or is_marker_text(element):
            candidate = removable_container(element)
            if not contains_media(candidate):
                candidates.add(candidate)

    removable = [
        candidate for candidate in candidates
        if not any(
            other is not candidate and candidate in other.iterdescendants()
            for other in candidates
        )
    ]
    removed = 0
    for candidate in removable:
        parent = candidate.getparent()
        if parent is not None:
            parent.remove(candidate)
            removed += 1

    if removed == 0:
        return xhtml_bytes, 0
    return etree.tostring(tree, encoding='utf-8', pretty_print=True), removed


def remove_unused_css(css_text: str, used_classes: set, used_ids: set, used_elements: set) -> tuple[str, int]:
    """
    Remove CSS rules that don't match any elements in the EPUB content.
    Returns (cleaned CSS text, count of removed rules).
    """
    try:
        sheet = cssutils.parseString(css_text)
    except Exception:
        return css_text, 0

    removed = 0
    rules_to_remove = []

    for rule in sheet:
        if rule.type != rule.STYLE_RULE:
            continue

        # Check if any selector in this rule matches used elements
        selector_text = rule.selectorText
        if not _selector_matches_used(selector_text, used_classes, used_ids, used_elements):
            rules_to_remove.append(rule)
            removed += 1

    for rule in rules_to_remove:
        sheet.deleteRule(rule)

    return sheet.cssText.decode('utf-8') if isinstance(sheet.cssText, bytes) else sheet.cssText, removed


def _selector_matches_used(selector_text: str, used_classes: set, used_ids: set, used_elements: set) -> bool:
    """Check if a CSS selector potentially matches any used classes, IDs, or elements."""
    # Always keep broad document selectors.
    if selector_text.strip() in ('*', 'html', 'body'):
        return True

    selectors = re.split(r'\s*,\s*', selector_text)

    for sel in selectors:
        classes = re.findall(r'\.([a-zA-Z_][\w-]*)', sel)
        ids = re.findall(r'#([a-zA-Z_][\w-]*)', sel)

        if classes or ids:
            classes_match = all(c in used_classes for c in classes)
            ids_match = all(i in used_ids for i in ids)
            if classes_match and ids_match:
                return True
            continue

        # Keep pseudo-class/element rules and attribute selectors when there is
        # no class/id anchor to prove them dead.
        if '::' in sel or ':' in sel or '[' in sel:
            return True

        elements = re.findall(r'(?:^|[\s>+~])([a-zA-Z][\w-]*)', sel.strip())
        if elements and any(e.lower() in used_elements for e in elements):
            return True

    return False


def collect_stylesheet_links(xhtml_bytes: bytes) -> list[str]:
    """Return stylesheet hrefs referenced by XHTML <link> elements."""
    try:
        parser = etree.HTMLParser(recover=True)
        tree = etree.fromstring(xhtml_bytes, parser)
    except Exception:
        return []

    links = []
    for el in tree.iter():
        tag = el.tag
        if not isinstance(tag, str):
            continue
        tag = tag.split('}')[-1] if '}' in tag else tag
        if tag.lower() != 'link':
            continue

        href = el.get('href', '')
        rel = el.get('rel', '').lower().split()
        link_type = el.get('type', '').lower()
        if href and ('stylesheet' in rel or link_type == 'text/css'):
            links.append(href)

    return links


def remove_stylesheet_links(xhtml_bytes: bytes, hrefs_to_remove: set[str]) -> tuple[bytes, int]:
    """Remove XHTML stylesheet links whose raw href is in hrefs_to_remove."""
    if not hrefs_to_remove:
        return xhtml_bytes, 0

    try:
        parser = etree.HTMLParser(recover=True)
        tree = etree.fromstring(xhtml_bytes, parser)
    except Exception:
        return xhtml_bytes, 0

    removed = 0
    for el in list(tree.iter()):
        tag = el.tag
        if not isinstance(tag, str):
            continue
        tag = tag.split('}')[-1] if '}' in tag else tag
        if tag.lower() != 'link':
            continue

        href = el.get('href', '')
        rel = el.get('rel', '').lower().split()
        link_type = el.get('type', '').lower()
        if href in hrefs_to_remove and ('stylesheet' in rel or link_type == 'text/css'):
            parent = el.getparent()
            if parent is not None:
                parent.remove(el)
                removed += 1

    if removed == 0:
        return xhtml_bytes, 0

    result = etree.tostring(tree, encoding='unicode', pretty_print=True, method='html')
    return result.encode('utf-8'), removed


def collect_used_selectors(xhtml_bytes: bytes) -> tuple[set, set, set]:
    """
    Parse XHTML and collect all used CSS classes, IDs, and element names.
    Returns (classes, ids, elements).
    """
    classes = set()
    ids = set()
    elements = set()

    try:
        parser = etree.HTMLParser(recover=True)
        tree = etree.fromstring(xhtml_bytes, parser)
    except Exception:
        return classes, ids, elements

    for el in tree.iter():
        # Element name (strip namespace)
        tag = el.tag
        if isinstance(tag, str):
            tag = tag.split('}')[-1] if '}' in tag else tag
            elements.add(tag.lower())

        # Classes
        class_attr = el.get('class', '')
        if class_attr:
            for cls in class_attr.split():
                classes.add(cls)

        # IDs
        id_attr = el.get('id', '')
        if id_attr:
            ids.add(id_attr)

    return classes, ids, elements


def remove_embedded_fonts_from_css(css_text: str) -> tuple[str, int]:
    """
    Remove @font-face rules from CSS.
    Returns (cleaned CSS, count of removed @font-face rules).
    """
    try:
        sheet = cssutils.parseString(css_text)
    except Exception:
        return css_text, 0

    removed = 0
    rules_to_remove = []

    for rule in sheet:
        if rule.type == rule.FONT_FACE_RULE:
            rules_to_remove.append(rule)
            removed += 1

    for rule in rules_to_remove:
        sheet.deleteRule(rule)

    # Also remove font-family declarations that reference custom fonts
    result = sheet.cssText.decode('utf-8') if isinstance(sheet.cssText, bytes) else sheet.cssText
    return result, removed


def find_font_files(file_list: list[str]) -> list[str]:
    """Find all font files in the EPUB by extension and media type."""
    fonts = []
    for filepath in file_list:
        ext = Path(filepath).suffix.lower()
        if ext in FONT_EXTENSIONS:
            fonts.append(filepath)
    return fonts


def is_font_media_type(media_type: str) -> bool:
    """Check if a media type string indicates a font file."""
    return media_type.lower() in FONT_MEDIA_TYPES


def _has_text_content(text: Optional[str]) -> bool:
    """
    Treat visible text as content, and also preserve pure horizontal whitespace.

    This keeps markup like <span>          </span> intact while still allowing
    newline-only formatting whitespace to count as empty.
    """
    if not text:
        return False

    if text.strip():
        return True

    return all(ch in HORIZONTAL_WHITESPACE for ch in text)


def normalize_whitespace(xhtml_bytes: bytes) -> tuple[bytes, int]:
    """
    Strip excessive blank paragraphs and empty divs from XHTML content.
    Returns (cleaned bytes, count of removed elements).
    """
    try:
        tree = etree.fromstring(xhtml_bytes)
    except etree.XMLSyntaxError:
        parser = etree.HTMLParser(recover=True)
        tree = etree.fromstring(xhtml_bytes, parser)
        if tree is None:
            return xhtml_bytes, 0

    removed = 0
    ns = XHTML_NS

    # Find consecutive empty paragraphs (more than 2 in a row)
    empty_streak = []
    for el in tree.iter():
        tag = el.tag.split('}')[-1] if '}' in str(el.tag) else str(el.tag)

        if tag in ('p', 'div'):
            has_text_content = _has_text_content(el.text)
            has_children = len(el) > 0

            # Check if truly empty (no direct text, no child elements)
            if not has_text_content and not has_children:
                empty_streak.append(el)
            else:
                # Reset streak, remove excess empties (keep max 1)
                if len(empty_streak) > 1:
                    for empty_el in empty_streak[1:]:
                        parent = empty_el.getparent()
                        if parent is not None:
                            # Preserve tail text
                            if empty_el.tail:
                                prev = empty_el.getprevious()
                                if prev is not None:
                                    prev.tail = (prev.tail or '') + empty_el.tail
                                else:
                                    parent.text = (parent.text or '') + empty_el.tail
                            parent.remove(empty_el)
                            removed += 1
                empty_streak = []

    # Handle remaining streak
    if len(empty_streak) > 1:
        for empty_el in empty_streak[1:]:
            parent = empty_el.getparent()
            if parent is not None:
                if empty_el.tail:
                    prev = empty_el.getprevious()
                    if prev is not None:
                        prev.tail = (prev.tail or '') + empty_el.tail
                    else:
                        parent.text = (parent.text or '') + empty_el.tail
                parent.remove(empty_el)
                removed += 1

    result = etree.tostring(tree, encoding='unicode', pretty_print=True)
    return result.encode('utf-8'), removed


# Attributes to keep during stripping (essential for EPUB rendering)
KEEP_ATTRS = frozenset({
    'class', 'id', 'href', 'src', 'style', 'alt', 'title',
    'type', 'name', 'content', 'charset', 'http-equiv',
    'xmlns', 'version', 'media-type', 'properties',
    'rel', 'media', 'width', 'height', 'colspan', 'rowspan',
    'scope', 'headers', 'border', 'cellpadding', 'cellspacing',
})

# Attribute prefixes to always strip
STRIP_ATTR_PREFIXES = ('data-', 'aria-', 'epub:')


def strip_unnecessary_attributes(xhtml_bytes: bytes) -> tuple[bytes, int]:
    """
    Strip decorative/accessibility attributes that e-ink readers ignore.
    Reduces file size and parsing overhead for the 380KB-RAM ESP32-C3.

    Keeps: class, id, href, src, style, alt, title, xmlns, and other
    essential XHTML/EPUB attributes.

    Returns (cleaned bytes, count of removed attributes).
    """
    try:
        tree = etree.fromstring(xhtml_bytes)
    except etree.XMLSyntaxError:
        parser = etree.HTMLParser(recover=True)
        tree = etree.fromstring(xhtml_bytes, parser)
        if tree is None:
            return xhtml_bytes, 0

    removed = 0

    for el in tree.iter():
        if not isinstance(el.tag, str):
            continue

        is_pagebreak_marker = _is_pagebreak_marker(el)
        attrs_to_remove = []
        for attr in el.attrib:
            # Get local attribute name (strip namespace)
            attr_local = attr.split('}')[-1] if '}' in attr else attr
            attr_name = attr_local.lower()

            # Skip namespace declarations
            if attr.startswith('{') and attr_local in ('xmlns',):
                continue

            if is_pagebreak_marker and attr_name in ('aria-label', 'role', 'epub:type'):
                continue

            # Check if it's a kept attribute
            if attr_name in KEEP_ATTRS:
                continue

            # Check for namespace-prefixed essential attrs (xlink:href etc)
            if attr_local in ('href', 'src', 'type', 'lang'):
                continue

            # Strip known-useless prefixes
            if any(attr_name.startswith(p) for p in STRIP_ATTR_PREFIXES):
                attrs_to_remove.append(attr)
                continue

            # Strip other non-essential attributes
            if attr_name in ('role', 'tabindex', 'accesskey', 'draggable',
                             'contenteditable', 'spellcheck', 'autocorrect',
                             'autocapitalize', 'autofocus', 'dir',
                             'translate', 'inputmode', 'enterkeyhint',
                             'hidden', 'inert', 'popover'):
                attrs_to_remove.append(attr)

        for attr in attrs_to_remove:
            del el.attrib[attr]
            removed += 1

    if removed > 0:
        result = etree.tostring(tree, encoding='unicode', pretty_print=True)
        return result.encode('utf-8'), removed

    return xhtml_bytes, removed


def _is_pagebreak_marker(el) -> bool:
    role = el.get('role') or ''
    if _contains_token(role, 'doc-pagebreak'):
        return True

    for attr, value in el.attrib.items():
        attr_local = attr.split('}')[-1] if '}' in attr else attr
        if attr_local.lower() in ('type', 'epub:type') and _contains_token(value, 'pagebreak'):
            return True

    return False


def _contains_token(value: str, token: str) -> bool:
    return token in value.split()


def add_chapter_page_breaks(xhtml_bytes: bytes) -> bytes:
    """
    Add CSS page-break-before to chapter headings (h1, h2) if not already present.
    This ensures proper chapter separation on e-readers.
    """
    try:
        tree = etree.fromstring(xhtml_bytes)
    except etree.XMLSyntaxError:
        return xhtml_bytes

    # Find <head> to inject CSS if needed
    head = tree.find('.//{http://www.w3.org/1999/xhtml}head')
    if head is None:
        head = tree.find('.//head')
    if head is None:
        return xhtml_bytes

    # Check if page-break CSS already exists
    existing_styles = head.findall('.//{http://www.w3.org/1999/xhtml}style')
    if not existing_styles:
        existing_styles = head.findall('.//style')

    has_page_break = False
    for style in existing_styles:
        if style.text and 'page-break-before' in style.text:
            has_page_break = True
            break

    if not has_page_break:
        # Add page-break style
        ns = tree.tag.split('}')[0] + '}' if '}' in tree.tag else ''
        style_el = etree.SubElement(head, f'{ns}style', type='text/css')
        style_el.text = '\nh1, h2 { page-break-before: always; }\n'

    return etree.tostring(tree, encoding='unicode', pretty_print=True).encode('utf-8')
