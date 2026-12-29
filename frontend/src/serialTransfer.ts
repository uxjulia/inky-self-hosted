export type SerialTransferProgress = (percent: number, message: string) => void;
export type SerialTransferDiagnostic = (message: string) => void;
export type SerialSyncHttpRequest = {
  method: "GET" | "PUT";
  endpoint: string;
  body: Uint8Array;
  maxResponse: number;
};
export type SerialSyncHttpResponse = { status: number; body: Uint8Array };
export type SerialSyncHttpRelay = (request: SerialSyncHttpRequest) => Promise<SerialSyncHttpResponse>;

export type SerialTransferResult = {
  destination_path: string;
  filename: string;
  response: string;
};

type SerialDirectoryEntry = { name: string; directory: boolean };

export type SerialOverwriteConfirmation = (filename: string) => Promise<boolean>;

export type SerialStatus = {
  device?: string;
  firmware?: string;
  protocol?: string;
  free?: string;
  largest?: string;
  [key: string]: string | undefined;
};

type SerialPortInfo = {
  usbVendorId?: number;
  usbProductId?: number;
};

type SerialPort = {
  open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  getInfo(): SerialPortInfo;
};

type SerialApi = {
  getPorts(): Promise<SerialPort[]>;
  requestPort(options?: { filters?: SerialPortInfo[] }): Promise<SerialPort>;
};

declare global {
  interface Navigator {
    serial?: SerialApi;
  }
}

export const crossInkSerialFilters = [
  { usbVendorId: 0x303a },
  { usbVendorId: 0x2886 },
  { usbVendorId: 0x10c4 },
  { usbVendorId: 0x1a86 }
];
const commandMagic = new Uint8Array([0x43, 0x4d, 0x4e, 0x44]);
const textEncoder = new TextEncoder();
const crcTable = createCrcTable();
const serialAckTimeoutMs = 45000;
const serialWriteTimeoutMs = 45000;
const serialOpenDrainMs = 200;
const serialCloseTimeoutMs = 1500;
const maxIdleSerialBufferBytes = 16384;
const serialTransferCanceledMessage = "USB send canceled";
let activeSerialOperation: Promise<unknown> | null = null;
let retainedSerialConnection: SerialConnection | null = null;

export function serialTransferSupported() {
  return Boolean(navigator.serial);
}

export function isSerialTransferCanceled(error: unknown) {
  return error instanceof Error && error.message === serialTransferCanceledMessage;
}

export function parseSerialStatus(statusLine: string): SerialStatus {
  return Object.fromEntries(
    statusLine
      .split(",")
      .map((part) => part.split("=", 2).map((value) => value.trim()))
      .filter(([key, value]) => key && value)
  );
}

export async function probeSerialDevice(): Promise<Record<string, unknown>> {
  return withSerialOperation(async () => {
    const connection = await openSerialConnection();
    try {
      await connection.write(new Uint8Array([...commandMagic, 0x53]));
      const status = await readUntil(connection, (line) => line.startsWith("STATUS:"), 3000, "USB serial status");
      const rawStatus = status.replace(/^STATUS:/, "").trim();
      const fields = parseSerialStatus(rawStatus);
      const deviceId = fields.device;
      return {
        device:
          deviceId === "x4-pro"
            ? "Xteink X4 Pro"
            : deviceId === "metalio-eink4-plus"
              ? "Metalio E-Ink4 Plus"
              : deviceId || "USB Serial",
        device_id: deviceId,
        ip: fields.ip || rawStatus || "USB",
        serial_status: fields
      };
    } catch (error) {
      await closeSerialConnection(connection);
      if (error instanceof Error && error.message.includes("Timed out")) {
        throw new Error(
          "USB serial opened, but the reader did not answer Inky's serial transfer protocol. Install CrossInk firmware with USB serial transfer support."
        );
      }
      throw error;
    }
  });
}

