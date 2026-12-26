// Keep these conservative prose cues in sync with backend's prose_font_size.py.
const epubNamespace = "http://www.idpf.org/2007/ops";
const xhtmlNamespace = "http://www.w3.org/1999/xhtml";
const proseContainers = new Set(["body", "div", "section", "article", "main"]);
const special =
  /(?:^|[^a-z])(?:caption|figcaption|heading|head[1-6]?|title|subtitle|byline|author|credit|attribution|dedication|epigraph|verse|poem|poetry|stanza|lyrics|blockquote|quote|footnote|endnote|rearnote|note|aside|sidebar|callout|pullquote|dropcap|initial|ornament|toc|navigation|copyright|colophon|frontmatter|backmatter|cover|legal|bibliography|glossary|index|table|list)(?:[^a-z]|$)/i;
const specialStyle =
  /(?:^|;)\s*(?:white-space\s*:\s*(?:pre\b|pre-wrap\b|pre-line\b|break-spaces\b)|position\s*:\s*(?:absolute|fixed)\b)/i;
const override = "font-size: 1em !important";

function hasSpecialContext(element: Element) {
  const labels = ["class", "id", "role", "aria-label", "epub:type"].map((attr) => element.getAttribute(attr) || "");
  labels.push(element.getAttributeNS(epubNamespace, "type") || "");
  return (
    element.hasAttribute("hidden") ||
    element.getAttribute("aria-hidden") === "true" ||
    labels.some((label) => special.test(label.replace(/([a-z])([A-Z])/g, "$1 $2"))) ||
    specialStyle.test(element.getAttribute("style") || "")
  );
}

const standaloneRunTags = new Set(["b", "strong", "em", "i", "small", "samp", "q"]);

// An isolated styled run is often an inset. A repeated span wrapping most of
// the prose can instead carry the publisher's body size.
function proseElements(paragraph: Element): Element[] {
  const text = paragraph.textContent?.trim();
  const elements = [paragraph];
  for (let run = paragraph.firstElementChild; run && run.textContent?.trim() === text; run = run.firstElementChild) {
    if (standaloneRunTags.has(run.localName) || hasSpecialContext(run)) return [];
    if (run.localName !== "span") continue;
    if (run.getAttribute("class")?.trim() || run.getAttribute("style")?.trim()) elements.push(run);
    else if (run.hasAttribute("id")) return [];
  }
  return elements;
}

function normalizeElement(element: Element) {
  const style = (element.getAttribute("style") || "").trim();
  if (style.replace(/;$/, "").endsWith(override)) return;
  element.setAttribute("style", style ? `${style}${style.endsWith(";") ? "" : ";"} ${override};` : `${override};`);
}

export function normalizeProseFontSize(doc: Document) {
  // Learn prose styles before changing any inline declarations. Short dialogue
  // may appear before the first long paragraph in a chapter.
  const totals = new Map<Element, number>();
  const prose = new Map<Element, Map<string, number>>();
  const candidates: { parent: Element; elements: Element[]; key: string }[] = [];
  for (const paragraph of doc.querySelectorAll("p")) {
    if (paragraph.namespaceURI !== xhtmlNamespace && paragraph.namespaceURI !== null) continue;
    if (
      hasSpecialContext(paragraph) ||
      paragraph.querySelector("br, img, svg, math, audio, video, object, pre, code")
    ) {
      continue;
    }
    let inBody = false;
    for (let parent = paragraph.parentElement; parent; parent = parent.parentElement) {
      if (!proseContainers.has(parent.localName) || hasSpecialContext(parent)) break;
      if (parent.localName === "body") {
        inBody = true;
        break;
      }
    }
    if (!inBody) continue;
    const elements = proseElements(paragraph);
    if (!elements.length) continue;
    // Use letters rather than spaces/words so this also works for CJK.
    const text = paragraph.textContent || "";
    let letters = 0;
    for (const _ of text.matchAll(/\p{L}/gu)) {
      if (++letters === 55) break;
    }
    if (!letters) continue;
    const parent = paragraph.parentElement;
    if (!parent) continue;
    const key = JSON.stringify(elements.map((el) => [
      el.getAttribute("class")?.trim() || "",
      el.getAttribute("style")?.trim() || ""
    ]));
    candidates.push({ parent, elements, key });
    if (letters >= 55 || (letters >= 24 && /[.!?…。！？।]/u.test(text))) {
      const styles = prose.get(parent) ?? new Map<string, number>();
      styles.set(key, (styles.get(key) ?? 0) + 1);
      prose.set(parent, styles);
      totals.set(parent, (totals.get(parent) ?? 0) + 1);
    }
  }
  for (const { parent, elements, key } of candidates) {
    const count = prose.get(parent)?.get(key) ?? 0;
    if (!count || (elements.length > 1 && (count < 2 || count * 2 <= (totals.get(parent) ?? 0)))) continue;
    elements.forEach(normalizeElement);
  }
}
