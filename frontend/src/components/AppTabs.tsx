import { Menu, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export type AppTab = "epub" | "dictionary" | "downloads" | "flash" | "language";

const tabs: { value: AppTab; id: string; label: string }[] = [
  { value: "epub", id: "epub-optimizer", label: "EPUB Optimizer" },
  { value: "dictionary", id: "dictionary-tools", label: "Dictionary Tools" },
  { value: "downloads", id: "downloads", label: "Downloads" },
  { value: "language", id: "language-tools", label: "Language Tools" },
  { value: "flash", id: "flash-tools", label: "Flash Tools" }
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
  const navigationRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const activeLabel = tabs.find((tab) => tab.value === activeTab)?.label;

  useEffect(() => setMenuOpen(false), [activeTab]);

  useEffect(() => {
    if (!menuOpen) return;
    const dismissOutside = (event: PointerEvent) => {
      if (!navigationRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      if (toggleRef.current?.getClientRects().length) toggleRef.current.focus();
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [menuOpen]);

  return (
    <div className="app-navigation" ref={navigationRef}>
      <button
        className="app-menu-toggle"
        type="button"
        ref={toggleRef}
        aria-expanded={menuOpen}
        aria-controls="app-tabs"
        aria-label={`${menuOpen ? "Close" : "Open"} tools menu: ${activeLabel}`}
        onClick={() => setMenuOpen((open) => !open)}
      >
        {menuOpen ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}
        {activeLabel}
      </button>
      <nav id="app-tabs" className={`app-tabs${menuOpen ? " is-open" : ""}`} role="tablist" aria-label="Inky tools">
        {tabs
          .filter(
            (tab) =>
              (tab.value !== "dictionary" || canPrepareDictionaries) &&
              (tab.value !== "flash" || canUseFlashTools)
          )
          .map((tab) => (
            <button
              key={tab.value}
              id={`${tab.id}-tab`}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.value}
              aria-controls={`${tab.id}-panel`}
              className={activeTab === tab.value ? "active" : ""}
              onClick={() => {
                setMenuOpen(false);
                if (toggleRef.current?.getClientRects().length) toggleRef.current.focus();
                onSelect(tab.value);
              }}
            >
              {tab.label}
            </button>
          ))}
      </nav>
    </div>
  );
}