/** One offline progress operation, serialized with uploads and connection probes. */
export async function requestSerialProgressSync<T>(
  request: Record<string, unknown>,
  signal?: AbortSignal,
  relay?: SerialSyncHttpRelay
): Promise<T> {
  const payload = new TextEncoder().encode(JSON.stringify(request));
  if (!payload.length || payload.length > 12288) throw new Error("The sync request is too large.");
  return withSerialOperation(async () => {
    const connection = await openSerialConnection();
    let relaying = false;
    try {
      await connection.write(
        new Uint8Array([...commandMagic, 0x50, ...u16le(payload.length)]),
        undefined,
        undefined,
        undefined,
        signal
      );
      await readUntil(connection, (line) => line === "READY", 5000, "USB sync", signal);
      for (let at = 0; at < payload.length; at += 256) {
        await connection.write(payload.slice(at, at + 256), undefined, undefined, undefined, signal);
        await readAck(connection, 5000, "USB sync chunk", undefined, undefined, signal);
      }
      await connection.write(new Uint8Array(u32le(crc32(payload))), undefined, undefined, undefined, signal);
      let header: string;
      while (true) {
        header = await readUntil(
          connection,
          (line) => line.startsWith("SYNC:") || line.startsWith("HTTP:"),
          120000,
          "USB sync",
          signal
        );
        if (header.startsWith("SYNC:")) break;
        relaying = true;
        const metaSize = Number(header.slice(5));
        if (!Number.isInteger(metaSize) || metaSize < 2 || metaSize > 255 || !relay)
          throw new Error("Invalid USB sync network request.");
        const readBytes = async (length: number) => {
          const bytes = new Uint8Array(length);
          const deadline = Date.now() + 10000;
          for (let i = 0; i < length; i++)
            bytes[i] = await connection.readByte(Math.max(1, deadline - Date.now()), signal);
          return bytes;
        };
        const metadata = await readBytes(metaSize);
        const descriptor = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(metadata));
        if (
          !descriptor ||
          !["GET", "PUT"].includes(descriptor.method) ||
          typeof descriptor.endpoint !== "string" ||
          descriptor.endpoint.length > 180 ||
          !Number.isInteger(descriptor.bytes) ||
          descriptor.bytes < 0 ||
          descriptor.bytes > 32768 ||
          !Number.isInteger(descriptor.max_response) ||
          descriptor.max_response < 1 ||
          descriptor.max_response > 32768 ||
          (descriptor.method === "GET" && descriptor.bytes !== 0)
        )
          throw new Error("Invalid USB sync network request.");
        await connection.write(new Uint8Array([6]), undefined, undefined, undefined, signal);
        const body = new Uint8Array(descriptor.bytes);
        for (let at = 0; at < body.length; at += 256) {
          body.set(await readBytes(Math.min(256, body.length - at)), at);
          await connection.write(new Uint8Array([6]), undefined, undefined, undefined, signal);
        }
        const checksum = await readBytes(4);
        if (crc32(new Uint8Array([...metadata, ...body])) !== new DataView(checksum.buffer).getUint32(0, true))
          throw new Error("The USB sync network request was incomplete.");
        const response = await relay({
          method: descriptor.method,
          endpoint: descriptor.endpoint,
          body,
          maxResponse: descriptor.max_response
        });
        signal?.throwIfAborted();
        if (
          !Number.isInteger(response.status) ||
          response.status < 100 ||
          response.status > 599 ||
          !(response.body instanceof Uint8Array) ||
          response.body.length > descriptor.max_response
        )
          throw new Error("Invalid sync server response.");
        const replyHeader = new Uint8Array([...u16le(response.status), ...u32le(response.body.length)]);
        await connection.write(replyHeader, undefined, undefined, undefined, signal);
        await readAck(connection, 5000, "USB sync response", undefined, undefined, signal);
        for (let at = 0; at < response.body.length; at += 256) {
          await connection.write(response.body.slice(at, at + 256), undefined, undefined, undefined, signal);
          await readAck(connection, 5000, "USB sync response chunk", undefined, undefined, signal);
        }
        await connection.write(
          new Uint8Array(u32le(crc32(new Uint8Array([...replyHeader, ...response.body])))),
          undefined,
          undefined,
          undefined,
          signal
        );
        relaying = false;
      }
      const size = Number(header.slice(5));
      if (!Number.isInteger(size) || size < 2 || size > 12288) throw new Error("Invalid USB sync response size.");
      const bytes = new Uint8Array(size);
      const deadline = Date.now() + 10000;
      for (let i = 0; i < size; i++) bytes[i] = await connection.readByte(Math.max(1, deadline - Date.now()), signal);
      const checksum = new Uint8Array(4);
      for (let i = 0; i < 4; i++) checksum[i] = await connection.readByte(Math.max(1, deadline - Date.now()), signal);
      const expected = new DataView(checksum.buffer).getUint32(0, true);
      if (crc32(bytes) !== expected)
        throw new Error("USB sync response was incomplete. Please reconnect and try again.");
      const response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (!response || typeof response !== "object" || Array.isArray(response))
        throw new Error("Invalid USB sync response.");
      if (response.error) {
        const messages: Record<string, string> = {
          no_open_book: "Open an EPUB on your reader, or choose One book or All books in Inky.",
          checkpoint_failed: "The reader could not save its current page. Check its SD card and try again.",
          sync_requires_home: "Return to Home on your reader and try again.",
          invalid_book: "The reader rejected the book path. Check that the book is still on the SD card.",
          invalid_cursor: "The reader’s book scan expired. Start sync again.",
          book_scan_failed: "The reader could not finish scanning books. Check the SD card and try again.",
          document_id_failed: "The reader could not identify this book. Check that the file opens on your reader.",
          device_id_failed: "The reader could not identify itself. Reconnect the reader and try again.",
          invalid_remote_progress: "The reader rejected the position from the sync server.",
          no_saved_progress: "This book has no saved reading position.",
          invalid_saved_progress: "Open this book on your reader and save a reading position first.",
          position_mapping_failed:
            "The reading position could not be matched to this EPUB. Try optimizing the book again.",
          reader_changed: "The reader or its saved position changed. Sync this book again.",
          book_load_failed: "The reader could not open this EPUB.",
          save_failed: "The reader could not save the position. Check its SD card and try again.",
          low_memory: "The reader is low on memory. Restart it and try again."
        };
        const code = String(response.error);
        const message = Object.hasOwn(messages, code) ? messages[code] : null;
        const detail = /^[a-z0-9_]{1,64}$/.test(code) ? ` (${code})` : "";
        throw new Error(message || `The reader could not complete this sync step${detail}.`);
      }
      return response as T;
    } catch (error) {
      if (relaying) {
        // Zero status releases a blocked relay on Stop, bad framing or a network
        // failure. Its CRC-protected reply can never acknowledge an upload.
        const stopped = new Uint8Array(6);
        await connection.write(new Uint8Array([...stopped, ...u32le(crc32(stopped))])).catch(() => {});
      }
      await closeSerialConnection(connection);
      throw error;
    }
  });
}

