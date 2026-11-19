#!/usr/bin/env node
// Rendered sync flow against fake USB + HTTP; no physical reader or sync account.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require(process.env.INKY_PLAYWRIGHT_MODULE || "playwright");
(async () => {
  const output = process.env.INKY_SYNC_UI_OUTPUT;
  if (output) await fs.mkdir(output, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.INKY_BROWSER_EXECUTABLE ? { executablePath: process.env.INKY_BROWSER_EXECUTABLE } : {})
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
    await page.addInitScript(() => {
      let input,
        phase = "command",
        received = [],
        length = 0;
      window.syncWrites = [];
      const encode = (value) => new TextEncoder().encode(value);
      const reply = (value) => input.enqueue(typeof value === "string" ? encode(value) : value);
      function crc32(data) {
        let crc = 0xffffffff;
        for (const byte of data) {
          crc ^= byte;
          for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
        return (crc ^ 0xffffffff) >>> 0;
      }
      const port = {
        getInfo: () => ({ usbVendorId: 0x303a }),
        async open() {
          this.readable = new ReadableStream({
            start(controller) {
              input = controller;
            }
          });
          this.writable = new WritableStream({
            write(bytes) {
              if (phase === "payload") {
                received.push(...bytes);
                reply(new Uint8Array([6]));
                if (received.length === length) phase = "checksum";
                return;
              }
              if (phase === "checksum") {
                const request = JSON.parse(new TextDecoder().decode(new Uint8Array(received)));
                window.syncWrites.push(request);
                const value =
                  request.op === "begin_current"
                    ? { session: 1 }
                    : request.op === "current_path"
                      ? { path: "/Books/Test Book.epub" }
                      : request.op === "resume_current"
                        ? { resumed: true }
                        : request.op === "books" || request.op === "extras_books"
                          ? { books: ["/Books/Test Book.epub"], next: 1, done: true }
                          : request.op === "extras"
                            ? {
                                device_id: "reader-1",
                                ...(request.stats ? { stats: { result: "ok", http_code: 200 } } : {}),
                                ...(request.kind === "book" && request.clippings
                                  ? { clippings: { result: "ok", http_code: 200 } }
                                  : {})
                              }
                            : request.op === "compare"
                              ? { choice: "ask" }
                              : request.op === "apply" || request.op === "settle"
                                ? { applied: true, settled: true }
                                : {
                                    document: "a".repeat(32),
                                    revision: 42,
                                    progress: "/body/p[1]",
                                    percentage: 0.4,
                                    device_id: "reader-1",
                                    device: "EEGO",
                                    match_method: "filename",
                                    metadata: { title: "Test Book", filename: "Test Book.epub", authors: "Author" }
                                  };
                const data = encode(JSON.stringify(value));
                const crc = new Uint8Array(4);
                new DataView(crc.buffer).setUint32(0, crc32(data), true);
                reply(`SYNC:${data.length}\n`);
                reply(data);
                reply(crc);
                phase = "command";
                return;
              }
              if (bytes[4] === 0x53)
                return reply(
                  "STATUS:device=eego_a4,progress_sync=1,sync_extras=1,sync_book_scope=1,sync_current=1,sync_reader=reader-1\n"
                );
              length = bytes[5] | (bytes[6] << 8);
              received = [];
              phase = "payload";
              reply("READY\n");
            }
          });
        },
        async close() {}
      };
      Object.defineProperty(navigator, "serial", {
        value: { getPorts: async () => [port], requestPort: async () => port }
      });
    });
    await page.route("**/api/**", async (route) =>
      route.fulfill({ json: route.request().url().endsWith("/auth/status") ? { enabled: false } : [] })
    );
    let puts = 0;
    await page.route("https://sync.example.com/**", async (route) => {
      if (route.request().method() === "PUT") {
        puts++;
        return route.fulfill({ json: { timestamp: 1 } });
      }
      return route.fulfill({
        json: route.request().url().endsWith("/users/auth")
          ? { authorized: "OK" }
          : { progress: "/body/p[2]", percentage: 0.6, device: "Other reader", timestamp: 123 }
      });
    });
    await page.goto((process.env.INKY_UI_URL || "http://127.0.0.1:5189") + "/#progress-sync");
    await page.getByRole("heading", { name: "Sync reading data" }).waitFor();
    await page.getByLabel("Sync server", { exact: true }).fill("https://sync.example.com");
    await page.getByLabel("Username", { exact: true }).fill("test-user");
    await page.getByLabel("Password", { exact: true }).fill("test-password");
    const scope = page.getByRole("combobox", { name: /Books to sync/ });
    assert.equal(await scope.inputValue(), "current");
    await page.getByRole("button", { name: "Sync Book", exact: true }).click();
    await page.getByRole("heading", { name: "Choose a position" }).waitFor();
    if (output) await page.screenshot({ path: path.join(output, "reading-sync-conflict.png"), fullPage: true });
    await page.getByRole("button", { name: "Use server · 60.0%" }).click();
    const status = page.getByRole("status");
    await status.getByRole("heading", { name: "Sync complete", exact: true }).waitFor();
    assert.equal(await status.count(), 1);
    const results = await page.getByRole("tabpanel").innerText();
    assert(results.includes("1 reading position updated on your reader"));
    assert.equal(puts, 0);
    assert(results.includes("Reading stats synced"));
    assert(results.includes("Clippings synced"));
    assert.equal(await page.getByLabel("Include reading stats").isChecked(), true);
    assert.equal(await page.getByLabel("Include clippings").isChecked(), true);
    assert.equal(await page.evaluate(() => window.syncWrites.filter((r) => r.op === "apply").length), 1);
    assert(!JSON.stringify(await page.evaluate(() => ({ ...localStorage }))).includes("test-password"));
    assert(await page.evaluate(() => window.syncWrites.some((r) => r.op === "resume_current" && r.session === 1)));
    if (output) await page.screenshot({ path: path.join(output, "reading-sync-open-book.png"), fullPage: true });
    await page.getByRole("button", { name: "Sync Book", exact: true }).click();
    await page.getByRole("heading", { name: "Choose a position" }).waitFor();
    await page.getByRole("button", { name: "Stop sync" }).click();
    await page.getByText(/Sync stopped/).waitFor();
    assert.equal(await page.evaluate(() => window.syncWrites.filter((r) => r.op === "resume_current").length), 2);
    await scope.selectOption("all");
    await page.getByRole("button", { name: "Sync Books", exact: true }).click();
    await page.getByRole("heading", { name: "Choose a position" }).waitFor();
    await page.getByRole("button", { name: "Stop sync" }).click();
    await page.getByText(/Sync stopped/).waitFor();
    assert(await page.evaluate(() => window.syncWrites.some((r) => r.op === "books" && r.cursor === 0)));
    await scope.selectOption("book");
    await page.getByRole("button", { name: "Load books from reader" }).click();
    await page.getByRole("combobox", { name: /^Book\b/ }).selectOption("/Books/Test Book.epub");
    await page.getByRole("button", { name: "Sync Book", exact: true }).click();
    await page.getByRole("heading", { name: "Choose a position" }).waitFor();
    assert(await page.getByLabel("Include reading stats").isDisabled());
    assert(await page.getByLabel("Include clippings").isDisabled());
    await page.getByRole("button", { name: "Stop sync" }).click();
    await page.getByText(/Sync stopped/).waitFor();
    assert.equal(puts, 0);
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    if (output) await page.screenshot({ path: path.join(output, "reading-sync-mobile.png"), fullPage: true });
    // Leaving the screen drops the in-memory password; account address/name persist.
    await page.reload();
    await page.getByRole("heading", { name: "Sync reading data" }).waitFor();
    assert.equal(await page.getByLabel("Password", { exact: true }).inputValue(), "");
    assert.equal(await page.getByLabel("Username", { exact: true }).inputValue(), "test-user");
    console.log("Reading Sync rendered UI checks passed (conflict, apply, cancel, account privacy, mobile layout).");
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
