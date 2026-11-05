#!/usr/bin/env node
// Compile only the pure browser contract module; no test-runner dependency needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, webcrypto } from "node:crypto";
globalThis.crypto ||= webcrypto;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(path.join(tmpdir(), "inky-language-unit-"));
try {
  execFileSync(path.join(root, "frontend/node_modules/.bin/tsc"), [
    path.join(root, "frontend/src/languageEditor.ts"),
    path.join(root, "frontend/src/vite-env.d.ts"),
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
  const m = await import(pathToFileURL(path.join(temporary, "languageEditor.js")).href);
  const text = readFileSync(path.join(root, "frontend/src/fixtures/language-template.json"), "utf8");
  for (const [value, expected] of [
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    ]
  ])
    assert.equal(m.sha256Fallback(new TextEncoder().encode(value)), expected);
  for (const value of ["Español 界\n", "STR_FIRST\nSTR_SECOND\n", "x".repeat(100000)]) {
    const expected = createHash("sha256").update(value).digest("hex");
    assert.equal(m.sha256Fallback(new TextEncoder().encode(value)), expected);
    assert.equal(await m.sha256(value), expected);
  }
  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
  assert.equal(await m.sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  await m.parseTemplate(text); // fixture/upload path works on HTTP LAN origins too
  Object.defineProperty(globalThis, "crypto", { value: originalCrypto, configurable: true });
  const template = await m.parseTemplate(text);
  const english = m.createEnglishLanguage(template);
  assert.equal(english.code, "EN-CUSTOM");
  assert.equal(english.name, "English (custom)");
  assert.equal(english.keyboard, "EN");
  assert.equal(english.direction, "ltr");
  assert.equal(english.values.STR_SETTINGS_TITLE, template.entries.find((e) => e.key === "STR_SETTINGS_TITLE").english);
  assert.equal(Object.keys(english.values).length, template.entries.length);
  assert.deepEqual(m.validateLanguage(english, template), []);
  assert.equal(m.cacheBytes(english, template), 256);
  english.values.STR_SETTINGS_TITLE = "My settings";
  assert.deepEqual(m.importLanguage(m.exportLanguage(english, template), template), english);
  assert.notEqual(m.createEnglishLanguage(template).values.STR_SETTINGS_TITLE, "My settings");
  const language = {
    code: "ZZ",
    name: "Inky integration",
    direction: "ltr",
    keyboard: "EN",
    values: {
      STR_SETTINGS_TITLE: "ZZ Settings",
      STR_BROWSE_FILES: "ZZ Browse Files",
      STR_CONTINUE_READING: 'ZZ continue\n"Quoted" \\ slash\ttab',
      STR_NETWORKS_FOUND: "ZZ " + template.entries.find((e) => e.key === "STR_NETWORKS_FOUND").english
    }
  };
  assert.deepEqual(m.validateLanguage(language, template), []);
  const exported = m.exportLanguage(language, template);
  assert.deepEqual(m.importLanguage(exported, template), language);
  assert.match(exported, /_template_keyset_sha256:/);
  assert(!exported.includes("STR_EMPTY_CHAPTER:"));
  assert.equal(m.safeFilename("../../Unsafe"), "------unsafe.yaml");
  assert.equal(m.safeFilename("CON"), "language-con.yaml");
  assert.equal(m.safeFilename("LPT1"), "language-lpt1.yaml");
  assert.deepEqual(m.formatSignature("%*.*zu %% %lld %s"), [1, 1, 50, 33, 5]);
  for (const invalid of ["%n", "%1$s", "%1025s", "%.129f", "%", "%" + "d".repeat(1) + "%d".repeat(32)])
    assert.equal(m.formatSignature(invalid), null);
  assert.deepEqual(m.formatSignature("100% done"), [1]); // firmware treats this as % d on a formatted key
  const bad = structuredClone(language);
  bad.values.STR_NETWORKS_FOUND = "%n";
  assert(m.validateLanguage(bad, template).some((e) => e.includes("placeholders") && e.includes("(%zu)")));
  for (const control of ["\u0001", "\u000b", "\u001f", "\u0000", "\r", "\ud800"]) {
    const item = structuredClone(language);
    item.values.STR_SETTINGS_TITLE = control;
    assert(m.validateLanguage(item, template).length > 0);
    assert.throws(() => m.importLanguage(exported + `STR_CROSSINK: "${control}"\n`, template));
  }
  assert.throws(() => m.importLanguage(exported + 'STR_SETTINGS_TITLE: "duplicate"\n', template), /Duplicate/);
  assert.throws(() => m.importLanguage(exported + 'STR_NOT_A_REAL_KEY: "value"\n', template), /Unsupported string/);
  assert.throws(() => m.importLanguage(exported + '_language_name: "late"\n', template), /Duplicate|Metadata/);
  assert.throws(() => m.importLanguage(exported.replace("ZZ Settings", "\\u0041"), template), /double-quoted/);
  assert.throws(
    () =>
      m.importLanguage(
        exported.replace(
          '_template_keyset_sha256: "' + template.keysetSha256,
          '_template_keyset_sha256: "' + "0".repeat(64)
        ),
        template
      ),
    /different template/
  );
  const oversized = structuredClone(language);
  oversized.values.STR_SETTINGS_TITLE = "界".repeat(700);
  assert(m.validateLanguage(oversized, template).some((e) => e.includes("2,047")));
  const tooLarge = structuredClone(language);
  for (const e of template.entries.filter((e) => e.active && !e.formatted).slice(0, 100))
    tooLarge.values[e.key] = "x".repeat(1000);
  assert(m.validateLanguage(tooLarge, template).some((e) => e.includes("64 KiB")));
  const equalEnglish = {
    ...language,
    values: { STR_SETTINGS_TITLE: template.entries.find((e) => e.key === "STR_SETTINGS_TITLE").english }
  };
  assert.equal(m.cacheBytes(equalEnglish, template), 256);
  const inactive = template.entries.find((e) => !e.active);
  if (inactive)
    assert.equal(m.cacheBytes({ ...language, values: { [inactive.key]: "unused translation" } }, template), 256);
  assert.throws(
    () => m.importLanguage(exported.replace('_language_code: "ZZ"', '_language_code: "EN"'), template),
    /reserved/
  );
  const broken = JSON.parse(text);
  broken.entries[0].key = broken.entries[1].key;
  await assert.rejects(m.parseTemplate(JSON.stringify(broken)), /duplicate/);
  const checksum = JSON.parse(text);
  checksum.keysetSha256 = "0".repeat(64);
  await assert.rejects(m.parseTemplate(JSON.stringify(checksum)), /checksum/);
  await assert.rejects(m.readBounded(new Response("12345"), 4), /large/);
  await assert.rejects(m.readBounded(new Response(new Uint8Array([0xff])), 4), /encoded/);
  const sourceFiles = Object.fromEntries(
    template.languages
      .filter((item) => item.translation)
      .map((item) => [
        item.code,
        readFileSync(path.join(root, "frontend/src/fixtures", item.translation.filename), "utf8")
      ])
  );
  for (const [code, settings] of [
    ["ES", "Ajustes"],
    ["FR", "Réglages"]
  ]) {
    const existing = await m.parseExistingLanguage(sourceFiles[code], template, code);
    assert.equal(existing.values.STR_SETTINGS_TITLE, settings);
    assert.equal(existing.code, code);
    assert.equal(existing.values.STR_AM, undefined); // truly missing, not English-prefilled
    assert.deepEqual(m.validateLanguage(existing, template), []);
    assert.deepEqual(m.importLanguage(m.exportLanguage(existing, template), template), existing);
  }
  await assert.rejects(m.parseExistingLanguage(sourceFiles.ES + "# changed\n", template, "ES"), /checksum/);
  const pinVariant = async (textValue) => {
    const variant = structuredClone(template);
    const translation = variant.languages.find((item) => item.code === "ES").translation;
    translation.sha256 = await m.sha256(textValue);
    translation.filename = `translations/${translation.sha256}.yaml`;
    return variant;
  };
  for (const [from, to, error] of [
    [template.sourceCommit, "0".repeat(40), /snapshot/],
    [template.firmwareVersion, "another-release", /snapshot/],
    [template.keysetSha256, "0".repeat(64), /snapshot/],
    ['_language_code: "ES"', '_language_code: "FR"', /identity/],
    ['_language_name: "Español"', '_language_name: "Another name"', /identity/]
  ]) {
    const changed = sourceFiles.ES.replace(from, to);
    await assert.rejects(m.parseExistingLanguage(changed, await pinVariant(changed), "ES"), error);
  }
  const legacy = structuredClone(template);
  for (const item of legacy.languages) delete item.translation;
  await m.parseTemplate(JSON.stringify(legacy));
  await assert.rejects(m.fetchExistingLanguage(legacy, "ES"), /unavailable/);
  for (const filename of [
    "../private.yaml",
    "https://example.com/translation.yaml",
    "translations/" + "0".repeat(64) + ".yaml"
  ]) {
    const invalid = structuredClone(template);
    invalid.languages.find((item) => item.code === "ES").translation.filename = filename;
    await assert.rejects(m.parseTemplate(JSON.stringify(invalid)), /metadata/);
  }
  const originalFetch = globalThis.fetch;
  let fetchedUrl, fetchedOptions;
  globalThis.fetch = async (url, options) => {
    fetchedUrl = url;
    fetchedOptions = options;
    return new Response(sourceFiles.ES);
  };
  assert.equal((await m.fetchExistingLanguage(template, "ES")).values.STR_SETTINGS_TITLE, "Ajustes");
  assert.equal(
    fetchedUrl,
    new URL(template.languages.find((item) => item.code === "ES").translation.filename, m.TEMPLATE_URL).href
  );
  assert.equal(fetchedOptions.credentials, "omit");
  assert.equal(fetchedOptions.referrerPolicy, "no-referrer");
  assert.equal(fetchedOptions.cache, "no-cache");
  globalThis.fetch = async () => new Response("", { status: 404 });
  await assert.rejects(m.fetchExistingLanguage(template, "ES"), /HTTP 404/);
  globalThis.fetch = async () => new Response(new Uint8Array([0xff]));
  await assert.rejects(m.fetchExistingLanguage(template, "ES"), /encoded/);
  globalThis.fetch = async () => new Response("x".repeat(template.limits.sourceBytes + 1));
  await assert.rejects(m.fetchExistingLanguage(template, "ES"), /large/);
  globalThis.fetch = (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  const cancelled = new AbortController();
  const pendingLoad = m.fetchExistingLanguage(template, "ES", cancelled.signal);
  cancelled.abort();
  await assert.rejects(pendingLoad, /stopped or timed out/);
  globalThis.fetch = originalFetch;

  let options;
  globalThis.fetch = async (_url, init) => {
    options = init;
    return new Response(text);
  };
  assert.equal((await m.fetchTemplate()).keysetSha256, template.keysetSha256);
  assert.equal(options.credentials, "omit");
  assert.equal(options.referrerPolicy, "no-referrer");
  globalThis.fetch = async () => new Response("", { status: 404 });
  await assert.rejects(m.fetchTemplate(), /HTTP 404/);
  globalThis.fetch = originalFetch;
  writeFileSync("/tmp/inky-language-export.yaml", exported);
  console.log(
    `Language editor contract tests passed (${template.entries.length} keys). Actual serializer fixture: /tmp/inky-language-export.yaml`
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