export async function sendBlobToSerialDevice(
  blob: Blob,
  filename: string,
  destinationPath: string,
  progress?: SerialTransferProgress,
  diagnostic?: SerialTransferDiagnostic,
  signal?: AbortSignal,
  confirmOverwrite?: SerialOverwriteConfirmation
): Promise<SerialTransferResult> {
  return withSerialOperation(async () => {
    throwIfSerialTransferCanceled(signal);
    let connection = await openSerialConnection();
    const finalName = deviceFilename(filename);
    const devicePath = joinSerialPath(destinationPath, finalName);
    const closeOnAbort = () => {
      void closeSerialConnection(connection);
    };
    signal?.addEventListener("abort", closeOnAbort, { once: true });

    const transfer = async (isRetry: boolean) => {
      throwIfSerialTransferCanceled(signal);
      progress?.(2, isRetry ? "Retrying USB upload" : "Connected over USB");
      await ensureSerialFolder(connection, destinationPath, progress, signal);
      if (confirmOverwrite) {
        progress?.(4, "Checking for an existing file on the SD card");
        const entries = await listSerialFolder(connection, normalizeSerialDestinationPath(destinationPath), signal);
        // SD card filenames are case-insensitive, so ES.yaml also conflicts with es.yaml.
        const existing = entries.find((entry) => entry.name.toLowerCase() === finalName.toLowerCase());
        if (existing?.directory) throw new Error(`A folder named ${existing.name} already exists at the destination.`);
        if (existing && !(await confirmOverwrite(existing.name))) throw createSerialTransferCanceledError();
        throwIfSerialTransferCanceled(signal);
      }
      await writeSerialFile(connection, devicePath, blob, progress, diagnostic, signal);
      throwIfSerialTransferCanceled(signal);
      progress?.(100, "Sent to device");
      return {
        destination_path: normalizeSerialDestinationPath(destinationPath),
        filename: finalName,
        response: "OK"
      };
    };

    try {
      try {
        return await transfer(false);
      } catch (error) {
        await closeSerialConnection(connection);
        if (!isSerialCrcError(error)) throw error;

        throwIfSerialTransferCanceled(signal);
        connection = await openSerialConnection();
        try {
          return await transfer(true);
        } catch (retryError) {
          await closeSerialConnection(connection);
          throw retryError;
        }
      }
    } catch (error) {
      if (signal?.aborted || isSerialTransferCanceled(error)) {
        throw createSerialTransferCanceledError();
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", closeOnAbort);
    }
  });
}

function isSerialCrcError(error: unknown) {
  return error instanceof Error && /^ERR:crc(?::|$)/.test(error.message);
}

class SerialConnection {
  private buffer: number[] = [];
  discardedInputBytes = 0;
  private waiters: ((value: number) => void)[] = [];
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private readonly pumpPromise: Promise<void>;
  private closed = false;

  constructor(private readonly port: SerialPort) {
    this.pumpPromise = this.pump();
  }

  get isOpen() {
    return !this.closed && Boolean(this.port.readable && this.port.writable);
  }

  async write(
    data: Uint8Array,
    timeoutMs = serialWriteTimeoutMs,
    label = "serial write",
    onStillWaiting?: () => void,
    signal?: AbortSignal
  ) {
    throwIfSerialTransferCanceled(signal);
    if (!this.port.writable) throw new Error("Serial port is not writable.");
    const writer = this.port.writable.getWriter();
    let didTimeout = false;
    const waitTimer = window.setTimeout(() => onStillWaiting?.(), 3000);
    const abortWrite = () => {
      void writer.abort(createSerialTransferCanceledError());
    };
    signal?.addEventListener("abort", abortWrite, { once: true });
    try {
      await withTimeout(writer.write(data), timeoutMs, label, () => {
        didTimeout = true;
      });
      throwIfSerialTransferCanceled(signal);
    } catch (error) {
      if (didTimeout) {
        try {
          await writer.abort(error);
        } catch {
          // The port is already going to be closed by the caller.
        }
      }
      throw error;
    } finally {
      window.clearTimeout(waitTimer);
      signal?.removeEventListener("abort", abortWrite);
      try {
        writer.releaseLock();
      } catch {
        // Releasing after an aborted write can race with stream shutdown.
      }
    }
  }

  readByte(timeoutMs = 30000, signal?: AbortSignal): Promise<number> {
    throwIfSerialTransferCanceled(signal);
    return new Promise((resolve, reject) => {
      if (this.buffer.length > 0) {
        resolve(this.buffer.shift() as number);
        return;
      }

      let timer = 0;
      let abortRead = () => {};
      const cleanup = () => {
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", abortRead);
      };
      const waiter = (value: number) => {
        cleanup();
        if (value === -1) reject(new Error("Serial port closed."));
        else resolve(value);
      };
      abortRead = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        cleanup();
        reject(createSerialTransferCanceledError());
      };

      this.waiters.push(waiter);
      signal?.addEventListener("abort", abortRead, { once: true });
      timer = window.setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        signal?.removeEventListener("abort", abortRead);
        reject(new Error("Serial read timed out."));
      }, timeoutMs);
    });
  }

  async readLine(timeoutMs = 5000, signal?: AbortSignal) {
    const deadline = Date.now() + timeoutMs;
    let line = "";

    while (true) {
      throwIfSerialTransferCanceled(signal);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Timed out reading serial response.");
      const byte = await this.readByte(remaining, signal);
      if (byte === 0x0a) return line;
      if (byte !== 0x0d) line += String.fromCharCode(byte);
    }
  }

  async close() {
    this.closed = true;
    try {
      await this.reader?.cancel();
    } catch {
      // Ignore close races.
    }
    try {
      await withTimeout(this.pumpPromise, serialCloseTimeoutMs, "serial reader shutdown");
    } catch {
      // The pump handles normal shutdown internally.
    }
    try {
      await this.port.close();
    } catch {
      // Ignore close races.
    }
  }

  private async pump() {
    if (!this.port.readable) return;
    this.reader = this.port.readable.getReader();
    try {
      while (true) {
        const { value, done } = await this.reader.read();
        if (done) break;
        for (const byte of value) {
          const waiter = this.waiters.shift();
          if (waiter) waiter(byte);
          else this.pushBufferedByte(byte);
        }
      }
    } catch {
      // The reader is normally cancelled during close.
    } finally {
      this.closed = true;
      this.reader.releaseLock();
      this.reader = null;
      for (const waiter of this.waiters.splice(0)) waiter(-1);
    }
  }

  private pushBufferedByte(byte: number) {
    if (this.buffer.length >= maxIdleSerialBufferBytes) {
      this.discardedInputBytes += this.buffer.length - maxIdleSerialBufferBytes + 1;
      this.buffer.splice(0, this.buffer.length - maxIdleSerialBufferBytes + 1);
    }
    this.buffer.push(byte);
  }

  async drainInput(timeoutMs = serialOpenDrainMs) {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (this.buffer.length > 0) {
        this.buffer.length = 0;
        continue;
      }

      try {
        await this.readByte(Math.max(1, deadline - Date.now()));
      } catch (error) {
        if (error instanceof Error && error.message === "Serial read timed out.") return;
        if (error instanceof Error && error.message === "Serial port closed.") return;
        throw error;
      }
    }
  }
}

