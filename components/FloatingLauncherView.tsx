import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  Folder,
  FolderPlus,
  LayoutGrid,
  List as ListIcon,
  Loader2,
  Maximize2,
  Monitor,
  MoreHorizontal,
  Pencil,
  Plus,
  Power,
  Search,
  Settings,
  Sparkles,
  UserPlus,
  X,
} from "lucide-react";
import { Category, LinkItem } from "../types";
import { useLaunchpad } from "../context/LaunchpadContext";
import { Icon } from "./Icon";
import { AddAccountModal } from "./AddAccountModal";
import {
  DesktopUpdateState,
  DesktopWindowPrefs,
  formatShortcutLabel,
  getDesktopWindow,
  getFaviconUrl,
  getLocalAppFallbackIcon,
  isLinkVisibleOnCurrentPlatform,
  isMacPlatform,
} from "../services/platform";

interface FloatingLauncherViewProps {
  activeFolderId: string | null;
  setActiveFolderId: (id: string | null) => void;
  onLinkClick: (link: LinkItem) => void;
  onEditLink: (link: LinkItem) => void;
  onEditCategory: (cat: Category) => void;
  onAddLinkClick: () => void;
  onAddFolderClick: () => void;
  onOpenSettings: (tab: "categories" | "general" | "desktop") => void;
  desktopPrefs: DesktopWindowPrefs;
  desktopUpdateState: DesktopUpdateState | null;
  hasModalOpen: boolean;
}

// Micro-frosted SVG noise (local inline data URI) for authentic macOS etched glass texture
const FROST_NOISE_DATA_URI = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.55'/%3E%3C/svg%3E")`;

