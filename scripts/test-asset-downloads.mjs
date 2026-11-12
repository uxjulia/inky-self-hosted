#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(path.join(tmpdir(), "inky-assets-unit-"));
try {
  execFileSync(path.join(root, "frontend/node_modules/.bin/tsc"), [
    path.join(root, "frontend/src/assetDownloads.ts"),
    path.join(root, "frontend/src/vite-env.d.ts"),
    "--target",
    "ES2022",
    "--module",
    "ES2022",
    "--lib",
    "ES2022,DOM",
    "--skipLibCheck",
    "--esModuleInterop",
    "--moduleResolution",
    "node",
    "--outDir",
    temporary
  ]);
  writeFileSync(path.join(temporary, "package.json"), '{"type":"module"}');
  symlinkSync(path.join(root, "frontend/node_modules"), path.join(temporary, "node_modules"));
  const modulePath = path.join(temporary, "assetDownloads.js");
  writeFileSync(modulePath, readFileSync(modulePath, "utf8").replace('"./languageEditor"', '"./languageEditor.js"'));
  const m = await import(pathToFileURL(modulePath));
  const language = await import(pathToFileURL(path.join(temporary, "languageEditor.js")));
  const { default: JSZip } = await import(pathToFileURL(path.join(root, "frontend/node_modules/jszip/lib/index.js")));
  const sha = (data) => createHash("sha256").update(data).digest("hex");
  const bundleResponse = (data) =>
    new Response(data, {
      headers: {
        "content-length": String(data.length),
        "x-asset-body-sha256": sha(data)
      }
    });
  const target = await language.parseTemplate(
    readFileSync(path.join(root, "frontend/src/fixtures/language-template.json"), "utf8")
  );
  const text = readFileSync(
    path.join(
      root,
      "frontend/src/fixtures/translations",
      target.languages.find((l) => l.code === "DE").translation.sha256 + ".yaml"
    ),
    "utf8"
  );
  const bytes = new TextEncoder().encode(text);
  const entry = {
    code: "DE",
    name: target.languages.find((l) => l.code === "DE").name,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex")
  };
  m.validateLanguageAsset(bytes, entry, target);
  // Source/string compatibility allows a different display release label.
  m.validateLanguageAsset(bytes, entry, { ...target, firmwareVersion: "different label" });
  assert.throws(() => m.validateLanguageAsset(bytes, { ...entry, code: "FR" }, target), /identity/);
  assert.throws(() => m.validateLanguageAsset(new Uint8Array([0xff]), entry, target), /UTF-8/);
  assert.throws(() => m.validateLanguageAsset(new TextEncoder().encode("\ufeff" + text), entry, target), /Line 1/);
  for (const bad of [
    text + '\nSTR_SETTINGS_TITLE: "duplicate"\n',
    text.replace('_language_code: "DE"', '_language_code: "FR"'),
    text.replace("_template_source_sha256:", '_template_source_sha256: "wrong" #')
  ])
    assert.throws(() => m.validateLanguageAsset(new TextEncoder().encode(bad), entry, target));
  const fallback = text + '\nSTR_UNKNOWN_FUTURE_KEY: "ignored"\n';
  m.validateLanguageAsset(new TextEncoder().encode(fallback), entry, target);
  const knownActive = new Set(target.entries.filter((e) => e.active).map((e) => e.key));
  const parsedYaml = language.parseYaml(text, target, true);
  const existingUnknown = Object.keys(parsedYaml).filter((key) => !knownActive.has(key)).length;
  const atLimit =
    text +
    Array.from({ length: target.limits.unknownKeys - existingUnknown }, (_, i) => `\nSTR_FUTURE_${i}: "fallback"`).join(
      ""
    );
  m.validateLanguageAsset(new TextEncoder().encode(atLimit), entry, target);
  assert.throws(
    () => m.validateLanguageAsset(new TextEncoder().encode(atLimit + '\nSTR_ONE_TOO_MANY: "fallback"'), entry, target),
    /Too many/
  );
  const unsafe = text.replace(/^STR_NETWORKS_FOUND:.*$/m, 'STR_NETWORKS_FOUND: "%n"');
  m.validateLanguageAsset(new TextEncoder().encode(unsafe), entry, target);
  const catalog = {
    digest: "a".repeat(64),
    catalog: {
      schema: 1,
      kind: "translation",
      channel: "stable",
      revision: "b".repeat(40),
      format: 1,
      requires: 0,
      notices: "notices.json",
      sources: "sources.json",
      source: target.englishSourceSha256,
      keyset: target.keysetSha256,
      entries: [entry]
    }
  };
  assert.deepEqual(m.parseCatalogResponse(catalog, "translation", target), catalog);
  // Recipe IDs are opaque; compatibility comes from source/keyset, not Git history.
  const recipe = structuredClone(catalog);
  recipe.catalog.revision = createHash("sha256")
    .update("source + eligibility + history recipe")
    .digest("hex")
    .slice(0, 40);
  assert.deepEqual(m.parseCatalogResponse(recipe, "translation", target), recipe);
  assert(
    m.assetDownloadPath(recipe, entry, target).startsWith(`/api/assets/translation/${recipe.catalog.revision}/DE?`)
  );
  for (const kind of ["hyphenation", "translation"]) {
    const withdrawn = structuredClone(recipe);
    withdrawn.catalog.kind = kind;
    withdrawn.catalog.entries = [];
    if (kind === "hyphenation") {
      delete withdrawn.catalog.source;
      delete withdrawn.catalog.keyset;
    }
    assert.deepEqual(m.parseCatalogResponse(withdrawn, kind, target).catalog.entries, []);
  }
  assert.deepEqual(m.parseCatalogResponse(catalog, "translation"), catalog);
  assert.equal(m.catalogQuery().has("source"), false);
  const rcCatalog = structuredClone(catalog);
  rcCatalog.catalog.channel = "rc";
  assert.deepEqual(m.parseCatalogResponse(rcCatalog, "translation", undefined, "rc"), rcCatalog);
  assert(m.assetDownloadPath(rcCatalog, entry).includes("channel=rc"));
  for (const mutate of [
    (c) => c.catalog.entries.push(entry),
    (c) => (c.catalog.format = 2),
    (c) => (c.catalog.entries[0].code = "ZZ"),
    (c) => (c.catalog.source = "c".repeat(64)),
    (c) => (c.catalog.entries[0].name = "bad\u0080")
  ]) {
    const c = structuredClone(catalog);
    mutate(c);
    assert.throws(() => m.parseCatalogResponse(c, "translation", target));
  }
  assert(m.assetDownloadPath(catalog, entry, target).includes(catalog.digest));
  assert.equal(m.assetFilename("translation", entry), "DE.yaml");
  let progress = 0;
  assert.deepEqual(
    await m.readVerifiedAsset(new Response(bytes), entry, new AbortController().signal, (n) => (progress = n)),
    bytes
  );
  assert.equal(progress, entry.bytes);
  assert.deepEqual(
    await m.readVerifiedAsset(
      new Response(bytes, { headers: { "content-encoding": "gzip", "content-length": "123" } }),
      entry,
      new AbortController().signal,
      () => {}
    ),
    bytes
  );
  for (const bad of [bytes.slice(1), new Uint8Array(bytes.length), new Uint8Array(bytes.length + 1)])
    await assert.rejects(m.readVerifiedAsset(new Response(bad), entry, new AbortController().signal, () => {}));
  await assert.rejects(
    m.readVerifiedAsset(
      new Response(bytes, { headers: { "content-length": "1" } }),
      entry,
      new AbortController().signal,
      () => {}
    )
  );
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    m.readVerifiedAsset(new Response(bytes), entry, abort.signal, () => {}),
    /abort/i
  );
  const interrupted = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(bytes.slice(0, 10));
        c.error(new Error("offline"));
      }
    })
  );
  await assert.rejects(
    m.readVerifiedAsset(interrupted, entry, new AbortController().signal, () => {}),
    /offline/
  );
  const mid = new AbortController();
  await assert.rejects(
    m.readVerifiedAsset(new Response(bytes), entry, mid.signal, () => mid.abort()),
    /abort/i
  );
  // Cross-repository parity: optional immutable publisher snapshot, read only.
  const packEntry = { code: "fr", bytes: bytes.length, sha256: sha(bytes) };
  const packCatalog = { ...catalog.catalog, kind: "hyphenation", entries: [packEntry] };
  delete packCatalog.source;
  delete packCatalog.keyset;
  const packCatalogBytes = Buffer.from(JSON.stringify(packCatalog));
  const selectedPack = { catalog: packCatalog, digest: sha(packCatalogBytes) };
  const prefix = `snapshots/${packCatalog.revision}/`;
  const source = Buffer.from("exact derived source and notices fixture");
  const ref = { path: prefix + "source/derived.txt", bytes: source.length, sha256: sha(source) };
  const index = Buffer.from(
    JSON.stringify({
      hyphenation: { fr: { files: [ref], licenses: ["MIT"], licenseDeclaration: "Fixture declaration" } }
    })
  );
  const sourceFiles = {
    "hyph-fr.cphyph": bytes,
    [prefix + "catalogs/stable/hyphenation.json"]: packCatalogBytes,
    [prefix + "notices.json"]: index,
    [prefix + "sources.json"]: index,
    [ref.path]: source
  };
  const collection = {
    schema: 1,
    kind: "hyphenation",
    revision: packCatalog.revision,
    code: "fr",
    catalogDigest: selectedPack.digest,
    files: Object.entries(sourceFiles).map(([path, data]) => ({
      path,
      bytes: data.length,
      sha256: sha(data),
      data: Buffer.from(data).toString("base64")
    }))
  };
  const encode = (value) => Buffer.from(JSON.stringify(value));
  const packed = await m.readHyphenationBundle(
    bundleResponse(encode(collection)),
    selectedPack,
    packEntry,
    new AbortController().signal,
    () => {}
  );
  const archive = await JSZip.loadAsync(packed, { checkCRC32: true });
  for (const [name, data] of Object.entries(sourceFiles))
    assert.deepEqual(await archive.file(name).async("uint8array"), new Uint8Array(data));
  assert.match(await archive.file("README.txt").async("string"), /Copy only hyph-fr.cphyph/);
  assert.equal(m.assetFilename("hyphenation", packEntry), "hyph-fr-with-sources.zip");
  // Production proxies may omit Content-Length or keep the compressed size.
  // Fetch exposes decompressed bytes, which must still pass the body hash.
  for (const headers of [{}, { "content-encoding": "gzip", "content-length": "123" }, { "content-encoding": "br" }]) {
    const wire = encode(collection);
    const result = await m.readHyphenationBundle(
      new Response(wire, { headers: { ...headers, "x-asset-body-sha256": sha(wire) } }),
      selectedPack,
      packEntry,
      new AbortController().signal,
      () => {}
    );
    assert.deepEqual(result, packed);
  }
  const wire = encode(collection);
  const server = createServer((request, response) => {
    const compressed = request.url === "/gzip";
    const body = compressed ? gzipSync(wire) : wire;
    response.setHeader("x-asset-body-sha256", sha(wire));
    if (compressed) {
      response.setHeader("content-encoding", "gzip");
      response.setHeader("content-length", String(body.length));
    }
    response.write(body.subarray(0, 20));
    response.end(body.subarray(20));
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    for (const route of ["/gzip", "/chunked"]) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`);
      if (route === "/chunked") assert.equal(response.headers.get("content-length"), null);
      else assert.notEqual(Number(response.headers.get("content-length")), wire.length);
      assert.deepEqual(
        await m.readHyphenationBundle(response, selectedPack, packEntry, new AbortController().signal, () => {}),
        packed
      );
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const response of [
    new Response(wire),
    new Response(wire, { headers: { "x-asset-body-sha256": "f".repeat(64) } }),
    new Response(wire.subarray(1), { headers: { "x-asset-body-sha256": sha(wire) } })
  ]) {
    await assert.rejects(
      m.readHyphenationBundle(response, selectedPack, packEntry, new AbortController().signal, () => {})
    );
  }
  let oversizedCancelled = false;
  const oversized = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(m.MAX_SOURCE_BUNDLE_WIRE_BYTES + 1));
      },
      cancel() {
        oversizedCancelled = true;
      }
    }),
    { headers: { "content-length": "1", "x-asset-body-sha256": sha(wire) } }
  );
  await assert.rejects(
    m.readHyphenationBundle(oversized, selectedPack, packEntry, new AbortController().signal, () => {}),
    /exceeds/
  );
  assert(oversizedCancelled, "Oversized streams must be cancelled before reading further");
  console.log("Verified real gzip/chunked HTTP downloads; missing hashes, damaged and oversized bodies reject.");
  for (const mutate of [
    (c) => c.files.pop(),
    (c) => c.files.push(c.files[0]),
    (c) => (c.files[0].data = Buffer.alloc(c.files[0].bytes).toString("base64")),
    (c) => (c.catalogDigest = "f".repeat(64)),
    (c) => (c.files[c.files.length - 1].path = prefix + "../escape.txt"),
    (c) => (c.files[c.files.length - 1].path = prefix + "unexpected.txt"),
    (c) => (c.files.find((f) => f.path.endsWith("sources.json")).bytes = 2 * 1024 * 1024 + 1),
    (c) => c.files.push({ ...c.files.at(-1), path: c.files.at(-1).path + "/child.txt" })
  ]) {
    const bad = structuredClone(collection);
    mutate(bad);
    await assert.rejects(
      m.readHyphenationBundle(
        bundleResponse(encode(bad)),
        selectedPack,
        packEntry,
        new AbortController().signal,
        () => {}
      )
    );
  }
  const cancelledBundle = new AbortController();
  await assert.rejects(
    m.readHyphenationBundle(bundleResponse(encode(collection)), selectedPack, packEntry, cancelledBundle.signal, () =>
      cancelledBundle.abort()
    ),
    /abort/i
  );
  console.log(
    "Portable ZIP contains exact pack, derived source, indexes and README; incomplete, changed, unsafe and cancelled bundles reject."
  );
  const cancelDuringZip = new AbortController();
  const generate = JSZip.prototype.generateAsync;
  let generationStarted = false;
  JSZip.prototype.generateAsync = function (options, onUpdate) {
    generationStarted = true;
    return generate.call(this, options, (progress) => {
      cancelDuringZip.abort();
      onUpdate(progress);
    });
  };
  try {
    await assert.rejects(
      m.readHyphenationBundle(
        bundleResponse(encode(collection)),
        selectedPack,
        packEntry,
        cancelDuringZip.signal,
        () => {}
      ),
      /abort/i
    );
    assert(generationStarted, "Cancellation must happen during ZIP generation");
  } finally {
    JSZip.prototype.generateAsync = generate;
  }
  if (process.env.INKY_ASSET_SNAPSHOT) {
    const snapshot = process.env.INKY_ASSET_SNAPSHOT;
    if (process.env.INKY_ASSET_BUNDLES) {
      const rawCatalog = readFileSync(path.join(snapshot, "catalogs/stable/hyphenation.json"));
      const selected = { catalog: JSON.parse(rawCatalog), digest: sha(rawCatalog) };
      for (const entry of selected.catalog.entries) {
        const raw = readFileSync(path.join(process.env.INKY_ASSET_BUNDLES, entry.code + ".json"));
        const zipBytes = await m.readHyphenationBundle(
          bundleResponse(raw),
          selected,
          entry,
          new AbortController().signal,
          () => {}
        );
        const zip = await JSZip.loadAsync(zipBytes, { checkCRC32: true });
        for (const file of JSON.parse(raw).files) {
          const delivered = await zip.file(file.path).async("uint8array");
          assert.equal(delivered.length, file.bytes);
          assert.equal(sha(delivered), file.sha256);
        }
        writeFileSync(path.join(process.env.INKY_ASSET_BUNDLES, m.assetFilename("hyphenation", entry)), zipBytes);
      }
      console.log(
        `All ${selected.catalog.entries.length} actual portable ZIPs contain the matching pack and complete declared companion closure.`
      );
    }
    const template = await language.parseTemplate(
      readFileSync(path.join(snapshot, "editor/language-template.json"), "utf8")
    );
    const c = JSON.parse(readFileSync(path.join(snapshot, "catalogs/stable/translation.json"), "utf8"));
    m.parseCatalogResponse({ catalog: c, digest: "a".repeat(64) }, "translation", template);
    let oldTemplate;
    if (process.env.INKY_INCOMPATIBLE_ASSET_SNAPSHOT) {
      oldTemplate = await language.parseTemplate(
        readFileSync(path.join(process.env.INKY_INCOMPATIBLE_ASSET_SNAPSHOT, "editor/language-template.json"), "utf8")
      );
      assert.notEqual(oldTemplate.englishSourceSha256, template.englishSourceSha256);
      assert.notEqual(oldTemplate.keysetSha256, template.keysetSha256);
      for (const incompatible of [
        oldTemplate,
        { ...template, englishSourceSha256: oldTemplate.englishSourceSha256 },
        { ...template, keysetSha256: oldTemplate.keysetSha256 }
      ])
        assert.throws(
          () => m.parseCatalogResponse({ catalog: c, digest: "a".repeat(64) }, "translation", incompatible),
          /source\/string contract/
        );
    }
    for (const e of c.entries) {
      const payload = new Uint8Array(readFileSync(path.join(snapshot, "translation", e.sha256 + ".yaml")));
      const verified = await m.readVerifiedAsset(new Response(payload), e, new AbortController().signal, () => {});
      m.validateLanguageAsset(verified, e, template);
      if (oldTemplate) assert.throws(() => m.validateLanguageAsset(verified, e, oldTemplate), /source|keyset/i);
    }
    console.log(
      `Cross-repository parity: ${c.entries.length} normalized YAML assets passed exact size/hash and target validation.`
    );
    if (oldTemplate)
      console.log(
        `Old source/keyset catalogs rejected; all ${c.entries.length} payloads rejected with the old target.`
      );
  }
  if (process.env.INKY_GITHUB_ASSET_ROOT) {
    for (const channel of ["stable", "rc"]) {
      const data = readFileSync(path.join(process.env.INKY_GITHUB_ASSET_ROOT, "catalogs", channel, "hyphenation.json"));
      const selected = m.parseCatalogResponse(
        { catalog: JSON.parse(data), digest: sha(data) },
        "hyphenation",
        undefined,
        channel
      );
      for (const entry of selected.catalog.entries) {
        const wire = readFileSync(path.join(process.env.INKY_GITHUB_BUNDLES, channel, entry.code + ".json"));
        await m.readHyphenationBundle(bundleResponse(wire), selected, entry, new AbortController().signal, () => {});
      }
      console.log(`Verified all actual GitHub ${channel} hyphenation bundles in the browser consumer.`);
    }
  }
  console.log(
    "Asset download tests passed: compatibility, YAML fallback/identity, malformed catalog, exact bytes/hash, interrupted/cancelled/retry-safe reads."
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