async function openSerialConnection() {
  if (!navigator.serial) {
    throw new Error("USB serial is not available in this browser. Use Chrome, Firefox, or Edge");
  }

  if (retainedSerialConnection?.isOpen) {
    await retainedSerialConnection.drainInput();
    return retainedSerialConnection;
  }
  retainedSerialConnection = null;

  const grantedPorts = await navigator.serial.getPorts();
  const port =
    grantedPorts.find(isCrossInkSerialPort) || (await navigator.serial.requestPort({ filters: crossInkSerialFilters }));
  try {
    await port.open({ baudRate: 115200, bufferSize: 8192 });
  } catch (error) {
    if (error instanceof Error && /busy|already open|access denied|in use/i.test(error.message)) {
      throw new Error(
        "USB serial port is busy. Close any serial monitor or other Inky window using the reader, then try again."
      );
    }
    throw error;
  }

  const connection = new SerialConnection(port);
  try {
    await connection.drainInput();
    retainedSerialConnection = connection;
    return connection;
  } catch (error) {
    await closeSerialConnection(connection);
    throw error;
  }
}

async function closeSerialConnection(connection: SerialConnection) {
  if (retainedSerialConnection === connection) retainedSerialConnection = null;
  await connection.close();
}

async function ensureSerialFolder(
  connection: SerialConnection,
  destinationPath: string,
  progress?: SerialTransferProgress,
  signal?: AbortSignal
) {
  const segments = destinationFolderSegments(destinationPath);
  let current = "/sdcard";

  for (const segment of segments) {
    throwIfSerialTransferCanceled(signal);
    current = `${current}/${segment}`;
    progress?.(4, `Creating ${current.replace("/sdcard", "") || "/"}`);
    await serialMkdir(connection, current, signal);
  }
}

