// Adapted from CrossInk bd824ecfe (CrossPoint #4686, More Z. / cailurus).
// Keep the repair conservative: HTML recovery is a fallback, not a sanitizer.

function escapeXml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function decodeChapter(raw: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    const header = new TextDecoder("ascii").decode(raw.subarray(0, 512));
    const match = header.match(/encoding\s*=\s*["']([^"']+)["']/i) || header.match(/charset\s*=\s*["']?([^"'\s;]+)/i);
    try {
      return new TextDecoder(match?.[1] || "windows-1252").decode(raw);
    } catch {
      return new TextDecoder("windows-1252").decode(raw);
    }
  }
}

const HTML_VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr"
]);
const HTML_RAW_TEXT_ELEMENTS = new Set(["style", "xmp", "iframe", "noembed", "noframes"]);
const HTML_RCDATA_ELEMENTS = new Set(["title", "textarea"]);
const HTML_UNSAFE_REPAIR_ELEMENTS = new Set([
  "script",
  "plaintext",
  "frameset",
  "noscript",
  "select",
  "form",
  "template"
]);
const HTML_FOREIGN_INTEGRATION_POINTS = new Set([
  "foreignobject",
  "desc",
  "title",
  "mi",
  "mo",
  "mn",
  "ms",
  "mtext",
  "annotation-xml"
]);
const HTML_STRIPS_FIRST_NEWLINE = new Set(["pre", "listing", "textarea"]);
const XHTML_START_TAG_RE = /<([A-Za-z][A-Za-z0-9:._-]*)(?=[\s/>]|$)/y;
const XHTML_END_TAG_RE = /<\/([A-Za-z][A-Za-z0-9:._-]*)[\t\n\f\r ]*>/y;

/**
 * Prepare XHTML source for HTML5 parsing without silent data loss:
 * - Strip the leading XML declaration before parsing (restored when serializing).
 * - Convert CDATA sections to escaped text (or unwrap safely inside HTML raw-text tags).
 * - Expand XML self-closing non-void elements (<title/> -> <title></title>) so
 *   HTML5 does not ignore the slash and swallow subsequent chapter content.
 * - Decline constructs that can swallow or silently rewrite content in HTML mode,
 *   including scripts, processing instructions, internal DTDs, and unclosed raw text.
 */
