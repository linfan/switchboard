//! Persistent CodeMirror editor registry, kept OUTSIDE React so switching the
//! selected workspace (or the active tab) never discards an open file's unsaved
//! edits, scroll, or undo history — mirroring how `net/terminals.ts` preserves
//! terminal scrollback.
//!
//! One view is kept per open tab, keyed by `workspaceId` + the tab's `tabKey`.
//! An editable file (or an inline diff) is a single `EditorView`; a side-by-side
//! diff is a `@codemirror/merge` `MergeView`; a media file is a plain media
//! element, so switching tabs doesn't refetch it or restart playback.
//! `EditorArea` re-parents the active
//! tab's DOM into the visible pane; inactive tabs' views stay alive (detached) so
//! returning to them is instant and lossless. Closing a tab (or removing the
//! workspace) destroys the corresponding view(s).
//!
//! The registry also owns each tab's long-line wrap choice, so flipping it
//! reconfigures the live view in place instead of rebuilding it (which would cost
//! the tab its edits, scroll, and undo) and so the choice survives a workspace
//! switch the same way the view does. Each markdown or SVG tab's
//! preview-vs-source choice lives here too, for the same reason.

import { Compartment, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import type { DiffLayout } from "../store/types";

interface Entry {
  /** The DOM node `EditorArea` re-parents into the visible pane. */
  dom: HTMLElement;
  /** Tears down the underlying view(s) (`EditorView`/`MergeView` `.destroy()`). */
  destroy: () => void;
  /** The editable CodeMirror view — present for edit tabs (save/dirty use it). */
  editor?: EditorView;
  /** Every CodeMirror view this entry owns: one, or two for a split diff. */
  views: EditorView[];
  /**
   * Scroll positions captured on detach, one per entry in `views`. Detaching a
   * node resets its scroll offsets, and CodeMirror keeps the scroll position in
   * the DOM rather than in editor state, so it has to be carried across a
   * re-parent by hand.
   */
  scroll?: ReturnType<EditorView["scrollSnapshot"]>[];
  /** Re-measure the view(s) after re-parenting (CM needs this post-detach). */
  measure?: () => void;
  /** For diff tabs: which layout the live view was built in. */
  layout?: DiffLayout;
  /** For diff tabs: cached sides, so a layout toggle rebuilds without refetching. */
  diff?: { oldText: string; newText: string };
  /** Whether the buffer has unsaved edits. */
  dirty: boolean;
  /**
   * For edit tabs: last on-disk mtime (unix millis) known to match the
   * buffer's origin — set on load, save, reload, or when the user dismisses a
   * disk-change notice. The staleness poll compares stat results against this.
   */
  mtime?: number;
  /** Disk mtime observed when an out-of-app change was flagged. */
  diskMtime?: number;
  /** True when the file changed on disk and the user hasn't resolved it yet. */
  changedOnDisk?: boolean;
  /**
   * True while a save is in flight — suppresses the staleness poll so our own
   * write's new mtime isn't misread as an out-of-app change.
   */
  saving?: boolean;
}

const entries = new Map<string, Entry>();

const SEP = " ";
function mapKey(workspaceId: string, tabKey: string): string {
  return `${workspaceId}${SEP}${tabKey}`;
}

/** The full registry entry for a tab, if one has been built. */
export function getEntry(
  workspaceId: string,
  tabKey: string,
): Entry | undefined {
  return entries.get(mapKey(workspaceId, tabKey));
}

/** The editable view for a tab (edit tabs only), if one has been built. */
export function getView(
  workspaceId: string,
  tabKey: string,
): EditorView | undefined {
  return entries.get(mapKey(workspaceId, tabKey))?.editor;
}

/** Register a freshly-built editable view for a tab. */
export function setView(
  workspaceId: string,
  tabKey: string,
  view: EditorView,
  mtime?: number,
): void {
  entries.set(mapKey(workspaceId, tabKey), {
    dom: view.dom,
    destroy: () => view.destroy(),
    editor: view,
    views: [view],
    dirty: false,
    mtime,
  });
}

/**
 * Register a freshly-built diff view for a tab. `dom`/`destroy` come from the
 * underlying `EditorView` (inline) or `MergeView` (split); `layout` + `diff`
 * let a later layout toggle rebuild from cache instead of refetching.
 */
export function setDiffView(
  workspaceId: string,
  tabKey: string,
  v: {
    dom: HTMLElement;
    destroy: () => void;
    measure: () => void;
    views: EditorView[];
    layout: DiffLayout;
    diff: { oldText: string; newText: string };
  },
): void {
  entries.set(mapKey(workspaceId, tabKey), {
    dom: v.dom,
    destroy: v.destroy,
    views: v.views,
    measure: v.measure,
    layout: v.layout,
    diff: v.diff,
    dirty: false,
  });
}

/**
 * Register a media preview for a tab: `dom` is the wrapper around the
 * `<img>`/`<audio>`/`<video>` element, and `destroy` releases the preview's
 * backing cache file (or object URL). Because teardown runs through the same
 * `destroy` path as an editor view, closing the tab — or removing the workspace —
 * already frees the cached bytes.
 */
export function setMediaView(
  workspaceId: string,
  tabKey: string,
  v: { dom: HTMLElement; destroy: () => void },
): void {
  entries.set(mapKey(workspaceId, tabKey), {
    dom: v.dom,
    destroy: v.destroy,
    views: [],
    dirty: false,
  });
}

/**
 * Remember where each of a tab's views is scrolled, just before its DOM leaves
 * the pane, so `restoreScroll` can put it back when the tab is next activated.
 */
export function saveScroll(workspaceId: string, tabKey: string): void {
  const e = entries.get(mapKey(workspaceId, tabKey));
  if (!e) return;
  e.scroll = e.views.map((v) => v.scrollSnapshot());
}

/** Re-apply the offsets from `saveScroll`, once the DOM is back in the pane. */
export function restoreScroll(workspaceId: string, tabKey: string): void {
  const e = entries.get(mapKey(workspaceId, tabKey));
  const snapshots = e?.scroll;
  if (!e || !snapshots) return;
  e.views.forEach((v, i) => {
    if (snapshots[i]) v.dispatch({ effects: snapshots[i] });
  });
  e.scroll = undefined;
}

export function setDirty(
  workspaceId: string,
  tabKey: string,
  dirty: boolean,
): void {
  const e = entries.get(mapKey(workspaceId, tabKey));
  if (e) e.dirty = dirty;
}

export function isDirty(workspaceId: string, tabKey: string): boolean {
  return entries.get(mapKey(workspaceId, tabKey))?.dirty ?? false;
}

/** Rebase the disk baseline after a load, save, or reload. */
export function setMtime(
  workspaceId: string,
  tabKey: string,
  mtime: number,
): void {
  const e = entries.get(mapKey(workspaceId, tabKey));
  if (e) e.mtime = mtime;
}

export function setSaving(
  workspaceId: string,
  tabKey: string,
  saving: boolean,
): void {
  const e = entries.get(mapKey(workspaceId, tabKey));
  if (e) e.saving = saving;
}

export function isSaving(workspaceId: string, tabKey: string): boolean {
  return entries.get(mapKey(workspaceId, tabKey))?.saving ?? false;
}

/** Flag an out-of-app change, remembering the observed disk mtime. */
export function flagDiskChange(
  workspaceId: string,
  tabKey: string,
  diskMtime: number,
): void {
  const e = entries.get(mapKey(workspaceId, tabKey));
  if (!e) return;
  e.changedOnDisk = true;
  e.diskMtime = diskMtime;
}

/**
 * Resolve a flagged disk change. `adoptDiskMtime` (the "keep my buffer" path)
 * rebases the baseline onto the observed disk mtime so the notice only returns
 * if the file changes *again*; reload/save pass `false` and set the baseline
 * themselves via `setMtime`.
 */
export function clearDiskChange(
  workspaceId: string,
  tabKey: string,
  adoptDiskMtime: boolean,
): void {
  const e = entries.get(mapKey(workspaceId, tabKey));
  if (!e) return;
  e.changedOnDisk = false;
  if (adoptDiskMtime && e.diskMtime !== undefined) e.mtime = e.diskMtime;
  e.diskMtime = undefined;
}

export function isChangedOnDisk(workspaceId: string, tabKey: string): boolean {
  return entries.get(mapKey(workspaceId, tabKey))?.changedOnDisk ?? false;
}

/**
 * Long-line wrap. One compartment instance is shared by every view: each editor
 * state holds its own value for it, and `reconfigure` only ever reaches the state
 * it is dispatched to, so a single shared instance is what lets one toggle flip a
 * split diff's two panes together.
 */
const wrapCompartment = new Compartment();

/** The wrap extension to build a view with, so it starts in the tab's state. */
export function wrapExtension(wrap: boolean): Extension {
  return wrapCompartment.of(wrap ? EditorView.lineWrapping : []);
}

/**
 * Each tab's wrap choice, keyed like {@link entries} but kept apart from it: a
 * tab can have a choice before it has a view (the toggle works while a build is
 * still in flight), so reading one must not depend on an entry existing.
 * Destroying a tab's view forgets its choice, which is what makes a file closed
 * and reopened later start from the global default again.
 */
const wraps = new Map<string, boolean>();

/**
 * Whether each markdown or SVG tab shows the preview or the raw source. Just a
 * recorded choice — the view itself is untouched — so `EditorArea` can keep the
 * CodeMirror buffer alive (hidden) behind the preview pane, and reopening a
 * closed tab starts in preview again. `undefined` means "no choice yet", which
 * reads as the preview default.
 */
const docPreviews = new Map<string, boolean>();

/**
 * Each image tab's preview zoom factor, keyed like {@link entries}. A recorded
 * choice mirrored onto the live `<img>`'s width; `undefined` means "no zoom
 * yet", which renders at the fitted 100%. Destroying a tab's view forgets its
 * zoom, so a file closed and reopened starts fitted again.
 */
const zooms = new Map<string, number>();

/** The tab's image zoom factor, or `undefined` if it has never been zoomed. */
export function getZoom(
  workspaceId: string,
  tabKey: string,
): number | undefined {
  return zooms.get(mapKey(workspaceId, tabKey));
}

/**
 * Set a tab's image zoom and apply it to the live `<img>`.
 *
 * The pane fits an image with `object-fit: contain` under `max-width/height:
 * 100%`, so 100% is "as large as the pane allows". Zooming is expressed in
 * pixels relative to that fitted size, and the max clamp is lifted so an
 * enlarged image can overflow the pane and scroll (the wrapper's `overflow:
 * auto`). A CSS `zoom`/`transform: scale` can't do this here — the percentage
 * max-clamp resolves against the un-zoomed box and re-shrinks the image, which
 * is why scaling looked like a no-op. At exactly 100% the inline sizing is
 * cleared so the image returns to the CSS-driven fit.
 */
export function setZoom(
  workspaceId: string,
  tabKey: string,
  zoom: number,
): void {
  const k = mapKey(workspaceId, tabKey);
  zooms.set(k, zoom);
  const wrap = entries.get(k)?.dom;
  const img = wrap?.querySelector("img");
  if (!wrap || !img) return;
  applyZoom(img, wrap, zoom);
}

/**
 * Apply a zoom factor to an image preview that lives outside the registry entry
 * (SVG renders its preview from the editor buffer, so there is no media DOM to
 * query). `wrap` is the padded scroll container the fit is measured against.
 */
export function applyZoom(
  img: HTMLImageElement,
  wrap: HTMLElement,
  zoom: number,
): void {
  if (zoom === 1) {
    img.style.width = "";
    img.style.height = "";
    img.style.maxWidth = "";
    img.style.maxHeight = "";
    return;
  }
  const { naturalWidth: nw, naturalHeight: nh } = img;
  if (!nw || !nh) return; // not decoded yet: keep the CSS fit, retry on load
  // The fitted (100%) box: shrink-only contain, matching object-fit's behaviour.
  const availW = Math.max(1, wrap.clientWidth - 16); // 8px padding each side
  const availH = Math.max(1, wrap.clientHeight - 16);
  const fit = Math.min(availW / nw, availH / nh, 1);
  img.style.maxWidth = "none";
  img.style.maxHeight = "none";
  img.style.height = "auto";
  img.style.width = `${Math.round(nw * fit * zoom)}px`;
}

/**
 * Each text tab's font zoom factor, keyed like {@link entries}. 1 is 100% of the
 * editor font size from settings; the factor belongs to the tab and is forgotten
 * when it closes, the same way image zoom is. The live font size is applied by
 * `EditorArea` through a CSS variable, so nothing here touches the DOM.
 */
const textZooms = new Map<string, number>();

/** The tab's text zoom factor, or `undefined` if it has never been zoomed. */
export function getTextZoom(
  workspaceId: string,
  tabKey: string,
): number | undefined {
  return textZooms.get(mapKey(workspaceId, tabKey));
}

/** Record a tab's text zoom factor, clamped to the range the toolbar offers. */
export function setTextZoom(
  workspaceId: string,
  tabKey: string,
  zoom: number,
): void {
  if (!Number.isFinite(zoom)) return;
  textZooms.set(mapKey(workspaceId, tabKey), Math.min(3, Math.max(0.75, zoom)));
}

/**
 * The tab's preview-vs-source choice for markdown/SVG, or `undefined` if the tab
 * never toggled it (callers apply the preview default themselves).
 */
export function getDocPreview(
  workspaceId: string,
  tabKey: string,
): boolean | undefined {
  return docPreviews.get(mapKey(workspaceId, tabKey));
}

/** Record a markdown/SVG tab's preview-vs-source choice. */
export function setDocPreview(
  workspaceId: string,
  tabKey: string,
  preview: boolean,
): void {
  docPreviews.set(mapKey(workspaceId, tabKey), preview);
}

/** The tab's wrap choice, or `undefined` if it hasn't been seeded yet. */
export function getWrap(
  workspaceId: string,
  tabKey: string,
): boolean | undefined {
  return wraps.get(mapKey(workspaceId, tabKey));
}

/**
 * Set a tab's wrap choice and apply it to its live views. Called before the view
 * exists (a tab seeded from the global default, or one whose build is still in
 * flight) it only records the choice, which the build then picks up.
 */
export function setWrap(
  workspaceId: string,
  tabKey: string,
  wrap: boolean,
): void {
  const k = mapKey(workspaceId, tabKey);
  wraps.set(k, wrap);
  const effect = wrapCompartment.reconfigure(
    wrap ? EditorView.lineWrapping : [],
  );
  entries.get(k)?.views.forEach((v) => v.dispatch({ effects: effect }));
}

/**
 * Ask every live view to re-measure. Font size is applied via a CSS variable on
 * the host, so the DOM restyles on its own; CodeMirror, however, caches line
 * heights and must be told to recompute after the cell size changes.
 */
export function remeasureAll(): void {
  for (const e of entries.values()) {
    e.editor?.requestMeasure();
    e.measure?.();
  }
}

/**
 * Re-measure one tab after its font size changed. A zoom only restyles the tab
 * on screen; measuring every live view would also hit detached or
 * `display:none` ones, whose zero-layout geometry is not worth caching.
 */
export function remeasureTab(workspaceId: string, tabKey: string): void {
  const e = entries.get(mapKey(workspaceId, tabKey));
  if (!e) return;
  if (e.measure) e.measure();
  else e.editor?.requestMeasure();
}

function destroy(key: string): void {
  wraps.delete(key);
  docPreviews.delete(key);
  zooms.delete(key);
  textZooms.delete(key);
  const e = entries.get(key);
  if (!e) return;
  if (e.dom.parentElement) {
    e.dom.parentElement.removeChild(e.dom);
  }
  e.destroy();
  entries.delete(key);
}

/** Permanently drop one tab's view (on tab close, or before a diff rebuild). */
export function disposeTab(workspaceId: string, tabKey: string): void {
  destroy(mapKey(workspaceId, tabKey));
}

/** Permanently drop every tab's view for a workspace (on workspace/service removal). */
export function dispose(workspaceId: string): void {
  const prefix = `${workspaceId}${SEP}`;
  for (const key of [...entries.keys()]) {
    if (key.startsWith(prefix)) destroy(key);
  }
}