async function listSerialFolder(connection: SerialConnection, path: string, signal?: AbortSignal) {
  const discardedBefore = connection.discardedInputBytes;
  const pathBytes = textEncoder.encode(path);
  await connection.write(
    new Uint8Array([...commandMagic, 0x41, ...u16le(pathBytes.length), ...pathBytes]),
    serialWriteTimeoutMs,
    `list ${path}`,
    undefined,
    signal
  );
  const entries: SerialDirectoryEntry[] = [];
  let started = false;
  await readUntil(
    connection,
    (line) => {
      if (line.startsWith("ERR:")) throw new Error(line);
      if (connection.discardedInputBytes !== discardedBefore)
        throw new Error("The SD card file list was incomplete. No file was sent.");
      if (!started) {
        if (line !== `DIR:${path.replace(/^\/sdcard(?=\/|$)/, "") || "/"}`)
          throw new Error("Could not verify the SD card folder. No file was sent.");
        started = true;
        return false;
      }
      if (line === "END") return true;
      const match = /^(d|f)\|([^|]+)(?:\|(\d+)\|\d+)?$/.exec(line);
      if (match) {
        const name = new TextDecoder().decode(Uint8Array.from(match[2], (char) => char.charCodeAt(0)));
        if (name === "." || name === ".." || /[/\\\x00-\x1f]/.test(name))
          throw new Error("Invalid filename received from reader.");
        if (match[1] === "f" && match[3] === undefined)
          throw new Error("Incomplete file listing received from reader.");
        entries.push({ name, directory: match[1] === "d" });
      } else {
        throw new Error("Unexpected response while checking files on the SD card.");
      }
      return false;
    },
    10000,
    `list ${path}`,
    signal
  );
  return entries;
}

