"""Conservative, source-preserving CSS pruning for EPUB optimization.

Only prove a simple selector dead from missing document tokens. Never rewrite
declarations or guess about unfamiliar syntax.
"""
import re
from dataclasses import dataclass


@dataclass(frozen=True)
class Statement:
    start: int
    end: int
    prelude: str
    block: bool


def scan_statements(source: str) -> list[Statement] | None:
    """Find top-level statements, preserving original character spans.

    Unbalanced syntax means the whole stylesheet is uncertain. Strings,
    escapes, comments and nested delimiters cannot delimit rules.
    """
    statements = []
    i = 0
    length = len(source)
    while i < length:
        if source[i].isspace() or source[i] == '\ufeff':
            i += 1
            continue
        if source.startswith('/*', i):
            end = source.find('*/', i + 2)
            if end < 0:
                return None
            i = end + 2
            continue
        start = i
        opening = None
        stack = []
        while i < length:
            c = source[i]
            if source.startswith('/*', i):
                end = source.find('*/', i + 2)
                if end < 0:
                    return None
                i = end + 2
                continue
            if c in ('"', "'"):
                quote = c
                i += 1
                while i < length and source[i] != quote:
                    if source[i] == '\\':
                        i += 1
                    i += 1
                if i >= length:
                    return None
            elif c == '\\':
                i += 1
                if i >= length:
                    return None
            elif c in ('(', '[', '{'):
                if c == '{' and not stack:
                    opening = i
                stack.append(c)
            elif c in (')', ']', '}'):
                if not stack or stack.pop() != {')': '(', ']': '[', '}': '{'}[c]:
                    return None
                if c == '}' and not stack:
                    statements.append(Statement(start, i + 1, source[start:opening], True))
                    i += 1
                    break
            elif c == ';' and not stack:
                statements.append(Statement(start, i + 1, source[start:i], False))
                i += 1
                break
            i += 1
        else:
            # A nonempty unfinished statement is not proof of dead CSS.
            return None
    return statements


# Match only the simple compounds and descendant/child syntax that can be
# reasoned about using global class, ID and element sets. Unknown ASCII or
# non-ASCII/escaped identifiers and other pseudo/attribute syntax are kept.
_IDENTIFIER = r'[a-zA-Z_][a-zA-Z0-9_-]*'
_COMPOUND = re.compile(rf'(?:[a-zA-Z][a-zA-Z0-9_-]*|\*)?(?:[.#]{_IDENTIFIER})*\Z')
_TOKEN = re.compile(rf'([.#])({_IDENTIFIER})')


def selector_matches_used(selector_text: str, classes: set, ids: set, elements: set) -> bool:
    folded = tuple({value.lower() for value in values} for values in (classes, ids, elements))
    return _selector_matches_folded(selector_text, *folded)


def _selector_matches_folded(selector_text: str, classes: set, ids: set, elements: set) -> bool:
    for part in selector_text.split(','):
        selector = re.sub(r'::?first-letter\Z', '', part.strip(), flags=re.IGNORECASE)
        # The full selector is uncertain if any compound is not recognized.
        compounds = re.split(r'\s*>\s*|[ \t\r\n\f]+', selector)
        if not selector or any(not compound or not _COMPOUND.fullmatch(compound) for compound in compounds):
            return True
        possible = True
        for compound in compounds:
            element = re.split(r'[.#]', compound, maxsplit=1)[0].lower()
            if element and element not in ('*', 'html', 'body') and element not in elements:
                possible = False
            for kind, name in _TOKEN.findall(compound):
                if name.lower() not in (classes if kind == '.' else ids):
                    possible = False
        if possible:
            return True
    return False


def prune_unused_rules(css_text: str, classes: set, ids: set, elements: set) -> tuple[str, int]:
    statements = scan_statements(css_text)
    if statements is None:
        return css_text, 0
    folded = tuple({value.lower() for value in values} for values in (classes, ids, elements))
    pieces = []
    cursor = 0
    removed = 0
    for statement in statements:
        if (statement.block and not statement.prelude.lstrip().startswith('@')
                and not _selector_matches_folded(statement.prelude, *folded)):
            pieces.append(css_text[cursor:statement.start])
            cursor = statement.end
            removed += 1
    if not removed:
        return css_text, 0
    pieces.append(css_text[cursor:])
    return ''.join(pieces), removed


# Quoted URLs may include spaces, parentheses, or semicolons. Escaped or
# otherwise ambiguous imports are left untouched and disable file pruning.
_IMPORT = re.compile(
    r"""^@import\s+(?:"([^"\\]*)"|'([^'\\]*)'|url\(\s*(?:"([^"\\]*)"|'([^'\\]*)'|([^\s"'()\\]+))\s*\))""",
    re.IGNORECASE,
)


def import_hrefs(css_text: str) -> list[str] | None:
    statements = scan_statements(css_text)
    if statements is None:
        return None
    hrefs = []
    for statement in statements:
        prelude = statement.prelude.lstrip()
        if re.match(r'@import\b', prelude, re.IGNORECASE):
            match = _IMPORT.match(prelude)
            if statement.block or match is None:
                return None
            href = next((value for value in match.groups() if value is not None), '')
            if not href:
                return None
            hrefs.append(href)
    return hrefs


def remove_font_faces(css_text: str) -> tuple[str, int]:
    """Honor opt-in font removal without reparsing unrelated declarations."""
    statements = scan_statements(css_text)
    if statements is None:
        return css_text, 0
    cursor = 0
    pieces = []
    removed = 0
    for statement in statements:
        if statement.block and re.fullmatch(r'@font-face(?:\s|/\*.*?\*/)*', statement.prelude, re.IGNORECASE | re.DOTALL):
            pieces.append(css_text[cursor:statement.start])
            cursor = statement.end
            removed += 1
    pieces.append(css_text[cursor:])
    return ''.join(pieces), removed
