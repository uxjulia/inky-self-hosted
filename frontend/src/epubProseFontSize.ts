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

function isStandaloneStyledRun(paragraph: Element): boolean {
  const text = paragraph.textContent?.trim();
  if (!text) return false;
  // A publisher often marks an inset message or excerpt with opaque class
  // names. A separately styled run covering the entire paragraph is a clue;
  // an emphasized word or phrase inside prose is not.
  for (let run = paragraph.firstElementChild; run && run.textContent?.trim() === text; run = run.firstElementChild) {
    if (standaloneRunTags.has(run.localName)) return true;
    if (run.localName === "span" && ["class", "id", "style"].some((attr) => run.getAttribute(attr)?.trim()))
      return true;
  }
  return false;
}

export function normalizeProseFontSize(doc: Document) {
  // Learn prose styles before changing any inline declarations. Short dialogue
  // may appear before the first long paragraph in a chapter.
  const prose = new Map<Element, Set<string>>();
  const candidates = new Map<Element, string>();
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
    if (!inBody || isStandaloneStyledRun(paragraph)) continue;
    // Use letters rather than spaces/words so this also works for CJK.
    const text = paragraph.textContent || "";
    let letters = 0;
    for (const _ of text.matchAll(/\p{L}/gu)) {
      if (++letters === 55) break;
    }
    if (!letters) continue;
    const parent = paragraph.parentElement;
    if (!parent) continue;
    const key = JSON.stringify([
      paragraph.getAttribute("class")?.trim() || "",
      paragraph.getAttribute("style")?.trim() || ""
    ]);
    candidates.set(paragraph, key);
    if (letters >= 55 || (letters >= 24 && /[.!?…。！？।]/u.test(text))) {
      const styles = prose.get(parent) ?? new Set<string>();
      styles.add(key);
      prose.set(parent, styles);
    }
  }
  for (const [paragraph, key] of candidates) {
    if (!paragraph.parentElement || !prose.get(paragraph.parentElement)?.has(key)) continue;

    const style = (paragraph.getAttribute("style") || "").trim();
    if (style.replace(/;$/, "").endsWith(override)) continue;
    // Override only the selected element, not its shared CSS rule. CrossInk
    // reads the inline 1em; !important also beats publisher rules in CSS readers.
    paragraph.setAttribute("style", style ? `${style}${style.endsWith(";") ? "" : ";"} ${override};` : `${override};`);
  }
}