async function serialMkdir(connection: SerialConnection, path: string, signal?: AbortSignal) {
  const pathBytes = textEncoder.encode(path);
  await connection.write(
    new Uint8Array([...commandMagic, 0x4b, ...u16le(pathBytes.length), ...pathBytes]),
    serialWriteTimeoutMs,
    `mkdir ${path}`,
    undefined,
    signal
  );
  const response = await readUntil(
    connection,
    (line) => line === "OK" || line.startsWith("ERR:"),
    5000,
    `mkdir ${path}`,
    signal
  );
  if (response !== "OK" && response !== "ERR:mkdir_failed") throw new Error(response);
}

async function writeSerialFile(
  connection: SerialConnection,
  fullPath: string,
  blob: Blob,
  progress?: SerialTransferProgress,
  diagnostic?: SerialTransferDiagnostic,
  signal?: AbortSignal
) {
  throwIfSerialTransferCanceled(signal);
  const data = new Uint8Array(await blob.arrayBuffer());
  throwIfSerialTransferCanceled(signal);
  const pathBytes = textEncoder.encode(fullPath);
  const checksum = crc32(data);

  progress?.(0, "Uploading to device");
  await connection.write(
    new Uint8Array([...commandMagic, 0x57, ...u16le(pathBytes.length), ...pathBytes, ...u32le(data.length)]),
    serialWriteTimeoutMs,
    `start write ${fullPath}`,
    undefined,
    signal
  );
  await readUntil(
    connection,
    (line) => {
      if (line.startsWith("ERR:")) throw new Error(line);
      return line === "READY";
    },
    10000,
    `write ${fullPath}`,
    signal
  );

  const chunkSize = 256;
  for (let sent = 0; sent < data.length;) {
    throwIfSerialTransferCanceled(signal);
    const end = Math.min(sent + chunkSize, data.length);
    await connection.write(
      data.slice(sent, end),
      serialWriteTimeoutMs,
      `serial write at ${formatUploadProgress(sent, data.length)}`,
      () => {
        diagnostic?.(`Waiting for browser to write ${formatUploadProgress(sent, data.length)}`);
      },
      signal
    );
    sent = end;
    progress?.(Math.floor((sent / Math.max(1, data.length)) * 100), "Uploading to device");
    await readAck(
      connection,
      serialAckTimeoutMs,
      `upload ACK after ${formatUploadProgress(sent, data.length)}`,
      () => {
        diagnostic?.(`Waiting for device to confirm ${formatUploadProgress(sent, data.length)}`);
      },
      (line) => {
        if (line.startsWith("BUSY:write:")) {
          diagnostic?.(`Device writing to SD (${formatUploadProgress(sent, data.length)}): ${line}`);
        } else if (line.startsWith("BUSY:read:")) {
          diagnostic?.(`Device waiting for serial bytes (${formatUploadProgress(sent, data.length)}): ${line}`);
        }
      },
      signal
    );
  }

  throwIfSerialTransferCanceled(signal);
  await connection.write(new Uint8Array(u32le(checksum)), serialWriteTimeoutMs, "write checksum", undefined, signal);
  const response = await readUntil(
    connection,
    (line) => line === "OK" || line.startsWith("ERR:"),
    30000,
    `finish ${fullPath}`,
    signal
  );
  if (response !== "OK") throw new Error(response);
}

