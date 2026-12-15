import {
  App,
  FuzzySuggestModal,
  ItemView,
  Keymap,
  PaneType,
  Plugin,
  PluginSettingTab,
  Setting,
  TAbstractFile,
  TFile,
  TFolder,
  WorkspaceLeaf,
  moment,
  requireApiVersion,
  setIcon,
} from "obsidian";
import type { SettingDefinition, SettingDefinitionItem } from "obsidian";

// ─── Types ────────────────────────────────────────────────────────────────────

type ChangeSource = "all" | "remote" | "local";
type ChangeKind = "modified" | "created";

interface FileEvent {
  path: string;
  kind: ChangeKind;
  source: "local" | "remote";
  ts: number; // epoch ms
}

/** A burst of link rewrites Obsidian made in other notes after files were moved. */
interface LinkGroup {
  id: number; // creation time, epoch ms
  ts: number; // latest absorbed update, epoch ms
  moves: { from: string; to: string }[];
  paths: string[];
}

interface FileWatchSettings {
  trackSource: ChangeSource;
  maxEntries: number;
  showTimestamps: boolean;
  remoteWindowMs: number; // ms after a vault modify with no active window = "remote"
  highlightOnChange: boolean;
  persistHistory: boolean;
  showExplorerDots: boolean;
  localColor: string;
  remoteColor: string;
  dotSize: number;
  localLabel: string;
  remoteLabel: string;
  showKindBadge: boolean;
  showSourceBadge: boolean;
  hideLinkUpdates: boolean;
  linkWindowMs: number; // ms after a rename in which modifies elsewhere count as link updates
  excludedFolders: string[]; // vault paths; each covers its subfolders too
  events: FileEvent[];
  linkGroups: LinkGroup[];
}

const DEFAULT_SETTINGS: FileWatchSettings = {
  trackSource: "all",
  maxEntries: 50,
  showTimestamps: true,
  remoteWindowMs: 2000,
  highlightOnChange: true,
  persistHistory: true,
  showExplorerDots: false,
  localColor: "#6494ed",
  remoteColor: "#c35fdc",
  dotSize: 6,
  localLabel: "YOU",
  remoteLabel: "EXT",
  showKindBadge: true,
  showSourceBadge: true,
  hideLinkUpdates: false,
  linkWindowMs: 2000,
  excludedFolders: [],
  events: [],
  linkGroups: [],
};

// ─── Constants ────────────────────────────────────────────────────────────────

export const VIEW_TYPE = "filewatch-view";
const MAX_LINK_GROUPS = 20;
/** How long the link-update window waits on Obsidian's "Update links?" prompt at most. */
const MAX_LINK_PROMPT_WAIT_MS = 5 * 60_000;

/**
 * Undocumented properties FileWatch reads. Obsidian has no public API for a
 * view's tab header or the Files panel's rows, so these are typed narrowly
 * and every use checks they exist.
 */
interface LeafWithTabHeader {
  tabHeaderEl?: HTMLElement;
}

interface ExplorerItem {
  titleEl?: HTMLElement;
  selfEl?: HTMLElement;
  el?: HTMLElement;
}

interface ExplorerViewInternals {
  fileItems?: Record<string, ExplorerItem | undefined>;
}

/**
 * Obsidian's moment, typed here because its types come from the separate
 * moment package, which not every type-check can see.
 */
const formatDate = moment as unknown as (ts: number) => { format(pattern: string): string };

// ─── Theme helpers ────────────────────────────────────────────────────────────

