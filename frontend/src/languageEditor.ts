// CrossInk flat YAML v1. Keep this parser/validator aligned with the published contract.
export const CUSTOM_TEMPLATE_URL = import.meta.env?.VITE_INKY_LANGUAGE_TEMPLATE_URL?.trim();
export const TEMPLATE_URL =
  CUSTOM_TEMPLATE_URL ||
  "https://raw.githubusercontent.com/uxjulia/CrossInk/main/docs/languages/template/language-template.json";
export const MAX_BUNDLE_BYTES = 1024 * 1024;
export type Entry = { key: string; english: string; formatted: boolean; signature: number[] | null; active: boolean };
export type ExistingLanguage = {
  code: string;
  name: string;
  translation?: { filename: string; sha256: string; omittedKeys: number };
};
export type Template = {
  schemaVersion: 1;
  format: "CrossInk flat YAML v1";
  firmwareVersion: string;
  sourceCommit: string;
  status: "release-build" | "local-fixture";
  englishSourceSha256: string;
  keysetSha256: string;
  template: { filename: string; sha256: string };
  limits: {
    sourceBytes: number;
    lineBytes: number;
    keyBytes: number;
    unknownKeys: number;
    codeBytes: number;
    nameBytes: number;
    cacheBytes: number;
    cacheHeaderBytes: number;
    cacheRecordBytes: number;
    maxKeys: number;
    printfArgs: number;
    printfWidth: number;
    printfPrecision: number;
  };
  languages: ExistingLanguage[];
  entries: Entry[];
};
export type Language = {
  code: string;
  name: string;
  direction: "ltr" | "rtl";
  keyboard: string;
  values: Record<string, string>;
};
export const EMPTY_LANGUAGE: Language = { code: "", name: "", direction: "ltr", keyboard: "EN", values: {} };
export function createEnglishLanguage(template: Template): Language {
  return {
    ...EMPTY_LANGUAGE,
    code: "EN-CUSTOM",
    name: "English (custom)",
    values: Object.fromEntries(template.entries.map((entry) => [entry.key, entry.english]))
  };
}
const encoder = new TextEncoder();
export function bytes(value: string) {
  return encoder.encode(value).length;
}
function validText(value: string) {
  // TextEncoder replaces isolated surrogates; reject them before that can silently change user text.
  return (
    !/[\u0000-\u0008\u000b-\u001f]/.test(value) &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
  );
}
// SHA-256 compression from FIPS 180-4, sections 4.2.2 and 6.2.
// Needed on plain HTTP LAN installs where Web Crypto is unavailable.
export function sha256Fallback(input: Uint8Array): string {
  const constants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
    0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
    0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
    0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2
  ];
  const state = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const padded = new Uint8Array(Math.ceil((input.length + 9) / 64) * 64);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(input.length / 0x20000000));
  view.setUint32(padded.length - 4, (input.length * 8) >>> 0);
  const words = new Uint32Array(64);
  const rotate = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = words[i - 15],
        b = words[i - 2];
      words[i] =
        (words[i - 16] +
          (rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3)) +
          words[i - 7] +
          (rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10))) >>>
        0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const first =
        (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + constants[i] + words[i]) >>> 0;
      const second = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + first) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) >>> 0;
    }
    for (const [i, value] of [a, b, c, d, e, f, g, h].entries()) state[i] = (state[i] + value) >>> 0;
  }
  return state.map((value) => value.toString(16).padStart(8, "0")).join("");
}
export async function sha256(value: string) {
  const input = encoder.encode(value);
  if (!globalThis.crypto?.subtle) return sha256Fallback(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function formatSignature(text: string): number[] | null {
  const signature: number[] = [];
  const arg = (value: number) => {
    if (signature.length === 32) return false;
    signature.push(value);
    return true;
  };
  let i = 0;
  while (i < text.length) {
    if (text[i++] !== "%") continue;
    if (text[i] === "%") {
      i++;
      continue;
    }
    while (i < text.length && "-+ #0".includes(text[i])) i++;
    if (text[i] === "*") {
      if (!arg(1)) return null;
      i++;
    } else {
      let width = "";
      while (/\d/.test(text[i] || "x")) width += text[i++];
      if (Number(width) > 1024) return null;
    }
    if (text[i] === ".") {
      i++;
      if (text[i] === "*") {
        if (!arg(1)) return null;
        i++;
      } else {
        let precision = "";
        while (/\d/.test(text[i] || "x")) precision += text[i++];
        if (Number(precision) > 128) return null;
      }
    }
    let length = 0;
    const c = text[i];
    if (c === "h" || c === "l") {
      i++;
      length = c === "h" ? 1 : 3;
      if (text[i] === c) {
        i++;
        length++;
      }
    } else if (c && "jztL".includes(c)) {
      length = { j: 5, z: 6, t: 7, L: 8 }[c as "j" | "z" | "t" | "L"];
      i++;
    }
    const conversion = text[i++];
    if (!conversion) return null;
    const type = "di".includes(conversion)
      ? 1
      : "ouxX".includes(conversion)
        ? 2
        : "aAeEfFgG".includes(conversion)
          ? 3
          : conversion === "c"
            ? 4
            : conversion === "s"
              ? 5
              : conversion === "p"
                ? 6
                : 0;
    if (!type || !arg(type + length * 8)) return null;
  }
  return signature;
}
function sameSignature(a: number[] | null, b: number[] | null) {
  return a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b);
}
const EXPECTED_LIMITS: Template["limits"] = {
  sourceBytes: 262144,
  lineBytes: 2047,
  keyBytes: 127,
  unknownKeys: 256,
  codeBytes: 31,
  nameBytes: 95,
  cacheBytes: 65536,
  cacheHeaderBytes: 256,
  cacheRecordBytes: 18,
  maxKeys: 2048,
  printfArgs: 32,
  printfWidth: 1024,
  printfPrecision: 128
};
export async function parseTemplate(text: string): Promise<Template> {
  if (bytes(text) > MAX_BUNDLE_BYTES) throw new Error("Template bundle exceeds 1 MiB.");
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object") throw new Error("Unsupported or invalid CrossInk template contract.");
  const t = parsed as Template;
  const hex = (value: unknown, length: number) =>
    typeof value === "string" && new RegExp(`^[a-f0-9]{${length}}$`).test(value);
  if (
    t.schemaVersion !== 1 ||
    t.format !== "CrossInk flat YAML v1" ||
    !["release-build", "local-fixture"].includes(t.status) ||
    typeof t.firmwareVersion !== "string" ||
    !t.firmwareVersion ||
    bytes(t.firmwareVersion) > 128 ||
    !validText(t.firmwareVersion) ||
    /[\n\t]/.test(t.firmwareVersion) ||
    !hex(t.sourceCommit, 40) ||
    !hex(t.englishSourceSha256, 64) ||
    !hex(t.keysetSha256, 64) ||
    t.template?.filename !== "english_template.yaml" ||
    !hex(t.template.sha256, 64) ||
    !t.limits ||
    Object.entries(EXPECTED_LIMITS).some(([key, value]) => t.limits[key as keyof Template["limits"]] !== value) ||
    !Array.isArray(t.entries) ||
    !t.entries.length ||
    t.entries.length > 2048 ||
    !Array.isArray(t.languages)
  ) {
    throw new Error("Unsupported or invalid CrossInk template contract.");
  }
  const keys = new Set<string>();
  for (const e of t.entries) {
    if (
      !e ||
      typeof e.key !== "string" ||
      !/^STR_[A-Za-z0-9_]+$/.test(e.key) ||
      bytes(e.key) > 127 ||
      keys.has(e.key) ||
      typeof e.english !== "string" ||
      !validText(e.english) ||
      typeof e.active !== "boolean" ||
      typeof e.formatted !== "boolean" ||
      (e.formatted ? !sameSignature(e.signature, formatSignature(e.english)) : e.signature !== null)
    ) {
      throw new Error("Invalid or duplicate template string contract.");
    }
    keys.add(e.key);
  }
  if ((await sha256(t.entries.map((e) => e.key).join("\n") + "\n")) !== t.keysetSha256)
    throw new Error("Template keyset checksum does not match.");
  if (
    t.languages.length > 256 ||
    t.languages.some(
      (l) =>
        !l ||
        typeof l.code !== "string" ||
        !validCode(l.code) ||
        l.code !== l.code.toUpperCase() ||
        typeof l.name !== "string" ||
        !validText(l.name) ||
        !l.name ||
        /[\n\t]/.test(l.name) ||
        bytes(l.name) > 95 ||
        (l.translation !== undefined && (!validTranslationDescriptor(l.translation) || l.code === "EN"))
    )
  )
    throw new Error("Invalid template language metadata.");
  if (new Set(t.languages.map((language) => language.code)).size !== t.languages.length)
    throw new Error("Duplicate template language identity.");
  return t;
}
export function validTranslationDescriptor(value: ExistingLanguage["translation"]): boolean {
  return Boolean(
    value &&
    /^[a-f0-9]{64}$/.test(value.sha256) &&
    value.filename === `translations/${value.sha256}.yaml` &&
    Number.isInteger(value.omittedKeys) &&
    value.omittedKeys >= 0
  );
}
export async function parseExistingLanguage(text: string, template: Template, code: string): Promise<Language> {
  const registered = template.languages.find((language) => language.code === code);
  if (!registered?.translation || !validTranslationDescriptor(registered.translation))
    throw new Error(
      "Existing translations are unavailable for this language in the loaded catalog. Import a matching YAML or create a new language."
    );
  if (bytes(text) > template.limits.sourceBytes || (await sha256(text)) !== registered.translation.sha256)
    throw new Error("Existing translation checksum or size does not match the loaded catalog.");
  const yaml = parseYaml(text, template);
  if (
    yaml._firmware_version !== template.firmwareVersion ||
    yaml._template_source_commit !== template.sourceCommit ||
    yaml._template_source_sha256 !== template.englishSourceSha256 ||
    yaml._template_keyset_sha256 !== template.keysetSha256
  ) {
    throw new Error("Existing translations belong to a different template snapshot. Reload the matching catalog.");
  }
  const language = importLanguage(text, template);
  if (
    language.code !== code ||
    language.name !== registered.name ||
    yaml._language_code !== code ||
    !yaml._direction ||
    !yaml._keyboard
  )
    throw new Error("Existing translation language identity does not match the catalog.");
  return language;
}
export async function fetchExistingLanguage(template: Template, code: string, signal?: AbortSignal): Promise<Language> {
  const registered = template.languages.find((language) => language.code === code);
  if (!registered?.translation || !validTranslationDescriptor(registered.translation))
    throw new Error(
      "Existing translations are unavailable for this language in the loaded catalog. Import a matching YAML or create a new language."
    );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    const response = await fetch(new URL(registered.translation.filename, TEMPLATE_URL).href, {
      signal: controller.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-cache"
    });
    if (!response.ok)
      throw new Error(
        `Existing translations unavailable (HTTP ${response.status}). Retry this language or import a matching YAML.`
      );
    const language = await parseExistingLanguage(
      await readBounded(response, template.limits.sourceBytes),
      template,
      code
    );
    if (controller.signal.aborted) throw new Error("Existing translation request was aborted.");
    return language;
  } catch (error) {
    if (controller.signal.aborted)
      throw new Error("Existing translation request stopped or timed out after 10 seconds. Retry this language.");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
export async function readBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.ok) throw new Error(`Template unavailable (HTTP ${response.status}). Retry or load a template file.`);
  if (Number(response.headers.get("content-length")) > maxBytes) throw new Error("Template bundle is too large.");
  if (!response.body) throw new Error("Template response has no content.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0,
    text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Template bundle is too large.");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
export async function fetchTemplate(signal?: AbortSignal): Promise<Template> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    const response = await fetch(TEMPLATE_URL, {
      signal: controller.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-cache"
    });
    return await parseTemplate(await readBounded(response, MAX_BUNDLE_BYTES));
  } catch (error) {
    if (controller.signal.aborted)
      throw new Error("Template request stopped or timed out after 10 seconds. Retry or load a template file.");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
export async function readLocalFile(file: File, maxBytes: number) {
  if (file.size > maxBytes) throw new Error("Selected file exceeds the size limit.");
  return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
}
export function validCode(code: string) {
  return /^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(code);
}
export function quote(value: string) {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t") + '"';
}
export function parseYaml(text: string, template: Template, allowUnknownStrings = false): Record<string, string> {
  if (bytes(text) > template.limits.sourceBytes || !validText(text.replace(/\r\n/g, "\n")))
    throw new Error("YAML must be valid UTF-8 without NUL, within 256 KiB.");
  const result: Record<string, string> = Object.create(null);
  let haveStrings = false;
  let unknownStrings = 0;
  const keys = new Set(template.entries.filter((e) => !allowUnknownStrings || e.active).map((e) => e.key));
  const metadataKeys = new Set([
    "_language_code",
    "_language_name",
    "_direction",
    "_keyboard",
    "_firmware_version",
    "_order",
    "_source_commit",
    "_keyset_sha256",
    "_english_source_sha256",
    "_template_source_sha256",
    "_template_keyset_sha256",
    "_template_source_commit"
  ]);
  for (const [index, raw] of text.split("\n").entries()) {
    if (bytes(raw) > template.limits.lineBytes) throw new Error(`Line ${index + 1} exceeds 2,047 UTF-8 bytes.`);
    const line = raw.replace(/\r$/, "");
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    const match = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*:[ \t]*"((?:[^"\\]|\\["\\nt])*)"[ \t]*(?:#.*)?$/.exec(line);
    if (!match)
      throw new Error(
        `Line ${index + 1}: use flat keys and double-quoted values; only \\" \\\\ \\n \\t escapes are supported.`
      );
    const [, key, escaped] = match;
    if (bytes(key) > template.limits.keyBytes) throw new Error(`Line ${index + 1}: key is too long.`);
    if (Object.hasOwn(result, key)) throw new Error(`Duplicate key: ${key}.`);
    if (key.startsWith("_")) {
      if (haveStrings) throw new Error("Metadata must precede all STR_ strings.");
      if (!metadataKeys.has(key)) throw new Error(`Unsupported metadata key: ${key}.`);
      if (allowUnknownStrings && ++unknownStrings > template.limits.unknownKeys)
        throw new Error("Too many metadata and unknown YAML strings.");
    } else {
      haveStrings = true;
      if (!keys.has(key)) {
        if (!allowUnknownStrings || !/^STR_[A-Za-z0-9_]+$/.test(key))
          throw new Error(`Unsupported string key: ${key}. Load its matching template first.`);
        if (++unknownStrings > template.limits.unknownKeys) throw new Error("Too many unknown YAML strings.");
      }
    }
    result[key] = escaped.replace(/\\(["\\nt])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
  }
  return result;
}

// Download validation preserves the firmware's English fallback behavior;
// editing remains stricter so users can correct unsafe placeholders before export.
export function validateDownloadedLanguage(text: string, template: Template, code: string, name: string) {
  const yaml = parseYaml(text, template, true);
  const registered = template.languages.find((language) => language.code === code);
  if (
    !registered ||
    code === "EN" ||
    yaml._language_code !== code ||
    yaml._language_name !== name ||
    yaml._template_source_sha256 !== template.englishSourceSha256 ||
    yaml._template_keyset_sha256 !== template.keysetSha256
  )
    throw new Error("Language identity or source/string contract does not match the selected target.");
  const language: Language = {
    code,
    name,
    direction: yaml._direction as Language["direction"],
    keyboard: yaml._keyboard || "",
    values: {}
  };
  const metadataErrors = Object.values(metadataIssues(language, template));
  if (metadataErrors.length) throw new Error(metadataErrors[0]);
  for (const entry of template.entries) {
    const value = yaml[entry.key];
    if (value && (!entry.formatted || sameSignature(entry.signature, formatSignature(value))))
      language.values[entry.key] = value;
  }
  if (cacheBytes(language, template) > template.limits.cacheBytes)
    throw new Error("Language exceeds the device's 64 KiB compiled cache.");
}
export function importLanguage(text: string, template: Template): Language {
  const yaml = parseYaml(text, template);
  for (const key of ["_template_keyset_sha256", "_keyset_sha256"]) {
    if (yaml[key] && yaml[key] !== template.keysetSha256)
      throw new Error("Imported file belongs to a different template keyset. Load its matching template first.");
  }
  for (const key of ["_template_source_sha256", "_english_source_sha256"]) {
    if (yaml[key] && yaml[key] !== template.englishSourceSha256)
      throw new Error("Imported file has different English references. Load its matching template first.");
  }
  const code = (yaml._language_code || "").toUpperCase();
  const language: Language = {
    code,
    name: yaml._language_name || "",
    direction: (yaml._direction || (["AR", "HE"].includes(code) ? "rtl" : "ltr")) as Language["direction"],
    keyboard: (yaml._keyboard || code).toUpperCase(),
    values: Object.fromEntries(
      template.entries.filter((e) => Object.hasOwn(yaml, e.key)).map((e) => [e.key, yaml[e.key]])
    )
  };
  const issues = validateLanguage(language, template);
  if (issues.length) throw new Error(issues[0]);
  return language;
}
export function exportLanguage(language: Language, template: Template): string {
  const metadata = {
    _language_code: language.code.toUpperCase(),
    _language_name: language.name,
    _direction: language.direction,
    _keyboard: language.keyboard.toUpperCase(),
    _firmware_version: template.firmwareVersion,
    _source_commit: template.sourceCommit,
    _template_source_commit: template.sourceCommit,
    _template_keyset_sha256: template.keysetSha256,
    _template_source_sha256: template.englishSourceSha256
  };
  return [
    ...Object.entries(metadata).map(([key, value]) => `${key}: ${quote(value)}`),
    "",
    "# Empty translations are omitted and use English on the device.",
    ...template.entries
      .filter((entry) => language.values[entry.key])
      .map((entry) => `${entry.key}: ${quote(language.values[entry.key])}`),
    ""
  ].join("\n");
}
export function cacheBytes(language: Language, template: Template) {
  return (
    template.limits.cacheHeaderBytes +
    template.entries.reduce((sum, entry) => {
      const value = language.values[entry.key];
      return (
        sum +
        (entry.active && value && value !== entry.english ? template.limits.cacheRecordBytes + bytes(value) + 1 : 0)
      );
    }, 0)
  );
}
const PLACEHOLDER = /%[-+ #0]*(?:\*|\d+)?(?:\.(?:\*|\d+))?(?:hh|h|ll|l|j|z|t|L)?[diouxXaAeEfFgGcsp]/g;
export function placeholders(text: string): string[] {
  return text.match(PLACEHOLDER) || [];
}
export function entryIssues(entry: Entry, value: string, template: Template): string[] {
  const issues: string[] = [];
  if (!validText(value)) issues.push("remove NUL, carriage returns or invalid Unicode.");
  if (bytes(`${entry.key}: ${quote(value)}`) > template.limits.lineBytes)
    issues.push("exported line exceeds 2,047 UTF-8 bytes.");
  if (value && entry.formatted && !sameSignature(entry.signature, formatSignature(value)))
    issues.push(
      `keep the same placeholders as the English, in the same order (${placeholders(entry.english).join(" ")}).`
    );
  return issues;
}
export type MetadataField = "code" | "name" | "keyboard" | "direction";
export function metadataIssues(language: Language, template: Template): Partial<Record<MetadataField, string>> {
  const issues: Partial<Record<MetadataField, string>> = {};
  if (!validCode(language.code) || language.code.toUpperCase() === "EN")
    issues.code =
      "Choose a code of 1–31 ASCII letters, digits, hyphens or underscores, starting with a letter. EN is reserved.";
  if (
    !language.name ||
    !validText(language.name) ||
    /[\n\t]/.test(language.name) ||
    bytes(language.name) > template.limits.nameBytes
  )
    issues.name = "Native language name is required, on one line, within 95 UTF-8 bytes.";
  if (!validCode(language.keyboard))
    issues.keyboard = "Keyboard code must follow the language code rules; EN is the English keyboard.";
  if (!["ltr", "rtl"].includes(language.direction)) issues.direction = "Direction must be ltr or rtl.";
  return issues;
}
export function validateLanguage(language: Language, template: Template): string[] {
  const issues: string[] = Object.values(metadataIssues(language, template));
  const keys = new Set(template.entries.map((entry) => entry.key));
  for (const key of Object.keys(language.values)) if (!keys.has(key)) issues.push(`Unsupported string key: ${key}.`);
  for (const entry of template.entries)
    for (const issue of entryIssues(entry, language.values[entry.key] || "", template))
      issues.push(`${entry.key}: ${issue}`);
  if (cacheBytes(language, template) > template.limits.cacheBytes)
    issues.push("Translations exceed the device's 64 KiB compiled cache.");
  if (bytes(exportLanguage(language, template)) > template.limits.sourceBytes)
    issues.push("Export exceeds the device's 256 KiB source limit.");
  return issues;
}
export function safeFilename(code: string) {
  const stem =
    code
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-")
      .slice(0, 31) || "translation";
  // Avoid Windows device filenames while preserving the actual language identity in YAML.
  return `${/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(stem) ? "language-" : ""}${stem}.yaml`;
}
