#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = mkdtempSync(path.join(tmpdir(), "inky-progress-sync-"));
globalThis.window = globalThis;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function u32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}
let scenario;
let input,
  phase = "command",
  size = 0,
  received = [];
const commands = [];
let local = {
  document: "a".repeat(32),
  revision: 42,
  progress: "/body/DocFragment[1]/body/p[2]/text().4",
  percentage: 0.4,
  device: "EEGO",
  device_id: "reader-1",
  match_method: "filename",
  metadata: { filename: "Bök.epub", title: "Bök", authors: "Author" }
};
const remoteDefault = {
  progress: "/body/DocFragment[1]/body/p[3]/text().8",
  percentage: 0.6,
  device: "Other reader",
  timestamp: 123
};
function reply(value) {
  input.enqueue(typeof value === "string" ? encoder.encode(value) : value);
}
let relayRequestBody,
  relayRequestAt = 0,
  relayRequestCRC;
let relayQueue = [],
  relayFinal,
  relayHeader,
  relayBody = [],
  relaySize = 0;
function syncReply(result) {
  const data = encoder.encode(JSON.stringify(result));
  reply(`SYNC:${data.length}\n`);
  reply(data);
  reply(u32(crc32(data) + (scenario.corrupt ? 1 : 0)));
  phase = "command";
}
function nextRelay() {
  if (!relayQueue.length) return syncReply(relayFinal);
  const request = relayQueue[0];
  if (process.env.INKY_SYNC_TEST_TRACE) console.log("relay", request.method, request.endpoint);
  const body = encoder.encode(request.body || "");
  const metadata = encoder.encode(
    JSON.stringify({
      method: request.method,
      endpoint: request.endpoint,
      bytes: body.length,
      max_response: request.maxResponse || 255
    })
  );
  reply(`HTTP:${metadata.length}\n`);
  reply(metadata);
  relayRequestBody = body;
  relayRequestAt = 0;
  relayRequestCRC = u32(crc32(new Uint8Array([...metadata, ...body])) + (scenario.relayBadCRC ? 1 : 0));
  phase = "relay-request-ack";
}
function beginExtras(request) {
  assert.equal(request.server, "https://sync.example.com/prefix");
  assert.equal(request.username, "name");
  assert(!("password" in request));
  relayFinal = { device_id: local.device_id };
  relayQueue = [];
  const put = (endpoint, body) => relayQueue.push({ method: "PUT", endpoint, body: JSON.stringify(body) });
  if (request.stats) {
    relayFinal.stats = {
      result: scenario.accountMismatch ? "account_mismatch" : "ok",
      http_code: scenario.accountMismatch ? 0 : 200
    };
    if (!scenario.accountMismatch) {
      put(request.kind === "global" ? "/api/v1/stats/counters/global" : "/api/v1/stats/counters/books", {
        device_id: local.device_id,
        items: [],
        counter_id: "c".repeat(32)
      });
      if (request.kind === "global") {
        put("/api/v1/stats/counters/global", { daily: [{ day: 9800, seconds: 42 }], counter_id: "d".repeat(32) });
        put("/api/v1/stats/sessions", { items: [{ session_id: "s".repeat(32), seconds: 42 }] });
        relayQueue.push({ method: "GET", endpoint: "/api/v1/stats/streak?tz=0" });
      }
    }
  }
  if (request.kind === "book" && request.clippings && request.path.endsWith(".epub")) {
    relayFinal.clippings = { result: "ok", http_code: 200 };
    put(`/api/v1/clippings/${local.document}`, { items: [{ id: "clip-1", text: "é".repeat(12000) }] });
    relayQueue.push({
      method: "GET",
      endpoint: `/api/v1/clippings/${local.document}?cursor=0&limit=1&format=reader`,
      maxResponse: 26624
    });
  }
  if (scenario.extrasUnsupported && relayQueue.length) relayQueue = relayQueue.slice(0, 1);
  if (scenario.unsafeEndpoint && relayQueue.length) relayQueue[0].endpoint = "/api/v1/me";
  nextRelay();
}
const port = {
  getInfo: () => ({ usbVendorId: 0x303a }),
  async open() {
    phase = "command";
    this.readable = new ReadableStream({
      start(c) {
        input = c;
      }
    });
    this.writable = new WritableStream({
      write(bytes) {
        if (phase === "relay-request-ack") {
          assert.deepEqual(bytes, new Uint8Array([6]));
          if (relayRequestAt < relayRequestBody.length) {
            reply(relayRequestBody.slice(relayRequestAt, relayRequestAt + 256));
            relayRequestAt += 256;
          } else {
            reply(relayRequestCRC);
            phase = "relay-header";
          }
          return;
        }
        if (phase === "relay-header") {
          if (bytes.length === 10) {
            assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getUint16(0, true), 0);
            assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getUint32(6, true), crc32(bytes.slice(0, 6)));
            scenario.relayAborted = true;
            phase = "command";
            return;
          }
          assert.equal(bytes.length, 6);
          relayHeader = bytes.slice();
          relaySize = new DataView(bytes.buffer, bytes.byteOffset).getUint32(2, true);
          relayBody = [];
          phase = relaySize ? "relay-body" : "relay-checksum";
          reply(new Uint8Array([6]));
          return;
        }
        if (phase === "relay-body") {
          assert(bytes.length <= 256);
          relayBody.push(...bytes);
          reply(new Uint8Array([6]));
          if (relayBody.length === relaySize) phase = "relay-checksum";
          return;
        }
        if (phase === "relay-checksum") {
          assert.equal(
            new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true),
            crc32(new Uint8Array([...relayHeader, ...relayBody]))
          );
          scenario.relayResponses++;
          const code = new DataView(relayHeader.buffer).getUint16(0, true);
          if (code !== 200) {
            const part = relayQueue[0].endpoint.includes("clippings") ? "clippings" : "stats";
            relayFinal[part] = { result: code === 404 ? "unsupported" : "auth", http_code: code };
            relayQueue = [];
          } else relayQueue.shift();
          nextRelay();
          return;
        }
        if (phase === "payload") {
          received.push(...bytes);
          reply(new Uint8Array([6]));
          if (received.length === size) phase = "checksum";
          return;
        }
        if (phase === "checksum") {
          assert.equal(
            new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true),
            crc32(new Uint8Array(received))
          );
          const request = JSON.parse(decoder.decode(new Uint8Array(received)));
          commands.push(request);
          if (process.env.INKY_SYNC_TEST_TRACE) console.log("usb", request.op, request.kind, request.path);
          let result;
          if (request.op === "extras") {
            beginExtras(request);
            return;
          }
          if (request.op === "extras_books")
            result = scenario.extraListFailure
              ? { error: "book_scan_failed" }
              : { books: ["/Bök.epub", "/Unread.epub", "/Stats.xtc"], next: 3, done: true };
          else if (request.op === "books") {
            assert.deepEqual(Object.keys(request).sort(), ["cursor", "op"]);
            result =
              scenario.paged && request.cursor === 0
                ? { books: [], next: 1, done: false }
                : { books: scenario.emptyBooks ? [] : ["/Bök.epub"], next: request.cursor + 1, done: true };
          } else if (request.op === "export") {
            scenario.exports++;
            result = scenario.exportError
              ? { error: scenario.exportError }
              : scenario.unread
                ? {
                    document: local.document,
                    device_id: local.device_id,
                    match_method: local.match_method,
                    revision: 0,
                    has_saved: false,
                    local_unavailable: true
                  }
                : { ...local, ...scenario.localProgress };
            if (scenario.unread) assert(request.allow_recovery);
            if (scenario.localChanged && scenario.exports > 1) result.revision++;
          } else if (request.op === "settle") {
            assert.equal(request.server, "https://sync.example.com/prefix");
            assert.equal(request.username, "name");
            result = { settled: true };
          } else if (request.op === "compare") {
            result = { choice: scenario.decision || (scenario.same ? "match" : "ask") };
          } else if (request.op === "apply") {
            assert.equal(request.device_id, local.device_id);
            assert.equal(request.revision, scenario.unread ? 0 : 42);
            if (scenario.unread) assert.equal(request.has_saved, false);
            result = scenario.saveFailure ? { error: "save_failed" } : { applied: true, settled: true };
          } else throw new Error("unexpected operation");
          syncReply(result);
          return;
        }
        assert.equal(decoder.decode(bytes.slice(0, 4)), "CMND");
        if (bytes[4] === 0x53)
          return reply(
            `STATUS:device=eego_a4,progress_sync=${scenario.unsupported ? 0 : 1},sync_extras=${scenario.extras ? 1 : 0},sync_book_scope=${scenario.unsupported ? 0 : 1},sync_reader=${local.device_id}\n`
          );
        assert.equal(bytes[4], 0x50);
        size = bytes[5] | (bytes[6] << 8);
        received = [];
        phase = "payload";
        reply("READY\n");
      }
    });
  },
  async close() {}
};
Object.defineProperty(globalThis, "navigator", {
  value: { serial: { getPorts: async () => [port], requestPort: async () => port } },
  configurable: true
});
const fetches = [];
globalThis.fetch = async (url, options) => {
  assert.equal(options.credentials, "omit");
  assert.equal(options.redirect, "error");
  assert.equal(options.headers["x-auth-key"], createHash("md5").update("pässword").digest("hex"));
  assert(!JSON.stringify(options).includes("pässword"));
  fetches.push([url, options.method]);
  if (scenario.unauthorized) return new Response("{}", { status: 401 });
  if (url.endsWith("/users/auth")) return Response.json({ authorized: "OK" });
  if (url.includes("/api/v1/")) {
    if (scenario.cancelExtras) {
      scenario.controller.abort();
      throw new DOMException("Stopped", "AbortError");
    }
    if (scenario.extrasUnsupported) return new Response("", { status: 404 });
    if (scenario.extrasAuthFailure) return new Response("", { status: 401 });
    if (url.includes("/clippings/")) {
      if (options.method === "PUT") assert.equal(JSON.parse(options.body).items[0].text, "é".repeat(12000));
      return options.method === "PUT"
        ? Response.json({ until: 1, accepted: 1 })
        : Response.json({ text: "x".repeat(25000) });
    }
    if (url.includes("/streak")) return Response.json({ v: 1 });
    return Response.json({
      until: 1,
      counter_ids: 1,
      accepted: 1,
      accepted_daily: 1,
      accepted_session_ids: ["s".repeat(32)]
    });
  }
  if (options.method === "PUT") {
    scenario.puts++;
    scenario.putBody = JSON.parse(options.body);
    return Response.json({ document: local.document, timestamp: 1 });
  }
  scenario.gets++;
  if (scenario.missing) return Response.json({});
  if (scenario.missing404) return new Response("{}", { status: 404 });
  if (scenario.malformed) return Response.json({ message: "not a position" });
  const remote = scenario.same ? local : { ...remoteDefault, ...scenario.remoteProgress };
  if (scenario.longRemote) remote.progress = "/body/DocFragment[1]/body/" + "section[1]/".repeat(300) + "p[2]/text().4";
  if (scenario.remoteChanged && scenario.gets > 1) remote.timestamp++;
  if (scenario.gets > 1) Object.assign(remote, scenario.latestRemoteProgress);
  return Response.json(remote);
};
try {
  writeFileSync(path.join(temp, "package.json"), '{"type":"module"}');
  execFileSync(path.join(root, "frontend/node_modules/.bin/tsc"), [
    path.join(root, "frontend/src/progressSync.ts"),
    "--target",
    "ES2022",
    "--module",
    "ES2022",
    "--lib",
    "ES2022,DOM",
    "--skipLibCheck",
    "--outDir",
    temp
  ]);
  const compiled = path.join(temp, "progressSync.js");
  writeFileSync(compiled, readFileSync(compiled, "utf8").replace('"./serialTransfer"', '"./serialTransfer.js"'));
  mkdirSync(path.join(temp, "lib"));
  copyFileSync(path.join(root, "frontend/src/lib/flasher.js"), path.join(temp, "lib/flasher.js"));
  const module = await import(pathToFileURL(compiled).href);
  for (const password of ["", "a", "abc", "pässword", "😀".repeat(40)])
    assert.equal(module.passwordKey(password), createHash("md5").update(password).digest("hex"));
  for (const bad of ["javascript:alert(1)", "https://user:pass@example.com", "https://example.com?token=x"])
    assert.throws(() => module.syncServerUrl(bad));
  assert.equal(module.syncServerUrl("https://example.com/sync/"), "https://example.com/sync");
  async function run(options = {}) {
    if (process.env.INKY_SYNC_TEST_TRACE) console.log("scenario", options);
    scenario = { exports: 0, gets: 0, puts: 0, relayResponses: 0, ...options };
    commands.length = 0;
    fetches.length = 0;
    let choices = 0;
    const abort = new AbortController();
    scenario.controller = abort;
    const result = await module.syncReadingProgress(
      { server: "https://sync.example.com/prefix", username: "name", password: "pässword" },
      abort.signal,
      () => {},
      async (conflict) => {
        choices++;
        assert.equal(conflict.path, "/Bök.epub");
        if (options.cancel) abort.abort();
        return options.choice || "reader";
      },
      { stats: Boolean(options.extras), clippings: Boolean(options.extras), scope: "all", ...options.syncOptions }
    );
    return { result, choices };
  }
  let runResult = await run();
  assert.equal(runResult.result.uploaded, 1);
  assert.equal(runResult.choices, 1);
  assert.equal(scenario.puts, 1);
  assert(!("revision" in scenario.putBody));
  assert.equal(scenario.putBody.device_id, "reader-1");
  runResult = await run({ paged: true });
  assert.equal(runResult.result.uploaded, 1);
  assert.deepEqual(
    commands.filter((r) => r.op === "books").map((r) => r.cursor),
    [0, 1]
  );
  runResult = await run({ emptyBooks: true });
  assert.equal(scenario.exports, 0);
  assert.equal(runResult.result.uploaded, 0);
  const bookScope = { path: "/Bök.epub", deviceId: local.device_id };
  runResult = await run({ syncOptions: { stats: false, clippings: false, scope: "all" } });
  assert.equal(runResult.result.uploaded, 1);
  assert.deepEqual(
    commands.find((r) => r.op === "books"),
    { op: "books", cursor: 0 }
  );
  assert(fetches.some(([url]) => url.endsWith("?position_kinds=locator,percentage")));
  runResult = await run({
    extras: true,
    unread: true,
    choice: "server",
    syncOptions: { stats: true, clippings: true, scope: bookScope }
  });
  assert.equal(runResult.result.downloaded, 1);
  assert.equal(runResult.choices, 1);
  assert(!commands.some((r) => r.op === "books" || r.op === "extras_books"));
  assert(commands.some((r) => r.op === "extras" && r.path === bookScope.path));
  runResult = await run({
    decision: "server",
    syncOptions: { stats: false, clippings: false, scope: bookScope }
  });
  assert.equal(runResult.result.downloaded, 1);
  assert.equal(runResult.choices, 0);
  await assert.rejects(
    run({ syncOptions: { stats: false, clippings: false, scope: { ...bookScope, deviceId: "wrong" } } }),
    /connected reader changed/
  );
  runResult = await run({ exportError: "invalid_book" });
  assert.match(runResult.result.failed[0], /rejected the book path/);
  runResult = await run({ exportError: "new_firmware_error" });
  assert.match(runResult.result.failed[0], /new_firmware_error/);
  runResult = await run({ choice: "server" });
  assert.equal(runResult.result.downloaded, 1);
  assert.equal(commands.at(-1).op, "apply");
  assert.equal(commands.at(-1).progress, remoteDefault.progress);
  assert.equal(scenario.puts, 0);
  for (const progress of [undefined, null, "", "1", "bookorbit:1000000"]) {
    runResult = await run({ remoteProgress: { progress, percentage: 1 }, choice: "server" });
    assert.equal(runResult.result.downloaded, 1);
    assert.deepEqual(runResult.result.failed, []);
    const compare = commands.find((request) => request.op === "compare");
    const apply = commands.at(-1);
    assert.equal(compare.progress, "");
    assert.equal(compare.percentage, 1);
    assert.equal(compare.same_locator, false);
    assert.equal(apply.op, "apply");
    assert.equal(apply.progress, "");
    assert.equal(apply.percentage, 1);
  }
  runResult = await run({
    localProgress: { percentage: 1 },
    remoteProgress: { progress: "bookorbit:600000" },
    decision: "reader"
  });
  assert.equal(runResult.result.uploaded, 1);
  assert.equal(scenario.putBody.percentage, 1);
  assert.equal(scenario.putBody.progress, local.progress);
  runResult = await run({
    remoteProgress: { progress: "bookorbit:600000" },
    latestRemoteProgress: { progress: "jellyfin:600000" }
  });
  assert.match(runResult.result.failed[0], /server position changed/);
  assert.equal(scenario.puts, 0);
  runResult = await run({ choice: "skip" });
  assert.equal(scenario.puts, 0);
  assert.equal(scenario.exports, 1);
  runResult = await run({ missing: true });
  assert.equal(runResult.result.uploaded, 1);
  assert.equal(runResult.choices, 0);
  runResult = await run({ missing404: true });
  assert.equal(runResult.result.uploaded, 1);
  assert.equal(runResult.choices, 0);
  runResult = await run({ malformed: true });
  assert.match(runResult.result.failed[0], /The sync server returned an invalid reading position/);
  assert.equal(scenario.puts, 0);
  runResult = await run({ remoteProgress: { progress: "bookorbit:1000000", percentage: 100 } });
  assert.match(runResult.result.failed[0], /The sync server returned an invalid reading position/);
  assert.equal(scenario.puts, 0);
  runResult = await run({ localProgress: { progress: "bookorbit:1000000" } });
  assert.match(runResult.result.failed[0], /The reader returned an invalid reading position/);
  assert.equal(scenario.gets, 0);
  runResult = await run({ same: true });
  assert.equal(runResult.result.unchanged, 1);
  assert.equal(scenario.puts, 0);
  for (const options of [{ localChanged: true }, { remoteChanged: true }, { choice: "server", saveFailure: true }]) {
    runResult = await run(options);
    assert.equal(runResult.result.failed.length, 1);
    assert.equal(scenario.puts, 0);
    assert.equal(runResult.result.downloaded, 0);
  }
  const shortLocal = local;
  local = { ...local, progress: "/body/DocFragment[1]/body/" + "section[1]/".repeat(300) + "p[2]/text().4" };
  runResult = await run();
  assert.equal(runResult.result.uploaded, 1);
  assert.equal(scenario.putBody.progress, local.progress);
  local = shortLocal;
  runResult = await run({ choice: "server", longRemote: true });
  assert.equal(runResult.result.downloaded, 1);
  await assert.rejects(run({ cancel: true }));
  assert.equal(scenario.puts, 0);
  assert(!commands.some((r) => r.op === "apply"));
  await assert.rejects(run({ unauthorized: true }), /rejected/);
  await assert.rejects(run({ unsupported: true }), /Update CrossInk/);
  assert.equal(fetches.length, 0);
  await assert.rejects(run({ corrupt: true }), /incomplete/);
  runResult = await run({ extras: true, choice: "skip" });
  assert.equal(runResult.result.statsSynced, true);
  assert.equal(runResult.result.clippingsSynced, true);
  assert.equal(runResult.result.failed.length, 0);
  assert.equal(scenario.relayResponses, 11);
  assert(commands.some((r) => r.op === "extras" && r.path === "/Unread.epub"));
  runResult = await run({ extras: true, syncOptions: { stats: false, clippings: true } });
  assert.equal(runResult.result.statsSynced, false);
  assert.equal(runResult.result.clippingsSynced, true);
  assert(!fetches.some(([url]) => url.includes("/stats/")));
  runResult = await run({ extras: true, syncOptions: { stats: false, clippings: false } });
  assert(!commands.some((r) => r.op === "extras" || r.op === "extras_books"));
  runResult = await run({ extras: true, extraListFailure: true });
  assert.equal(runResult.result.uploaded, 1);
  assert.equal(runResult.result.statsSynced, true);
  assert(runResult.result.failed.some((message) => message.includes("finish scanning books")));
  runResult = await run({ extras: true, extrasUnsupported: true });
  assert.equal(runResult.result.statsSynced, false);
  assert.equal(runResult.result.clippingsSynced, false);
  assert.equal(runResult.result.failed.length, 0);
  runResult = await run({ extras: true, extrasAuthFailure: true, syncOptions: { stats: true, clippings: false } });
  assert.equal(runResult.result.statsSynced, false);
  assert(runResult.result.failed.some((message) => message.includes("HTTP 401")));
  runResult = await run({ extras: true, accountMismatch: true });
  assert.equal(runResult.result.statsSynced, false);
  assert.equal(runResult.result.clippingsSynced, true);
  assert(runResult.result.failed.some((message) => message.includes("same server and username")));
  runResult = await run({ extras: true, relayBadCRC: true, syncOptions: { stats: true, clippings: false } });
  assert(runResult.result.failed.some((message) => message.includes("incomplete")));
  assert(scenario.relayAborted);
  assert(!fetches.some(([url]) => url.includes("/api/v1/")));
  runResult = await run({ extras: true, unsafeEndpoint: true, syncOptions: { stats: true, clippings: false } });
  assert(scenario.relayAborted);
  assert(!fetches.some(([url]) => url.includes("/api/v1/me")));
  await assert.rejects(run({ extras: true, cancelExtras: true }));
  assert(scenario.relayAborted);
  console.log(
    "USB extras checks passed (large UTF-8 clippings in both directions, global/daily/session stats, unread/XTC books, separate options, server compatibility/auth, account safety, CRC, endpoint allowlist and cancellation)."
  );
  console.log(
    "USB progress sync checks passed (MD5, framed UTF-8/CRC, authentication, both directions, conflicts, missing/matched, stale snapshots, save failure, cancel, old firmware, corruption)."
  );
} finally {
  await port.readable?.cancel().catch(() => {});
  rmSync(temp, { recursive: true, force: true });
}