function prepareXhtmlForHtmlParser(xhtml: string): string | null {
  const src = xhtml.replace(/^\s*<\?xml\s[\s\S]*?\?>\s*/i, "");
  const out = [];
  let i = 0;
  let foreignDepth = 0;

  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      out.push(src.slice(i));
      break;
    }
    if (lt > i) out.push(src.slice(i, lt));

    if (src.startsWith("<!--", lt)) {
      const close = src.indexOf("-->", lt + 4);
      if (close < 0) return null;
      out.push(src.slice(lt, close + 3));
      i = close + 3;
      continue;
    }

    if (src.startsWith("<![CDATA[", lt)) {
      const close = src.indexOf("]]>", lt + 9);
      if (close < 0) return null;
      out.push(escapeXml(src.slice(lt + 9, close)));
      i = close + 3;
      continue;
    }

    if (src.startsWith("<?", lt)) return null;

    if (src[lt + 1] === "!") {
      if (!/^<!doctype(?=[\s>]|$)/i.test(src.slice(lt, lt + 10))) return null;
      let j = lt + 9;
      let quote = "";
      while (j < src.length) {
        const ch = src[j];
        if (quote) {
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          return null;
        } else if (ch === ">") {
          break;
        }
        j++;
      }
      if (j >= src.length) return null;
      out.push(src.slice(lt, j + 1));
      i = j + 1;
      continue;
    }

    if (src[lt + 1] === "/") {
      XHTML_END_TAG_RE.lastIndex = lt;
      const closeMatch = XHTML_END_TAG_RE.exec(src);
      if (closeMatch) {
        const lowerClose = closeMatch[1].toLowerCase();
        if (foreignDepth > 0 && (lowerClose === "svg" || lowerClose === "math")) {
          foreignDepth--;
        }
        out.push(closeMatch[0]);
        i = lt + closeMatch[0].length;
        continue;
      }
      out.push("<");
      i = lt + 1;
      continue;
    }

    XHTML_START_TAG_RE.lastIndex = lt;
    const nameMatch = XHTML_START_TAG_RE.exec(src);
    if (!nameMatch) {
      out.push("<");
      i = lt + 1;
      continue;
    }

    const tagName = nameMatch[1];
    const lowerName = tagName.toLowerCase();
    if (
      HTML_UNSAFE_REPAIR_ELEMENTS.has(lowerName) ||
      (foreignDepth > 0 && HTML_FOREIGN_INTEGRATION_POINTS.has(lowerName))
    )
      return null;
    let j = lt + 1 + tagName.length;
    let quote = "";
    let afterEq = false;
    let inUnquotedVal = false;
    while (j < src.length) {
      const ch = src[j];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === ">") {
        break;
      } else if (ch === "<") {
        return null;
      } else if (ch === '"' || ch === "'") {
        if (afterEq) {
          quote = ch;
          afterEq = false;
        } else if (!inUnquotedVal) {
          quote = ch;
        }
      } else if (ch === "=") {
        if (!inUnquotedVal) afterEq = true;
      } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
        inUnquotedVal = false;
      } else if (afterEq) {
        afterEq = false;
        inUnquotedVal = true;
      }
      j++;
    }
    if (j >= src.length) return null;

    const isSelfClosing = src[j - 1] === "/" && !inUnquotedVal;
    if (isSelfClosing) {
      if (foreignDepth > 0 || lowerName === "svg" || lowerName === "math" || HTML_VOID_ELEMENTS.has(lowerName)) {
        out.push(src.slice(lt, j + 1));
      } else {
        out.push(src.slice(lt, j - 1).trimEnd() + "></" + tagName + ">");
      }
      i = j + 1;
      continue;
    }

    out.push(src.slice(lt, j + 1));
    i = j + 1;

    if (lowerName === "svg" || lowerName === "math") {
      foreignDepth++;
      continue;
    }
    if (foreignDepth > 0) continue;
    // In HTML mode the parser drops a leading line break in these elements.
    // Add one for the parser to consume, regardless of how the original begins.
    if (HTML_STRIPS_FIRST_NEWLINE.has(lowerName)) out.push("\n");

    const isRawText = HTML_RAW_TEXT_ELEMENTS.has(lowerName);
    const isRcdata = HTML_RCDATA_ELEMENTS.has(lowerName);
    if (isRawText || isRcdata) {
      const closeRe = new RegExp("</" + lowerName + "(?=[\\t\\n\\f\\r />])", "gi");
      let bodyStart = i;
      let closed = false;
      while (bodyStart < src.length) {
        closeRe.lastIndex = bodyStart;
        const closeMatch = closeRe.exec(src);
        const closeAt = closeMatch ? closeMatch.index : -1;
        const cdataOffset = src.slice(bodyStart, closeAt < 0 ? src.length : closeAt).indexOf("<![CDATA[");

        if (cdataOffset >= 0) {
          const cdataAt = bodyStart + cdataOffset;
          const cdataEnd = src.indexOf("]]>", cdataAt + 9);
          if (cdataEnd < 0) return null;
          out.push(src.slice(bodyStart, cdataAt));
          const payload = src.slice(cdataAt + 9, cdataEnd);
          if (isRawText) {
            closeRe.lastIndex = 0;
            if (closeRe.test(payload)) return null;
            out.push(payload);
          } else {
            out.push(escapeXml(payload));
          }
          bodyStart = cdataEnd + 3;
          continue;
        }

        if (closeAt < 0) return null;
        const closeGt = src.indexOf(">", closeAt + 2 + lowerName.length);
        if (closeGt < 0) return null;
        out.push(src.slice(bodyStart, closeGt + 1));
        i = closeGt + 1;
        closed = true;
        break;
      }
      if (!closed) return null;
    }
  }

  return out.join("");
}

/**
 * Repair malformed XHTML (e.g. unclosed tags, bare & or void elements) by
 * reparsing through the browser's HTML5 parser and serializing back to XML.
 * Returns text only if the result passes strict XHTML parsing.
 */
export function repairMalformedXhtml(xhtml: string, parser: DOMParser): string | null {
  const htmlInput = prepareXhtmlForHtmlParser(xhtml);
  if (htmlInput === null) return null;
  const htmlDoc = parser.parseFromString(htmlInput, "text/html");
  const repaired = serializeRepairedXhtml(htmlDoc, xhtml);
  const xmlDoc = parser.parseFromString(repaired, "application/xhtml+xml");
  if (hasXmlParserError(xmlDoc) || xmlDoc.documentElement?.namespaceURI !== "http://www.w3.org/1999/xhtml") {
    return null;
  }
  return repaired;
}

export function hasXmlParserError(doc: Document) {
  // Firefox uses a dedicated namespace; Chromium injects an error block before the XHTML content.
  const root = doc.documentElement;
  return (
    !root ||
    root.localName === "parsererror" ||
    doc.getElementsByTagNameNS("http://www.mozilla.org/newlayout/xml/parsererror.xml", "parsererror").length > 0 ||
    root.firstElementChild?.localName === "parsererror" ||
    (root.firstElementChild?.localName === "body" &&
      root.firstElementChild.firstElementChild?.localName === "parsererror" &&
      root.firstElementChild.firstElementChild.firstElementChild?.localName === "h3")
  );
}

export function serializeRepairedXhtml(doc: Document, originalContent: string) {
  // Keep namespace prefixes intact so the repaired chapter remains valid XML.
  const xmlDeclaration = /^\s*(<\?xml\s[^?]*\?>)\s*/;
  const serialized = new XMLSerializer().serializeToString(doc);
  const declaration = originalContent.match(xmlDeclaration);
  if (!declaration) return serialized;
  // JSZip writes strings as UTF-8, including chapters originally decoded from legacy encodings.
  const utf8Declaration = declaration[1].replace(/(\bencoding\s*=\s*)(["'])[^"']*\2/i, '$1"UTF-8"');
  return utf8Declaration + "\n" + serialized.replace(xmlDeclaration, "");
}
