import { md5 } from "./lib/flasher.js";
import {
  probeSerialDevice,
  requestSerialProgressSync,
  type SerialStatus,
  type SerialSyncHttpRequest,
  type SerialSyncHttpResponse
} from "./serialTransfer";

export type SyncAccount = { server: string; username: string; password: string };
type RichPosition = { pctQ: number; spine: number; page: number; pages: number; para?: number; xpath?: string };
type ReadingProgress = {
  progress: string;
  percentage: number;
  device?: string;
  timestamp?: number;
  position?: RichPosition;
};
type ReaderIdentity = {
  document: string;
  revision: number;
  device_id: string;
  match_method: "filename" | "binary";
  has_saved?: boolean;
  metadata?: { filename: string; title: string; authors: string };
};
type ReaderProgress = ReadingProgress & ReaderIdentity;
type ReaderBook = ReaderProgress | (ReaderIdentity & { local_unavailable: true });
export type SyncChoice = "reader" | "server" | "skip";
export type SyncConflict = { path: string; local: ReaderProgress | null; remote: ReadingProgress };
export type SyncSummary = {
  uploaded: number;
  downloaded: number;
  unchanged: number;
  failed: string[];
  statsSynced: boolean;
  clippingsSynced: boolean;
};
type BookSelection = { path: string; deviceId: string };
type SyncOptions = { stats: boolean; clippings: boolean; scope: "all" | "current" | BookSelection };
type SyncIdentity = { server: string; username: string };

