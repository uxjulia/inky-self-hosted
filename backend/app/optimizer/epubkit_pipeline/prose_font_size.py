"""Opt-in paragraph sizing for reflowable EPUB spine content."""

import re
from collections import Counter
from pathlib import Path
from urllib.parse import unquote

from lxml import etree

# Keep these conservative prose cues in sync with frontend's epubProseFontSize.ts.
EPUB_NS = "http://www.idpf.org/2007/ops"
XHTML_NS = "http://www.w3.org/1999/xhtml"
CONTAINERS = {"body", "div", "section", "article", "main"}
SPECIAL = re.compile(
    r"(?:^|[^a-z])(?:caption|figcaption|heading|head[1-6]?|title|subtitle|byline|author|credit|attribution|"
    r"dedication|epigraph|verse|poem|poetry|stanza|lyrics|blockquote|quote|footnote|endnote|rearnote|note|"
    r"aside|sidebar|callout|pullquote|dropcap|initial|ornament|toc|navigation|copyright|colophon|frontmatter|"
    r"backmatter|cover|legal|bibliography|glossary|index|table|list)(?:[^a-z]|$)", re.I | re.ASCII
)
SPECIAL_STYLE = re.compile(
    r"(?:^|;)\s*(?:white-space\s*:\s*(?:pre\b|pre-wrap\b|pre-line\b|break-spaces\b)|"
    r"position\s*:\s*(?:absolute|fixed)\b)", re.I
)
EXCLUDED_CHILDREN = {"br", "img", "svg", "math", "audio", "video", "object", "pre", "code"}
OVERRIDE = "font-size: 1em !important"


def _name(element):
    return etree.QName(element).localname if isinstance(element.tag, str) else ""


def _special_context(element):
    labels = [element.get(attr, "") for attr in ("class", "id", "role", "aria-label", f"{{{EPUB_NS}}}type")]
    return (
        "hidden" in element.attrib
        or element.get("aria-hidden") == "true"
        or any(SPECIAL.search(re.sub(r"([a-z])([A-Z])", r"\1 \2", label)) for label in labels)
        or SPECIAL_STYLE.search(element.get("style", ""))
    )


def prose_spine_paths(opf_path: str) -> set[Path]:
    try:
        root = etree.parse(opf_path, etree.XMLParser(resolve_entities=False, no_network=True)).getroot()
    except (OSError, etree.XMLSyntaxError):
        return set()
    if any(
        _name(meta) == "meta" and meta.get("property") == "rendition:layout"
        and "".join(meta.itertext()).strip() == "pre-paginated"
        for meta in root.iter()
    ):
        return set()
    manifest = {item.get("id"): item for item in root.iter() if _name(item) == "item" and item.get("id")}
    paths = set()
    for ref in root.iter():
        if _name(ref) != "itemref" or ref.get("linear", "").lower() == "no":
            continue
        if "rendition:layout-pre-paginated" in ref.get("properties", "").split():
            continue
        item = manifest.get(ref.get("idref"))
        if item is None or "nav" in item.get("properties", "").split():
            continue
        href = unquote(item.get("href", "").split("#", 1)[0])
        if href:
            paths.add((Path(opf_path).parent / href).resolve())
    return paths


STANDALONE_RUN_TAGS = {"b", "strong", "em", "i", "small", "samp", "q"}


def _prose_elements(paragraph):
    text = "".join(paragraph.itertext()).strip()
    elements = [paragraph]
    run = next((child for child in paragraph if isinstance(child.tag, str)), None)
    while run is not None and "".join(run.itertext()).strip() == text:
        tag = _name(run)
        if tag in STANDALONE_RUN_TAGS or _special_context(run):
            return []
        if tag == "span":
            if run.get("class", "").strip() or run.get("style", "").strip():
                elements.append(run)
            elif "id" in run.attrib:
                return []
        run = next((child for child in run if isinstance(child.tag, str)), None)
    return elements


def normalize_prose_font_size(source: bytes) -> bytes:
    try:
        root = etree.fromstring(source, etree.XMLParser(resolve_entities=False, no_network=True))
    except etree.XMLSyntaxError:
        return source
    totals = Counter()
    prose = Counter()
    candidates = []
    for paragraph in root.iter("p", f"{{{XHTML_NS}}}p"):
        if _special_context(paragraph) or any(_name(child) in EXCLUDED_CHILDREN for child in paragraph.iterdescendants()):
            continue
        for parent in paragraph.iterancestors():
            if _name(parent) not in CONTAINERS or _special_context(parent):
                break
            if _name(parent) == "body":
                elements = _prose_elements(paragraph)
                if not elements:
                    break
                text = "".join(paragraph.itertext())
                letters = sum(char.isalpha() for char in text)
                if letters:
                    styles = tuple((el.get("class", "").strip(), el.get("style", "").strip()) for el in elements)
                    key = (paragraph.getparent(), styles)
                    candidates.append((elements, key))
                    if letters >= 55 or (letters >= 24 and re.search(r"[.!?…。！？।]", text)):
                        prose[key] += 1
                        totals[key[0]] += 1
                break
    # A styled span must wrap a majority of long prose siblings, never just one inset.
    changed = False
    for elements, key in candidates:
        count = prose[key]
        if not count or (len(elements) > 1 and (count < 2 or count * 2 <= totals[key[0]])):
            continue
        for element in elements:
            style = element.get("style", "").strip()
            if not style.removesuffix(";").endswith(OVERRIDE):
                prefix = (style if style.endswith(";") else style + ";") + " " if style else ""
                element.set("style", prefix + OVERRIDE + ";")
                changed = True
    if not changed:
        return source
    return etree.tostring(root.getroottree(), encoding="utf-8", xml_declaration=True)