export const FloatingLauncherView: React.FC<FloatingLauncherViewProps> = ({
  activeFolderId,
  setActiveFolderId,
  onLinkClick,
  onEditLink,
  onEditCategory,
  onAddLinkClick,
  onAddFolderClick,
  onOpenSettings,
  desktopPrefs,
  desktopUpdateState,
  hasModalOpen,
}) => {
  const {
    links,
    categories,
    backgroundImage,
    layoutMode,
    updateLayoutMode,
    accounts,
    activeSlotId,
    isSwitchingAccount,
    switchAccount,
    isSyncing,
  } = useLaunchpad();

  const [query, setQuery] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [isAddAccountOpen, setIsAddAccountOpen] = useState(false);
  const [selectedListIndex, setSelectedListIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const profileStripRef = useRef<HTMLDivElement>(null);
  const profileButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const listRowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const listScrollRef = useRef<HTMLDivElement>(null);
  const wheelAccumRef = useRef(0);
  const lastWheelSwitchRef = useRef(0);

  const isMac = isMacPlatform();

  // Pause auto-hide while AddAccountModal is open
  useEffect(() => {
    const winBridge = getDesktopWindow();
    if (!winBridge || !isAddAccountOpen) return;
    void winBridge.setAutoHidePaused(true);
    return () => {
      void winBridge.setAutoHidePaused(false);
    };
  }, [isAddAccountOpen]);

  // Auto-focus search input on mount and every time the launcher window is shown
  useEffect(() => {
    const focusInput = () => {
      setTimeout(() => {
        searchInputRef.current?.focus();
      }, 20);
    };
    focusInput();

    const winBridge = getDesktopWindow();
    if (!winBridge) return;
    const unsub = winBridge.onShown(() => {
      setQuery("");
      setMenuOpen(false);
      focusInput();
    });
    return unsub;
  }, []);

  // Close dropdown menu when clicking outside
  useEffect(() => {
    if (!menuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current && !menuRef.current.contains(target)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", handleOutside);
    return () => window.removeEventListener("mousedown", handleOutside);
  }, [menuOpen]);

  // Auto-center active profile bubble when switching spaces.
  // NOTE: never use scrollIntoView() here — it also scrolls every ancestor
  // (including the overflow-hidden panel), shifting the whole launcher sideways.
  useEffect(() => {
    if (!activeSlotId) return;
    const strip = profileStripRef.current;
    const btn = profileButtonRefs.current.get(activeSlotId);
    if (!strip || !btn) return;
    const s = strip.getBoundingClientRect();
    const r = btn.getBoundingClientRect();
    strip.scrollTo({
      left: strip.scrollLeft + (r.left - s.left) - (s.width - r.width) / 2,
      behavior: "smooth",
    });
  }, [activeSlotId, accounts.length]);

  // Mouse wheel over the profile bubbles row switches spaces rapidly
  useEffect(() => {
    const strip = profileStripRef.current;
    if (!strip || accounts.length <= 1) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const now = Date.now();
      const rawDelta =
        Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (rawDelta === 0) return;

      if (
        Math.sign(rawDelta) !== Math.sign(wheelAccumRef.current) ||
        now - lastWheelSwitchRef.current > 260
      ) {
        wheelAccumRef.current = 0;
      }

      if (now - lastWheelSwitchRef.current < 110) {
        return;
      }

      wheelAccumRef.current += rawDelta;
      if (Math.abs(wheelAccumRef.current) < 30) return;

      const direction = wheelAccumRef.current > 0 ? 1 : -1;
      wheelAccumRef.current = 0;
      lastWheelSwitchRef.current = now;

      const currentIdx = accounts.findIndex((a) => a.slotId === activeSlotId);
      if (currentIdx === -1) return;
      const nextIdx = (currentIdx + direction + accounts.length) % accounts.length;
      const target = accounts[nextIdx];
      if (target && target.slotId !== activeSlotId) {
        void switchAccount(target.slotId);
        setActiveFolderId(null);
      }
    };

    strip.addEventListener("wheel", handleWheel, { passive: false });
    return () => strip.removeEventListener("wheel", handleWheel);
  }, [accounts, activeSlotId, switchAccount, setActiveFolderId]);

  const platformVisibleLinks = useMemo(
    () => links.filter((l) => isLinkVisibleOnCurrentPlatform(l)),
    [links]
  );

  const rootCategories = useMemo(
    () => categories.filter((c) => !c.parentId),
    [categories]
  );

  const breadcrumbs = useMemo(() => {
    const crumbs: Category[] = [];
    let current = activeFolderId;
    while (current) {
      const cat = categories.find((c) => c.id === current);
      if (!cat) break;
      crumbs.unshift(cat);
      current = cat.parentId || null;
    }
    return crumbs;
  }, [activeFolderId, categories]);

  const activeRootCategoryId = breadcrumbs.length > 0 ? breadcrumbs[0].id : null;

  const categoryStats = useMemo(() => {
    const linkCounts = new Map<string, number>();
    const previewMap = new Map<string, string[]>();
    const subFolderCounts = new Map<string, number>();

    for (const l of platformVisibleLinks) {
      if (!l.categoryId) continue;
      linkCounts.set(l.categoryId, (linkCounts.get(l.categoryId) || 0) + 1);
      const previews = previewMap.get(l.categoryId) || [];
      if (previews.length < 4) {
        previews.push(
          l.customIconUrl ||
            (l.itemType === "app"
              ? getLocalAppFallbackIcon(l.title)
              : getFaviconUrl(l.url, 128))
        );
        previewMap.set(l.categoryId, previews);
      }
    }

    for (const c of categories) {
      if (!c.parentId) continue;
      subFolderCounts.set(c.parentId, (subFolderCounts.get(c.parentId) || 0) + 1);
    }

    return { linkCounts, previewMap, subFolderCounts };
  }, [platformVisibleLinks, categories]);

  const normalizedQuery = query.trim().toLowerCase();

  const displayedCategories = useMemo(() => {
    if (normalizedQuery) {
      return categories.filter((c) =>
        c.title.toLowerCase().includes(normalizedQuery)
      );
    }
    if (!activeFolderId) {
      return [];
    }
    return categories.filter((c) => (c.parentId || null) === activeFolderId);
  }, [categories, normalizedQuery, activeFolderId]);

  const displayedLinks = useMemo(() => {
    if (normalizedQuery) {
      return platformVisibleLinks.filter(
        (l) =>
          l.title.toLowerCase().includes(normalizedQuery) ||
          l.url.toLowerCase().includes(normalizedQuery)
      );
    }
    if (!activeFolderId) {
      const rootLinks = platformVisibleLinks.filter((l) => !l.categoryId);
      const categorizedLinks = platformVisibleLinks.filter((l) => Boolean(l.categoryId));
      return [...rootLinks, ...categorizedLinks];
    }
    return platformVisibleLinks.filter(
      (l) => (l.categoryId || null) === activeFolderId
    );
  }, [platformVisibleLinks, normalizedQuery, activeFolderId]);

  const categoryNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of categories) {
      map.set(c.id, c.title);
    }
    return map;
  }, [categories]);

  const totalListItems = displayedCategories.length + displayedLinks.length;

  useEffect(() => {
    setSelectedListIndex(0);
  }, [normalizedQuery, activeFolderId, activeSlotId, layoutMode]);

  useEffect(() => {
    if (layoutMode !== "list" || totalListItems === 0) return;
    if (selectedListIndex >= totalListItems) {
      setSelectedListIndex(Math.max(0, totalListItems - 1));
    }
  }, [layoutMode, totalListItems, selectedListIndex]);

  useEffect(() => {
    if (layoutMode !== "list") return;
    const container = listScrollRef.current;
    const row = listRowRefs.current.get(selectedListIndex);
    if (!container || !row) return;
    const c = container.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    if (r.top < c.top) {
      container.scrollTop += r.top - c.top - 4;
    } else if (r.bottom > c.bottom) {
      container.scrollTop += r.bottom - c.bottom + 4;
    }
  }, [layoutMode, selectedListIndex]);

  // Keyboard navigation adapted natively for macOS (⌘/⌃) and Windows/Linux (Ctrl/Alt)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (hasModalOpen || isAddAccountOpen) return;

      const primaryMod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const lowerKey = e.key.toLowerCase();

      // Switch spaces directly: ⌘1..9 on macOS (also Option+1..9 via e.code), Alt+1..9 on Win/Linux
      const isSpaceDigitCombo = isMac
        ? ((e.metaKey && !e.ctrlKey && !e.altKey) || (e.altKey && !e.metaKey && !e.ctrlKey)) &&
          !e.shiftKey
        : e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;

      if (isSpaceDigitCombo) {
        const digitMatch = /^Digit([1-9])$/.exec(e.code);
        const digit = digitMatch ? Number(digitMatch[1]) : Number(e.key);
        if (digit >= 1 && digit <= 9 && digit <= accounts.length) {
          e.preventDefault();
          const target = accounts[digit - 1];
          if (target && target.slotId !== activeSlotId) {
            void switchAccount(target.slotId);
            setActiveFolderId(null);
          }
          return;
        }
      }

      // Cycle spaces: Ctrl+Tab / Ctrl+Shift+Tab (and ⌘[ / ⌘] on macOS)
      if (accounts.length > 1) {
        const cycleDir =
          e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab"
            ? e.shiftKey
              ? -1
              : 1
            : isMac && primaryMod && !e.altKey && !e.shiftKey && (e.code === "BracketLeft" || e.code === "BracketRight")
            ? e.code === "BracketLeft"
              ? -1
              : 1
            : 0;
        if (cycleDir !== 0) {
          e.preventDefault();
          const currentIdx = accounts.findIndex((a) => a.slotId === activeSlotId);
          if (currentIdx !== -1) {
            const nextIdx = (currentIdx + cycleDir + accounts.length) % accounts.length;
            const target = accounts[nextIdx];
            if (target && target.slotId !== activeSlotId) {
              void switchAccount(target.slotId);
              setActiveFolderId(null);
            }
          }
          return;
        }
      }

      // Focus search bar: ⌘K / ⌘F (macOS) or Ctrl+K / Ctrl+F (Win/Linux)
      if (primaryMod && !e.altKey && !e.shiftKey && (lowerKey === "k" || lowerKey === "f")) {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      // Open Settings: ⌘, (macOS) or Ctrl+, (Win/Linux)
      if (primaryMod && !e.altKey && !e.shiftKey && (e.key === "," || e.code === "Comma")) {
        e.preventDefault();
        setMenuOpen(false);
        onOpenSettings("desktop");
        return;
      }

      // New Link/App: ⌘N (macOS) or Ctrl+N (Win/Linux)
      if (primaryMod && !e.altKey && !e.shiftKey && lowerKey === "n") {
        e.preventDefault();
        setMenuOpen(false);
        onAddLinkClick();
        return;
      }

      // New Folder: ⌘⇧N (macOS) or Ctrl+Shift+N (Win/Linux)
      if (primaryMod && !e.altKey && e.shiftKey && lowerKey === "n") {
        e.preventDefault();
        setMenuOpen(false);
        onAddFolderClick();
        return;
      }

      // Hide launcher on ⌘W (macOS)
      if (isMac && primaryMod && !e.altKey && !e.shiftKey && lowerKey === "w") {
        e.preventDefault();
        void getDesktopWindow()?.hide();
        return;
      }

      // Toggle Grid / List view: ⌘⇧L (macOS) or Ctrl+Shift+L (Win/Linux)
      if (primaryMod && !e.altKey && e.shiftKey && lowerKey === "l") {
        e.preventDefault();
        updateLayoutMode(layoutMode === "list" ? "grid" : "list");
        return;
      }

      // Keyboard Up/Down navigation in List View
      if (layoutMode === "list" && totalListItems > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSelectedListIndex((prev) => (prev + 1) % totalListItems);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSelectedListIndex((prev) => (prev - 1 + totalListItems) % totalListItems);
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          if (selectedListIndex < displayedCategories.length) {
            const cat = displayedCategories[selectedListIndex];
            if (cat) {
              setQuery("");
              setActiveFolderId(cat.id);
            }
          } else {
            const link = displayedLinks[selectedListIndex - displayedCategories.length];
            if (link) {
              onLinkClick(link);
            }
          }
          return;
        }
      }

      if (e.key === "Escape") {
        e.preventDefault();
        if (menuOpen) {
          setMenuOpen(false);
          return;
        }
        if (query.trim()) {
          setQuery("");
          return;
        }
        if (activeFolderId) {
          const currentCat = categories.find((c) => c.id === activeFolderId);
          setActiveFolderId(currentCat?.parentId || null);
          return;
        }
        void getDesktopWindow()?.hide();
      } else if (e.key === "Enter" && normalizedQuery) {
        if (displayedLinks.length > 0) {
          e.preventDefault();
          onLinkClick(displayedLinks[0]);
        } else if (displayedCategories.length > 0) {
          e.preventDefault();
          setQuery("");
          setActiveFolderId(displayedCategories[0].id);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    isMac,
    hasModalOpen,
    isAddAccountOpen,
    menuOpen,
    accounts,
    activeSlotId,
    switchAccount,
    query,
    normalizedQuery,
    activeFolderId,
    categories,
    displayedLinks,
    displayedCategories,
    layoutMode,
    updateLayoutMode,
    totalListItems,
    selectedListIndex,
    onLinkClick,
    onAddLinkClick,
    onAddFolderClick,
    onOpenSettings,
    setActiveFolderId,
  ]);

  const hasDesktopUpdate =
    desktopUpdateState?.status === "available" ||
    desktopUpdateState?.status === "downloaded";

  const handleSwitchToNormalWindow = () => {
    setMenuOpen(false);
    void getDesktopWindow()?.updatePrefs({ windowMode: "window" });
  };

  // Self-contained opaque dark obsidian panel with internal blurred wallpaper aura
  // (100% independent of OS compositor blur / KDE KWin / Windows Acrylic / macOS Vibrancy).
  const panelSurfaceStyle: React.CSSProperties = {
    backgroundColor: "#16181f",
    boxShadow:
      "inset 0 1px 0 0 rgba(255, 255, 255, 0.20), inset 0 -1px 0 0 rgba(0, 0, 0, 0.35), inset 0 0 0 1px rgba(255, 255, 255, 0.12)",
  };

  return (
    <div className="h-screen w-screen bg-transparent overflow-hidden select-none">
      {/* Main Floating Panel (100% self-contained surface inside rounded corners) */}
      <div
        style={panelSurfaceStyle}
        className="relative isolate h-full w-full rounded-[22px] overflow-hidden flex flex-col text-white"
      >
        {/* Subtle internal blurred wallpaper aura (rendered entirely inside the app) */}
        {backgroundImage && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-0 bg-cover bg-center scale-125 blur-3xl saturate-125 transition-opacity duration-500"
            style={{
              backgroundImage: `url('${backgroundImage}')`,
              opacity: 0.22,
            }}
          />
        )}

        {/* Subtle Top Specular Sheen */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0"
          style={{
            background:
              "linear-gradient(180deg, rgba(255,255,255,0.08) 0%, rgba(255,255,255,0.02) 24%, rgba(0,0,0,0.04) 60%, rgba(0,0,0,0.22) 100%)",
          }}
        />

        {/* Delicate Frosted Grain Texture */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 opacity-[0.03] mix-blend-overlay"
          style={{ backgroundImage: FROST_NOISE_DATA_URI }}
        />

        <div className="relative z-10 flex flex-col h-full min-h-0">

        {/* Top Search Bar (seamless macOS Tahoe style — no heavy horizontal divider) */}
        <div className="electron-drag px-6 pt-5 pb-2.5 flex items-center gap-3">
          <Search size={20} className="text-white/75 shrink-0 drop-shadow" />

          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Apps"
            className="electron-no-drag flex-1 bg-transparent text-[26px] leading-none font-light text-white placeholder-white/55 focus:outline-none tracking-tight drop-shadow-sm"
          />

          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
              className="electron-no-drag p-1.5 rounded-full bg-white/15 hover:bg-white/25 text-white/80 hover:text-white transition-colors"
              title="Limpiar búsqueda"
            >
              <X size={14} />
            </button>
          )}

          {/* Grid / List View Segmented Pill */}
          <div className="electron-no-drag flex items-center bg-white/[0.10] border border-white/[0.14] rounded-full p-0.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.18)] shrink-0">
            <button
              type="button"
              onClick={() => updateLayoutMode("grid")}
              className={`p-1.5 rounded-full transition-all ${
                layoutMode !== "list"
                  ? "bg-white/25 text-white shadow-sm"
                  : "text-white/55 hover:text-white/90 hover:bg-white/10"
              }`}
              title={`Vista Cuadrícula (${isMac ? "⌘⇧L" : "Ctrl+Shift+L"})`}
            >
              <LayoutGrid size={14} />
            </button>
            <button
              type="button"
              onClick={() => updateLayoutMode("list")}
              className={`p-1.5 rounded-full transition-all ${
                layoutMode === "list"
                  ? "bg-white/25 text-white shadow-sm"
                  : "text-white/55 hover:text-white/90 hover:bg-white/10"
              }`}
              title={`Vista Lista (${isMac ? "⌘⇧L" : "Ctrl+Shift+L"})`}
            >
              <ListIcon size={14} />
            </button>
          </div>

          {/* Subtle Three-dot (...) Menu Button (just like top-right of macOS Apps!) */}
          <div ref={menuRef} className="electron-no-drag relative">
            <button
              type="button"
              onClick={() => {
                setMenuOpen((prev) => !prev);
              }}
              className="relative p-1.5 rounded-full hover:bg-white/15 text-white/75 hover:text-white transition-colors"
              title="Más opciones"
            >
              <MoreHorizontal size={20} />
              {hasDesktopUpdate && (
                <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              )}
            </button>

            {menuOpen && (
              <div className="absolute right-0 mt-2 w-60 rounded-2xl bg-neutral-900/90 backdrop-blur-2xl border border-white/20 shadow-2xl p-1.5 z-50 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onAddLinkClick();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-white/90 hover:bg-white/15 transition-colors"
                >
                  <Plus size={14} className="text-blue-400" />
                  Agregar enlace o programa
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onAddFolderClick();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-white/90 hover:bg-white/15 transition-colors"
                >
                  <FolderPlus size={14} className="text-indigo-300" />
                  Nueva categoría / carpeta
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setIsAddAccountOpen(true);
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-white/90 hover:bg-white/15 transition-colors"
                >
                  <UserPlus size={14} className="text-sky-300" />
                  Agregar otra cuenta
                </button>
                <div className="my-1 border-t border-white/10" />
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    updateLayoutMode(layoutMode === "list" ? "grid" : "list");
                  }}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-white/90 hover:bg-white/15 transition-colors"
                >
                  <span className="flex items-center gap-2.5">
                    {layoutMode === "list" ? (
                      <LayoutGrid size={14} className="text-white/70" />
                    ) : (
                      <ListIcon size={14} className="text-white/70" />
                    )}
                    {layoutMode === "list" ? "Cambiar a Vista Cuadrícula" : "Cambiar a Vista Lista"}
                  </span>
                  <span className="text-[10px] font-mono text-white/45">
                    {isMac ? "⌘⇧L" : "Ctrl+⇧L"}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={handleSwitchToNormalWindow}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-white/90 hover:bg-white/15 transition-colors"
                >
                  <Maximize2 size={14} className="text-white/65" />
                  Cambiar a Ventana Normal
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSettings("categories");
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-white/90 hover:bg-white/15 transition-colors"
                >
                  <Settings size={14} className="text-white/65" />
                  Configuración
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSettings("desktop");
                  }}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-white/90 hover:bg-white/15 transition-colors"
                >
                  <span className="flex items-center gap-2.5">
                    <Sparkles size={14} className="text-emerald-400" />
                    Ajustes de escritorio
                  </span>
                  {desktopUpdateState?.currentVersion && (
                    <span className="text-[10px] font-mono text-white/50">
                      v{desktopUpdateState.currentVersion}
                    </span>
                  )}
                </button>
                <div className="my-1 border-t border-white/10" />
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    void getDesktopWindow()?.quit();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-red-300 hover:bg-red-500/20 transition-colors"
                >
                  <Power size={14} />
                  Salir de LaunchPad
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Quick-Access Profile / Space Bubbles Bar (hover + mouse wheel switches spaces rapidly) */}
        {accounts.length > 1 && (
          <div
            ref={profileStripRef}
            className="electron-no-drag px-6 pt-1 pb-1.5 flex items-center gap-2 overflow-x-auto shrink-0"
            title="Usa la rueda del mouse aquí para cambiar rápido de espacio"
          >
            {accounts.map((acc, idx) => {
              const isActive = acc.slotId === activeSlotId;
              const label =
                acc.appTitle && acc.appTitle.trim() && acc.appTitle !== "LaunchPad"
                  ? acc.appTitle
                  : acc.email.split("@")[0] || "Espacio";
              const initial = label.charAt(0).toUpperCase();

              return (
                <button
                  key={acc.slotId}
                  ref={(el) => {
                    if (el) {
                      profileButtonRefs.current.set(acc.slotId, el);
                    } else {
                      profileButtonRefs.current.delete(acc.slotId);
                    }
                  }}
                  type="button"
                  onClick={() => {
                    if (!isActive) {
                      void switchAccount(acc.slotId);
                      setActiveFolderId(null);
                    }
                  }}
                  title={`${label} — ${acc.email} (${isMac ? `⌘${idx + 1}` : `Alt+${idx + 1}`} · Scroll para cambiar)`}
                  className={`flex items-center gap-1.5 pl-1.5 pr-3 py-1 rounded-full text-xs font-medium transition-all shrink-0 cursor-pointer ${
                    isActive
                      ? "bg-white/25 text-white ring-1 ring-white/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.45),0_2px_10px_rgba(0,0,0,0.22)]"
                      : "bg-white/[0.08] text-white/70 hover:bg-white/[0.16] hover:text-white border border-white/[0.08]"
                  }`}
                >
                  {acc.logoImage ? (
                    <img
                      src={acc.logoImage}
                      alt=""
                      className="w-4 h-4 rounded-full object-cover shrink-0 border border-white/20"
                    />
                  ) : (
                    <span
                      className={`w-4 h-4 rounded-full text-[10px] font-semibold flex items-center justify-center shrink-0 ${
                        isActive ? "bg-blue-500/80 text-white" : "bg-white/15 text-white/85"
                      }`}
                    >
                      {initial}
                    </span>
                  )}
                  <span className="max-w-[140px] truncate">{label}</span>
                  {isActive && isSwitchingAccount && (
                    <Loader2 size={10} className="animate-spin text-blue-200 shrink-0" />
                  )}
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setIsAddAccountOpen(true)}
              className="p-1.5 rounded-full bg-white/[0.08] hover:bg-white/20 text-white/60 hover:text-white transition-colors shrink-0"
              title="Agregar otro espacio / cuenta"
            >
              <UserPlus size={13} />
            </button>
          </div>
        )}

        {/* Horizontal Category Pills Bar (seamless floating glass capsules like macOS Apps!) */}
        {!normalizedQuery && (
          <div className="px-6 py-1.5 flex items-center gap-2 overflow-x-auto shrink-0">
            <button
              type="button"
              onClick={() => setActiveFolderId(null)}
              className={`px-3.5 py-1.5 rounded-full text-xs font-medium transition-all shrink-0 ${
                !activeFolderId
                  ? "bg-white/25 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.4),0_2px_8px_rgba(0,0,0,0.18)]"
                  : "bg-white/[0.11] text-white/80 hover:bg-white/[0.18] hover:text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.16)]"
              }`}
            >
              Todas
            </button>

            {rootCategories.map((cat) => {
              const isSelected = activeRootCategoryId === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setActiveFolderId(cat.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    onEditCategory(cat);
                  }}
                  className={`px-3.5 py-1.5 rounded-full text-xs font-medium transition-all shrink-0 ${
                    isSelected
                      ? "bg-white/25 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.4),0_2px_8px_rgba(0,0,0,0.18)]"
                      : "bg-white/[0.11] text-white/80 hover:bg-white/[0.18] hover:text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.16)]"
                  }`}
                >
                  {cat.title}
                </button>
              );
            })}

            <button
              type="button"
              onClick={onAddFolderClick}
              className="p-1.5 rounded-full bg-white/[0.09] hover:bg-white/20 text-white/60 hover:text-white transition-colors shrink-0"
              title="Nueva categoría"
            >
              <Plus size={13} />
            </button>
          </div>
        )}

        {/* Subfolder Breadcrumbs */}
        {!normalizedQuery && breadcrumbs.length > 1 && (
          <div className="px-6 pt-1 flex items-center gap-1.5 text-xs text-white/65 shrink-0">
            <button
              type="button"
              onClick={() => {
                const current = categories.find((c) => c.id === activeFolderId);
                setActiveFolderId(current?.parentId || null);
              }}
              className="p-1 rounded-md hover:bg-white/15 text-white/80 hover:text-white"
              title="Volver"
            >
              <ChevronLeft size={14} />
            </button>
            {breadcrumbs.map((crumb, i) => (
              <React.Fragment key={crumb.id}>
                {i > 0 && <ChevronRight size={12} className="text-white/35" />}
                <button
                  type="button"
                  onClick={() => setActiveFolderId(crumb.id)}
                  className={`px-1.5 py-0.5 rounded hover:bg-white/15 transition-colors ${
                    crumb.id === activeFolderId ? "text-white font-medium" : "text-white/65"
                  }`}
                >
                  {crumb.title}
                </button>
              </React.Fragment>
            ))}
          </div>
        )}

        {/* Main Content Area: Grid View or Liquid Glass List View */}
        <div ref={listScrollRef} className="flex-1 overflow-y-auto px-6 py-3.5">
          {displayedCategories.length === 0 && displayedLinks.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-white/55 gap-3 py-10">
              <p className="text-sm drop-shadow-sm">
                {normalizedQuery
                  ? `Sin resultados para "${query}"`
                  : "No hay apps ni enlaces aquí todavía"}
              </p>
              {!normalizedQuery && (
                <button
                  type="button"
                  onClick={onAddLinkClick}
                  className="px-4 py-2 rounded-full bg-white/15 hover:bg-white/25 border border-white/20 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]"
                >
                  <Plus size={14} />
                  Agregar enlace o programa
                </button>
              )}
            </div>
          ) : layoutMode === "list" ? (
            <div className="flex flex-col gap-1 pb-2">
              {displayedCategories.map((cat, idx) => {
                const catLinksCount = categoryStats.linkCounts.get(cat.id) || 0;
                const subFoldersCount = categoryStats.subFolderCounts.get(cat.id) || 0;
                const previewIcons = categoryStats.previewMap.get(cat.id) || [];
                const totalCount = catLinksCount + subFoldersCount;
                const isSelected = selectedListIndex === idx;

                return (
                  <div
                    key={cat.id}
                    ref={(el) => {
                      if (el) listRowRefs.current.set(idx, el);
                      else listRowRefs.current.delete(idx);
                    }}
                    onMouseEnter={() => setSelectedListIndex(idx)}
                    onClick={() => {
                      setQuery("");
                      setActiveFolderId(cat.id);
                    }}
                    className={`group flex items-center gap-3 px-3 py-2 rounded-xl cursor-pointer transition-colors ${
                      isSelected
                        ? "bg-white/[0.16] ring-1 ring-white/25 shadow-sm"
                        : "hover:bg-white/[0.10]"
                    }`}
                  >
                    <div className="w-9 h-9 rounded-xl bg-white/[0.14] border border-white/20 flex items-center justify-center shrink-0 overflow-hidden p-1">
                      {previewIcons.length > 0 ? (
                        <div className="w-full h-full grid grid-cols-2 gap-0.5">
                          {previewIcons.slice(0, 4).map((iconUrl, i) => (
                            <img
                              key={i}
                              src={iconUrl}
                              alt=""
                              className="w-full h-full rounded-[3px] object-cover"
                              onError={(e) => {
                                e.currentTarget.style.display = "none";
                              }}
                            />
                          ))}
                        </div>
                      ) : (
                        <Folder size={17} className="text-blue-300/90" />
                      )}
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-white truncate">
                        {cat.title}
                      </div>
                      <div className="text-[11px] text-white/50 truncate">
                        Carpeta{totalCount > 0 ? ` · ${totalCount} ${totalCount === 1 ? "elemento" : "elementos"}` : ""}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onEditCategory(cat);
                        }}
                        className="p-1.5 rounded-lg text-white/50 hover:text-white hover:bg-white/15 opacity-0 group-hover:opacity-100 transition-opacity"
                        title="Editar carpeta"
                      >
                        <Pencil size={13} />
                      </button>
                      <ChevronRight size={16} className="text-white/40 group-hover:text-white/80" />
                    </div>
                  </div>
                );
              })}

              {displayedLinks.map((link, idx) => {
                const rowIdx = displayedCategories.length + idx;
                const isSelected = selectedListIndex === rowIdx;
                const isLocalApp = link.itemType === "app";
                const iconUrl =
                  link.customIconUrl ||
                  (isLocalApp
                    ? getLocalAppFallbackIcon(link.title)
                    : getFaviconUrl(link.url, 64));
                const folderName =
                  !activeFolderId && link.categoryId
                    ? categoryNameMap.get(link.categoryId)
                    : null;

                return (
                  <div
                    key={link.id}
                    ref={(el) => {
                      if (el) listRowRefs.current.set(rowIdx, el);
                      else listRowRefs.current.delete(rowIdx);
                    }}
                    onMouseEnter={() => setSelectedListIndex(rowIdx)}
                    onClick={() => onLinkClick(link)}
                    className={`group flex items-center gap-3 px-3 py-2 rounded-xl cursor-pointer transition-colors ${
                      isSelected
                        ? "bg-white/[0.16] ring-1 ring-white/25 shadow-sm"
                        : "hover:bg-white/[0.10]"
                    }`}
                  >
                    <div
                      className={`relative w-9 h-9 rounded-xl overflow-hidden flex items-center justify-center shrink-0 shadow-sm ${
                        isLocalApp
                          ? "bg-slate-900/90 border border-white/15"
                          : "bg-white"
                      }`}
                    >
                      <img
                        src={iconUrl}
                        alt={link.title}
                        className={`w-full h-full ${
                          isLocalApp && link.customIconUrl
                            ? "object-contain p-1"
                            : "object-cover"
                        }`}
                        onError={(e) => {
                          e.currentTarget.onerror = null;
                          e.currentTarget.src = getLocalAppFallbackIcon(link.title);
                        }}
                      />
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-medium text-white truncate">
                          {link.title}
                        </span>
                        {isLocalApp && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-blue-500/20 border border-blue-400/25 text-[10px] font-medium text-blue-200 shrink-0">
                            <Monitor size={9} /> PC
                          </span>
                        )}
                        {folderName && (
                          <span className="hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-md bg-white/[0.10] text-[10px] text-white/65 truncate max-w-[130px] shrink-0">
                            {folderName}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-white/45 truncate">
                        {link.url}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onEditLink(link);
                        }}
                        className="p-1.5 rounded-lg text-white/50 hover:text-white hover:bg-white/15 opacity-0 group-hover:opacity-100 transition-opacity"
                        title="Editar"
                      >
                        <Pencil size={13} />
                      </button>
                      {isSelected && (
                        <span className="hidden sm:inline-flex items-center px-1.5 py-0.5 rounded bg-white/15 text-[10px] font-mono text-white/75">
                          ↩
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-7 gap-x-2 gap-y-4 justify-items-center items-start">
              {displayedCategories.map((cat) => {
                const catLinksCount = categoryStats.linkCounts.get(cat.id) || 0;
                const subFoldersCount = categoryStats.subFolderCounts.get(cat.id) || 0;
                const previewIcons = categoryStats.previewMap.get(cat.id) || [];

                return (
                  <Icon
                    key={cat.id}
                    title={cat.title}
                    isFolder
                    itemCount={catLinksCount + subFoldersCount}
                    subIcons={previewIcons}
                    onClick={() => {
                      setQuery("");
                      setActiveFolderId(cat.id);
                    }}
                    onEdit={() => onEditCategory(cat)}
                    size="medium"
                  />
                );
              })}

              {displayedLinks.map((link, idx) => (
                <div
                  key={link.id}
                  className={
                    normalizedQuery && idx === 0
                      ? "rounded-2xl ring-2 ring-white/50 bg-white/10"
                      : ""
                  }
                >
                  <Icon
                    title={link.title}
                    url={link.url}
                    itemType={link.itemType}
                    customIconUrl={link.customIconUrl}
                    onClick={() => onLinkClick(link)}
                    onEdit={() => onEditLink(link)}
                    size="medium"
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Ultra-minimal translucent footer */}
        <div className="px-6 py-2.5 flex items-center justify-between text-[11px] text-white/50 shrink-0">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1.5">
              {isSyncing ? (
                <>
                  <Loader2 size={11} className="animate-spin text-blue-300" />
                  <span>Sincronizando...</span>
                </>
              ) : (
                <>
                  <Cloud size={11} className="text-emerald-300/85" />
                  <span>Sincronizado</span>
                </>
              )}
            </span>

            {desktopUpdateState?.currentVersion && (
              <button
                type="button"
                onClick={() => onOpenSettings("desktop")}
                className={`font-mono transition-colors ${
                  hasDesktopUpdate
                    ? "text-emerald-300 hover:text-emerald-200 font-semibold"
                    : "text-white/45 hover:text-white/90"
                }`}
                title="Ver versión y actualizaciones"
              >
                v{desktopUpdateState.currentVersion}
                {hasDesktopUpdate ? ` • Nueva v${desktopUpdateState.latestVersion}` : ""}
              </button>
            )}
          </div>

          <div className="flex items-center gap-3">
            {desktopPrefs.registeredShortcut && (
              <span className="hidden sm:inline text-[10px] px-2 py-0.5 rounded-full bg-white/[0.1] font-mono text-white/60">
                {formatShortcutLabel(desktopPrefs.registeredShortcut)}
              </span>
            )}
            <button
              type="button"
              onClick={handleSwitchToNormalWindow}
              className="hover:text-white transition-colors flex items-center gap-1"
              title="Abrir en ventana normal completa"
            >
              <Maximize2 size={11} />
              <span>Ventana normal</span>
            </button>
          </div>
        </div>
        </div>
      </div>

      <AddAccountModal
        isOpen={isAddAccountOpen}
        onClose={() => setIsAddAccountOpen(false)}
        onAccountAdded={() => setActiveFolderId(null)}
      />
    </div>
  );
};