export function passwordKey(password: string) {
  return Array.from(md5(new TextEncoder().encode(password)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function syncServerUrl(value: string) {
  const url = new URL(value.trim());
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Enter your sync server's HTTP or HTTPS address.");
  }
  return url.href.replace(/\/+$/, "");
}

function samePosition(a: ReadingProgress | null, b: ReadingProgress | null) {
  if (!a || !b) return a === b;
  return a.progress === b.progress && Math.abs(a.percentage - b.percentage) < 0.000001;
}

function remoteSnapshot(progress: ReadingProgress | null) {
  return progress
    ? JSON.stringify([progress.progress, progress.percentage, progress.timestamp, progress.device, progress.position])
    : "missing";
}

function validateProgress(value: unknown, source: "reader" | "sync server"): ReadingProgress {
  const progress = value as ReadingProgress;
  if (
    !progress ||
    typeof progress.progress !== "string" ||
    (source === "reader" && progress.progress !== "" && !progress.progress.startsWith("/")) ||
    new TextEncoder().encode(progress.progress).length > 4096 ||
    typeof progress.percentage !== "number" ||
    !Number.isFinite(progress.percentage) ||
    progress.percentage < 0 ||
    progress.percentage > 1
  ) {
    throw new Error(`The ${source} returned an invalid reading position.`);
  }
  return progress;
}

function validateReader(value: ReaderBook): ReaderBook {
  if (!("local_unavailable" in value)) validateProgress(value, "reader");
  if (
    !/^[a-f0-9]{32}$/.test(value.document) ||
    typeof value.device_id !== "string" ||
    !value.device_id ||
    !Number.isInteger(value.revision) ||
    value.revision < 0 ||
    value.revision > 0xffffffff ||
    !["filename", "binary"].includes(value.match_method)
  )
    throw new Error("Invalid reader progress response.");
  return value;
}

class ProgressSyncClient {
  private readonly base: string;
  private readonly headers: Record<string, string>;
  constructor(
    account: SyncAccount,
    private readonly signal: AbortSignal
  ) {
    this.base = account.server;
    if (!account.username || !account.password) throw new Error("Enter your sync username and password.");
    this.headers = {
      "x-auth-user": account.username,
      "x-auth-key": passwordKey(account.password),
      Accept: "application/json"
    };
  }
  private async request(
    path: string,
    body?: unknown,
    allowMissing = false,
    relay?: SerialSyncHttpRequest
  ): Promise<unknown> {
    this.signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 30000);
    try {
      const response = await fetch(`${this.base}${path}`, {
        method: relay?.method ?? (body === undefined ? "GET" : "PUT"),
        headers: {
          ...this.headers,
          ...(body === undefined && relay?.method !== "PUT" ? {} : { "Content-Type": "application/json" })
        },
        ...(relay?.method === "PUT"
          ? { body: new TextDecoder("utf-8", { fatal: true }).decode(relay.body) }
          : body === undefined
            ? {}
            : { body: JSON.stringify(body) }),
        credentials: "omit",
        redirect: "error",
        signal: controller.signal
      });
      if (relay && response.status !== 200) {
        await response.body?.cancel();
        return { status: response.status, body: new Uint8Array() };
      }
      if (response.status === 401 || response.status === 403)
        throw new Error("The sync server rejected your username or password.");
      if (allowMissing && response.status === 404) return null;
      if (!response.ok) throw new Error(`The sync server returned HTTP ${response.status}.`);
      const bytes = new Uint8Array(relay?.maxResponse ?? 16384);
      const reader = response.body?.getReader();
      let size = 0;
      try {
        while (reader) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (chunk.value.length > bytes.length - size) {
            await reader.cancel();
            throw new Error("The sync server response was too large.");
          }
          bytes.set(chunk.value, size);
          size += chunk.value.length;
        }
      } finally {
        reader?.releaseLock();
      }
      if (relay) return { status: response.status, body: bytes.slice(0, size) };
      const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid sync server response.");
      return data;
    } catch (error) {
      this.signal.throwIfAborted();
      if (controller.signal.aborted) throw new Error("The sync server timed out. Try again.");
      throw error;
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", abort);
    }
  }
  async relay(request: SerialSyncHttpRequest): Promise<SerialSyncHttpResponse> {
    // The computer authenticates only these extension endpoints on the chosen
    // server. The reader cannot use the relay to request unrelated account APIs.
    const put = /^(?:\/api\/v1\/stats\/(?:counters\/(?:global|books)|sessions)|\/api\/v1\/clippings\/[a-f0-9]{32})$/;
    const get =
      /^(?:\/api\/v1\/stats\/streak\?tz=-?\d{1,4}|\/api\/v1\/clippings\/[a-f0-9]{32}\?cursor=\d{1,16}&limit=1&format=reader)$/;
    if (!(request.method === "PUT" ? put : get).test(request.endpoint))
      throw new Error("The reader requested an unsupported sync endpoint.");
    return (await this.request(request.endpoint, undefined, false, request)) as SerialSyncHttpResponse;
  }
  async authenticate() {
    const result = (await this.request("/users/auth")) as { authorized?: string };
    if (result.authorized !== "OK") throw new Error("This address is not a compatible progress sync server.");
  }
  async get(document: string): Promise<ReadingProgress | null> {
    const result = await this.request(
      `/syncs/progress/${encodeURIComponent(document)}?position_kinds=locator,percentage`,
      undefined,
      true
    );
    // CrossPoint Sync and stock KOSync use HTTP 200 {} for an unsynced book.
    if (result === null || Object.keys(result as object).length === 0) return null;
    const position = result as ReadingProgress;
    const progress = validateProgress({ ...position, progress: position.progress ?? "" }, "sync server");
    if (progress.position) {
      const { pctQ, spine, page, pages, para, xpath } = progress.position;
      const valid =
        Number.isInteger(pctQ) &&
        pctQ >= 0 &&
        pctQ <= 1000000 &&
        [spine, page, pages].every((value) => Number.isInteger(value) && value >= 0 && value <= 65535) &&
        page < pages;
      progress.position = valid
        ? {
            pctQ,
            spine,
            page,
            pages,
            para: Number.isInteger(para) ? para : undefined,
            xpath: typeof xpath === "string" && new TextEncoder().encode(xpath).length <= 120 ? xpath : undefined
          }
        : undefined;
    }
    return progress;
  }
  async put(local: ReaderProgress) {
    // Deliberate allowlist: USB bookkeeping is never sent to the server.
    await this.request("/syncs/progress", {
      document: local.document,
      progress: local.progress,
      percentage: local.percentage,
      device: local.device,
      device_id: local.device_id,
      metadata: local.metadata,
      position: local.position
    });
  }
}

