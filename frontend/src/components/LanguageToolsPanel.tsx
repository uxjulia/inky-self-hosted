import {
  ArrowLeft,
  ChevronDown,
  CircleCheck,
  Download,
  FileUp,
  Languages,
  LoaderCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Upload,
  Usb,
  X
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, ReactNode } from "react";
import {
  bytes,
  cacheBytes,
  createEnglishLanguage,
  CUSTOM_TEMPLATE_URL,
  EMPTY_LANGUAGE,
  entryIssues,
  exportLanguage,
  fetchTemplate,
  fetchExistingLanguage,
  importLanguage,
  MAX_BUNDLE_BYTES,
  metadataIssues,
  parseTemplate,
  parseExistingLanguage,
  readLocalFile,
  safeFilename,
  TEMPLATE_URL,
  validateLanguage
} from "../languageEditor";
import type { Language, Template } from "../languageEditor";
import { isSerialTransferCanceled, sendBlobToSerialDevice, serialTransferSupported } from "../serialTransfer";

// CrossInk development: lib/LanguageCache/LanguageCache.h, language_cache::DIRECTORY.
const LANGUAGE_DIRECTORY = "/.crossink/languages";

type TranslationSource = { code: string; label: string; loadedCount: number; sha256?: string };
type View = "choose" | "edit";
type Filter = "all" | "untranslated" | "changed" | "issues";
const PAGE_SIZE = 50;
const FILTER_LABELS: Record<Filter, string> = {
  all: "All",
  untranslated: "Untranslated",
  changed: "Changed",
  issues: "Needs fixing"
};
type Pending =
  | {
      kind: "template";
      template: Template;
      source: string;
      fixture: boolean;
      translations: Record<string, string> | null;
    }
  | { kind: "language"; language: Language; provenance: TranslationSource | null };
const emptyBaseline = JSON.stringify(EMPTY_LANGUAGE);
// Keep drafts in page memory across Inky tools; no text is uploaded or saved in browser storage.
let retainedDraft: {
  template: Template | null;
  source: string;
  language: Language;
  baseline: string;
  fixture: boolean;
  translations: Record<string, string> | null;
  provenance: TranslationSource | null;
  view: View;
} = {
  template: null,
  source: "",
  language: EMPTY_LANGUAGE,
  baseline: emptyBaseline,
  fixture: false,
  translations: null,
  provenance: null,
  view: "choose"
};
window.addEventListener("beforeunload", (event) => {
  if (JSON.stringify(retainedDraft.language) !== retainedDraft.baseline) {
    event.preventDefault();
    event.returnValue = "";
  }
});

