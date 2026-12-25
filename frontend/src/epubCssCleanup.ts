// Conservative, source-preserving CSS pruning. Only prove simple selectors
// dead; do not reinterpret declarations or guess at unfamiliar syntax.
type UsedSelectors = { classes: Set<string>; ids: Set<string>; elements: Set<string> };
type Statement = { start: number; end: number; prelude: string; block: boolean };

function scanStatements(source: string): Statement[] | null {
  const statements: Statement[] = [];
  let i = 0;
  while (i < source.length) {
    if (/\s/.test(source[i])) {
      i++;
      continue;
    }
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 2;
      continue;
    }
    const start = i;
    let opening = -1;
    const stack: string[] = [];
    let complete = false;
    while (i < source.length) {
      const char = source[i];
      if (source.startsWith("/*", i)) {
        const end = source.indexOf("*/", i + 2);
        if (end < 0) return null;
        i = end + 2;
        continue;
      }
      if (char === '"' || char === "'") {
        const quote = char;
        i++;
        while (i < source.length && source[i] !== quote) {
          if (source[i] === "\\") i++;
          i++;
        }
        if (i >= source.length) return null;
      } else if (char === "\\") {
        i++;
        if (i >= source.length) return null;
      } else if (char === "(" || char === "[" || char === "{") {
        if (char === "{" && stack.length === 0) opening = i;
        stack.push(char);
      } else if (char === ")" || char === "]" || char === "}") {
        const expected = char === ")" ? "(" : char === "]" ? "[" : "{";
        if (stack.pop() !== expected) return null;
        if (char === "}" && stack.length === 0) {
          statements.push({ start, end: i + 1, prelude: source.slice(start, opening), block: true });
          i++;
          complete = true;
          break;
        }
      } else if (char === ";" && stack.length === 0) {
        statements.push({ start, end: i + 1, prelude: source.slice(start, i), block: false });
        i++;
        complete = true;
        break;
      }
      i++;
    }
    if (!complete) return null;
  }
  return statements;
}

const compoundPattern = /^(?:[a-zA-Z][a-zA-Z0-9_-]*|\*)?(?:[.#][a-zA-Z_][a-zA-Z0-9_-]*)*$/;
const tokenPattern = /([.#])([a-zA-Z_][a-zA-Z0-9_-]*)/g;

function selectorMatchesUsed(selectorText: string, used: UsedSelectors) {
  for (const part of selectorText.split(",")) {
    const selector = part.trim().replace(/::?first-letter$/i, "");
    const compounds = selector.split(/\s*>\s*|[ \t\r\n\f]+/);
    // Preserve unknown Unicode/escaped names, attributes, pseudo selectors,
    // and any compound beyond the grammar that can safely prove absence.
    if (!selector || compounds.some((compound) => !compound || !compoundPattern.test(compound))) return true;
    let possible = true;
    for (const compound of compounds) {
      const element = compound.split(/[.#]/, 1)[0].toLowerCase();
      if (element && !["*", "html", "body"].includes(element) && !used.elements.has(element)) possible = false;
      for (const match of compound.matchAll(tokenPattern)) {
        if (!(match[1] === "." ? used.classes : used.ids).has(match[2].toLowerCase())) possible = false;
      }
    }
    if (possible) return true;
  }
  return false;
}

export function removeUnusedCssRules(cssText: string, used: UsedSelectors) {
  const statements = scanStatements(cssText);
  if (!statements) return { text: cssText, removedRules: 0 };
  const pieces: string[] = [];
  let cursor = 0;
  let removedRules = 0;
  for (const statement of statements) {
    if (
      statement.block &&
      !statement.prelude.trimStart().startsWith("@") &&
      !selectorMatchesUsed(statement.prelude, used)
    ) {
      pieces.push(cssText.slice(cursor, statement.start));
      cursor = statement.end;
      removedRules++;
    }
  }
  if (!removedRules) return { text: cssText, removedRules };
  pieces.push(cssText.slice(cursor));
  return { text: pieces.join(""), removedRules };
}

// Quoted paths can contain spaces, parentheses, and semicolons. Ambiguous
// imports are not proof of absence; callers leave all CSS untouched.
const importPattern = /^@import\s+(?:"([^"\\]*)"|'([^'\\]*)'|url\(\s*(?:"([^"\\]*)"|'([^'\\]*)'|([^\s"'()\\]+))\s*\))/i;
export function cssImportHrefs(cssText: string): string[] | null {
  const statements = scanStatements(cssText);
  if (!statements) return null;
  const hrefs: string[] = [];
  for (const statement of statements) {
    const prelude = statement.prelude.trimStart();
    if (!/^@import\b/i.test(prelude)) continue;
    const match = importPattern.exec(prelude);
    if (statement.block || !match) return null;
    const href = match.slice(1).find((value) => value !== undefined);
    if (!href) return null;
    hrefs.push(href);
  }
  return hrefs;
}
