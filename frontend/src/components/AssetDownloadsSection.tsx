import { ChevronDown, Download, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  ASSET_REPOSITORY,
  HYPHENATION_NAMES,
  assetDownloadPath,
  assetFilename,
  catalogQuery,
  parseCatalogResponse,
  readVerifiedAsset,
  readHyphenationBundle,
  saveAsset,
  type AssetChannel,
  type AssetEntry,
  type AssetKind,
  type CatalogResponse
} from "../assetDownloads";

type Props = {
  kind: AssetKind;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  busy: boolean;
  setBusy: (busy: boolean) => void;
};

export function AssetDownloadsSection({ kind, apiFetch, busy, setBusy }: Props) {
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [channel, setChannel] = useState<AssetChannel>("stable");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<AssetEntry | null>(null);
  const [ready, setReady] = useState<Uint8Array | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [progressTotal, setProgressTotal] = useState<number | undefined>();
  const [phase, setPhase] = useState("");
  const controller = useRef<AbortController | null>(null);
  const loadController = useRef<AbortController | null>(null);
  const title = kind === "hyphenation" ? "Hyphenation" : "Languages";
  const isLanguages = kind === "translation";

  useEffect(
    () => () => {
      controller.current?.abort();
      loadController.current?.abort();
    },
    []
  );

  async function load() {
    loadController.current?.abort();
    const abort = new AbortController();
    loadController.current = abort;
    setLoading(true);
    setError("");
    setCatalog(null);
    setNotice("");
    try {
      const response = await apiFetch(`/api/assets/${kind}?${catalogQuery(undefined, channel)}`, {
        signal: abort.signal
      });
      const data = parseCatalogResponse(await response.json(), kind, undefined, channel);
      if (!abort.signal.aborted) setCatalog(data);
    } catch (e) {
      if (!abort.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [kind, apiFetch, channel]);

  async function download(entry: AssetEntry) {
    if (!catalog || busy) return;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setSelected(entry);
    setReady(null);
    setError("");
    setNotice("");
    setProgress(null);
    setProgressTotal(undefined);
    setPhase("Downloading…");
    try {
      const response = await apiFetch(assetDownloadPath(catalog, entry), { signal: abort.signal });
      setPhase("Checking download…");
      const encoding = response.headers.get("content-encoding");
      setProgressTotal(
        isLanguages
          ? entry.bytes
          : !encoding || encoding === "identity"
            ? Number(response.headers.get("content-length")) || undefined
            : undefined
      );
      const data = isLanguages
        ? await readVerifiedAsset(response, entry, abort.signal, setProgress)
        : await readHyphenationBundle(response, catalog, entry, abort.signal, setProgress);
      abort.signal.throwIfAborted();
      if (isLanguages) {
        saveAsset(data, assetFilename(kind, entry));
        setNotice(`${entry.name} (${entry.code}) sent to browser downloads.`);
        setBusy(false);
        setSelected(null);
        setPhase("");
        return;
      }
      setReady(data);
      setPhase("Verified. Ready to save.");
    } catch (e) {
      if (abort.signal.aborted) setNotice("Download cancelled. No file was saved.");
      else setError(e instanceof Error ? e.message : String(e));
      setPhase("");
      setBusy(false);
      setSelected(null);
    } finally {
      abort.abort();
      if (controller.current === abort) controller.current = null;
    }
  }

  function cancel() {
    controller.current?.abort();
    if (ready) {
      setReady(null);
      setSelected(null);
      setPhase("");
      setBusy(false);
      setNotice("Download cancelled. No file was saved.");
    }
  }

  function save() {
    if (!ready || !selected) return;
    try {
      saveAsset(ready, assetFilename(kind, selected));
      setNotice(
        "Sent to browser downloads. Check your browser for the saved file; Inky cannot confirm the destination or device state."
      );
      setReady(null);
      setSelected(null);
      setPhase("");
      setBusy(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not open the save dialog. Try Save file again.");
    }
  }

  return (
    <details className="panel downloads-section">
      <summary className="downloads-section-summary">
        <div className="downloads-section-title">
          <ChevronDown className="downloads-section-chevron" size={22} aria-hidden="true" />
          <div>
            <h3>{title}</h3>
            <p>
              {isLanguages
                ? "Download individual menu languages for your SD card."
                : "External EPUB hyphenation packs. English is built in."}
            </p>
          </div>
        </div>
        <span>{loading ? "Loading…" : catalog ? `${catalog.catalog.entries.length} files` : "Not loaded"}</span>
      </summary>
      <div className="downloads-section-body">
        <p>
          {isLanguages ? (
            <>
              Download a YAML file and copy it to <code>/.crosspoint/languages/</code> on your SD card. On the reader,
              choose it in Settings → System → Device → Language.
            </>
          ) : (
            <>
              Download the ZIP with source and notices. Extract it and copy only the <code>.cphyph</code> pack to{" "}
              <code>/.crosspoint/hyphenation/</code>, then choose Install or Update in the reader’s Hyphenation Packs
              settings. EPUB book language selects the pack independently of UI language. Keep the complete archive when
              sharing the pack; the ZIP itself is not an installable pack.
            </>
          )}
        </p>
        <div className="downloads-section-toolbar">
          <label>
            Release{" "}
            <select
              value={channel}
              disabled={busy}
              onChange={(event) => setChannel(event.target.value as AssetChannel)}
            >
              <option value="stable">Stable</option>
              <option value="rc">Release candidate</option>
            </select>
          </label>
          <a href="https://github.com/uxjulia/crossink-assets" target="_blank" rel="noreferrer">
            View asset repository
          </a>
          <button className="icon-text" type="button" disabled={loading || busy} onClick={() => void load()}>
            <RefreshCw size={15} className={loading ? "spin" : ""} />
            {error ? "Retry catalog" : "Refresh"}
          </button>
        </div>
        {error && (
          <div className="flash-message error" role="alert">
            {error}
          </div>
        )}
        {notice && <p role="status">{notice}</p>}
        {loading && <p role="status">Loading {title.toLowerCase()}…</p>}
        {selected && (
          <div className="asset-transfer" role="status" aria-live="polite">
            <p>
              {selected.name || HYPHENATION_NAMES[selected.code]} ({selected.code}): {phase}
            </p>
            {!ready && (
              <progress
                aria-label={`Downloading ${selected.code}`}
                max={progressTotal}
                value={progressTotal ? (progress ?? undefined) : undefined}
              />
            )}
            <div className="asset-transfer-actions">
              <button type="button" onClick={cancel}>
                Cancel
              </button>
              {ready && (
                <button className="primary" type="button" onClick={save}>
                  {isLanguages ? "Save file" : "Save ZIP"}
                </button>
              )}
            </div>
          </div>
        )}
        {catalog && !loading && (
          <>
            <p>
              {isLanguages && " Missing or newer menu text falls back to English on the reader."}
            </p>
            {catalog.catalog.entries.length === 0 ? (
              <p>No downloads are available for this release channel yet.</p>
            ) : (
              <div className="downloads-package-grid">
                {catalog.catalog.entries.map((entry) => (
                  <article className="downloads-package-card" key={entry.code}>
                    <div>
                      <strong>
                        <bdi>{entry.name || HYPHENATION_NAMES[entry.code]}</bdi> ({entry.code})
                      </strong>
                      <span>
                        {(entry.bytes / 1024).toFixed(1)} KiB{" "}
                        {isLanguages ? "· YAML" : "pack · ZIP also includes source and notices"}
                      </span>
                    </div>
                    <button
                      className="primary icon-text"
                      type="button"
                      disabled={busy || loading}
                      onClick={() => void download(entry)}
                      aria-label={`Download ${entry.name || HYPHENATION_NAMES[entry.code]} (${entry.code})`}
                    >
                      <Download size={15} />
                      Download
                    </button>
                  </article>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </details>
  );
}
