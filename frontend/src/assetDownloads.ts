import { sha256Fallback, validateDownloadedLanguage, type Template } from "./languageEditor";
import JSZip from "jszip";

export type AssetChannel = "stable" | "rc";
export type AssetKind = "hyphenation" | "translation";
export type AssetEntry = { code: string; name?: string; bytes: number; sha256: string; previous?: string };
export type AssetCatalog = {
  schema: 1;
  kind: AssetKind;
  channel: "stable" | "rc";
  revision: string;
  format: 1;
  requires: 0;
  notices: "notices.json";
  sources: "sources.json";
  source?: string;
  keyset?: string;
  entries: AssetEntry[];
};
export type CatalogResponse = { catalog: AssetCatalog; digest: string };
export const ASSET_REPOSITORY = "https://raw.githubusercontent.com/uxjulia/crossink-assets/main/assets/";
export const HYPHENATION_NAMES: Record<string, string> = {
  fr: "French",
  de: "German",
  ru: "Russian",
  es: "Spanish",
  it: "Italian",
  pl: "Polish",
  pt: "Portuguese",
  sv: "Swedish",
  uk: "Ukrainian"
};
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

export function parseCatalogResponse(
  value: unknown,
  kind: AssetKind,
  target?: Template,
  channel: AssetChannel = "stable"
): CatalogResponse {
  const response = value as CatalogResponse;
  const c = response?.catalog;
  if (
    !hash(response?.digest) ||
    !c ||
    c.schema !== 1 ||
    c.kind !== kind ||
    c.channel !== channel ||
    c.format !== 1 ||
    c.requires !== 0 ||
    typeof c.revision !== "string" ||
    !/^[a-f0-9]{40}$/.test(c.revision) ||
    c.notices !== "notices.json" ||
    c.sources !== "sources.json" ||
    !Array.isArray(c.entries) ||
    c.entries.length > (kind === "hyphenation" ? 9 : 48)
  )
    throw new Error("Unsupported asset catalog. Refresh after updating Inky.");
  if (
    kind === "translation" &&
    (!hash(c.source) ||
      !hash(c.keyset) ||
      (target && (c.source !== target.englishSourceSha256 || c.keyset !== target.keysetSha256)))
  )
    throw new Error("The catalog does not match the selected target source/string contract.");
  const codes = new Set<string>();
  for (const e of c.entries) {
    if (
      !e ||
      typeof e.code !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(e.code) ||
      codes.has(e.code.toLowerCase()) ||
      !Number.isInteger(e.bytes) ||
      e.bytes < 1 ||
      e.bytes > 262144 ||
      !hash(e.sha256) ||
      (e.previous !== undefined && (!hash(e.previous) || e.previous === e.sha256))
    )
      throw new Error("Invalid asset identity, size or digest.");
    codes.add(e.code.toLowerCase());
    if (
      kind === "hyphenation"
        ? !Object.hasOwn(HYPHENATION_NAMES, e.code)
        : (target && !target.languages.some((l) => l.code === e.code)) ||
          e.code === "EN" ||
          typeof e.name !== "string" ||
          !e.name ||
          new TextEncoder().encode(e.name).length > 95 ||
          /[\u0000-\u001f\u007f-\u009f]/.test(e.name)
    )
      throw new Error("Unsupported language in asset catalog.");
  }
  return response;
}

export function catalogQuery(target?: Template, channel: AssetChannel = "stable") {
  const params = new URLSearchParams({ channel });
  if (target) {
    params.set("source", target.englishSourceSha256);
    params.set("keyset", target.keysetSha256);
  }
  return params;
}

export function assetDownloadPath(response: CatalogResponse, entry: AssetEntry, target?: Template) {
  const params = catalogQuery(target, response.catalog.channel);
  params.set("digest", response.digest);
  return `/api/assets/${response.catalog.kind}/${response.catalog.revision}/${encodeURIComponent(entry.code)}?${params}`;
}

export async function readVerifiedAsset(
  response: Response,
  entry: AssetEntry,
  signal: AbortSignal,
  onProgress: (received: number) => void
): Promise<Uint8Array> {
  const size = response.headers.get("content-length");
  const encoding = response.headers.get("content-encoding");
  if ((!encoding || encoding === "identity") && size !== null && (!/^\d+$/.test(size) || Number(size) !== entry.bytes))
    throw new Error("Downloaded size does not match the selected asset.");
  return readVerifiedBody(response, entry.sha256, entry.bytes, signal, onProgress, entry.bytes);
}

