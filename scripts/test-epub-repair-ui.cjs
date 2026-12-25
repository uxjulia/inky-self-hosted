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
