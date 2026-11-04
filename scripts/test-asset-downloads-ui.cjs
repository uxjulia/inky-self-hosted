#!/usr/bin/env node
// Rendered UI tests. Uses an already-installed Playwright/browser; never installs dependencies.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const http = require("node:http");
const JSZip = require("../frontend/node_modules/jszip");
const bundles = process.env.INKY_ASSET_BUNDLES;
if (!bundles)
  throw new Error(
    "Set INKY_ASSET_BUNDLES to verified backend collections from test-asset-snapshot.py --bundle-output."
  );
const { chromium } = require(process.env.INKY_PLAYWRIGHT_MODULE || "playwright");
const snapshot = process.env.INKY_ASSET_ROOT || process.env.INKY_ASSET_SNAPSHOT;
if (!snapshot) throw new Error("Set INKY_ASSET_ROOT to the generated crossink-assets assets/ directory.");
const baseUrl = process.env.INKY_UI_URL || "http://127.0.0.1:5187";
const output = process.env.INKY_UI_OUTPUT || "/tmp/inky-downloads-ui-qa";
const digest = (data) => createHash("sha256").update(data).digest("hex");

(async () => {
  await fs.mkdir(output, { recursive: true });
  const catalogBytes = {};
  const catalogs = {};
  for (const kind of ["hyphenation", "translation"]) {
    catalogBytes[kind] = await fs.readFile(path.join(snapshot, "catalogs/stable", kind + ".json"));
    catalogs[kind] = JSON.parse(catalogBytes[kind]);
  }
  let catalogMode = "hold";
  let downloadMode = "success";
  let releaseCatalog;
  const catalogGate = new Promise((resolve) => (releaseCatalog = resolve));
  let releaseDownload;
  let downloadGate;
  const requests = [];
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(process.env.INKY_BROWSER_EXECUTABLE ? { executablePath: process.env.INKY_BROWSER_EXECUTABLE } : {})
  });
  let streamServer;
  try {
    const frenchEntry = catalogs.hyphenation.entries.find((e) => e.code === "fr");
    const streamBytes = await fs.readFile(path.join(bundles, "stable", "fr.json"));
    let streamClosed;
    const closedStream = new Promise((resolve) => (streamClosed = resolve));
    streamServer = http.createServer((_request, response) => {
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": streamBytes.length,
        "Access-Control-Allow-Origin": new URL(baseUrl).origin,
        "Access-Control-Expose-Headers": "X-Asset-Body-SHA256",
        "X-Asset-Body-SHA256": digest(streamBytes)
      });
      let sent = 0;
      const sendChunk = () => {
        const end = Math.min(sent + 64, streamBytes.length);
        response.write(streamBytes.subarray(sent, end));
        sent = end;
        if (sent === streamBytes.length) response.end();
      };
      const timer = setInterval(sendChunk, 100);
      response.on("close", () => {
        clearInterval(timer);
        streamClosed({ sent, completed: response.writableFinished });
      });
      sendChunk();
    });
    await new Promise((resolve, reject) => {
      streamServer.once("error", reject);
      streamServer.listen(0, "127.0.0.1", resolve);
    });
    const streamOrigin = `http://127.0.0.1:${streamServer.address().port}`;
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, acceptDownloads: true });
    const page = await context.newPage();
    const errors = [];
    const downloads = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      assert(!request.url().includes("amazonaws.com"), "Inky downloads must not request S3");
    });
    page.on("download", (download) => downloads.push(download));
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(baseUrl).origin && !url.pathname.startsWith("/api/")) return route.continue();
      if (!url.pathname.startsWith("/api/")) return route.abort();
      if (url.pathname.startsWith("/api/assets/")) {
        requests.push(url.pathname + url.search);
        const [, , , kind, revision, code] = url.pathname.split("/");
        const channel = url.searchParams.get("channel") || "stable";
        const currentBytes = await fs.readFile(path.join(snapshot, "catalogs", channel, kind + ".json"));
        const currentCatalog = JSON.parse(currentBytes);
        if (!revision) {
          if (catalogMode === "hold") await catalogGate;
          if (catalogMode === "offline") return route.abort();
          const cat = structuredClone(currentCatalog);
          if (catalogMode === "empty") cat.entries = [];
          if (catalogMode === "incompatible") cat.source = "f".repeat(64);
          if (catalogMode === "unsupported") cat.schema = 2;
          if (catalogMode === "long-name" && kind === "translation")
            cat.entries[0].name = "لغة عربية طويلة لاختبار الاسم واتجاه النص";
          return route.fulfill({ json: { catalog: cat, digest: digest(currentBytes) } });
        }
        assert.equal(revision, currentCatalog.revision);
        assert.equal(url.searchParams.get("digest"), digest(currentBytes));
        if (downloadMode === "stream") {
          assert.equal(kind, "hyphenation");
          assert.equal(code, "fr");
          return route.continue({ url: streamOrigin + url.pathname + url.search });
        }
        if (downloadMode === "hold") await downloadGate;
        if (downloadMode === "offline") return route.abort();
        if (downloadMode === "snapshot-changed")
          return route.fulfill({
            status: 502,
            json: { detail: "The published catalog changed. Refresh the list before retrying." }
          });
        const entry = currentCatalog.entries.find((e) => e.code === code);
        assert(entry, "selected code must exist in the actual producer catalog");
        const suffix = kind === "hyphenation" ? ".cphyph" : ".yaml";
        let bytes = await fs.readFile(
          kind === "hyphenation"
            ? path.join(bundles, url.searchParams.get("channel") || "stable", code + ".json")
            : path.join(snapshot, "snapshots", currentCatalog.revision, kind, entry.sha256 + suffix)
        );
        if (downloadMode === "incomplete-source") {
          const collection = JSON.parse(bytes);
          collection.files = collection.files.filter((file) => !file.path.includes("/source/"));
          bytes = Buffer.from(JSON.stringify(collection));
        }
        const bodyHash = digest(bytes);
        if (downloadMode === "wrong-hash") bytes = Buffer.alloc(bytes.length, 0);
        if (downloadMode === "short") bytes = bytes.subarray(1);
        return route.fulfill({
          status: 200,
          body: bytes,
          contentType: kind === "hyphenation" ? "application/json" : "application/octet-stream",
          headers: { "content-length": String(bytes.length), "x-asset-body-sha256": bodyHash }
        });
      }
      if (url.pathname === "/api/fonts/crossink")
        return route.fulfill({ json: { fonts: [{ filename: "TestFont.zip", size: 7 }] } });
      if (url.pathname === "/api/fonts/crossink/TestFont.zip")
        return route.fulfill({ body: Buffer.from("PK-test"), contentType: "application/zip" });
      if (url.pathname === "/api/fonts/dictionary") return route.fulfill({ json: { fonts: [] } });
      if (url.pathname === "/api/dictionaries/catalog") return route.fulfill({ json: { dictionaries: [] } });
      return route.fulfill({ json: url.pathname.endsWith("/auth/status") ? { enabled: false } : [] });
    });
    await page.goto(baseUrl + "/#downloads");
    const section = (name) =>
      page.locator("details.downloads-section").filter({ has: page.getByRole("heading", { name, exact: true }) });
    const hyph = section("Hyphenation");
    const languages = section("Languages");
    await hyph.locator("summary").click();
    await hyph.getByText("Loading hyphenation…", { exact: true }).waitFor();
    catalogMode = "success";
    releaseCatalog();
    await hyph.getByRole("button", { name: "Download French (fr)", exact: true }).waitFor();
    assert.equal(await hyph.locator(".downloads-package-card").count(), 9);
    assert.equal(await hyph.getByRole("button", { name: /Download English/ }).count(), 0);
    console.log("PASS rendered loading state, nine canonical hyphenation packs and built-in English help");

    for (const mode of ["empty", "offline", "unsupported"]) {
      catalogMode = mode;
      await hyph.getByRole("button", { name: /Refresh|Retry catalog/ }).click();
      if (mode === "empty")
        await hyph.getByText("No downloads are available for this release channel yet.", { exact: true }).waitFor();
      else await hyph.getByRole("alert").waitFor();
      catalogMode = "success";
      await hyph.getByRole("button", { name: /Refresh|Retry catalog/ }).click();
      await hyph.getByRole("button", { name: "Download French (fr)", exact: true }).waitFor();
    }
    console.log("PASS rendered empty/offline/unsupported catalog states and retry");

    await languages.locator("summary").click();
    await languages.getByRole("button", { name: "Download Deutsch (DE)", exact: true }).waitFor();
    assert.equal(await languages.locator(".downloads-package-card").count(), 27);
    assert.equal(await languages.locator("input[type=file]").count(), 0);
    assert.equal(await languages.getByText(/template|source\/string contract/i).count(), 0);
    assert(requests.some((r) => r.startsWith("/api/assets/translation?channel=stable")));
    assert(!requests.some((r) => r.includes("source=") || r.includes("keyset=")));
    catalogMode = "incompatible";
    await languages.getByRole("button", { name: "Refresh", exact: true }).click();
    await languages.getByRole("button", { name: "Download Deutsch (DE)", exact: true }).waitFor();
    assert.equal(await languages.getByRole("alert").count(), 0);
    catalogMode = "success";
    console.log("PASS automatic 27-language list, no template upload or contract selection");

    for (const targetSection of [hyph, languages]) {
      catalogMode = "empty";
      await targetSection.getByRole("button", { name: "Refresh", exact: true }).click();
      await targetSection
        .getByText("No downloads are available for this release channel yet.", { exact: true })
        .waitFor();
      assert.equal(await targetSection.getByRole("alert").count(), 0);
      assert.equal(await targetSection.locator(".downloads-package-card").count(), 0);
      catalogMode = "success";
      await targetSection.getByRole("button", { name: "Refresh", exact: true }).click();
      await targetSection.locator(".downloads-package-card").first().waitFor();
    }
    console.log("PASS full withdrawal shows zero available packs/languages without an error");

    const french = hyph.getByRole("button", { name: "Download French (fr)", exact: true });
    downloadMode = "hold";
    downloadGate = new Promise((resolve) => (releaseDownload = resolve));
    await french.click();
    await hyph.getByRole("progressbar").waitFor();
    assert(await languages.getByRole("button", { name: "Download Deutsch (DE)", exact: true }).isDisabled());
    await hyph.getByRole("button", { name: "Cancel", exact: true }).click();
    await hyph.getByText("Download cancelled. No file was saved.", { exact: true }).waitFor();
    downloadMode = "success";
    releaseDownload();
    assert.equal(downloads.length, 0);
    await french.click();
    await hyph.getByRole("button", { name: "Save ZIP", exact: true }).waitFor();
    await hyph.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(downloads.length, 0);
    console.log("PASS in-flight cancellation, single asset transfer and ready-to-save cancellation without a download");

    downloadMode = "stream";
    await french.click();
    await page.waitForFunction(() => {
      const progress = document.querySelector('progress[aria-label="Downloading fr"]');
      return progress && progress.value > 0 && progress.value < progress.max;
    });
    await hyph.getByRole("button", { name: "Cancel", exact: true }).click();
    await hyph.getByText("Download cancelled. No file was saved.", { exact: true }).waitFor();
    const stopped = await Promise.race([
      closedStream,
      new Promise((_, reject) => setTimeout(() => reject(new Error("stream was not aborted")), 5000).unref())
    ]);
    assert(stopped.sent > 0 && stopped.sent < streamBytes.length);
    assert.equal(stopped.completed, false);
    assert.equal(downloads.length, 0);
    assert.equal(await hyph.getByRole("button", { name: "Save ZIP", exact: true }).count(), 0);
    console.log(
      "PASS mid-stream cancellation closes the fixture response, stops remaining chunks and offers no completed file"
    );

    for (const mode of ["wrong-hash", "short", "offline", "snapshot-changed", "incomplete-source"]) {
      downloadMode = mode;
      await french.click();
      await hyph.getByRole("alert").waitFor();
      assert.equal(await hyph.getByRole("button", { name: "Save ZIP", exact: true }).count(), 0);
      assert.equal(downloads.length, 0);
    }
    downloadMode = "success";
    await french.click();
    await hyph.getByRole("button", { name: "Save ZIP", exact: true }).waitFor();
    const savedPack = page.waitForEvent("download");
    await hyph.getByRole("button", { name: "Save ZIP", exact: true }).click();
    const pack = await savedPack;
    assert.equal(pack.suggestedFilename(), "hyph-fr-with-sources.zip");
    const packPath = path.join(output, pack.suggestedFilename());
    await pack.saveAs(packPath);
    const zip = await JSZip.loadAsync(await fs.readFile(packPath), { checkCRC32: true });
    assert.equal(digest(await zip.file("hyph-fr.cphyph").async("nodebuffer")), frenchEntry.sha256);
    for (const file of JSON.parse(streamBytes).files) {
      const delivered = await zip.file(file.path).async("nodebuffer");
      assert.equal(delivered.length, file.bytes);
      assert.equal(digest(delivered), file.sha256);
    }
    assert.match(await zip.file("README.txt").async("string"), /Copy only hyph-fr.cphyph/);
    await hyph.getByText(/Sent to browser downloads/).waitFor();
    console.log(
      "PASS wrong bytes/hash/offline/stale snapshot errors, retry and actual browser ZIP containing the unchanged CPHY and all required source/notices"
    );

    const savedYaml = page.waitForEvent("download");
    await languages.getByRole("button", { name: "Download Deutsch (DE)", exact: true }).click();
    const yaml = await savedYaml;
    assert.equal(yaml.suggestedFilename(), "DE.yaml");
    const yamlPath = path.join(output, yaml.suggestedFilename());
    await yaml.saveAs(yamlPath);
    assert.equal(digest(await fs.readFile(yamlPath)), catalogs.translation.entries.find((e) => e.code === "DE").sha256);
    console.log("PASS actual browser normalized YAML download retains exact producer bytes");

    await languages.getByRole("combobox").selectOption("rc");
    await languages.getByText(/Release candidate downloads from GitHub/).waitFor();
    assert(requests.some((r) => r === "/api/assets/translation?channel=rc"));
    assert.equal(await languages.locator(".downloads-package-card").count(), 27);
    await languages.getByRole("combobox").selectOption("stable");
    await languages.getByText(/Stable downloads from GitHub/).waitFor();
    console.log("PASS stable and RC channel selection without templates");

    const fonts = section("Reader Fonts");
    await fonts.locator("summary").click();
    const savedFont = page.waitForEvent("download");
    await fonts.getByRole("button", { name: "Download", exact: true }).click();
    const font = await savedFont;
    assert.equal(font.suggestedFilename(), "TestFont.zip");
    const fontPath = path.join(output, "TestFont.zip");
    await font.saveAs(fontPath);
    assert.equal((await fs.readFile(fontPath)).toString(), "PK-test");
    console.log("PASS existing font catalog and browser download flow");

    await languages.evaluate((element) => element.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: path.join(output, "downloads-desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 900 });
    catalogMode = "long-name";
    await languages.getByRole("button", { name: "Refresh", exact: true }).click();
    await languages.getByRole("button", { name: /Download لغة عربية طويلة/ }).waitFor();
    await languages.evaluate((element) => element.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: path.join(output, "downloads-mobile-rtl.png"), fullPage: true });
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "mobile page must not overflow horizontally"
    );
    assert.equal(errors.length, 0, errors.join("\n"));
    console.log("PASS rendered mobile/RTL long-name layout, no horizontal overflow or page errors");
    console.log(
      "UI verification completed using local mocked transport and actual producer payloads. Native overwrite dialogs, live publication and hardware are not covered."
    );
  } finally {
    await browser.close();
    if (streamServer) {
      streamServer.closeAllConnections();
      await new Promise((resolve) => streamServer.close(resolve));
    }
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
