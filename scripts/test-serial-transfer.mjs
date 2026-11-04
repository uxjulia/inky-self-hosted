#!/usr/bin/env node
// Exercise the real upload protocol against a simulated reader, without USB hardware.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(path.join(tmpdir(), "inky-serial-test-"));
globalThis.window = globalThis;
const encode = (text) => new TextEncoder().encode(text);
let scenario = 0;

async function check({
  listing = "END\n",
  header = true,
  approve = true,
  expectedError,
  expectedPrompt,
  confirm = true
}) {
  const module = await import(`${pathToFileURL(path.join(temporary, "serialTransfer.js")).href}?case=${scenario++}`);
  let input;
  let phase = "command";
  let size = 0;
  let received = 0;
  const writes = [];
  const prompts = [];
  const commands = [];
  const reply = (text) => input.enqueue(encode(text));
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
            received += bytes.length;
            input.enqueue(new Uint8Array([6]));
            if (received === size) phase = "checksum";
            return;
          }
          if (phase === "checksum") {
            reply("OK\n");
            phase = "command";
            return;
          }
          const command = String.fromCharCode(bytes[4]);
          commands.push(command);
          const length = bytes[5] | (bytes[6] << 8);
          const filename = new TextDecoder().decode(bytes.slice(7, 7 + length));
          if (command === "K") return reply("OK\n");
          if (command === "A") return reply((header ? "DIR:/.crosspoint/languages\n" : "") + listing);
          assert.equal(command, "W");
          writes.push(filename);
          size = new DataView(bytes.buffer, bytes.byteOffset + 7 + length, 4).getUint32(0, true);
          phase = "payload";
          reply("READY\n");
        }
      });
    },
    async close() {
      this.readable = null;
      this.writable = null;
    }
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { serial: { getPorts: async () => [port] } }
  });
  const upload = module.sendBlobToSerialDevice(
    new Blob(['_language_code: "ES"\n']),
    "es.yaml",
    "/.crosspoint/languages",
    undefined,
    undefined,
    undefined,
    confirm
      ? async (filename) => {
          prompts.push(filename);
          assert.equal(writes.length, 0, "must ask before starting a file write");
          return approve;
        }
      : undefined
  );
  try {
    if (expectedError) {
      await assert.rejects(upload, expectedError);
      assert.deepEqual(writes, [], "failed checks and cancellation must not write");
    } else {
      const result = await upload;
      assert.equal(result.filename, "es.yaml");
      assert.deepEqual(writes, ["/sdcard/.crosspoint/languages/es.yaml"]);
    }
    assert.deepEqual(prompts, expectedPrompt ? [expectedPrompt] : []);
    assert.equal(commands.includes("A"), confirm, "existing callers keep their original behavior");
  } finally {
    try {
      input.close();
    } catch {
      /* error cleanup already closed the stream */
    }
  }
}

try {
  execFileSync(path.join(root, "frontend/node_modules/.bin/tsc"), [
    path.join(root, "frontend/src/serialTransfer.ts"),
    "--target",
    "ES2022",
    "--module",
    "ES2022",
    "--lib",
    "ES2022,DOM",
    "--skipLibCheck",
    "--outDir",
    temporary
  ]);
  writeFileSync(path.join(temporary, "package.json"), '{"type":"module"}');
  await check({});
  await check({ listing: "f|spanish.yaml|123|0\nEND\n" });
  await check({ listing: "f|es.yaml|123|0\nEND\n", expectedPrompt: "es.yaml" });
  await check({ listing: "f|ES.YAML|123|0\nEND\n", expectedPrompt: "ES.YAML" });
  await check({
    listing: "f|es.yaml|123|0\nEND\n",
    expectedPrompt: "es.yaml",
    approve: false,
    expectedError: /USB send canceled/
  });
  await check({ listing: "d|es.yaml\nEND\n", expectedError: /folder named es.yaml/ });
  await check({ listing: "ERR:list_failed\n", expectedError: /ERR:list_failed/ });
  await check({ listing: "f|es.yaml\nEND\n", expectedError: /Incomplete file listing/ });
  await check({ listing: "f|../es.yaml|123|0\nEND\n", expectedError: /Invalid filename/ });
  await check({ header: false, expectedError: /Could not verify/ });
  await check({ listing: "f|other.yaml|123|0\n".repeat(1000) + "END\n", expectedError: /file list was incomplete/ });
  await check({ confirm: false });
  console.log("Serial overwrite checks passed (12 cases).");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
