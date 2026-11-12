import { ChevronDown, Download, LoaderCircle, Type } from "lucide-react";
import { useState } from "react";
import type { FormEvent } from "react";
import { downloadBlob, messageFromUnknown } from "../appUtils";

type FontResult = {
  family: string;
  format: "CFF" | "TrueType";
  repacked: boolean;
  original_bytes: number;
  output_bytes: number;
  unicode_characters: number;
  variation_sequences: number;
  coverage_preserved: boolean;
  device_verified: boolean;
  filename: string;
};

type Props = {
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
};

function fontSize(bytes: number) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

function preparationError(error: unknown) {
  const message = messageFromUnknown(error);
  try {
    const payload = JSON.parse(message) as { detail?: unknown };
    if (typeof payload.detail === "string") return payload.detail;
  } catch {
    // Network errors already have a readable message.
  }
  return message;
}

export function UiFontPreparation({ apiFetch }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [prepared, setPrepared] = useState<{ result: FontResult; blob: Blob } | null>(null);

  function selectFile(selected: File | null) {
    setPrepared(null);
    setError("");
    setFile(null);
    if (selected && !/\.(ttf|otf)$/i.test(selected.name)) {
      setError("Choose a static regular .ttf or .otf font.");
    } else if (selected && (!selected.size || selected.size > 32 * 1024 * 1024)) {
      setError("Choose a non-empty font file no larger than 32 MiB.");
    } else {
      setFile(selected);
    }
  }

  async function prepare(event: FormEvent) {
    event.preventDefault();
    if (!file || busy) return;
    setBusy(true);
    setError("");
    setPrepared(null);
    try {
      const body = new FormData();
      body.append("file", file);
      const response = await apiFetch("/api/fonts/prepare", { method: "POST", body });
      const result = JSON.parse(response.headers.get("X-Inky-Ui-Font") || "null") as FontResult | null;
      if (!result || !result.coverage_preserved || !result.filename) {
        throw new Error("The server did not return a complete font result. Please try again.");
      }
      setPrepared({ result, blob: await response.blob() });
    } catch (error) {
      setError(preparationError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="panel downloads-section" open>
      <summary className="downloads-section-summary">
        <div className="downloads-section-title">
          <ChevronDown className="downloads-section-chevron" size={22} aria-hidden="true" />
          <div>
            <h3>Prepare UI Fallback Font</h3>
            <p>Prepare a font that fills missing characters in CrossInk menus and filenames. This tool compresses large font files to reduce font-loading overhead when possible.</p>
          </div>
        </div>
      </summary>
      <form
        className="downloads-section-body ui-font-preparation"
        onSubmit={(event) => void prepare(event)}
        aria-busy={busy}
      >
        <label className="field">
          <span>Regular font (.ttf or .otf)</span>
          <input
            type="file"
            accept=".ttf,.otf"
            disabled={busy}
            onChange={(event) => selectFile(event.target.files?.[0] || null)}
          />
        </label>
        <p className="form-help">
          Choose one static regular font, up to 32 MiB. Variable fonts, collections, and bold or italic faces are not
          supported here. Your original file stays unchanged.
        </p>
        {file && (
          <p className="form-help">
            Selected: {file.name} · {fontSize(file.size)}
          </p>
        )}
        <button className="primary icon-text" type="submit" disabled={busy || !file}>
          {busy ? <LoaderCircle className="spin" size={16} /> : <Type size={16} />}
          {busy ? "Preparing font…" : "Prepare UI Fallback Font"}
        </button>
        {busy && (
          <p className="form-help" role="status">
            Large fonts can take a few minutes. You can keep this page open while Inky prepares the ZIP.
          </p>
        )}
        {error && (
          <div className="flash-message error" role="alert">
            {error}
          </div>
        )}
        {prepared && (
          <div className="ui-font-result" role="status">
            <h4>{prepared.result.family} is prepared</h4>
            <p>
              {prepared.result.repacked
                ? "Repacked CFF outlines to reduce font-loading overhead. The file may be larger on disk."
                : "This font uses TrueType outlines and was packaged unchanged."}
            </p>
            <dl>
              <div>
                <dt>Original font</dt>
                <dd>{fontSize(prepared.result.original_bytes)}</dd>
              </div>
              <div>
                <dt>Prepared font</dt>
                <dd>{fontSize(prepared.result.output_bytes)}</dd>
              </div>
              <div>
                <dt>Character coverage</dt>
                <dd>{prepared.result.unicode_characters.toLocaleString()} characters preserved</dd>
              </div>
              <div>
                <dt>Reader check</dt>
                <dd>Still needed on your device</dd>
              </div>
            </dl>
            <button
              className="primary icon-text"
              type="button"
              onClick={() => downloadBlob(prepared.blob, prepared.result.filename)}
            >
              <Download size={16} />
              Download Prepared UI Fallback Font
            </button>
            <div className="form-help dictionary-help">
              <p>
                Extract the ZIP and copy the <strong>{prepared.result.family}</strong> folder into{" "}
                <code>/.crosspoint/languages/fonts/</code> on your SD card. Move any previous regular font out of that
                family folder first.
              </p>
              <p>
                Eject the SD card or exit USB Drive, then choose the folder in{" "}
                <strong>Settings → System → Device → UI Fallback Font</strong>. Re-select it or restart after replacing
                a font.
              </p>
              <p>
                UI Fallback Font fills missing characters; it does not restyle ordinary supported text or change your
                reading font. Requires a supported reader with PSRAM, such as Picco, Sticky, X4 Classic, or X4 Pro.
              </p>
              <p>
                Preparation preserves character coverage but cannot guarantee that every font fits your reader's memory.
                Check the font on your device.
              </p>
            </div>
          </div>
        )}
      </form>
    </details>
  );
}
