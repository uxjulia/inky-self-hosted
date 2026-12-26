// Run with Playwright installed: node --test scripts/test-epub-repair-ui.cjs
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { chromium } = require(process.env.INKY_PLAYWRIGHT_MODULE || "playwright");

test("browser optimizer writes strict XHTML and preserves the reader content", { timeout: 30000 }, async () => {
  const root = path.resolve(__dirname, "../frontend");
  const localRequire = createRequire(path.join(root, "package.json"));
  const vite = await import(
    pathToFileURL(path.join(path.dirname(localRequire.resolve("vite/package.json")), "dist/node/index.js")).href
  );
  const server = await vite.createServer({ root, server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  try {
    const browser = await chromium.launch({ headless: true, executablePath: process.env.INKY_BROWSER_EXECUTABLE });
    try {
      const page = await browser.newPage();
      const base = server.resolvedUrls.local[0];
      await page.route(new URL("/repair-test", base).href, (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Inky repair test</title>" })
      );
      await page.goto(new URL("/repair-test", base).href);
      const actual = await page.evaluate(async () => {
        const { optimizeEpubInBrowser } = await import("/src/browserEpubOptimizer.ts");
        const { defaultOptimizerSettings } = await import("/src/appConstants.ts");
        const { default: JSZip } = await import("/node_modules/jszip/dist/jszip.min.js").then(() => ({
          default: window.JSZip
        }));
        const zip = new JSZip();
        const xhtml = (body, head = "<title/>") =>
          '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head>' +
          head +
          "</head><body>" +
          body +
          "</body></html>";
        const broken = xhtml(
          '<p id="opening">Copyright & acknowledgments<br>Next line<p><span>Hello</span> <span>world</span></p><pre id="poem">\nOne\n  Two</pre><p id="literal"><![CDATA[Literal <text> & more.]]></p><p id="note" epub:type="footnote">Note</p><img src="pic.png"><img src="bad.png">',
          "<title/><style><![CDATA[p > span { color: black; }]]></style>"
        );
        const valid = xhtml(
          '<p><a href="broken.xhtml#note">Go to note</a></p><parsererror>Authored markup</parsererror>'
        );
        const declined = xhtml("<p>Keep my source<!-- unclosed <p>Do not truncate");
        const legacy = xhtml('<p id="legacy">Café & thé</p>').replace("utf-8", "windows-1252");
        zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
        zip.file(
          "OPS/content.opf",
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/><manifest><item id="c" href="broken.xhtml" media-type="application/xhtml+xml"/><item id="i" href="pic.png" media-type="image/png"/><item id="bad" href="bad.png" media-type="image/png"/></manifest><spine><itemref idref="c"/></spine></package>'
        );
        zip.file("OPS/broken.xhtml", broken);
        zip.file("OPS/valid.xhtml", valid);
        zip.file("OPS/declined.xhtml", declined);
        zip.file(
          "OPS/legacy.xhtml",
          Uint8Array.from(legacy, (c) => c.charCodeAt(0))
        );
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 8;
        zip.file("OPS/pic.png", await new Promise((resolve) => canvas.toBlob(resolve, "image/png")));
        zip.file("OPS/bad.png", "Not a PNG");
        const output = await optimizeEpubInBrowser(
          await zip.generateAsync({ type: "blob" }),
          "Fixture.epub",
          "x3",
          defaultOptimizerSettings
        );
        const optimized = await JSZip.loadAsync(output.blob);
        const parser = new DOMParser();
        const doc = parser.parseFromString(
          await optimized.file("OPS/broken.xhtml").async("text"),
          "application/xhtml+xml"
        );
        const validDoc = parser.parseFromString(
          await optimized.file("OPS/valid.xhtml").async("text"),
          "application/xhtml+xml"
        );
        const legacyDoc = parser.parseFromString(
          await optimized.file("OPS/legacy.xhtml").async("text"),
          "application/xhtml+xml"
        );
        return {
          namespace: doc.documentElement.namespaceURI,
          opening: doc.getElementById("opening")?.textContent,
          poem: doc.getElementById("poem")?.textContent,
          literal: doc.getElementById("literal")?.textContent,
          betweenSpans: doc.querySelector("span")?.nextSibling?.textContent,
          style: doc.querySelector("style")?.textContent,
          note: doc.getElementById("note")?.getAttributeNS("http://www.idpf.org/2007/ops", "type"),
          refs: [...doc.querySelectorAll("img")].map((img) => [
            img.getAttribute("src"),
            Boolean(optimized.file("OPS/" + img.getAttribute("src")))
          ]),
          valid: validDoc.querySelector("parsererror")?.textContent,
          declined: (await optimized.file("OPS/declined.xhtml").async("text")) === declined,
          legacy: legacyDoc.getElementById("legacy")?.textContent
        };
      });
      assert.deepEqual(actual, {
        namespace: "http://www.w3.org/1999/xhtml",
        opening: "Copyright & acknowledgmentsNext line",
        poem: "\nOne\n  Two",
        literal: "Literal <text> & more.",
        betweenSpans: " ",
        style: "p > span { color: black; }",
        note: "footnote",
        refs: [
          ["pic.jpg", true],
          ["bad.png", true]
        ],
        valid: "Authored markup",
        declined: true,
        legacy: "Café & thé"
      });
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
});

test("browser optimizer preserves Unicode spaces, hyphenation controls and joiners", { timeout: 30000 }, async () => {
  const root = path.resolve(__dirname, "../frontend");
  const fixture = require("node:fs").readFileSync(
    path.resolve(__dirname, "../tests/fixtures/epub-unicode-spacing.xhtml"),
    "utf8"
  );
  const localRequire = createRequire(path.join(root, "package.json"));
  const vite = await import(
    pathToFileURL(path.join(path.dirname(localRequire.resolve("vite/package.json")), "dist/node/index.js")).href
  );
  const server = await vite.createServer({ root, server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  try {
    const browser = await chromium.launch({ headless: true, executablePath: process.env.INKY_BROWSER_EXECUTABLE });
    try {
      const page = await browser.newPage();
      const base = server.resolvedUrls.local[0];
      await page.route(new URL("/spacing-test", base).href, (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Inky spacing test</title>" })
      );
      await page.goto(new URL("/spacing-test", base).href);
      const actual = await page.evaluate(async (chapter) => {
        const { optimizeEpubInBrowser } = await import("/src/browserEpubOptimizer.ts");
        const { defaultOptimizerSettings } = await import("/src/appConstants.ts");
        await import("/node_modules/jszip/dist/jszip.min.js");
        const JSZip = window.JSZip;
        const zip = new JSZip();
        zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
        zip.file(
          "META-INF/container.xml",
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
        );
        zip.file(
          "OPS/content.opf",
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Spacing Fixture</dc:title><dc:language>ru</dc:language></metadata><manifest><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c"/></spine></package>'
        );
        zip.file("OPS/chapter.xhtml", chapter);
        const input = await zip.generateAsync({ type: "blob" });
        const parser = new DOMParser();
        const paragraphs = (text) =>
          [...parser.parseFromString(text, "application/xhtml+xml").querySelectorAll("p")].map((p) => [
            p.id,
            p.textContent
          ]);
        const results = [];
        for (const device of ["picco", "x4-pro"]) {
          for (const text_cleanup of [true, false]) {
            const output = await optimizeEpubInBrowser(input, "Fixture.epub", device, {
              ...defaultOptimizerSettings,
              text_cleanup
            });
            const optimized = await JSZip.loadAsync(output.blob);
            const opf = parser.parseFromString(
              await optimized.file("OPS/content.opf").async("text"),
              "application/xml"
            );
            results.push({
              device,
              text_cleanup,
              paragraphs: paragraphs(await optimized.file("OPS/chapter.xhtml").async("text")),
              language: opf.getElementsByTagNameNS("http://purl.org/dc/elements/1.1/", "language")[0]?.textContent
            });
          }
        }
        return { expected: paragraphs(chapter), results };
      }, fixture);
      assert.equal(actual.expected.length, 15);
      assert.equal(actual.results.length, 4);
      for (const result of actual.results) {
        assert.deepEqual(result.paragraphs, actual.expected, result.device + " cleanup=" + result.text_cleanup);
        assert.equal(result.language, "ru");
      }
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
});

test("CSS cleanup retains live selectors, imports, and document semantics", { timeout: 30000 }, async () => {
  const fs = require("node:fs");
  const root = path.resolve(__dirname, "../frontend");
  const fixtureDir = path.resolve(__dirname, "../tests/fixtures/epub-css-cleanup");
  const fixture = Object.fromEntries(
    fs.readdirSync(fixtureDir).map((name) => [name, fs.readFileSync(path.join(fixtureDir, name), "utf8")])
  );
  const localRequire = createRequire(path.join(root, "package.json"));
  const vite = await import(
    pathToFileURL(path.join(path.dirname(localRequire.resolve("vite/package.json")), "dist/node/index.js")).href
  );
  const server = await vite.createServer({ root, server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  try {
    const browser = await chromium.launch({ headless: true, executablePath: process.env.INKY_BROWSER_EXECUTABLE });
    try {
      const page = await browser.newPage();
      const base = server.resolvedUrls.local[0];
      await page.route(new URL("/css-test", base).href, (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Inky CSS test</title>" })
      );
      await page.goto(new URL("/css-test", base).href);
      const actual = await page.evaluate(async (files) => {
        const { optimizeEpubInBrowser } = await import("/src/browserEpubOptimizer.ts");
        const { defaultOptimizerSettings } = await import("/src/appConstants.ts");
        const { cssImportHrefs, removeUnusedCssRules } = await import("/src/epubCssCleanup.ts");
        await import("/node_modules/jszip/dist/jszip.min.js");
        const JSZip = window.JSZip;
        const zip = new JSZip();
        zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
        zip.file(
          "META-INF/container.xml",
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
        );
        const cssManifest = Object.keys(files)
          .filter((name) => name.endsWith(".css"))
          .map((name, i) => '<item id="css' + i + '" href="' + encodeURIComponent(name) + '" media-type="text/css"/>')
          .join("");
        zip.file(
          "OPS/content.opf",
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>CSS Fixture</dc:title></metadata><manifest><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/>' +
            cssManifest +
            '</manifest><spine><itemref idref="c"/></spine></package>'
        );
        for (const [name, data] of Object.entries(files)) zip.file("OPS/" + name, data);
        const input = await zip.generateAsync({ type: "blob" });
        const results = [];
        for (const remove_css of [true, false]) {
          const output = await optimizeEpubInBrowser(input, "CSS Fixture.epub", "picco", {
            ...defaultOptimizerSettings,
            remove_fonts: false,
            remove_css
          });
          const optimized = await JSZip.loadAsync(output.blob);
          const chapter = new DOMParser().parseFromString(
            await optimized.file("OPS/chapter.xhtml").async("text"),
            "application/xhtml+xml"
          );
          results.push({
            remove_css,
            css: await optimized.file("OPS/main.css").async("text"),
            empty: await optimized.file("OPS/empty imported.css").async("text"),
            files: Object.keys(optimized.files),
            opf: await optimized.file("OPS/content.opf").async("text"),
            attributes: ["dir", "hidden", "role", "aria-label", "data-custom", "data-AmznRemoved-M8"].map((name) =>
              Boolean(chapter.querySelector("[" + name + "]"))
            )
          });
        }
        const malformed = '.dead { color:red; } .broken { content: "unterminated }';
        return {
          results,
          malformed,
          untouched: removeUnusedCssRules(malformed, { classes: new Set(), ids: new Set(), elements: new Set(["p"]) }),
          ambiguousImport: cssImportHrefs('@import url("an\\escaped.css");')
        };
      }, fixture);
      assert.equal(actual.results.length, 2);
      for (const result of actual.results) {
        const expected = result.remove_css
          ? fixture["main.css"]
              .replace(".dead {font-size:99px}", "")
              .replace(".unused::first-letter {initial-letter:3}", "")
          : fixture["main.css"];
        assert.equal(result.css, expected);
        assert.ok(result.attributes.every(Boolean));
        for (const name of [
          "chapter styles.css",
          "root stylesheet.css",
          "inline stylesheet.css",
          "empty imported.css"
        ]) {
          assert.ok(result.files.includes("OPS/" + name), name);
        }
        if (result.remove_css) {
          assert.equal(result.empty.trim(), "");
          assert.ok(!result.files.includes("OPS/dead link.css"));
          assert.ok(!result.files.includes("OPS/orphan.css"));
          assert.ok(!result.opf.includes("dead%20link.css"));
        }
      }
      assert.deepEqual(actual.untouched, { text: actual.malformed, removedRules: 0 });
      assert.equal(actual.ambiguousImport, null);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
});

test("browser optimizer defaults to normalizing reflowable prose and preserves opt-outs", { timeout: 30000 }, async () => {
  const root = path.resolve(__dirname, "../frontend");
  const localRequire = createRequire(path.join(root, "package.json"));
  const vite = await import(
    pathToFileURL(path.join(path.dirname(localRequire.resolve("vite/package.json")), "dist/node/index.js")).href
  );
  const server = await vite.createServer({ root, server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.INKY_BROWSER_EXECUTABLE });
    const page = await browser.newPage();
    const base = server.resolvedUrls.local[0];
    await page.route(new URL("/prose-test", base).href, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Inky prose test</title>" })
    );
    await page.goto(new URL("/prose-test", base).href);
    const choices = await page.evaluate(async () => {
      const { normalizeOptimizerSettings } = await import("/src/appUtils.tsx");
      return [null, { quality: 80 }, { normalize_body_font_size: false }, { normalize_body_font_size: true }]
        .map((saved) => normalizeOptimizerSettings(saved).normalize_body_font_size);
    });
    assert.deepEqual(choices, [true, true, false, true]);
    const fixture = require("node:fs").readFileSync(path.resolve(__dirname, "../tests/fixtures/epub-prose-size.xhtml"), "utf8");
    const actual = await page.evaluate(async (fixture) => {
      const { optimizeEpubInBrowser } = await import("/src/browserEpubOptimizer.ts");
      const { defaultOptimizerSettings } = await import("/src/appConstants.ts");
      await import("/node_modules/jszip/dist/jszip.min.js");
      const results = [];
      for (const [enabled, fixed] of [
        [false, false],
        [undefined, false],
        [true, true]
      ]) {
        const zip = new window.JSZip();
        const css = "body {font-size: 20px} .publisher-small {font-size: 70% !important}";
        zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
        zip.file(
          "OPS/content.opf",
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata>' +
            (fixed ? '<meta property="rendition:layout">pre-paginated</meta>' : "") +
            '</metadata><manifest><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/>' +
            '<item id="s" href="style.css" media-type="text/css"/></manifest>' +
            '<spine><itemref idref="c"/></spine></package>'
        );
        zip.file("OPS/chapter.xhtml", fixture);
        zip.file("OPS/style.css", css);
        const output = await optimizeEpubInBrowser(await zip.generateAsync({ type: "blob" }), "Fixture.epub", "x3", {
          ...defaultOptimizerSettings,
          normalize_body_font_size: enabled,
          remove_css: false
        });
        const optimized = await window.JSZip.loadAsync(output.blob);
        const manifest = JSON.parse(await optimized.file("META-INF/crossink/optimizer-v1.json").async("text"));
        if (manifest.features.normalizeBodyFontSize !== (enabled ?? true)) throw new Error("Wrong sizing preference");
        const chapter = await optimized.file("OPS/chapter.xhtml").async("text");
        const doc = new DOMParser().parseFromString(chapter, "application/xhtml+xml");
        const ids = [...doc.querySelectorAll("[id]")]
          .filter((el) => el.getAttribute("style")?.includes("font-size: 1em !important"))
          .map((el) => el.id);
        const iframe = document.createElement("iframe");
        const stylesheet = await optimized.file("OPS/style.css").async("text");
        const loaded = new Promise((resolve) => iframe.addEventListener("load", resolve, { once: true }));
        const style = doc.createElementNS("http://www.w3.org/1999/xhtml", "style");
        style.textContent = stylesheet;
        doc.querySelector("link[rel=stylesheet]").replaceWith(style);
        iframe.srcdoc = new XMLSerializer().serializeToString(doc);
        document.body.append(iframe);
        await loaded;
        const size = (id) => iframe.contentWindow.getComputedStyle(iframe.contentDocument.getElementById(id)).fontSize;
        results.push({
          ids, prose: size("ordinary"), caption: size("caption"), wrapped: size("wrapped-short"),
          cssUnchanged: css === stylesheet
        });
        iframe.remove();
      }
      return results;
    }, fixture);
    assert.deepEqual(actual, [
      { ids: [], prose: "14px", caption: "16px", wrapped: "14px", cssUnchanged: true },
      {
        ids: ["dialogue", "ordinary", "bigger", "cjk", "wrapped-short", "wrapped-one", "wrapped-two"],
        prose: "20px", caption: "16px", wrapped: "20px", cssUnchanged: true
      },
      { ids: [], prose: "14px", caption: "16px", wrapped: "14px", cssUnchanged: true }
    ]);
  } finally {
    await browser?.close();
    await server.close();
  }
});