export function LanguageToolsPanel({
  apiFetch,
  canFetchReleaseCandidate
}: {
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  canFetchReleaseCandidate: boolean;
}) {
  const [template, setTemplate] = useState<Template | null>(retainedDraft.template);
  const [source, setSource] = useState(retainedDraft.source);
  const [fixtureSource, setFixtureSource] = useState(retainedDraft.fixture);
  const [releaseTranslations, setReleaseTranslations] = useState(retainedDraft.translations);
  const [language, setLanguage] = useState<Language>(retainedDraft.language);
  const [baseline, setBaseline] = useState(retainedDraft.baseline);
  const [provenance, setProvenance] = useState<TranslationSource | null>(retainedDraft.provenance);
  const [view, setView] = useState<View>(retainedDraft.view);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [pageCount, setPageCount] = useState(1);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [saved, setSaved] = useState<{ filename: string; viaUsb: boolean } | null>(null);
  const [sending, setSending] = useState(false);
  const [transferStatus, setTransferStatus] = useState<{ percent: number; message: string } | null>(null);
  const usbTransfer = useRef<AbortController | null>(null);
  const [overwrite, setOverwrite] = useState<{ filename: string; resolve: (replace: boolean) => void } | null>(null);
  const overwriteCancel = useRef<HTMLButtonElement | null>(null);
  const usbSupported = serialTransferSupported();
  const [pickedCode, setPickedCode] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rcAvailable, setRcAvailable] = useState(false);
  const [loading, setLoading] = useState(!retainedDraft.template);
  const [loadingLanguage, setLoadingLanguage] = useState(false);
  const [requestedCode, setRequestedCode] = useState("");
  const [retryCode, setRetryCode] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const templateInput = useRef<HTMLInputElement>(null);
  const translationInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const templateEpoch = useRef(0);
  const languageRequest = useRef<AbortController | null>(null);
  const languageEpoch = useRef(0);
  const dirty = JSON.stringify(language) !== baseline;
  const templateRef = useRef(template);
  templateRef.current = template;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    retainedDraft = {
      template,
      source,
      language,
      baseline,
      fixture: fixtureSource,
      translations: releaseTranslations,
      provenance,
      view
    };
  }, [template, source, language, baseline, fixtureSource, releaseTranslations, provenance, view]);
  useEffect(
    () => () => {
      const controller = usbTransfer.current;
      usbTransfer.current = null;
      controller?.abort();
    },
    []
  );
  useEffect(() => {
    if (overwrite) {
      overwriteCancel.current?.focus();
      overwriteCancel.current?.scrollIntoView({ block: "nearest" });
    }
  }, [overwrite]);
  const issues = useMemo(() => (template ? validateLanguage(language, template) : []), [language, template]);
  const fieldIssues = useMemo(() => (template ? metadataIssues(language, template) : {}), [language, template]);
  const rowIssues = useMemo(() => {
    const result: Record<string, string[]> = {};
    for (const entry of template?.entries || []) {
      const found = entryIssues(entry, language.values[entry.key] || "", template!);
      if (found.length) result[entry.key] = found;
    }
    return result;
  }, [language, template]);
  const baselineValues = useMemo(() => (JSON.parse(baseline) as Language).values, [baseline]);
  const isChanged = (key: string) => (language.values[key] || "") !== (baselineValues[key] || "");
  const allEntries = template?.entries || [];
  const counts: Record<Filter, number> = {
    all: allEntries.length,
    untranslated: allEntries.filter((entry) => !language.values[entry.key]).length,
    changed: allEntries.filter((entry) => isChanged(entry.key)).length,
    issues: Object.keys(rowIssues).length
  };
  const translated = counts.all - counts.untranslated;
  const matchesFilter = (key: string) =>
    filter === "untranslated"
      ? !language.values[key]
      : filter === "changed"
        ? isChanged(key)
        : filter === "issues"
          ? Boolean(rowIssues[key])
          : true;
  const entries = allEntries.filter(
    (entry) =>
      matchesFilter(entry.key) &&
      `${entry.key} ${entry.english} ${language.values[entry.key] || ""}`.toLowerCase().includes(query.toLowerCase())
  );
  const visible = entries.slice(0, pageCount * PAGE_SIZE);
  const editable = template?.languages || [];
  const hasDraft = Boolean(language.code || language.name || provenance || dirty);
  const busy = loading || loadingLanguage || sending;
  function cancelTemplate() {
    request.current?.abort();
    templateEpoch.current++;
    setLoading(false);
  }
  function cancelLanguage() {
    languageRequest.current?.abort();
    languageEpoch.current++;
    setLoadingLanguage(false);
    setRetryCode("");
  }
  function apply(
    next: Template,
    nextSource: string,
    fixture = false,
    translations: Record<string, string> | null = null
  ) {
    cancelTemplate();
    cancelLanguage();
    setTemplate(next);
    setSource(nextSource);
    setFixtureSource(fixture);
    setReleaseTranslations(translations);
    setLanguage({ ...EMPTY_LANGUAGE, values: {} });
    setBaseline(emptyBaseline);
    setProvenance(null);
    setPending(null);
    setNotice("");
    setQuery("");
    setError("");
    setView("choose");
  }
  function offer(
    next: Template,
    nextSource: string,
    fixture = false,
    translations: Record<string, string> | null = null
  ) {
    if (dirtyRef.current || provenance) {
      setPending({ kind: "template", template: next, source: nextSource, fixture, translations });
      setNotice(
        "The new template is ready, but switching clears your current translation. Download your changes first if you want to keep them."
      );
    } else apply(next, nextSource, fixture, translations);
  }
  function applyLanguage(next: Language, nextSource: TranslationSource | null) {
    cancelLanguage();
    setLanguage(next);
    setBaseline(nextSource && !nextSource.code ? emptyBaseline : JSON.stringify(next));
    setProvenance(nextSource);
    setPending(null);
    setError("");
    setNotice(
      nextSource?.code === "EN"
        ? "English edits are saved as a custom language. Choose it in your reader's language menu to use your edits."
        : nextSource
          ? `Loaded ${Object.values(next.values).filter(Boolean).length} translated strings. Empty strings show in English on the reader.`
          : ""
    );
    setView("edit");
    setFilter("all");
    setQuery("");
    setPageCount(1);
    setAttempted(false);
    setSaved(null);
    setTransferStatus(null);
    // New languages need a code and name first; loaded ones usually only need their strings edited.
    setDetailsOpen(
      !nextSource || Boolean(templateRef.current && Object.keys(metadataIssues(next, templateRef.current)).length)
    );
  }
  function offerLanguage(next: Language, nextSource: TranslationSource | null) {
    if (dirtyRef.current) {
      setPending({ kind: "language", language: next, provenance: nextSource });
      setNotice("You have changes that haven't been saved yet. Opening another language discards them.");
    } else applyLanguage(next, nextSource);
  }
  async function checkReleaseCandidate(signal: AbortSignal) {
    try {
      const response = await apiFetch("/api/languages/releases", { signal, cache: "no-store" });
      const result = (await response.json()) as { rcAvailable?: boolean };
      if (!signal.aborted) setRcAvailable(result.rcAvailable === true);
    } catch {
      if (!signal.aborted) setRcAvailable(false);
    }
  }
  async function loadLive(releaseCandidate = false) {
    cancelTemplate();
    cancelLanguage();
    const epoch = templateEpoch.current;
    const translationEpoch = languageEpoch.current;
    const controller = new AbortController();
    request.current = controller;
    const useReleaseBundle = canFetchReleaseCandidate && (releaseCandidate || !CUSTOM_TEMPLATE_URL);
    const timer = useReleaseBundle ? setTimeout(() => controller.abort(), 60000) : undefined;
    if (!releaseCandidate && canFetchReleaseCandidate) void checkReleaseCandidate(controller.signal);
    setLoading(true);
    setError("");
    setPending(null);
    try {
      let next: Template;
      let nextSource = TEMPLATE_URL;
      let translations: Record<string, string> | null = null;
      if (useReleaseBundle) {
        const response = await apiFetch(
          releaseCandidate ? "/api/languages/release-candidate" : "/api/languages/latest",
          { signal: controller.signal, cache: "no-store" }
        );
        const bundle = (await response.json()) as {
          source: string;
          template: string;
          translations: Record<string, string>;
        };
        next = await parseTemplate(bundle.template);
        nextSource = bundle.source;
        translations = bundle.translations;
      } else next = await fetchTemplate(controller.signal);
      if (!controller.signal.aborted && epoch === templateEpoch.current && translationEpoch === languageEpoch.current)
        offer(next, nextSource, false, translations);
    } catch (cause) {
      if (epoch === templateEpoch.current && translationEpoch === languageEpoch.current) {
        setError(
          controller.signal.aborted
            ? "Template request stopped or timed out. Try again."
            : cause instanceof Error
              ? cause.message
              : String(cause)
        );
      }
    } finally {
      clearTimeout(timer);
      if (request.current === controller && epoch === templateEpoch.current) setLoading(false);
    }
  }
  useEffect(() => {
    const availability = new AbortController();
    if (!retainedDraft.template) void loadLive();
    else if (canFetchReleaseCandidate) void checkReleaseCandidate(availability.signal);
    return () => {
      availability.abort();
      request.current?.abort();
      templateEpoch.current++;
      languageRequest.current?.abort();
      languageEpoch.current++;
    };
  }, []);
  async function loadFixture() {
    if (!import.meta.env.DEV) return;
    cancelTemplate();
    cancelLanguage();
    const templateOperation = templateEpoch.current;
    const epoch = languageEpoch.current;
    setError("");
    try {
      const { default: fixture } = await import("../fixtures/language-template.json?raw");
      const next = await parseTemplate(fixture);
      if (epoch !== languageEpoch.current || templateOperation !== templateEpoch.current) return;
      offer(next, "Included English template (for development)", true);
    } catch (cause) {
      if (epoch !== languageEpoch.current || templateOperation !== templateEpoch.current) return;
      setError(String(cause));
    }
  }
  async function uploadTemplate(file?: File) {
    if (!file) return;
    cancelTemplate();
    cancelLanguage();
    const templateOperation = templateEpoch.current;
    const epoch = languageEpoch.current;
    setError("");
    try {
      const next = await parseTemplate(await readLocalFile(file, MAX_BUNDLE_BYTES));
      if (epoch !== languageEpoch.current || templateOperation !== templateEpoch.current) return;
      offer(next, `Local template: ${file.name}`);
    } catch (cause) {
      if (epoch !== languageEpoch.current || templateOperation !== templateEpoch.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  async function loadExisting(code: string) {
    if (!template) return;
    cancelLanguage();
    setError("");
    setNotice("");
    setPending(null);
    setRequestedCode(code);
    if (!code) {
      offerLanguage({ ...EMPTY_LANGUAGE, values: {} }, null);
      return;
    }
    if (code === "EN") {
      const english = createEnglishLanguage(template);
      offerLanguage(english, {
        code,
        label: "English from the loaded template",
        loadedCount: Object.values(english.values).filter(Boolean).length
      });
      return;
    }
    const pinnedTemplate = template;
    const epoch = languageEpoch.current;
    const controller = new AbortController();
    languageRequest.current = controller;
    setLoadingLanguage(true);
    try {
      const registered = pinnedTemplate.languages.find((item) => item.code === code);
      if (!registered?.translation)
        throw new Error(
          "Existing translations are unavailable for this language in the loaded catalog. Import a matching YAML or create a new language."
        );
      let loaded: Language;
      if (releaseTranslations) {
        const text = releaseTranslations[registered.translation.filename];
        if (typeof text !== "string")
          throw new Error("This release bundle is missing the selected translation. Reload the template.");
        loaded = await parseExistingLanguage(text, pinnedTemplate, code);
      } else if (import.meta.env.DEV) {
        if (fixtureSource) {
          const { loadDevelopmentTranslation } = await import("../developmentLanguageFixtures");
          loaded = await parseExistingLanguage(
            await loadDevelopmentTranslation(registered.translation.filename),
            pinnedTemplate,
            code
          );
        } else loaded = await fetchExistingLanguage(pinnedTemplate, code, controller.signal);
      } else loaded = await fetchExistingLanguage(pinnedTemplate, code, controller.signal);
      if (controller.signal.aborted || epoch !== languageEpoch.current || templateRef.current !== pinnedTemplate)
        return;
      offerLanguage(loaded, {
        code,
        loadedCount: Object.values(loaded.values).filter(Boolean).length,
        label: fixtureSource
          ? "Included development translation"
          : releaseTranslations
            ? `${source}#${registered.translation.filename}`
            : new URL(registered.translation.filename, TEMPLATE_URL).href,
        sha256: registered.translation.sha256
      });
    } catch (cause) {
      if (!controller.signal.aborted && epoch === languageEpoch.current && templateRef.current === pinnedTemplate) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setRetryCode(code);
      }
    } finally {
      if (epoch === languageEpoch.current) setLoadingLanguage(false);
    }
  }
  async function uploadTranslation(file?: File) {
    if (!file || !template) return;
    cancelLanguage();
    const epoch = languageEpoch.current;
    setError("");
    try {
      const text = await readLocalFile(file, template.limits.sourceBytes);
      if (epoch !== languageEpoch.current) return;
      const imported = importLanguage(text, template);
      if (templateRef.current !== template)
        throw new Error("The template changed during import. Import this file again against the loaded template.");
      offerLanguage(imported, {
        code: "",
        loadedCount: Object.values(imported.values).filter(Boolean).length,
        label: `Imported local translation: ${file.name}`
      });
    } catch (cause) {
      if (epoch !== languageEpoch.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  function prepareExport() {
    if (!template || busy) return;
    if (issues.length) {
      setAttempted(true);
      if (Object.keys(fieldIssues).length) setDetailsOpen(true);
      else if (counts.issues) {
        setFilter("issues");
        setPageCount(1);
      }
      return;
    }
    return {
      filename: safeFilename(language.code),
      blob: new Blob([exportLanguage(language, template)], { type: "application/yaml;charset=utf-8" }),
      snapshot: JSON.stringify(language)
    };
  }
  function download() {
    const exported = prepareExport();
    if (!exported) return;
    const { blob, filename, snapshot } = exported;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setBaseline(snapshot);
    setAttempted(false);
    setNotice("");
    setSaved({ filename, viaUsb: false });
    setTransferStatus(null);
  }
  async function sendViaUsb() {
    if (usbTransfer.current || pending || !usbSupported) return;
    const exported = prepareExport();
    if (!exported) return;
    const controller = new AbortController();
    usbTransfer.current = controller;
    setSending(true);
    setSaved(null);
    setError("");
    setRetryCode("");
    setAttempted(false);
    setTransferStatus({ percent: 0, message: "Choose your reader to start the USB transfer." });
    try {
      await sendBlobToSerialDevice(
        exported.blob,
        exported.filename,
        LANGUAGE_DIRECTORY,
        (percent, message) => {
          if (usbTransfer.current === controller) setTransferStatus({ percent, message });
        },
        undefined,
        controller.signal,
        (filename) =>
          new Promise<boolean>((resolve) => {
            if (controller.signal.aborted) return resolve(false);
            const finish = (replace: boolean) => {
              controller.signal.removeEventListener("abort", cancel);
              if (usbTransfer.current === controller) setOverwrite(null);
              resolve(replace);
            };
            const cancel = () => finish(false);
            controller.signal.addEventListener("abort", cancel, { once: true });
            setTransferStatus({ percent: 4, message: "Waiting for your choice." });
            setOverwrite({ filename, resolve: finish });
          })
      );
      if (usbTransfer.current !== controller || controller.signal.aborted) return;
      // Edits made during the transfer still count as unsaved.
      setBaseline(exported.snapshot);
      setSaved({ filename: exported.filename, viaUsb: true });
      setTransferStatus(null);
      setNotice("");
    } catch (cause) {
      if (usbTransfer.current !== controller) return;
      if (
        controller.signal.aborted ||
        isSerialTransferCanceled(cause) ||
        (cause instanceof Error && cause.name === "NotFoundError")
      ) {
        setTransferStatus({ percent: 0, message: "USB send canceled. Your translation is still here." });
      } else {
        const message = cause instanceof Error ? cause.message : String(cause);
        setTransferStatus(null);
        setError(
          message.includes("ERR:protected_path")
            ? "Enable Show Hidden Files on your reader, return to Home, then try again. CrossInk needs this setting to write to /.crossink/languages/."
            : message.includes("ERR:not_on_home")
              ? "Return to the reader's Home screen, then try sending again."
              : `USB send failed: ${message}`
        );
      }
    } finally {
      if (usbTransfer.current === controller) {
        usbTransfer.current = null;
        setSending(false);
      }
    }
  }
  function metadata<K extends keyof Omit<Language, "values">>(key: K, value: Language[K]) {
    setLanguage((previous) => ({ ...previous, [key]: value }));
  }
  function setValue(key: string, value: string) {
    setLanguage((previous) => ({ ...previous, values: { ...previous.values, [key]: value } }));
  }
  function changeFilter(next: Filter) {
    setFilter(next);
    setPageCount(1);
  }
  function handleDrag(event: DragEvent<HTMLElement>) {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDragOver(true);
  }
  function handleDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragOver(false);
    if (busy || pending) return;
    void uploadTranslation(event.dataTransfer.files[0]);
  }
  const templateActions = (
    <>
      <div className="language-actions">
        <button type="button" onClick={() => void loadLive()} disabled={busy}>
          <RefreshCw size={15} className={loading ? "spin" : undefined} />
          {loading ? "Loading template…" : template ? "Reload latest template" : "Try latest template"}
        </button>
        {rcAvailable && (
          <button
            type="button"
            className={!template ? "primary" : undefined}
            onClick={() => void loadLive(true)}
            disabled={busy}
          >
            <Download size={15} />
            Load latest RC template
          </button>
        )}
        <button type="button" onClick={() => templateInput.current?.click()} disabled={busy}>
          <Upload size={15} />
          Load template file
        </button>
        {import.meta.env.DEV && (
          <button type="button" onClick={() => void loadFixture()} disabled={busy}>
            Use included template (dev)
          </button>
        )}
      </div>
    </>
  );
  const fieldError = (field: keyof typeof fieldIssues) =>
    (attempted || language[field]) && fieldIssues[field] ? fieldIssues[field] : "";
  const displayName = language.name || (language.code ? language.code : "New language");

  return (
    <section className="language-page" role="tabpanel" id="language-tools-panel" aria-labelledby="language-tools-tab">
      <input
        ref={templateInput}
        hidden
        type="file"
        accept=".json,application/json"
        onChange={(event) => {
          void uploadTemplate(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      <input
        ref={translationInput}
        hidden
        type="file"
        accept=".yaml,.yml,application/yaml"
        onChange={(event) => {
          void uploadTranslation(event.target.files?.[0]);
          event.target.value = "";
        }}
      />

      {view === "choose" || !template ? (
        <div className="panel language-intro">
          <p className="eyebrow">Crossink SD languages</p>
          <h2>Translate your reader</h2>
          <p>
            Edit the words Cross<span className="serif">I</span>nk shows on screen, then download a language file or
            send it to your SD card over USB (if you have an unlocked device). Your edits stay in this browser until you
            download or send them.
            <br />
            <small>Requires CrossInk 2.0.0 or later on your reader.</small>
          </p>
        </div>
      ) : null}

      {error && (
        <div className="flash-message error language-message" role="alert">
          <span>{error}</span>
          {retryCode && (
            <button type="button" onClick={() => void loadExisting(retryCode)} disabled={busy}>
              <RefreshCw size={15} />
              Try again
            </button>
          )}
        </div>
      )}

      {pending && (
        <div className="flash-message warning language-message" role="alert">
          <span>{notice}</span>
          <div className="language-actions">
            <button type="button" onClick={download} disabled={busy || issues.length > 0}>
              <Download size={15} />
              Download current first
            </button>
            <button
              type="button"
              onClick={() =>
                pending.kind === "template"
                  ? apply(pending.template, pending.source, pending.fixture, pending.translations)
                  : applyLanguage(pending.language, pending.provenance)
              }
            >
              Discard and continue
            </button>
            <button
              type="button"
              onClick={() => {
                setPending(null);
                setNotice("");
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {!template && loading && (
        <div className="panel language-loading" role="status">
          <LoaderCircle size={18} className="spin" />
          Loading the latest CrossInk strings…
        </div>
      )}

      {!template && !loading && (
        <div className="panel language-unavailable">
          <h3>Choose a language template</h3>
          <p>
            The latest template isn't available right now.{" "}
            {rcAvailable
              ? "Load a release candidate or choose a template file to get started."
              : "Choose a template file from a firmware release to get started."}
          </p>
          {templateActions}
        </div>
      )}

      {template && view === "choose" && (
        <>
          {hasDraft && (
            <div className="panel language-resume">
              <div>
                <strong>Continue editing {displayName}</strong>
                <span>
                  {translated} of {counts.all} strings translated
                  {dirty ? " · changes not saved yet" : ""}
                </span>
              </div>
              <button type="button" className="primary" onClick={() => setView("edit")}>
                Continue
              </button>
            </div>
          )}
          <div className="language-start">
            <div className="panel language-start-card">
              <Languages size={22} aria-hidden="true" />
              <h3>Edit a CrossInk language</h3>
              <p>Start from a translation that ships with CrossInk and fix or finish it.</p>
              <label className="language-start-field">
                <span className="sr-only">Language to edit</span>
                <span className="select-control">
                  <select
                    value={loadingLanguage ? requestedCode : pickedCode}
                    disabled={busy || Boolean(pending)}
                    onChange={(event) => setPickedCode(event.target.value)}
                  >
                    <option value="">Choose a language…</option>
                    {editable.map((item) => (
                      <option key={item.code} value={item.code} disabled={item.code !== "EN" && !item.translation}>
                        {item.name} ({item.code}){item.code === "EN" || item.translation ? "" : " · not available"}
                      </option>
                    ))}
                  </select>
                  <ChevronDown aria-hidden="true" />
                </span>
              </label>
              <button
                type="button"
                className="primary"
                disabled={!pickedCode || busy || Boolean(pending)}
                onClick={() => void loadExisting(pickedCode)}
              >
                {loadingLanguage ? <LoaderCircle size={15} className="spin" /> : null}
                {loadingLanguage ? "Loading…" : "Edit language"}
              </button>
            </div>

            <div
              className={`panel language-start-card language-drop${dragOver ? " drag-over" : ""}`}
              onDragEnter={handleDrag}
              onDragOver={handleDrag}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false);
              }}
              onDrop={handleDrop}
            >
              <FileUp size={22} aria-hidden="true" />
              <h3>Open a language file</h3>
              <p>
                Continue a file you downloaded earlier, or one from <code>/.crossink/languages/</code> on your SD
                card. Drop a <code>.yaml</code> file here.
              </p>
              <button
                type="button"
                disabled={busy || Boolean(pending)}
                onClick={() => translationInput.current?.click()}
              >
                <Upload size={15} />
                Choose file…
              </button>
            </div>

            <div className="panel language-start-card">
              <Plus size={22} aria-hidden="true" />
              <h3>Start a new language</h3>
              <p>
                Begin with every string in English and translate as much as you like. Anything left empty stays English.
              </p>
              <button
                type="button"
                disabled={busy || Boolean(pending)}
                onClick={() => offerLanguage({ ...EMPTY_LANGUAGE, values: {} }, null)}
              >
                <Plus size={15} />
                New language
              </button>
            </div>
          </div>
        </>
      )}

      {template && view === "edit" && (
        <>
          <div className="panel language-bar">
            <button
              type="button"
              className="language-back"
              aria-label="Back to all languages"
              onClick={() => setView("choose")}
              disabled={busy}
            >
              <ArrowLeft size={15} />
              <span>All languages</span>
            </button>
            <div className="language-bar-title">
              <strong>
                {displayName}
                {language.code && language.name ? <code>{language.code}</code> : null}
              </strong>
              <div className="language-bar-progress">
                <progress value={translated} max={counts.all} aria-label="Translation progress" />
                <span>
                  {translated} / {counts.all} translated
                  {dirty ? " · not saved" : ""}
                </span>
              </div>
            </div>
            <div className="language-actions language-save-actions">
              <button type="button" className="primary" disabled={busy || Boolean(pending)} onClick={download}>
                <Download size={15} />
                Download for SD card
              </button>
              <button
                type="button"
                disabled={busy || Boolean(pending) || !usbSupported}
                onClick={() => void sendViaUsb()}
                aria-describedby="language-usb-hint"
              >
                <Usb size={15} />
                {sending ? "Sending…" : "Send to SD card via USB"}
              </button>
            </div>
          </div>

          <p className="language-hint" id="language-usb-hint">
            {usbSupported ? (
              <>
                Connect your reader by USB, enable <strong>Show Hidden Files</strong>, and stay on its Home screen. Inky
                creates <code>{LANGUAGE_DIRECTORY}/</code> if needed and saves the language file there. If the same
                filename already exists, Inky asks before replacing it.
              </>
            ) : (
              <>
                USB transfer is unavailable in this browser. Use a browser with Web Serial support, such as desktop
                Chrome or Edge, or download the file for your SD card.
              </>
            )}
          </p>
          {transferStatus && (
            <div className="language-transfer" role="status">
              <span>{transferStatus.message}</span>
              {sending && !overwrite && (
                <>
                  <progress value={transferStatus.percent} max={100} aria-label="USB transfer progress" />
                  <button type="button" onClick={() => usbTransfer.current?.abort()}>
                    Cancel USB send
                  </button>
                </>
              )}
            </div>
          )}

          {overwrite && (
            <div
              className="flash-message warning language-message"
              role="alert"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  overwrite.resolve(false);
                }
              }}
            >
              <div>
                <strong>Replace existing file?</strong>
                <p>
                  <code>
                    {LANGUAGE_DIRECTORY}/{overwrite.filename}
                  </code>{" "}
                  already exists on your SD card.
                </p>
                <p>Replace it with this translation? Other files will stay unchanged.</p>
              </div>
              <div className="language-actions">
                <button type="button" ref={overwriteCancel} onClick={() => overwrite.resolve(false)}>
                  Cancel
                </button>
                <button type="button" className="primary" onClick={() => overwrite.resolve(true)}>
                  Replace file
                </button>
              </div>
            </div>
          )}

          {notice && !pending && !dirty && (
            <p className="language-notice" role="status">
              {notice}
            </p>
          )}

          {saved && !dirty && (
            <div className="flash-message success language-message" role="status">
              <CircleCheck size={18} aria-hidden="true" />
              <div>
                <strong>
                  {saved.viaUsb ? "Sent to SD card" : "Downloaded"}: {saved.filename}
                </strong>
                <ol>
                  <li>
                    {saved.viaUsb ? (
                      <>
                        Saved to{" "}
                        <code>
                          {LANGUAGE_DIRECTORY}/{saved.filename}
                        </code>{" "}
                        on your reader.
                      </>
                    ) : (
                      <>
                        Copy it to <code>{LANGUAGE_DIRECTORY}/</code> on your SD card.
                      </>
                    )}
                  </li>
                  <li>
                    On the reader, open <strong>Settings → System → Device → Language</strong> and choose{" "}
                    {language.name || language.code} to apply it and restart the reader.
                  </li>
                </ol>
                <p>
                  If the reader reports a duplicate language, remove the older YAML file for the same language from that
                  folder, then select the language again.
                </p>
              </div>
              <button type="button" className="language-dismiss" aria-label="Dismiss" onClick={() => setSaved(null)}>
                <X size={15} />
              </button>
            </div>
          )}

          {attempted && issues.length > 0 && (
            <div className="flash-message warning language-message" role="alert">
              <div>
                <strong>
                  Fix {issues.length === 1 ? "1 problem" : `${issues.length} problems`} before downloading or sending
                </strong>
                <ul>
                  {issues.slice(0, 4).map((issue) => (
                    <li key={issue}>{issue}</li>
                  ))}
                </ul>
                {issues.length > 4 && <p>And {issues.length - 4} more.</p>}
              </div>
            </div>
          )}

          <details
            className="panel language-details"
            open={detailsOpen}
            onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
          >
            <summary>
              <span>Language details</span>
              {Object.keys(fieldIssues).length > 0 && <span className="language-pill warning">Needs info</span>}
            </summary>
            <div className="language-metadata">
              <Field
                label="Language code"
                hint={
                  provenance?.code === "EN"
                    ? "English edits use a custom code, like EN-CUSTOM. EN is reserved for built-in English."
                    : "Short ID used for the file name, like ES or PT-BR."
                }
                error={fieldError("code")}
              >
                <input
                  placeholder="e.g. ES"
                  value={language.code}
                  maxLength={31}
                  onChange={(event) => metadata("code", event.target.value.toUpperCase())}
                  list="language-code-options"
                  aria-invalid={Boolean(fieldError("code"))}
                />
              </Field>
              <datalist id="language-code-options">
                {editable
                  .filter((item) => item.code !== "EN")
                  .map((item) => (
                    <option key={item.code} value={item.code}>
                      {item.name}
                    </option>
                  ))}
              </datalist>
              <Field
                label="Language name"
                hint="Shown in the reader's language menu, written in the language itself."
                error={fieldError("name")}
              >
                <input
                  placeholder="e.g. Español"
                  value={language.name}
                  onChange={(event) => metadata("name", event.target.value)}
                  aria-invalid={Boolean(fieldError("name"))}
                />
              </Field>
              <Field label="Text direction" hint="Right to left for languages like Arabic or Hebrew.">
                <span className="select-control">
                  <select
                    value={language.direction}
                    onChange={(event) => metadata("direction", event.target.value as Language["direction"])}
                  >
                    <option value="ltr">Left to right</option>
                    <option value="rtl">Right to left</option>
                  </select>
                  <ChevronDown aria-hidden="true" />
                </span>
              </Field>
              <Field
                label="Default keyboard"
                hint="On-screen keyboard used when typing."
                error={fieldError("keyboard")}
              >
                <span className="select-control">
                  <select value={language.keyboard} onChange={(event) => metadata("keyboard", event.target.value)}>
                    {!template.languages.some((item) => item.code === language.keyboard) && (
                      <option value={language.keyboard}>{language.keyboard} (falls back to English)</option>
                    )}
                    {template.languages.map((item) => (
                      <option key={item.code} value={item.code}>
                        {item.name} ({item.code})
                      </option>
                    ))}
                  </select>
                  <ChevronDown aria-hidden="true" />
                </span>
              </Field>
            </div>
            <p className="language-hint">
              Translating doesn't add fonts or keyboards, so characters the reader's fonts don't cover won't display.
              File size: {Math.ceil(bytes(exportLanguage(language, template)) / 1024)} of 256 KiB · Reader memory:{" "}
              {Math.ceil(cacheBytes(language, template) / 1024)} of 64 KiB.
            </p>
          </details>

          <div className="panel language-strings">
            <div className="language-filters">
              <label className="language-search">
                <Search size={15} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Search strings"
                  placeholder="Search English or translations"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setPageCount(1);
                  }}
                />
              </label>
              <div className="segmented language-segmented" role="group" aria-label="Filter strings">
                {(Object.keys(FILTER_LABELS) as Filter[]).map((key) => (
                  <button
                    key={key}
                    type="button"
                    className={filter === key ? "active" : ""}
                    aria-pressed={filter === key}
                    onClick={() => changeFilter(key)}
                  >
                    {FILTER_LABELS[key]}
                    <span className="language-count">{counts[key]}</span>
                  </button>
                ))}
              </div>
            </div>

            {visible.map((entry) => {
              const value = language.values[entry.key] || "";
              const problems = rowIssues[entry.key];
              const changed = isChanged(entry.key);
              return (
                <article
                  className={`language-row${problems ? " has-issue" : value ? " is-translated" : ""}`}
                  key={entry.key}
                >
                  <div className="language-source">
                    <p className="language-english" lang="en">
                      {entry.english}
                    </p>
                    <div className="language-meta">
                      <code>{entry.key}</code>
                      {entry.formatted && (
                        <span className="language-pill" title="Keep placeholders like %d or %s in the same order.">
                          Keep placeholders
                        </span>
                      )}
                      {!entry.active && <span className="language-pill">Not used by current firmware</span>}
                    </div>
                  </div>
                  <div className="language-target">
                    <textarea
                      aria-label={`Translation for "${entry.english}"`}
                      aria-invalid={Boolean(problems)}
                      placeholder="Empty: shows in English"
                      rows={Math.max(2, Math.min(5, entry.english.split("\n").length + 1))}
                      dir={language.direction}
                      value={value}
                      onChange={(event) => setValue(entry.key, event.target.value)}
                    />
                    {(problems || changed) && (
                      <div className="language-row-status">
                        {problems && <span className="language-row-error">{problems.join(" ")}</span>}
                        {changed && (
                          <button
                            type="button"
                            className="language-revert"
                            onClick={() => setValue(entry.key, baselineValues[entry.key] || "")}
                          >
                            <RotateCcw size={13} />
                            Undo change
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
            {!entries.length && (
              <p className="language-empty">
                {filter === "issues"
                  ? "No problems found."
                  : filter === "changed"
                    ? "No changes yet."
                    : filter === "untranslated" && !query
                      ? "Every string is translated."
                      : "No strings match this search."}
              </p>
            )}
            {entries.length > visible.length && (
              <button type="button" className="language-more" onClick={() => setPageCount((page) => page + 1)}>
                Show more ({entries.length - visible.length} remaining)
              </button>
            )}
          </div>
        </>
      )}

      {template && (
        <details className="language-advanced">
          <summary>Template source</summary>
          <p>
            Inky uses CrossInk's English template to know which strings exist. You only need to change it if your reader
            runs a firmware build that doesn't match the latest release.
          </p>
          <p>
            <strong>
              {template.status === "local-fixture"
                ? "Development template (unpublished)"
                : releaseTranslations
                  ? "Release candidate template"
                  : "Release template"}{" "}
              · {template.firmwareVersion}
            </strong>
            <br />
            {source}
            <br />
            CrossInk source: <code>{template.sourceCommit}</code>
            <br />
            Keyset: <code>{template.keysetSha256}</code>
            <br />
            English source: <code>{template.englishSourceSha256}</code>
            {provenance?.sha256 && (
              <>
                <br />
                Loaded translation: <code>{provenance.sha256}</code>
              </>
            )}
          </p>
          {templateActions}
        </details>
      )}
    </section>
  );
}

const Field = ({
  label,
  hint,
  error,
  children
}: {
  label: string;
  hint: string;
  error?: string;
  children: ReactNode;
}) => (
  <label className="language-field">
    <span className="language-field-label">{label}</span>
    {children}
    <small className={error ? "language-field-error" : undefined}>{error || hint}</small>
  </label>
);