async function listSyncBooks(op: "books" | "extras_books", signal: AbortSignal) {
  const paths = new Set<string>();
  let cursor = 0;
  const extension = op === "books" ? /\.epub$/i : /\.(epub|xtc|xtch)$/i;
  while (true) {
    signal.throwIfAborted();
    const page = await requestSerialProgressSync<{ books: string[]; next: number; done: boolean }>(
      { op, cursor },
      signal
    );
    if (
      !Array.isArray(page.books) ||
      page.books.length > 4 ||
      !page.books.every(
        (path) => typeof path === "string" && path.startsWith("/") && path.length <= 255 && extension.test(path)
      ) ||
      !Number.isInteger(page.next) ||
      page.next < cursor ||
      page.next > 0xffffffff ||
      typeof page.done !== "boolean" ||
      (!page.done && page.next === cursor)
    )
      throw new Error("Invalid book list from reader.");
    for (const path of page.books) paths.add(path);
    if (page.done) return paths;
    cursor = page.next;
  }
}

async function probeSyncReader() {
  const { serial_status } = await probeSerialDevice();
  const capabilities = serial_status as SerialStatus | undefined;
  if (capabilities?.sync_book_scope !== "1" || !capabilities.sync_reader)
    throw new Error("Update CrossInk to use Sync Book or Sync Books over USB.");
  return { deviceId: capabilities.sync_reader, currentBook: capabilities.sync_current === "1" };
}

export async function listReaderSyncBooks(signal: AbortSignal) {
  const { deviceId } = await probeSyncReader();
  const paths = await listSyncBooks("extras_books", signal);
  return { deviceId, paths: [...paths].sort((a, b) => a.localeCompare(b)) };
}