function hexToRgba(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

/** The CSS variables styles.css reads for the badge and dot colours and the dot size. */
function themeVars(localColor: string, remoteColor: string, dotSize: number): Record<string, string> {
  return {
    "--filewatch-local": localColor,
    "--filewatch-local-bg": hexToRgba(localColor, 0.15),
    "--filewatch-local-bg-dark": hexToRgba(localColor, 0.2),
    "--filewatch-local-border": hexToRgba(localColor, 0.3),
    "--filewatch-remote": remoteColor,
    "--filewatch-remote-bg": hexToRgba(remoteColor, 0.15),
    "--filewatch-remote-bg-dark": hexToRgba(remoteColor, 0.2),
    "--filewatch-remote-border": hexToRgba(remoteColor, 0.3),
    "--filewatch-dot-size": `${dotSize}px`,
  };
}

// ─── Sidebar View ─────────────────────────────────────────────────────────────

export class FileWatchView extends ItemView {
  private plugin: FileWatchPlugin;
  private listEl!: HTMLElement;
  private badgeEl: HTMLElement | null = null;
  private unseenPaths = new Set<string>();
  private expandedGroups = new Set<number>();

  constructor(leaf: WorkspaceLeaf, plugin: FileWatchPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    return "FileWatch";
  }

  getIcon() {
    return "file-clock";
  }

  async onOpen() {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass("filewatch-container");

    // Header
    const header = container.createDiv({ cls: "filewatch-header" });
    header.createSpan({ text: "FileWatch", cls: "filewatch-title" });

    const actions = header.createDiv({ cls: "filewatch-actions" });

    // Clear button
    const clearBtn = actions.createEl("button", {
      cls: "filewatch-btn",
      attr: { "aria-label": "Clear list" },
    });
    setIcon(clearBtn, "trash-2");
    clearBtn.addEventListener("click", () => {
      void this.plugin.clearHistory();
    });

    // List
    this.listEl = container.createDiv({ cls: "filewatch-list" });
    this.render();
  }

  async onClose() {
    // The badge and pulse live in the tab header, which isn't ours to remove.
    this.clearBadge();
    this.tabHeaderEl()?.removeClass("filewatch-tab-pulse");
  }

  /** Forget expanded groups and unseen changes after the list is cleared. */
  onCleared() {
    this.expandedGroups.clear();
    this.clearBadge();
    this.render();
  }

  /** Re-render the full list from plugin.settings.events */
  render() {
    this.listEl.empty();

    const events = this.plugin.settings.events;
    const groups = this.plugin.settings.hideLinkUpdates ? [] : this.plugin.settings.linkGroups;

    if (events.length === 0 && groups.length === 0) {
      this.listEl.createDiv({
        cls: "filewatch-empty",
        text: "No file changes recorded yet.",
      });
      return;
    }

    // Newest first, link-update groups interleaved by time
    const items: { ts: number; ev?: FileEvent; group?: LinkGroup }[] = [
      ...events.map((ev) => ({ ts: ev.ts, ev })),
      ...groups.map((group) => ({ ts: group.ts, group })),
    ].sort((a, b) => b.ts - a.ts);

    for (const item of items) {
      if (item.group) {
        this.renderGroup(item.group);
        continue;
      }
      const ev = item.ev!;
      const { showKindBadge, showSourceBadge } = this.plugin.settings;
      const row = this.listEl.createDiv({ cls: "filewatch-row" });
      row.toggleClass("filewatch-row--no-kind", !showKindBadge);
      row.toggleClass("filewatch-row--no-source", !showSourceBadge);

      // Kind badge
      if (showKindBadge) {
        row.createDiv({
          cls: `filewatch-kind filewatch-kind--${ev.kind}`,
          text: ev.kind === "created" ? "NEW" : "MOD",
          attr: { "aria-label": ev.kind === "created" ? "New file created" : "File modified" },
        });
      }

      // Source badge
      if (showSourceBadge) {
        row.createDiv({
          cls: `filewatch-source filewatch-source--${ev.source}`,
          text: ev.source === "remote" ? this.plugin.settings.remoteLabel : this.plugin.settings.localLabel,
          attr: { "aria-label": ev.source === "remote" ? "External / Claude" : "You" },
        });
      }

      // File name (clickable)
      const name = row.createDiv({ cls: "filewatch-name" });
      const parts = ev.path.split("/");
      const filename = parts.pop() ?? ev.path;
      const folder = parts.join("/");

      if (folder) {
        name.createSpan({ cls: "filewatch-folder", text: folder + "/" });
      }
      const link = name.createEl("a", { cls: "filewatch-link", text: filename });
      // Cmd/Ctrl+click opens in a new tab (Obsidian's standard modifiers also
      // apply: +Alt for a split, +Alt+Shift for a new window). Middle-click
      // opens in a new tab too.
      const openLink = (e: MouseEvent, newLeaf: PaneType | boolean) => {
        e.preventDefault();
        const file = this.app.vault.getAbstractFileByPath(ev.path);
        if (file instanceof TFile) {
          void this.app.workspace.getLeaf(newLeaf).openFile(file);
        }
      };
      link.addEventListener("click", (e) => openLink(e, Keymap.isModEvent(e)));
      link.addEventListener("auxclick", (e) => {
        if (e.button === 1) openLink(e, "tab");
      });

      // Timestamp
      if (this.plugin.settings.showTimestamps) {
        row.createDiv({
          cls: "filewatch-ts",
          text: this.formatTs(ev.ts),
          attr: { title: new Date(ev.ts).toLocaleString() },
        });
      }
    }
  }

  /** One collapsible row for a burst of link rewrites caused by moving files */
  private renderGroup(group: LinkGroup) {
    const expanded = this.expandedGroups.has(group.id);
    const { showKindBadge } = this.plugin.settings;
    const row = this.listEl.createDiv({ cls: "filewatch-row filewatch-group-row" });
    row.toggleClass("filewatch-row--no-kind", !showKindBadge);

    if (showKindBadge) {
      row.createDiv({
        cls: "filewatch-kind filewatch-kind--link",
        text: "LNK",
        attr: { "aria-label": "Links updated by Obsidian after a move" },
      });
    }
    row.createDiv({ cls: "filewatch-group-caret", text: expanded ? "▾" : "▸" });

    const moved = group.moves.length;
    const n = group.paths.length;
    const label = `${moved} ${moved === 1 ? "file" : "files"} moved → ${n} ${n === 1 ? "note" : "notes"} had links updated`;
    row.createDiv({ cls: "filewatch-name filewatch-group-label", text: label });

    if (this.plugin.settings.showTimestamps) {
      row.createDiv({
        cls: "filewatch-ts",
        text: this.formatTs(group.ts),
        attr: { title: new Date(group.ts).toLocaleString() },
      });
    }

    row.addEventListener("click", () => {
      if (!this.expandedGroups.delete(group.id)) this.expandedGroups.add(group.id);
      this.render();
    });

    if (!expanded) return;

    const detail = this.listEl.createDiv({ cls: "filewatch-group-detail" });
    const shown = group.moves.slice(0, 3);
    for (const m of shown) {
      detail.createDiv({ cls: "filewatch-group-item filewatch-group-move", text: `${m.from} → ${m.to}` });
    }
    if (group.moves.length > shown.length) {
      detail.createDiv({
        cls: "filewatch-group-item filewatch-group-move",
        text: `…${group.moves.length - shown.length} more`,
      });
    }
    for (const path of group.paths) {
      const item = detail.createDiv({ cls: "filewatch-group-item" });
      const link = item.createEl("a", { cls: "filewatch-link", text: path });
      link.addEventListener("click", (e) => {
        e.preventDefault();
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
          void this.app.workspace.getLeaf(Keymap.isModEvent(e)).openFile(file);
        }
      });
    }
  }

  /** Called by plugin on every new event — renders + pulses the tab */
  onNewEvent(path: string) {
    this.render();
    this.unseenPaths.add(path);
    this.updateBadge();

    if (this.plugin.settings.highlightOnChange) {
      this.pulseTab();
    }
  }

  // ── Badge (unseen count on tab icon) ─────────────────────────────────────

  private tabHeaderEl(): HTMLElement | undefined {
    return (this.leaf as unknown as LeafWithTabHeader).tabHeaderEl;
  }

  private updateBadge() {
    const leafEl = this.tabHeaderEl();

    // Remove old badge
    const existing = leafEl?.querySelector(".filewatch-badge");
    existing?.remove();

    const count = this.unseenPaths.size;
    if (count > 0 && leafEl) {
      const badge = leafEl.createDiv({ cls: "filewatch-badge" });
      badge.setText(String(count > 99 ? "99+" : count));
    }
  }

  /** Reset badge when user focuses this view */
  clearBadge() {
    this.unseenPaths.clear();
    this.updateBadge();
  }

  /** Drop changes from the unseen count, e.g. when their folder is excluded */
  forgetUnseen(matches: (path: string) => boolean) {
    for (const p of [...this.unseenPaths]) {
      if (matches(p)) this.unseenPaths.delete(p);
    }
    this.updateBadge();
  }

  // ── Tab pulse animation ───────────────────────────────────────────────────

  private pulseTab() {
    const tabEl = this.tabHeaderEl();
    if (!tabEl) return;
    tabEl.addClass("filewatch-tab-pulse");
    window.setTimeout(() => tabEl.removeClass("filewatch-tab-pulse"), 1200);
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private formatTs(ts: number): string {
    const now = Date.now();
    const diff = now - ts;
    if (diff < 60_000) return "just now";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    return formatDate(ts).format("MMM D");
  }
}

// ─── Plugin ───────────────────────────────────────────────────────────────────

export default class FileWatchPlugin extends Plugin {
  settings!: FileWatchSettings;

  private lastBlurMs = 0;
  private isWindowActive = activeDocument.hasFocus();
  private localTouched = new Set<string>();
  private seenPaths = new Set<string>();
  private decorateTimer: number | null = null;
  // Link-update absorption: renames open a window in which modifies elsewhere
  // are Obsidian rewriting links, not real edits.
  private linkWindowUntil = 0;
  private pendingMoves: { from: string; to: string }[] = [];
  private activeGroup: LinkGroup | null = null;
  private linkWindowOpenedAt = 0;
  private linkPromptTimer: number | null = null;
  /** The main window's document and any popout windows' documents. */
  private windowDocs = new Set<Document>();

  /** Sets the colour and size variables styles.css uses, from the settings, in every window. */
  applyThemeVars() {
    for (const doc of this.windowDocs) this.applyThemeVarsTo(doc);
  }

  private applyThemeVarsTo(doc: Document) {
    const vars = themeVars(this.settings.localColor, this.settings.remoteColor, this.settings.dotSize);
    for (const [name, value] of Object.entries(vars)) doc.body.style.setProperty(name, value);
  }

  /**
   * Sets up one Obsidian window: the colour variables, focus tracking for
   * telling your changes from external ones, and re-syncing the Files panel's
   * dots when a folder is expanded or collapsed there.
   */
  private setUpWindow(win: Window, doc: Document) {
    if (this.windowDocs.has(doc)) return;
    this.windowDocs.add(doc);
    this.applyThemeVarsTo(doc);

    this.registerDomEvent(win, "focus", () => {
      this.isWindowActive = true;
    });
    this.registerDomEvent(win, "blur", () => {
      this.isWindowActive = false;
      this.lastBlurMs = Date.now();
    });

    // Obsidian re-attaches (or rebuilds) child rows on toggle, so re-run the
    // idempotent sync to keep displayed dots aligned with the recorded events.
    // The 100ms defer in decorateFileExplorer coalesces rapid clicks and lets
    // the DOM settle.
    this.registerDomEvent(doc, "click", (e) => {
      // The click can come from any window, so this checks for closest()
      // rather than using instanceof, which is per window before Obsidian 1.16
      const target = e.target as Partial<Element> | null;
      if (target?.closest?.(".nav-folder-title")) {
        this.decorateFileExplorer();
      }
    });
  }

  /** Empties the list, from the panel's clear button or the settings tab. */
  async clearHistory() {
    this.settings.events = [];
    this.settings.linkGroups = [];
    this.activeGroup = null;
    await this.saveSettings();
    this.getView()?.onCleared();
    this.decorateFileExplorer();
  }

  async onload() {
    await this.loadSettings();

    // The main window, any popout windows already open, and any opened later
    const { workspace } = this.app;
    this.setUpWindow(workspace.containerEl.win, workspace.containerEl.doc);
    workspace.iterateAllLeaves((leaf) => {
      const container = leaf.getContainer();
      this.setUpWindow(container.win, container.doc);
    });
    this.registerEvent(workspace.on("window-open", (win) => this.setUpWindow(win.win, win.doc)));
    this.registerEvent(workspace.on("window-close", (win) => {
      this.windowDocs.delete(win.doc);
    }));

    if (!this.settings.persistHistory) {
      this.settings.events = [];
      this.settings.linkGroups = [];
      await this.saveSettings();
    }

    // Register sidebar view
    this.registerView(VIEW_TYPE, (leaf) => new FileWatchView(leaf, this));

    // Add ribbon icon
    this.addRibbonIcon("file-clock", "FileWatch", () => {
      void this.activateView();
    });

    // Track files the user explicitly opens (marks as "could be local")
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (!file) return;
        this.localTouched.add(file.path);
        const isTracked = this.settings.events.some((e) => e.path === file.path);
        if (isTracked && !this.seenPaths.has(file.path)) {
          this.seenPaths.add(file.path);
          this.decorateFileExplorer();
        }
      })
    );

    // ── Core vault watchers ──────────────────────────────────────────────────

    this.registerEvent(
      this.app.vault.on("modify", (file: TAbstractFile) => {
        if (!(file instanceof TFile)) return;
        this.handleEvent(file, "modified");
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
        const oldPrefix = oldPath + "/";
        let changed = false;
        this.noteMove(oldPath, file.path);
        const remap = (p: string): string | null =>
          p === oldPath
            ? file.path
            : p.startsWith(oldPrefix)
            ? file.path + "/" + p.slice(oldPrefix.length)
            : null;
        for (const g of this.settings.linkGroups) {
          g.paths = g.paths.map((p) => {
            const np = remap(p);
            if (np) changed = true;
            return np ?? p;
          });
        }
        for (const ev of this.settings.events) {
          if (ev.path === oldPath) {
            ev.path = file.path;
            changed = true;
          } else if (ev.path.startsWith(oldPrefix)) {
            ev.path = file.path + "/" + ev.path.slice(oldPrefix.length);
            changed = true;
          }
        }
        // Excluded folders stay excluded when they or a parent folder move
        const excluded = this.settings.excludedFolders;
        if (excluded.some((p) => remap(p) !== null)) {
          this.settings.excludedFolders = [...new Set(excluded.map((p) => remap(p) ?? p))];
          changed = true;
        }
        // A file moved into an excluded folder leaves the list
        if (this.dropExcluded()) changed = true;
        if (this.seenPaths.delete(oldPath)) this.seenPaths.add(file.path);
        for (const p of [...this.seenPaths]) {
          if (p.startsWith(oldPrefix)) {
            this.seenPaths.delete(p);
            this.seenPaths.add(file.path + "/" + p.slice(oldPrefix.length));
          }
        }
        if (changed) {
          void this.saveSettings();
          this.getView()?.render();
        }
        this.decorateFileExplorer();
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file: TAbstractFile) => {
        const pathPrefix = file.path + "/";
        const before = this.settings.events.length;
        this.settings.events = this.settings.events.filter(
          (e) => e.path !== file.path && !e.path.startsWith(pathPrefix)
        );
        for (const p of [...this.seenPaths]) {
          if (p === file.path || p.startsWith(pathPrefix)) this.seenPaths.delete(p);
        }
        let groupsChanged = false;
        for (const g of this.settings.linkGroups) {
          const n = g.paths.length;
          g.paths = g.paths.filter((p) => p !== file.path && !p.startsWith(pathPrefix));
          if (g.paths.length !== n) groupsChanged = true;
        }
        if (groupsChanged) {
          this.settings.linkGroups = this.settings.linkGroups.filter((g) => g.paths.length > 0);
        }
        if (this.settings.events.length !== before || groupsChanged) {
          void this.saveSettings();
          this.getView()?.render();
          this.decorateFileExplorer();
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("create", (file: TAbstractFile) => {
        if (!(file instanceof TFile)) return;
        // Obsidian fires "create" for existing files on startup; skip those
        // by only recording if the file is very new (< 5s old)
        if (Date.now() - file.stat.ctime > 5000) return;
        this.handleEvent(file, "created");
      })
    );

    // Settings tab
    this.addSettingTab(new FileWatchSettingTab(this.app, this));

    if (this.app.workspace.layoutReady) {
      void this.ensureView();
      this.decorateFileExplorer();
    } else {
      this.app.workspace.onLayoutReady(() => {
        void this.ensureView();
        this.decorateFileExplorer();
      });
    }

    // Clear badge when user focuses the view
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf?.view.getViewType() === VIEW_TYPE) {
          (leaf.view as FileWatchView).clearBadge();
        }
      })
    );
  }

  onunload() {
    this.stopWaitingForLinkPrompt();
    if (this.decorateTimer !== null) window.clearTimeout(this.decorateTimer);
    this.decorateTimer = null;
    this.syncDots(new Map());
    const names = Object.keys(themeVars("#000000", "#000000", 0));
    for (const doc of this.windowDocs) {
      for (const name of names) doc.body.style.removeProperty(name);
    }
    this.windowDocs.clear();
  }

  // ── Excluded folders ────────────────────────────────────────────────────────

  isExcluded(path: string): boolean {
    return this.settings.excludedFolders.some((folder) => path === folder || path.startsWith(folder + "/"));
  }

  /** Stops watching a folder and its subfolders. The vault's own folder can't be excluded. */
  async excludeFolder(folder: TFolder) {
    if (folder.isRoot() || this.isExcluded(folder.path)) return;
    this.settings.excludedFolders = [...this.settings.excludedFolders, folder.path]
      .sort((a, b) => a.localeCompare(b));
    this.dropExcluded();
    await this.saveSettings();
    this.getView()?.render();
    this.decorateFileExplorer();
  }

  /** Watches a folder again, from the next change on. */
  async includeFolder(path: string) {
    this.settings.excludedFolders = this.settings.excludedFolders.filter((p) => p !== path);
    await this.saveSettings();
  }

  /** Removes recorded changes that are in excluded folders. True if there were any. */
  private dropExcluded(): boolean {
    const { events, linkGroups } = this.settings;
    const excluded = (path: string) => this.isExcluded(path);
    if (!events.some((e) => excluded(e.path)) && !linkGroups.some((g) => g.paths.some(excluded))) return false;

    this.settings.events = events.filter((e) => !excluded(e.path));
    for (const g of linkGroups) g.paths = g.paths.filter((p) => !excluded(p));
    this.settings.linkGroups = linkGroups.filter((g) => g.paths.length > 0);
    // If the group still being filled was emptied, later link updates start a new one
    if (this.activeGroup && this.activeGroup.paths.length === 0) {
      this.pendingMoves = this.activeGroup.moves;
      this.activeGroup = null;
    }
    this.getView()?.forgetUnseen(excluded);
    return true;
  }

  // ── Event handling ──────────────────────────────────────────────────────────

  /** Record a move and (re)open the window in which link rewrites are expected */
  private noteMove(from: string, to: string) {
    const now = Date.now();
    if (now >= this.linkWindowUntil) {
      this.pendingMoves = [];
      this.activeGroup = null;
      this.linkWindowOpenedAt = now;
    }
    this.linkWindowUntil = now + this.settings.linkWindowMs;
    this.waitForLinkPrompt();
    const move = { from, to };
    if (this.activeGroup) this.activeGroup.moves.push(move);
    else this.pendingMoves.push(move);
  }

  /**
   * Unless "Automatically update internal links" is on, Obsidian asks before
   * rewriting links after a move, and rewrites them only once you answer. So
   * while a dialog is open the window stays open, and it starts again when
   * the dialog closes. Checks four times a second, only while the window is open.
   */
  private waitForLinkPrompt() {
    if (this.linkPromptTimer !== null) return;
    this.linkPromptTimer = window.setInterval(() => {
      const now = Date.now();
      const waitedTooLong = now - this.linkWindowOpenedAt > MAX_LINK_PROMPT_WAIT_MS;
      if (!waitedTooLong && this.isDialogOpen()) {
        this.linkWindowUntil = Math.max(this.linkWindowUntil, now + this.settings.linkWindowMs);
      } else if (now >= this.linkWindowUntil) {
        this.stopWaitingForLinkPrompt();
      }
    }, 250);
    this.registerInterval(this.linkPromptTimer);
  }

  private stopWaitingForLinkPrompt() {
    if (this.linkPromptTimer !== null) window.clearInterval(this.linkPromptTimer);
    this.linkPromptTimer = null;
  }

  private isDialogOpen(): boolean {
    for (const doc of this.windowDocs) {
      if (doc.body.querySelector(".modal-container")) return true;
    }
    return false;
  }

  /** True if this modify is Obsidian rewriting links after a move; records it in a group */
  private absorbLinkUpdate(file: TFile): boolean {
    const now = Date.now();
    if (now >= this.linkWindowUntil) return false;
    // The moved files themselves are not link rewrites
    const moves = this.activeGroup ? this.activeGroup.moves : this.pendingMoves;
    if (moves.some((m) => file.path === m.to || file.path.startsWith(m.to + "/"))) return false;

    let group = this.activeGroup;
    if (!group) {
      group = { id: now, ts: now, moves: [...this.pendingMoves], paths: [] };
      this.activeGroup = group;
      this.settings.linkGroups.unshift(group);
      if (this.settings.linkGroups.length > MAX_LINK_GROUPS) {
        this.settings.linkGroups = this.settings.linkGroups.slice(0, MAX_LINK_GROUPS);
      }
    }
    if (!group.paths.includes(file.path)) group.paths.push(file.path);
    group.ts = now;
    // Slide the window so a long burst stays in one group
    this.linkWindowUntil = now + this.settings.linkWindowMs;
    void this.saveSettings();
    this.getView()?.render();
    return true;
  }

  private handleEvent(file: TFile, kind: ChangeKind) {
    if (this.isExcluded(file.path)) return;
    if (kind === "modified" && this.absorbLinkUpdate(file)) return;

    const source = this.detectSource(file);

    const { trackSource } = this.settings;
    if (trackSource === "remote" && source !== "remote") return;
    if (trackSource === "local" && source !== "local") return;

    // Deduplicate: if this file already has an entry, update it in place
    // so each file appears only once in the list (always showing the latest change)
    const now = Date.now();
    const existing = this.settings.events.find((e) => e.path === file.path);
    // Dot is already correctly rendered when the file has an entry, is unseen,
    // and the source hasn't changed — skip decoration to avoid the blink.
    const dotAlreadyCorrect =
      existing !== undefined &&
      !this.seenPaths.has(file.path) &&
      existing.source === source;

    if (existing) {
      existing.ts = now;
      existing.kind = kind;
      existing.source = source;
    } else {
      const ev: FileEvent = { path: file.path, kind, source, ts: now };
      this.settings.events.unshift(ev);

      // Cap list length
      if (this.settings.events.length > this.settings.maxEntries) {
        this.settings.events = this.settings.events.slice(0, this.settings.maxEntries);
      }
    }

    this.seenPaths.delete(file.path);
    void this.saveSettings();
    this.getView()?.onNewEvent(file.path);
    if (!dotAlreadyCorrect) this.decorateFileExplorer();
  }

  /**
   * Heuristic: if the window is currently active or lost focus within the grace
   * period, treat the change as local. Otherwise treat it as remote (external/Claude).
   */
  private detectSource(file: TFile): "local" | "remote" {
    const withinGracePeriod =
      !this.isWindowActive &&
      this.lastBlurMs > 0 &&
      Date.now() - this.lastBlurMs < this.settings.remoteWindowMs;
    const userTouchedFile = this.localTouched.has(file.path);

    if (this.isWindowActive || withinGracePeriod || userTouchedFile) return "local";
    return "remote";
  }

  // ── View helpers ────────────────────────────────────────────────────────────

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeftLeaf(false) ?? workspace.getLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await workspace.revealLeaf(leaf);
  }

  /**
   * Make sure the FileWatch leaf exists in the sidebar so its tab icon is always
   * present — without stealing focus. Called on load/enable.
   *
   * Focus-safety rules (this is what the v0.4.0 startup-open got wrong):
   *  - If a leaf already exists (Obsidian restored it from the saved layout on a
   *    normal restart), do nothing, so we never change which panel is active.
   *  - Create with `active: false` so the tab is added but does not become the
   *    active sidebar panel or move editor focus.
   *  - Never call `revealLeaf()` — that is reserved for the user clicking the
   *    ribbon (activateView).
   */
  async ensureView() {
    const { workspace } = this.app;
    if (workspace.getLeavesOfType(VIEW_TYPE).length > 0) return;
    const leaf = workspace.getLeftLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE, active: false });
  }

  getView(): FileWatchView | null {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    // When the leaf is created but never revealed (ensureView), Obsidian 1.7+
    // backs it with a lightweight DeferredView placeholder rather than our real
    // view — so guard with instanceof. Callers treat null as "no live view yet"
    // and skip; the real view renders from settings.events once it's revealed.
    return leaf && leaf.view instanceof FileWatchView ? leaf.view : null;
  }

  // ── File Explorer decoration ────────────────────────────────────────────────

  decorateFileExplorer() {
    if (this.decorateTimer !== null) {
      window.clearTimeout(this.decorateTimer);
      this.decorateTimer = null;
    }
    // Defer so Obsidian's file explorer DOM settles after vault events / folder
    // toggles, then sync every item in one idempotent pass.
    this.decorateTimer = window.setTimeout(() => {
      this.decorateTimer = null;
      this.applyDots();
    }, 100);
  }

  private applyDots() {
    // Build the set of paths that should be dotted: each unseen file plus every
    // ancestor folder. If a folder mixes local + remote changes, remote wins.
    // When dots are disabled the map stays empty, so the sync below clears
    // everything.
    const toDecorate = new Map<string, "local" | "remote">();
    if (this.settings.showExplorerDots) {
      for (const ev of this.settings.events) {
        if (this.seenPaths.has(ev.path)) continue;
        if (!toDecorate.has(ev.path) || ev.source === "remote") {
          toDecorate.set(ev.path, ev.source);
        }
        const parts = ev.path.split("/");
        for (let i = 1; i < parts.length; i++) {
          const folderPath = parts.slice(0, i).join("/");
          if (!toDecorate.has(folderPath) || ev.source === "remote") {
            toDecorate.set(folderPath, ev.source);
          }
        }
      }
    }

    this.syncDots(toDecorate);
  }

  /** Makes the Files panel's dots match `toDecorate`; an empty map removes them all. */
  private syncDots(toDecorate: Map<string, "local" | "remote">) {
    const explorerLeaf = this.app.workspace.getLeavesOfType("file-explorer")[0];
    if (!explorerLeaf) return;
    const fileItems = (explorerLeaf.view as unknown as ExplorerViewInternals).fileItems;
    if (!fileItems) return;

    // Sync every known explorer item against the desired state. Iterating
    // fileItems (instead of querying the live DOM) lets us reach rows Obsidian
    // has detached for collapsed folders — their titleEl objects persist here —
    // so stale dots can't survive there and resurface on re-expand.
    for (const path in fileItems) {
      const item = fileItems[path];
      const titleEl = item?.titleEl ?? item?.selfEl ?? item?.el;
      if (!titleEl) continue;
      const source = toDecorate.get(path);
      if (source) {
        // setAttribute is idempotent; only write when it actually changes to
        // avoid needless style recalcs (and the dot blink).
        if (titleEl.getAttribute("data-filewatch-dot") !== source) {
          titleEl.setAttribute("data-filewatch-dot", source);
        }
      } else if (titleEl.hasAttribute("data-filewatch-dot")) {
        titleEl.removeAttribute("data-filewatch-dot");
      }
    }
  }

  // ── Settings persistence ────────────────────────────────────────────────────

  async loadSettings() {
    const saved = (await this.loadData()) as Partial<FileWatchSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    // Deduplicate persisted events: keep only the most recent entry per path
    this.settings.events.sort((a, b) => b.ts - a.ts);
    const seen = new Set<string>();
    this.settings.events = this.settings.events.filter((e) => {
      if (seen.has(e.path)) return false;
      seen.add(e.path);
      return true;
    });
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

// ─── Settings Tab ─────────────────────────────────────────────────────────────

/** The settings with a single control (excluded folders are a list, and the event history isn't a setting). */
type SettingKey = Exclude<keyof FileWatchSettings, "excludedFolders" | "events" | "linkGroups">;

type ControlSpec =
  | { type: "toggle" }
  | { type: "dropdown"; options: Record<string, string> }
  | { type: "slider"; min: number; max: number; step: number; unit?: string }
  | { type: "number"; placeholder: string }
  | { type: "text"; placeholder: string }
  | { type: "color" };

interface SettingSpec {
  key: SettingKey;
  name: string;
  desc: string;
  control: ControlSpec;
  /** What to refresh after the value changes. */
  refresh?: "list" | "theme" | "dots";
}

interface ActionSpec {
  name: string;
  desc: string;
  buttonText: string;
  warning?: boolean;
  run: (tab: FileWatchSettingTab) => Promise<void>;
}

const GENERAL_SETTINGS: SettingSpec[] = [
  {
    key: "trackSource",
    name: "Track changes from",
    desc: "All: every file change. External only: changes made while Obsidian was in the background (e.g. Claude). Local only: changes you make while Obsidian is active.",
    control: {
      type: "dropdown",
      options: { all: "All changes", remote: "External only (Claude / scripts)", local: "Local only (you)" },
    },
  },
  {
    key: "maxEntries",
    name: "Max entries",
    desc: "Maximum number of file events to keep in the list.",
    control: { type: "slider", min: 10, max: 200, step: 10 },
  },
  {
    key: "showTimestamps",
    name: "Show timestamps",
    desc: "Display relative time (e.g. '3m ago') next to each entry.",
    control: { type: "toggle" },
    refresh: "list",
  },
  {
    key: "highlightOnChange",
    name: "Highlight tab on change",
    desc: "Flash the FileWatch tab and show an unseen-count badge whenever a new change comes in.",
    control: { type: "toggle" },
  },
  {
    key: "remoteWindowMs",
    name: "Remote detection window (ms)",
    desc: "If Obsidian has been in the background for longer than this many milliseconds when a file changes, it's counted as external/remote. Default 2000 (2 seconds).",
    control: { type: "number", placeholder: "2000" },
  },
  {
    key: "hideLinkUpdates",
    name: "Hide link-update groups",
    desc: "When Obsidian rewrites links in other notes after you move a file, those edits are grouped into a single LNK row. Turn this on to hide those rows entirely.",
    control: { type: "toggle" },
    refresh: "list",
  },
  {
    key: "linkWindowMs",
    name: "Link-update window (ms)",
    desc: "Modifies to other files within this long after a move (extended by each one) are counted as link updates. Time spent answering Obsidian's \"Update links\" dialog doesn't count. Default 2000.",
    control: { type: "number", placeholder: "2000" },
  },
  {
    key: "persistHistory",
    name: "Persist history across restarts",
    desc: "When enabled, the file change list is saved and restored when Obsidian restarts. Turn this off to start each session with a fresh list. Changes take effect on the next restart.",
    control: { type: "toggle" },
  },
  {
    key: "showExplorerDots",
    name: "Show dots in Files panel",
    desc: "Display a small colored dot next to recently changed files in the Files panel.",
    control: { type: "toggle" },
    refresh: "dots",
  },
];

const CLEAR_ACTION: ActionSpec = {
  name: "Clear all recorded events",
  desc: "Wipes the current list. This cannot be undone.",
  buttonText: "Clear now",
  warning: true,
  run: (tab) => tab.plugin.clearHistory(),
};

const EXCLUDE_ACTION: ActionSpec = {
  name: "Exclude a folder",
  desc: "Choose a folder to stop watching, along with its subfolders. Its changes are also removed from the current list. You can exclude as many folders as you like, but not the whole vault.",
  buttonText: "Choose folder",
  run: async (tab) => {
    new ExcludeFolderModal(tab.plugin, () => tab.redraw()).open();
  },
};

const EXCLUDED_HEADING = "Excluded folders";
const NO_EXCLUDED_FOLDERS = "No folders are excluded.";

const APPEARANCE_SETTINGS: SettingSpec[] = [
  {
    key: "showKindBadge",
    name: "Show NEW / MOD badges",
    desc: "Show the NEW / MOD kind badge (and LNK on link-update groups) on each row.",
    control: { type: "toggle" },
    refresh: "list",
  },
  {
    key: "showSourceBadge",
    name: "Show YOU / EXT badges",
    desc: "Show the source badge on each row. Explorer dots keep their colors either way.",
    control: { type: "toggle" },
    refresh: "list",
  },
  {
    key: "localLabel",
    name: '"You" label',
    desc: "Text on the badge for your own changes.",
    control: { type: "text", placeholder: "YOU" },
    refresh: "list",
  },
  {
    key: "localColor",
    name: '"You" color',
    desc: "Color for your own change badges and explorer dots.",
    control: { type: "color" },
    refresh: "theme",
  },
  {
    key: "remoteLabel",
    name: '"External" label',
    desc: "Text on the badge for externally-made changes.",
    control: { type: "text", placeholder: "EXT" },
    refresh: "list",
  },
  {
    key: "remoteColor",
    name: '"External" color',
    desc: "Color for external change badges and explorer dots.",
    control: { type: "color" },
    refresh: "theme",
  },
  {
    key: "dotSize",
    name: "Explorer dot size",
    desc: "Diameter of the indicator dots in the Files panel (pixels).",
    control: { type: "slider", min: 4, max: 12, step: 1, unit: "px" },
    refresh: "theme",
  },
];

const RESET_ACTION: ActionSpec = {
  name: "Reset appearance to defaults",
  desc: "Restore default colors, dot size, and labels.",
  buttonText: "Reset",
  run: async (tab) => {
    const { settings } = tab.plugin;
    settings.localColor = DEFAULT_SETTINGS.localColor;
    settings.remoteColor = DEFAULT_SETTINGS.remoteColor;
    settings.dotSize = DEFAULT_SETTINGS.dotSize;
    settings.localLabel = DEFAULT_SETTINGS.localLabel;
    settings.remoteLabel = DEFAULT_SETTINGS.remoteLabel;
    await tab.plugin.saveSettings();
    tab.plugin.applyThemeVars();
    tab.plugin.getView()?.render();
    tab.redraw();
  },
};

const ALL_SETTINGS = [...GENERAL_SETTINGS, ...APPEARANCE_SETTINGS];

function specFor(key: string): SettingSpec | undefined {
  return ALL_SETTINGS.find((spec) => spec.key === key);
}

/** Picks a folder to exclude. Leaves out the vault's own folder and folders already excluded. */
class ExcludeFolderModal extends FuzzySuggestModal<TFolder> {
  private plugin: FileWatchPlugin;
  private onExcluded: () => void;

  constructor(plugin: FileWatchPlugin, onExcluded: () => void) {
    super(plugin.app);
    this.plugin = plugin;
    this.onExcluded = onExcluded;
    this.setPlaceholder("Choose a folder to exclude");
    this.emptyStateText = "No matching folders.";
  }

  getItems(): TFolder[] {
    return this.app.vault
      .getAllFolders(false)
      .filter((folder) => !folder.isRoot() && !this.plugin.isExcluded(folder.path))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  getItemText(folder: TFolder): string {
    return folder.path;
  }

  onChooseItem(folder: TFolder): void {
    void this.plugin.excludeFolder(folder).then(this.onExcluded);
  }
}

/**
 * Obsidian 1.13 and later build the tab from getSettingDefinitions(), which
 * also puts these settings in the settings search. Older versions call
 * display() instead. Both read the lists above and save through setControlValue().
 */
class FileWatchSettingTab extends PluginSettingTab {
  plugin: FileWatchPlugin;

  constructor(app: App, plugin: FileWatchPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      ...GENERAL_SETTINGS.map((spec) => this.definitionFor(spec)),
      this.actionDefinitionFor(CLEAR_ACTION),
      this.actionDefinitionFor(EXCLUDE_ACTION),
      this.excludedFoldersDefinition(),
      {
        type: "group",
        heading: "Appearance",
        items: [
          ...APPEARANCE_SETTINGS.map((spec) => this.definitionFor(spec)),
          this.actionDefinitionFor(RESET_ACTION),
        ],
      },
    ];
  }

  private excludedFoldersDefinition(): SettingDefinitionItem {
    const folders = this.plugin.settings.excludedFolders;
    return {
      type: "list",
      heading: EXCLUDED_HEADING,
      emptyState: NO_EXCLUDED_FOLDERS,
      items: folders.map((path) => ({ name: path })),
      onDelete: (index) => {
        const path = folders[index];
        if (path !== undefined) void this.includeFolder(path);
      },
    };
  }

  private async includeFolder(path: string) {
    await this.plugin.includeFolder(path);
    this.redraw();
  }

  private definitionFor(spec: SettingSpec): SettingDefinition {
    const { key, control } = spec;
    const base = { name: spec.name, desc: spec.desc };
    switch (control.type) {
      case "toggle":
        return { ...base, control: { type: "toggle", key } };
      case "dropdown":
        return { ...base, control: { type: "dropdown", key, options: control.options } };
      case "slider":
        return {
          ...base,
          control: {
            type: "slider", key, min: control.min, max: control.max, step: control.step,
            displayFormat: (value: number) => `${value}${control.unit ?? ""}`,
          },
        };
      case "number":
        return { ...base, control: { type: "number", key, min: 0, placeholder: control.placeholder } };
      case "text":
        return { ...base, control: { type: "text", key, placeholder: control.placeholder } };
      case "color":
        return { ...base, control: { type: "color", key } };
    }
  }

  private actionDefinitionFor(spec: ActionSpec): SettingDefinition {
    return { name: spec.name, desc: spec.desc, action: () => void spec.run(this) };
  }

  getControlValue(key: string): unknown {
    return specFor(key) ? this.plugin.settings[key as SettingKey] : undefined;
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const spec = specFor(key);
    if (!spec) return;
    const { settings } = this.plugin;
    switch (spec.control.type) {
      case "number":
      case "slider":
        // The time windows take any whole number of ms from 0 up, as before
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return;
        break;
      case "text":
        // An empty label falls back to the default
        if (typeof value !== "string") return;
        value = value.trim() || DEFAULT_SETTINGS[spec.key];
        break;
      case "dropdown":
        if (typeof value !== "string" || !(value in spec.control.options)) return;
        break;
      default:
        if (typeof value !== typeof DEFAULT_SETTINGS[spec.key]) return;
    }
    (settings as unknown as Record<SettingKey, unknown>)[spec.key] = value;
    if (spec.refresh === "theme") this.plugin.applyThemeVars();
    await this.plugin.saveSettings();
    if (spec.refresh === "list" || spec.refresh === "theme") this.plugin.getView()?.render();
    if (spec.refresh === "dots") this.plugin.decorateFileExplorer();
  }

  /** Shows new values after a button changes them, on any version. */
  redraw() {
    if (requireApiVersion("1.13.0")) this.update();
    else this.renderForOlderVersions();
  }

  /** For Obsidian before 1.13. */
  display(): void {
    this.renderForOlderVersions();
  }

  private renderForOlderVersions() {
    const { containerEl } = this;
    containerEl.empty();

    for (const spec of GENERAL_SETTINGS) this.addSetting(containerEl, spec);
    this.addAction(containerEl, CLEAR_ACTION);
    this.addAction(containerEl, EXCLUDE_ACTION);
    this.addExcludedFolders(containerEl);

    new Setting(containerEl).setName("Appearance").setHeading();
    for (const spec of APPEARANCE_SETTINGS) this.addSetting(containerEl, spec);
    this.addAction(containerEl, RESET_ACTION);
  }

  private addSetting(containerEl: HTMLElement, spec: SettingSpec) {
    const setting = new Setting(containerEl).setName(spec.name).setDesc(spec.desc);
    const { key, control } = spec;
    const current = this.plugin.settings[key];
    const save = (value: unknown) => this.setControlValue(key, value);

    switch (control.type) {
      case "toggle":
        setting.addToggle((toggle) => toggle.setValue(Boolean(current)).onChange(save));
        break;
      case "dropdown":
        setting.addDropdown((drop) => drop.addOptions(control.options).setValue(String(current)).onChange(save));
        break;
      case "slider": {
        // Show the value next to the slider, as Obsidian 1.13 does
        const format = (value: number) => `${value}${control.unit ?? ""}`;
        let valueEl: HTMLElement | null = null;
        setting.addSlider((slider) => slider
          .setLimits(control.min, control.max, control.step)
          .setValue(Number(current))
          .onChange(async (value) => {
            valueEl?.setText(format(value));
            await save(value);
          }));
        valueEl = setting.controlEl.createSpan({ cls: "filewatch-slider-value", text: format(Number(current)) });
        break;
      }
      case "number":
        // Typed as text, so a half-typed value is ignored rather than saved
        setting.addText((text) => text
          .setPlaceholder(control.placeholder)
          .setValue(String(current))
          .onChange(async (value) => {
            const parsed = parseInt(value);
            if (!isNaN(parsed) && parsed >= 0) await save(parsed);
          }));
        break;
      case "text":
        setting.addText((text) => text.setPlaceholder(control.placeholder).setValue(String(current)).onChange(save));
        break;
      case "color": {
        const ctrl = setting.controlEl.createDiv({ cls: "filewatch-color-control" });
        // The swatch shows the colour through the CSS variable it sets
        ctrl.createSpan({
          cls: `filewatch-color-swatch filewatch-color-swatch--${key === "localColor" ? "local" : "remote"}`,
        });
        const input = ctrl.createEl("input", { cls: "filewatch-color-input", type: "color" });
        input.value = String(current);
        input.addEventListener("input", () => {
          void save(input.value);
        });
        break;
      }
    }
  }

  private addExcludedFolders(containerEl: HTMLElement) {
    const folders = this.plugin.settings.excludedFolders;
    const heading = new Setting(containerEl).setName(EXCLUDED_HEADING).setHeading();
    if (folders.length === 0) heading.setDesc(NO_EXCLUDED_FOLDERS);
    for (const path of folders) {
      new Setting(containerEl).setName(path).addExtraButton((btn) => btn
        .setIcon("trash-2")
        .setTooltip("Stop excluding this folder")
        .onClick(() => void this.includeFolder(path)));
    }
  }

  private addAction(containerEl: HTMLElement, spec: ActionSpec) {
    new Setting(containerEl)
      .setName(spec.name)
      .setDesc(spec.desc)
      .addButton((btn) => {
        btn.setButtonText(spec.buttonText).onClick(() => void spec.run(this));
        // Obsidian's warning style, the same as the deprecated setWarning()
        if (spec.warning) btn.buttonEl.addClass("mod-warning");
      });
  }
}
