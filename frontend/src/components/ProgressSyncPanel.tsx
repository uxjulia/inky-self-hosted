import { useEffect, useRef, useState } from "react";
import { Check, CircleCheck, CircleX, RefreshCw, X } from "lucide-react";
import {
  listReaderSyncBooks,
  syncReadingProgress,
  type SyncAccount,
  type SyncChoice,
  type SyncConflict,
  type SyncSummary
} from "../progressSync";
import { serialTransferSupported } from "../serialTransfer";

const settingsKey = "inky-progress-sync";

function initialAccount(): SyncAccount {
  try {
    const saved = JSON.parse(localStorage.getItem(settingsKey) || "{}");
    return {
      server: typeof saved.server === "string" ? saved.server : "https://sync.crosspointreader.com",
      username: typeof saved.username === "string" ? saved.username : "",
      password: ""
    };
  } catch {
    return { server: "https://sync.crosspointreader.com", username: "", password: "" };
  }
}

export function ProgressSyncPanel() {
  const [account, setAccount] = useState(initialAccount);
  const [options, setOptions] = useState({ stats: true, clippings: true });
  const [scope, setScope] = useState<"current" | "all" | "book">("current");
  const [books, setBooks] = useState<Awaited<ReturnType<typeof listReaderSyncBooks>> | null>(null);
  const [selectedPath, setSelectedPath] = useState("");
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<SyncSummary | null>(null);
  const [conflict, setConflict] = useState<SyncConflict | null>(null);
  const controller = useRef<AbortController | null>(null);
  const resolveChoice = useRef<((choice: SyncChoice) => void) | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
      resolveChoice.current?.("skip");
    };
  }, []);

  function choose(choice: SyncChoice) {
    setConflict(null);
    resolveChoice.current?.(choice);
    resolveChoice.current = null;
  }
  function cancel() {
    controller.current?.abort();
    choose("skip");
  }
  async function runUsbOperation(operation: (signal: AbortSignal) => Promise<void>, stoppedMessage = "") {
    if (controller.current) return;
    const run = new AbortController();
    controller.current = run;
    setRunning(true);
    setStatus("");
    setError("");
    setSummary(null);
    setConflict(null);
    try {
      await operation(run.signal);
    } catch (caught) {
      if (mounted.current) {
        setStatus(run.signal.aborted ? stoppedMessage : "");
        if (!run.signal.aborted) setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      controller.current = null;
      resolveChoice.current = null;
      if (mounted.current) {
        setRunning(false);
        setConflict(null);
      }
    }
  }

  function loadBooks() {
    return runUsbOperation(async (signal) => {
      setBooks(null);
      setSelectedPath("");
      setStatus("Finding books on your reader…");
      const result = await listReaderSyncBooks(signal);
      if (mounted.current) {
        setBooks(result);
        setStatus(result.paths.length ? "" : "No books found on your reader.");
      }
    });
  }

  function sync() {
    const selection = scope === "book" ? books && { path: selectedPath, deviceId: books.deviceId } : scope;
    if (!selection || (typeof selection === "object" && !selection.path)) return;
    return runUsbOperation(async (signal) => {
      localStorage.setItem(settingsKey, JSON.stringify({ server: account.server, username: account.username }));
      const result = await syncReadingProgress(
        account,
        signal,
        (message) => {
          if (mounted.current) setStatus(message);
        },
        (value) =>
          new Promise((resolve) => {
            if (signal.aborted) {
              resolve("skip");
              return;
            }
            resolveChoice.current = resolve;
            setConflict(value);
          }),
        { ...options, scope: selection }
      );
      if (mounted.current) setSummary(result);
    }, "Sync stopped. Data already synced is saved; you can safely run sync again.");
  }
  const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
  return (
    <section
      className="panel form-panel progress-sync-panel"
      role="tabpanel"
      id="progress-sync-panel"
      aria-labelledby="progress-sync-tab"
      tabIndex={0}
    >
      <h2>Sync reading data with Crosspoint Sync</h2>
      <p>
        Use your computer’s internet connection to sync your reader with CrossPoint Sync. Your reader does not need
        Wi-Fi.
      </p>
      <p>
        Connect by USB with an EPUB open to sync it. Return to <strong>Home</strong> to choose other books.
        <br />
        <small>Requires CrossInk 2.0.0 or later on your reader.</small>
      </p>
      <div className="sync-actions">
        <label>
          <input
            type="checkbox"
            checked={options.stats}
            disabled={running}
            onChange={(event) => setOptions({ ...options, stats: event.target.checked })}
          />
          Include reading stats
        </label>
        <label>
          <input
            type="checkbox"
            checked={options.clippings}
            disabled={running}
            onChange={(event) => setOptions({ ...options, clippings: event.target.checked })}
          />
          Include clippings
        </label>
      </div>
      <div className="sync-account-fields">
        <label className="field">
          <span>Books to sync</span>
          <select value={scope} disabled={running} onChange={(event) => setScope(event.target.value as typeof scope)}>
            <option value="current">Current book</option>
            <option value="all">All books</option>
            <option value="book">One book</option>
          </select>
        </label>
        {scope === "book" && (
          <div className="sync-book-picker">
            <label className="field">
              <span>Book</span>
              <select
                value={selectedPath}
                disabled={running || !books?.paths.length}
                onChange={(event) => setSelectedPath(event.target.value)}
              >
                <option value="">Choose a book</option>
                {books?.paths.map((path) => (
                  <option value={path} key={path}>
                    {path.slice(1)}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" onClick={loadBooks} disabled={running || !serialTransferSupported()}>
              Load books from reader
            </button>
          </div>
        )}
        <label className="field">
          <span>Sync server</span>
          <input
            type="url"
            value={account.server}
            disabled={running}
            onChange={(e) => setAccount({ ...account, server: e.target.value })}
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>Username</span>
          <input
            value={account.username}
            disabled={running}
            onChange={(e) => setAccount({ ...account, username: e.target.value })}
            autoComplete="username"
            autoCapitalize="none"
          />
        </label>
        <label className="field">
          <span>Password</span>
          <input
            aria-label="Password"
            type="password"
            value={account.password}
            disabled={running}
            onChange={(e) => setAccount({ ...account, password: e.target.value })}
            autoComplete="current-password"
          />
          <small>Your password is kept only while this screen is open.</small>
        </label>
      </div>
      {!serialTransferSupported() && (
        <p role="alert">USB access is unavailable here. Open Inky desktop or a browser with Web Serial support.</p>
      )}
      <div className="sync-actions">
        <button
          className="primary"
          type="button"
          onClick={sync}
          disabled={
            running ||
            !serialTransferSupported() ||
            !account.server ||
            !account.username.trim() ||
            !account.password ||
            (scope === "book" && !selectedPath)
          }
        >
          <RefreshCw size={16} className={running ? "spin" : ""} />
          {running ? "Working…" : scope === "all" ? "Sync Books" : "Sync Book"}
        </button>
        {running && (
          <button type="button" onClick={cancel}>
            <X size={16} />
            Stop sync
          </button>
        )}
      </div>
      {!summary && status && <p role="status">{status}</p>}
      {error && (
        <SyncResultBanner title="Sync failed" failed>
          {error}
        </SyncResultBanner>
      )}
      {conflict && (
        <section className="sync-conflict" aria-labelledby="sync-conflict-title">
          <h3 id="sync-conflict-title">Choose a position</h3>
          <p>{conflict.local?.metadata?.title || conflict.path.split("/").pop()}</p>
          <p className="sync-book-path">{conflict.path}</p>
          <div className="sync-actions">
            {conflict.local && (
              <button type="button" onClick={() => choose("reader")}>
                Use reader · {percent(conflict.local.percentage)}
              </button>
            )}
            <button type="button" onClick={() => choose("server")}>
              Use server · {percent(conflict.remote.percentage)}
            </button>
            <button type="button" onClick={() => choose("skip")}>
              Skip book
            </button>
          </div>
          <p>
            <small>
              {conflict.local
                ? "Use reader sends its saved position to the server. Use server changes where this reader will resume."
                : "Use server restores the saved reading position on your reader."}
            </small>
          </p>
        </section>
      )}
      {summary && <SyncResults summary={summary} />}
    </section>
  );
}

function SyncResultBanner({ title, failed, children }: { title: string; failed: boolean; children?: string }) {
  const Icon = failed ? CircleX : CircleCheck;
  return (
    <div
      className={`flash-message sync-result-banner ${failed ? "error" : "success"}`}
      role={failed ? "alert" : "status"}
    >
      <Icon size={20} aria-hidden="true" />
      <div>
        <h3>{title}</h3>
        {children && <p>{children}</p>}
      </div>
    </div>
  );
}

function SyncResults({ summary }: { summary: SyncSummary }) {
  const successes: string[] = [];
  if (summary.uploaded > 0) successes.push(`${summary.uploaded} sent to server`);
  if (summary.downloaded > 0)
    successes.push(
      `${summary.downloaded} reading ${summary.downloaded === 1 ? "position" : "positions"} updated on your reader`
    );
  if (summary.unchanged > 0) successes.push(`${summary.unchanged} already matched`);
  if (summary.statsSynced) successes.push("Reading stats synced");
  if (summary.clippingsSynced) successes.push("Clippings synced");

  const failures = summary.failed.length;
  if (!successes.length && !failures) return null;

  const title = failures ? (successes.length ? "Sync completed with errors" : "Sync failed") : "Sync complete";
  return (
    <div className="sync-results">
      <SyncResultBanner title={title} failed={failures > 0} />
      {successes.length > 0 && (
        <ul className="sync-result-successes" aria-label="Successful outcomes">
          {successes.map((message) => (
            <li key={message}>
              <Check size={16} aria-hidden="true" />
              {message}
            </li>
          ))}
        </ul>
      )}
      {failures > 0 && (
        <details className="sync-result-failures">
          <summary>{failures === 1 ? "1 failure" : `${failures} failures`}</summary>
          <ul>
            {summary.failed.map((message, index) => (
              <li key={index}>
                <X size={16} aria-hidden="true" />
                {message}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