async function readAck(
  connection: SerialConnection,
  timeoutMs: number,
  label: string,
  onStillWaiting?: () => void,
  onDeviceStatus?: (line: string) => void,
  signal?: AbortSignal
) {
  let deadline = Date.now() + timeoutMs;
  let waitTimer = window.setTimeout(() => onStillWaiting?.(), 3000);

  try {
    while (true) {
      throwIfSerialTransferCanceled(signal);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for ${label}.`);

      let byte: number;
      try {
        byte = await connection.readByte(remaining, signal);
      } catch (error) {
        if (error instanceof Error && error.message === "Serial read timed out.") {
          throw new Error(`Timed out waiting for ${label}.`);
        }
        throw error;
      }
      if (byte === 0x06) return;

      const line = await readLineAfterFirstByte(connection, byte, Math.max(1, deadline - Date.now()), signal);
      if (line.startsWith("BUSY:")) {
        onDeviceStatus?.(line);
        deadline = Date.now() + timeoutMs;
        continue;
      }
      // Native X4 Pro USB can truncate the optional BUSY:write diagnostic when
      // its non-blocking CDC log transport is full, leaving only `:<offset>`.
      // It is not a protocol response; keep waiting for the ACK that follows.
      if (!line || isSerialLog(line) || isTruncatedBusyStatus(line)) continue;
      if (line.startsWith("ERR:")) throw new Error(`${line} while waiting for ${label}.`);
      throw new Error(`Device returned unexpected serial response while waiting for ${label}: ${line}`);
    }
  } finally {
    window.clearTimeout(waitTimer);
  }
}

async function readLineAfterFirstByte(
  connection: SerialConnection,
  firstByte: number,
  timeoutMs: number,
  signal?: AbortSignal
) {
  if (firstByte === 0x0a) return "";

  const deadline = Date.now() + timeoutMs;
  let line = firstByte === 0x0d ? "" : String.fromCharCode(firstByte);
  while (true) {
    throwIfSerialTransferCanceled(signal);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return line;

    const byte = await connection.readByte(remaining, signal);
    if (byte === 0x0a) return line;
    if (byte !== 0x0d) line += String.fromCharCode(byte);
  }
}

async function readUntil(
  connection: SerialConnection,
  predicate: (line: string) => boolean,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal
) {
  const deadline = Date.now() + timeoutMs;

  while (true) {
    throwIfSerialTransferCanceled(signal);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for ${label} response.`);
    const line = await connection.readLine(remaining, signal);
    if (!line || isSerialLog(line)) continue;
    if (predicate(line)) return line;
    if (line.startsWith("ERR:")) throw new Error(`Device: ${line.slice(4)}. Leave the reader on Home and try again.`);
  }
}

function isCrossInkSerialPort(port: SerialPort) {
  const { usbVendorId } = port.getInfo();
  return crossInkSerialFilters.some((filter) => filter.usbVendorId === usbVendorId);
}