export async function syncReadingProgress(
  account: SyncAccount,
  signal: AbortSignal,
  onStatus: (status: string) => void,
  choose: (conflict: SyncConflict) => Promise<SyncChoice>,
  options: SyncOptions
): Promise<SyncSummary> {
  const summary: SyncSummary = {
    uploaded: 0,
    downloaded: 0,
    unchanged: 0,
    failed: [],
    statsSynced: false,
    clippingsSynced: false
  };
  const accountIdentity = { server: syncServerUrl(account.server), username: account.username.trim() };
  const client = new ProgressSyncClient({ ...accountIdentity, password: account.password }, signal);
  // Request USB permission while the button click still has user activation.
  onStatus("Connecting to reader…");
  const reader = await probeSyncReader();
  const current = options.scope === "current";
  const selected = typeof options.scope === "object" ? options.scope : undefined;
  let pathToSync = selected?.path;
  if (current && !reader.currentBook) throw new Error("Update CrossInk to sync the open book over USB.");
  if (selected && selected.deviceId !== reader.deviceId)
    throw new Error("The connected reader changed. Choose the book again.");
  signal.throwIfAborted();
  await client.authenticate();
  let session: number | undefined;
  try {
    if (current) {
      // Receive the handoff token even if Stop is pressed during the checkpoint.
      signal.throwIfAborted();
      const device_id = reader.deviceId;
      const started = await requestSerialProgressSync<{ session: number }>({ op: "begin_current", device_id });
      if (!Number.isInteger(started.session) || started.session < 1 || started.session > 0xffffffff)
        throw new Error("The reader did not confirm closing its open book.");
      session = started.session;
      const book = await requestSerialProgressSync<{ path: string }>(
        { op: "current_path", session, device_id },
        signal
      );
      if (!book.path?.startsWith("/") || !/\.epub$/i.test(book.path))
        throw new Error("The reader did not identify its open EPUB.");
      pathToSync = book.path;
    }
    async function settle(local: ReaderIdentity, path: string) {
      const result = await requestSerialProgressSync<{ settled: boolean; settlement_error?: boolean }>(
        {
          op: "settle",
          path,
          document: local.document,
          device_id: local.device_id,
          revision: local.revision,
          ...accountIdentity
        },
        signal
      );
      if (typeof result.settled !== "boolean" || result.settlement_error) {
        throw new Error(
          "The position matched, but the reader could not clear its previous sync state. Try syncing again."
        );
      }
    }
    async function readBook(path: string) {
      return validateReader(
        await requestSerialProgressSync<ReaderBook>({ op: "export", path, allow_recovery: Boolean(pathToSync) }, signal)
      );
    }
    if (!pathToSync) onStatus("Finding books with saved reading progress…");
    const progressBooks = pathToSync
      ? /\.epub$/i.test(pathToSync)
        ? [pathToSync]
        : []
      : await listSyncBooks("books", signal);
    for (const path of progressBooks) {
      signal.throwIfAborted();
      onStatus(`Syncing ${path.split("/").pop()}…`);
      try {
        const book = await readBook(path);
        const local = "local_unavailable" in book ? null : book;
        if (reader.deviceId !== book.device_id) throw new Error("The connected reader changed. Start sync again.");
        const remote = await client.get(book.document);
        if (!local && !remote) continue;
        // Keep the raw server value for the stale-position check. The reader
        // uses the percentage when the server has no EPUB locator it can read.
        const remoteLocator = remote?.progress.startsWith("/") ? remote.progress : "";
        const snapshot = {
          path,
          document: book.document,
          device_id: book.device_id,
          revision: book.revision,
          allow_recovery: Boolean(pathToSync),
          has_saved: book.has_saved,
          ...accountIdentity
        };
        let decision: SyncChoice | "ask" | "match" = "reader";
        if (remote) {
          const result = await requestSerialProgressSync<{ choice: "ask" | "match" | "reader" | "server" }>(
            {
              op: "compare",
              ...snapshot,
              progress: remoteLocator,
              percentage: remote.percentage,
              position: remote.position,
              local_percentage: local?.percentage,
              same_locator: remoteLocator !== "" && local?.progress === remoteLocator
            },
            signal
          );
          if (!["ask", "match", "reader", "server"].includes(result.choice))
            throw new Error("Invalid sync decision from reader.");
          decision = result.choice;
        }
        if (decision === "match") {
          await settle(book, path);
          summary.unchanged++;
          continue;
        }
        const choice = decision === "ask" && remote ? await choose({ path, local, remote }) : decision;
        signal.throwIfAborted();
        if (choice === "skip") continue;
        // A choice may be on screen for minutes. Recheck both sides before writing.
        const fresh = await readBook(path);
        if (
          fresh.device_id !== book.device_id ||
          fresh.document !== book.document ||
          fresh.revision !== book.revision ||
          fresh.has_saved !== book.has_saved ||
          !samePosition("local_unavailable" in fresh ? null : fresh, local)
        ) {
          throw new Error("The reader's saved position changed. Sync this book again.");
        }
        const latest = await client.get(book.document);
        if (remoteSnapshot(latest) !== remoteSnapshot(remote))
          throw new Error("The server position changed. Sync this book again.");
        if (choice === "reader" && local) {
          await client.put(local);
          summary.uploaded++;
          await settle(local, path);
        } else if (choice === "server" && remote) {
          const result = await requestSerialProgressSync<{
            applied: boolean;
            settled: boolean;
            settlement_error?: boolean;
          }>(
            {
              op: "apply",
              ...snapshot,
              progress: remoteLocator,
              percentage: remote.percentage,
              position: remote.position
            },
            signal
          );
          if (result.applied !== true) throw new Error("The reader did not confirm saving the position.");
          summary.downloaded++;
          if (typeof result.settled !== "boolean" || result.settlement_error) {
            throw new Error(
              "The position was saved, but the reader could not clear its previous sync state. Try syncing again."
            );
          }
        } else {
          throw new Error("That reading position is unavailable.");
        }
      } catch (error) {
        signal.throwIfAborted();
        summary.failed.push(`${path.split("/").pop()}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (options.stats || options.clippings) {
      try {
        await syncExtras(client, accountIdentity, options, summary, reader.deviceId, pathToSync, signal, onStatus);
      } catch (error) {
        signal.throwIfAborted();
        summary.failed.push(`Stats and clippings: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return summary;
  } finally {
    if (session !== undefined) {
      try {
        const result = await requestSerialProgressSync<{ resumed: boolean }>({
          op: "resume_current",
          session,
          device_id: reader.deviceId
        });
        if (result.resumed !== true) throw new Error("The reader did not resume its book.");
      } catch {
        summary.failed.push("The reader could not reopen the book. Open it on the reader to resume.");
      }
    }
  }
}

type ExtrasPart = { result: string; http_code: number };
type ExtrasResponse = { device_id: string; stats?: ExtrasPart; clippings?: ExtrasPart; settlement_error?: boolean };
async function syncExtras(
  client: ProgressSyncClient,
  account: SyncIdentity,
  options: Pick<SyncOptions, "stats" | "clippings">,
  summary: SyncSummary,
  deviceId: string,
  pathToSync: string | undefined,
  signal: AbortSignal,
  onStatus: (status: string) => void
) {
  const supported = { stats: options.stats, clippings: options.clippings };
  function outcome(response: ExtrasResponse, part: "stats" | "clippings", label: string) {
    const value = response[part];
    if (
      !value ||
      ![
        "ok",
        "skipped",
        "unsupported",
        "network",
        "auth",
        "invalid_response",
        "account_mismatch",
        "low_memory",
        "server",
        "cancelled"
      ].includes(value.result) ||
      !Number.isInteger(value.http_code) ||
      value.http_code < 0 ||
      value.http_code > 599
    )
      throw new Error(`Invalid ${part} response from reader.`);
    if (value.result === "account_mismatch") {
      summary.failed.push("Reading stats couldn’t sync. Use the same server and username as the reader.");
      supported.stats = false;
    } else if (value.result === "unsupported") {
      supported[part] = false;
    } else if (!["ok", "skipped"].includes(value.result)) {
      summary.failed.push(
        `${label}: ${part === "stats" ? "reading stats" : "clippings"} failed (${value.result.replaceAll("_", " ")}${value.http_code ? `, HTTP ${value.http_code}` : ""}).`
      );
    }
    if (value.result === "ok") {
      if (part === "stats") summary.statsSynced = true;
      else summary.clippingsSynced = true;
    }
  }
  async function sync(path?: string) {
    signal.throwIfAborted();
    const response = await requestSerialProgressSync<ExtrasResponse>(
      { op: "extras", kind: path ? "book" : "global", path, device_id: deviceId, ...account, ...supported },
      signal,
      (request) => client.relay(request)
    );
    if (response.device_id !== deviceId) throw new Error("The connected reader changed. Start sync again.");
    const label = path?.split("/").pop() || "All-time stats";
    if (supported.stats) outcome(response, "stats", label);
    if (path && supported.clippings && /\.epub$/i.test(path)) outcome(response, "clippings", label);
    if (response.settlement_error)
      throw new Error("The reader could not clear its pending sync entry. Try syncing again.");
  }
  if (supported.stats) {
    onStatus("Syncing all-time stats, daily totals and reading sessions…");
    try {
      await sync();
    } catch (error) {
      signal.throwIfAborted();
      summary.failed.push(`All-time stats: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!supported.stats && !supported.clippings) return;
  if (!pathToSync) onStatus("Finding books with reading stats or clippings…");
  const paths = pathToSync ? [pathToSync] : await listSyncBooks("extras_books", signal);
  for (const path of paths) {
    if (!supported.stats && !supported.clippings) break;
    if (!supported.stats && !/\.epub$/i.test(path)) continue;
    onStatus(`Syncing stats and clippings for ${path.split("/").pop()}…`);
    try {
      await sync(path);
    } catch (error) {
      signal.throwIfAborted();
      summary.failed.push(`${path.split("/").pop()}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
