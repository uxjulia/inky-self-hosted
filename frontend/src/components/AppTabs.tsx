import { ChevronDown, Menu, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export type AppTab = "epub" | "dictionary" | "downloads" | "flash" | "language" | "sync";

const tabs: { value: AppTab; id: string; label: string }[] = [
  { value: "epub", id: "epub-optimizer", label: "EPUB Optimizer" },
  { value: "downloads", id: "downloads", label: "Downloads" },
  { value: "flash", id: "flash-tools", label: "Flash Tools" }
];

const additionalTools: typeof tabs = [
  { value: "sync", id: "progress-sync", label: "Reading Sync" },
  { value: "dictionary", id: "dictionary-tools", label: "Dictionary Tools" },
  { value: "language", id: "language-tools", label: "Language Tools" }
];

export function AppTabs({
  activeTab,
  canPrepareDictionaries,
  canUseFlashTools,
  onSelect
}: {
  activeTab: AppTab;
  canPrepareDictionaries: boolean;
  canUseFlashTools: boolean;
  onSelect: (tab: AppTab) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const navigationRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  const toolsToggleRef = useRef<HTMLButtonElement>(null);
  const visibleTools = additionalTools.filter((tab) => tab.value !== "dictionary" || canPrepareDictionaries);
  const activeTool = visibleTools.find((tab) => tab.value === activeTab);
  const activeLabel = activeTool?.label || tabs.find((tab) => tab.value === activeTab)?.label;

  useEffect(() => {
    setMenuOpen(false);
    setToolsOpen(false);
  }, [activeTab]);

  useEffect(() => {
    if (!menuOpen && !toolsOpen) return;
    const dismissOutside = (event: PointerEvent) => {
      if (!navigationRef.current?.contains(event.target as Node)) setMenuOpen(false);
      if (!toolsRef.current?.contains(event.target as Node)) setToolsOpen(false);
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (toolsOpen) {
        setToolsOpen(false);
        toolsToggleRef.current?.focus();
        return;
      }
      setMenuOpen(false);
      if (toggleRef.current?.getClientRects().length) toggleRef.current.focus();
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [menuOpen, toolsOpen]);

  function selectTab(tab: AppTab) {
    setMenuOpen(false);
    setToolsOpen(false);
    if (toggleRef.current?.getClientRects().length) toggleRef.current.focus();
    else if (toolsOpen) toolsToggleRef.current?.focus();
    onSelect(tab);
  }

  function renderTab(tab: (typeof tabs)[number]) {
    return (
      <button
        key={tab.value}
        id={`${tab.id}-tab`}
        type="button"
        role="tab"
        aria-selected={activeTab === tab.value}
        aria-controls={`${tab.id}-panel`}
        className={activeTab === tab.value ? "active" : ""}
        onClick={() => selectTab(tab.value)}
      >
        {tab.label}
      </button>
    );
  }

  return (
    <div
      className="app-navigation"
      ref={navigationRef}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) {
          setMenuOpen(false);
          setToolsOpen(false);
        } else if (!toolsRef.current?.contains(event.relatedTarget as Node)) {
          setToolsOpen(false);
        }
      }}
    >
      <button
        className="app-menu-toggle"
        type="button"
        ref={toggleRef}
        aria-expanded={menuOpen}
        aria-controls="app-tabs"
        aria-label={`${menuOpen ? "Close" : "Open"} tools menu: ${activeLabel}`}
        onClick={() => {
          setMenuOpen((open) => !open);
          setToolsOpen(false);
        }}
      >
        {menuOpen ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}
        {activeLabel}
      </button>
      <nav id="app-tabs" className={`app-tabs${menuOpen ? " is-open" : ""}`} role="tablist" aria-label="Inky tools">
        {tabs.filter((tab) => tab.value !== "flash" || canUseFlashTools).map(renderTab)}
        <div className="app-tools" ref={toolsRef}>
          <button
            ref={toolsToggleRef}
            type="button"
            className={activeTool ? "active" : ""}
            aria-expanded={toolsOpen}
            aria-controls="additional-tools"
            title={activeTool?.label}
            onClick={() => setToolsOpen((open) => !open)}
          >
            More tools
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          <div id="additional-tools" className="app-tools-menu" hidden={!toolsOpen}>
            {visibleTools.map(renderTab)}
          </div>
        </div>
      </nav>
    </div>
  );
}