function isSerialLog(line: string) {
  return /^[IWED] \(\d+\)/.test(line) || /^\[\d+\] \[[^\]]+\]/.test(line);
}

function isTruncatedBusyStatus(line: string) {
  return /^:\d+(?:\/\d+)?$/.test(line);
}

async function withSerialOperation<T>(operation: () => Promise<T>): Promise<T> {
  if (activeSerialOperation) {
    throw new Error("Another USB serial operation is already in progress. Wait for it to finish, then try again.");
  }

  const promise = operation();
  activeSerialOperation = promise;
  try {
    return await promise;
  } finally {
    if (activeSerialOperation === promise) activeSerialOperation = null;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, onTimeout?: () => void): Promise<T> {
  let timeout = 0;
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      timeout = window.setTimeout(() => {
        onTimeout?.();
        reject(new Error(`Timed out during ${label}.`));
      }, timeoutMs);
    })
  ]).finally(() => window.clearTimeout(timeout));
}

function joinSerialPath(destinationPath: string, filename: string) {
  return `${normalizeSerialDestinationPath(destinationPath)}/${filename}`;
}

function normalizeSerialDestinationPath(destinationPath: string) {
  const segments = destinationFolderSegments(destinationPath);
  return segments.length ? `/sdcard/${segments.join("/")}` : "/sdcard";
}

function destinationFolderSegments(destinationPath: string) {
  let normalized = (destinationPath || "/").replace(/\\/g, "/").trim();
  if (!normalized || normalized === ".") return [];
  if (!normalized.startsWith("/")) normalized = `/${normalized}`;
  const segments = normalized.split("/").filter((segment) => segment && segment !== ".");
  if (segments[0]?.toLowerCase() === "sdcard") segments.shift();
  if (segments.some((segment) => segment === "..")) {
    throw new Error("Destination folder cannot contain '..'.");
  }
  return segments;
}

function deviceFilename(filename: string, maxBytes = 255) {
  const trimmed = filename.trim().replace(/^[ .]+|[ .]+$/g, "");
  const extensionStart = safeExtensionStart(trimmed);
  if (extensionStart !== null) {
    const extension = trimmed.slice(extensionStart);
    const base = deviceFilenamePart(trimmed.slice(0, extensionStart), maxBytes - byteLength(extension));
    if (base) return `${base}${extension}`;
  }
  return deviceFilenamePart(filename, maxBytes);
}

function safeExtensionStart(filename: string) {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot + 1 >= filename.length) return null;
  const extension = filename.slice(dot);
  if (byteLength(extension) > 16 || !/^[A-Za-z0-9]+$/.test(extension.slice(1))) return null;
  return dot;
}

function deviceFilenamePart(filename: string, maxBytes: number) {
  let result = "";
  for (const rawChar of filename.replace(/^[ .]+/, "")) {
    const char = /[/\\:*?"<>|]/.test(rawChar) || rawChar.charCodeAt(0) < 32 ? "_" : rawChar;
    const candidate = `${result}${char}`;
    if (byteLength(candidate) > maxBytes) break;
    result = candidate;
  }
  return result.replace(/[ .]+$/, "") || "book";
}

function byteLength(value: string) {
  return textEncoder.encode(value).length;
}

function u16le(value: number) {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function u32le(value: number) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function createCrcTable() {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
}

function crc32(data: Uint8Array) {
  let c = 0xffffffff;
  for (const byte of data) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function createSerialTransferCanceledError() {
  return new Error(serialTransferCanceledMessage);
}

function throwIfSerialTransferCanceled(signal?: AbortSignal) {
  if (signal?.aborted) throw createSerialTransferCanceledError();
}

function formatUploadProgress(sent: number, total: number) {
  return `${formatBytes(sent, 3)} of ${formatBytes(total)}`;
}

function formatBytes(size: number, maximumFractionDigits = 1) {
  const units = ["B", "KB", "MB", "GB"];
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${formatNumber(value, unit === 0 ? 0 : maximumFractionDigits)} ${units[unit]}`;
}

function formatNumber(value: number, maximumFractionDigits: number) {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits
  });
}