async function readVerifiedBody(
  response: Response,
  digest: string,
  maxBytes: number,
  signal: AbortSignal,
  onProgress: (received: number) => void,
  expectedBytes?: number
): Promise<Uint8Array> {
  if (!response.ok || !response.body) throw new Error("Asset download failed. Please retry.");
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let offset = 0;
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (offset + value.length > maxBytes) throw new Error("Asset exceeds the expected size.");
      if (value.length) chunks.push(value);
      offset += value.length;
      onProgress(offset);
    }
    const data = new Uint8Array(offset);
    let position = 0;
    for (const chunk of chunks) {
      data.set(chunk, position);
      position += chunk.length;
    }
    if ((expectedBytes !== undefined && offset !== expectedBytes) || sha256Fallback(data) !== digest)
      throw new Error("Asset size or SHA-256 failed verification. No file was saved.");
    return data;
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function validateLanguageAsset(data: Uint8Array, entry: AssetEntry, target: Template) {
  let text: string;
  try {
    // Preserve a BOM so the restricted parser rejects it like firmware, rather
    // than silently removing bytes after their digest has been verified.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new Error("Language file is not valid UTF-8.");
  }
  validateDownloadedLanguage(text, target, entry.code, entry.name || "");
}

export function assetFilename(kind: AssetKind, entry: AssetEntry) {
  return kind === "hyphenation" ? `hyph-${entry.code}-with-sources.zip` : `${entry.code}.yaml`;
}

export const MAX_SOURCE_BUNDLE_WIRE_BYTES = 18 * 1024 * 1024;
const MAX_COMPANION_BYTES = 2 * 1024 * 1024;
type BundleFile = { path: string; bytes: number; sha256: string; data: string };

export async function readHyphenationBundle(
  response: Response,
  selected: CatalogResponse,
  entry: AssetEntry,
  signal: AbortSignal,
  onProgress: (received: number) => void
): Promise<Uint8Array> {
  const fail = (ok: unknown, message = "Incomplete or invalid pack/source bundle.") => {
    if (!ok) throw new Error(message);
  };
  const digest = response.headers.get("x-asset-body-sha256");
  fail(hash(digest));
  // Fetch returns decoded bytes. Proxies may omit Content-Length or report
  // the compressed size, so bound and hash the actual body instead.
  const wire = await readVerifiedBody(response, digest!, MAX_SOURCE_BUNDLE_WIRE_BYTES, signal, onProgress);
  const bundle = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(wire));
  fail(
    bundle?.schema === 1 &&
      bundle.kind === "hyphenation" &&
      bundle.revision === selected.catalog.revision &&
      bundle.code === entry.code &&
      bundle.catalogDigest === selected.digest &&
      Array.isArray(bundle.files) &&
      bundle.files.length >= 4 &&
      bundle.files.length <= 36
  );
  const prefix = `snapshots/${selected.catalog.revision}/`;
  const packPath = `hyph-${entry.code}.cphyph`;
  const catalogPath = prefix + `catalogs/${selected.catalog.channel}/hyphenation.json`;
  const content = new Map<string, Uint8Array>();
  const identities = new Map<string, BundleFile>();
  const names = new Set<string>();
  let total = 0;
  for (const file of bundle.files as BundleFile[]) {
    signal.throwIfAborted();
    fail(
      file &&
        typeof file.path === "string" &&
        file.path.length <= 240 &&
        /^[A-Za-z0-9_./-]+$/.test(file.path) &&
        file.path.split("/").every((p) => p && p !== "." && p !== "..") &&
        (file.path === packPath || file.path.startsWith(prefix)) &&
        !names.has(file.path.toLowerCase()) &&
        Number.isInteger(file.bytes) &&
        file.bytes > 0 &&
        file.bytes <= MAX_COMPANION_BYTES &&
        hash(file.sha256) &&
        typeof file.data === "string" &&
        file.data.length === 4 * Math.ceil(file.bytes / 3) &&
        /^[A-Za-z0-9+/]*={0,2}$/.test(file.data)
    );
    names.add(file.path.toLowerCase());
    total += file.bytes;
    fail(total <= 13 * 1024 * 1024);
    const data = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
    fail(
      data.length === file.bytes && sha256Fallback(data) === file.sha256,
      "Pack/source bundle file failed size or SHA-256 verification."
    );
    identities.set(file.path, file);
    content.set(file.path, data);
  }
  const pack = identities.get(packPath);
  fail(
    ![...names].some((name) =>
      name
        .split("/")
        .slice(1)
        .some((_, i) =>
          names.has(
            name
              .split("/")
              .slice(0, i + 1)
              .join("/")
          )
        )
    ),
    "Source bundle file/directory paths conflict."
  );
  fail(pack?.bytes === entry.bytes && pack?.sha256 === entry.sha256);
  const catalog = content.get(catalogPath);
  fail(catalog && catalog.length <= 8192 && sha256Fallback(catalog) === selected.digest);
  const included = parseCatalogResponse(
    { catalog: JSON.parse(new TextDecoder().decode(catalog)), digest: selected.digest },
    "hyphenation",
    undefined,
    selected.catalog.channel
  );
  fail(
    included.catalog.revision === selected.catalog.revision &&
      included.catalog.entries.some(
        (e) => e.code === entry.code && e.bytes === entry.bytes && e.sha256 === entry.sha256
      )
  );
  const expected = new Set([packPath, catalogPath, prefix + "notices.json", prefix + "sources.json"]);
  let companionBytes = 0;
  for (const name of ["notices.json", "sources.json"]) {
    const data = content.get(prefix + name);
    fail(data);
    const item = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data))?.hyphenation?.[entry.code];
    fail(item && Array.isArray(item.files) && item.files.length > 0 && item.files.length <= 16);
    if (name === "notices.json")
      fail(
        Array.isArray(item.licenses) &&
          item.licenses.length > 0 &&
          item.licenses.length <= 16 &&
          item.licenses.every((license: unknown) => typeof license === "string" && license) &&
          typeof item.licenseDeclaration === "string" &&
          item.licenseDeclaration
      );
    for (const ref of item.files) {
      fail(
        ref &&
          typeof ref.path === "string" &&
          ref.path.startsWith(prefix) &&
          ![prefix + "notices.json", prefix + "sources.json"].includes(ref.path) &&
          !ref.path.startsWith(prefix + "catalogs/") &&
          Number.isInteger(ref.bytes) &&
          ref.bytes > 0 &&
          ref.bytes <= MAX_COMPANION_BYTES &&
          hash(ref.sha256)
      );
      companionBytes += ref.bytes;
      fail(companionBytes <= 8 * 1024 * 1024);
      const actual = identities.get(ref.path);
      fail(
        actual && actual.bytes === ref.bytes && actual.sha256 === ref.sha256,
        "Required source or notice file is missing or changed."
      );
      expected.add(ref.path);
    }
  }
  fail(content.size === expected.size && [...content.keys()].every((name) => expected.has(name)));
  const zip = new JSZip();
  const options = { date: new Date("1980-01-01T00:00:00Z"), createFolders: false };
  for (const [name, data] of content) zip.file(name, data, options);
  zip.file(
    "README.txt",
    `CrossInk hyphenation pack with source and notices\n\nExtract this ZIP. Copy only ${packPath} to /.crosspoint/hyphenation/ on the reader, then explicitly Install or Update in Hyphenation Packs. Do not copy the ZIP as a pack. Preserve existing local edits; decline replacement unless intended.\n\nKeep this complete archive with the pack when sharing it. The snapshots/${selected.catalog.revision}/ directory contains the exact catalog, source/notice indexes and every file referenced for ${entry.code}, including any nested source archive. Other languages listed in the indexes are outside this selected download. Extract any nested source archive to inspect its source files; do not execute bundled scripts automatically.\n\nSelected code: ${entry.code}\nChannel: ${selected.catalog.channel}\nSnapshot: ${selected.catalog.revision}\nPack SHA-256: ${entry.sha256}\nPack bytes: ${entry.bytes}\nCatalog SHA-256: ${selected.digest}\n\nUpstream maintenance and license statements remain in the source files; CrossInk conversion support is separate from upstream maintenance.\n\nThis delivers declared source material; it does not establish legal clearance, device installation or activation.\n`,
    options
  );
  signal.throwIfAborted();
  const result = await zip.generateAsync({ type: "uint8array", compression: "STORE" }, () => signal.throwIfAborted());
  fail(result.length <= 16 * 1024 * 1024, "Portable ZIP exceeds its byte limit.");
  signal.throwIfAborted();
  return result;
}

export function saveAsset(data: Uint8Array, filename: string) {
  const url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: "application/octet-stream" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Let the browser consume the URL before releasing it (including Safari).
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
