import { basicSetup } from "codemirror";
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { EditorState, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, keymap } from "@codemirror/view";
import DOMPurify from "dompurify";
import { marked } from "marked";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";

import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { markdown } from "@codemirror/lang-markdown";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";

import * as editors from "../net/editors";
import { formatBytes, mediaForPath, type MediaKind } from "../net/media";
import { gitFileDiff, readFile, statPath, writeFile } from "../net/rest";
import { openPreview, type Preview } from "../net/transfer";
import { useStore } from "../store/store";
import {
  tabKey,
  type DiffLayout,
  type OpenFile,
  type ServiceRef,
} from "../store/types";
import { ContextMenu } from "./Menu";

const PREVIEW_CAP_KEY = {
  image: "previewMaxImageBytes",
  audio: "previewMaxAudioBytes",
  video: "previewMaxVideoBytes",
} as const;

/**
 * Text-zoom stops for a tab, in multiples of the editor font size from settings.
 * The toolbar steps between neighbours; pinch/Ctrl+wheel land on 5% increments.
 */
const TEXT_ZOOM_STEPS = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const TEXT_ZOOM_MIN = TEXT_ZOOM_STEPS[0];
const TEXT_ZOOM_MAX = TEXT_ZOOM_STEPS[TEXT_ZOOM_STEPS.length - 1];

/** Snap a gesture's continuous factor to the 5% grid the readout displays. */
function quantizeTextZoom(zoom: number): number {
  const stepped = Math.round(zoom / 0.05) * 0.05;
  return Math.min(TEXT_ZOOM_MAX, Math.max(TEXT_ZOOM_MIN, stepped));
}

/** Map a file path's extension to a CodeMirror language extension (or none). */
function langForPath(path: string): Extension {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return javascript({ typescript: true, jsx: ext === "tsx" });
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return javascript({ jsx: ext === "jsx" });
    case "json":
      return json();
    case "py":
      return python();
    case "rs":
      return rust();
    case "md":
    case "markdown":
      return markdown();
    case "html":
    case "htm":
      return html();
    case "css":
      return css();
    default:
      return [];
  }
}

/** True for files the editor offers a rendered-markdown view for. */
function isMarkdownPath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext === "md" || ext === "markdown";
}

/**
 * Resolve a relative markdown link/image target against the referencing file's
 * own path (absolute, or relative to the workspace cwd), tolerating `.`/`..`
 * segments. An absolute base keeps its leading `/` (the empty first segment).
 */
function resolveRelative(basePath: string, rel: string): string {
  const stack = basePath.split("/");
  stack.pop(); // the referencing file's own name
  const absolute = stack[0] === "";
  for (const part of rel.split("/")) {
    if (part === "" || part === ".") continue;
    // Never let ".." climb above the filesystem root (or the cwd).
    if (part === "..") {
      if (stack.length > (absolute ? 1 : 0)) stack.pop();
    } else stack.push(part);
  }
  return stack.join("/");
}

/** Decode a percent-encoded markdown target, keeping the raw form if malformed. */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Base name of a path, for tab labels. */
function basename(path: string): string {
  return path.split("/").pop() || path;
}

const FIND_HIT_CLASS = "weditor__findhit";

/**
 * Remove the preview's find highlights, restoring the text they wrapped. The
 * pane's children are owned by `dangerouslySetInnerHTML` and are opaque to
 * React, so mutating text nodes here is safe; each parent is normalized so a
 * later query can match across the boundaries the old highlights cut.
 */
function clearFindMarks(marks: HTMLElement[]): void {
  const parents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(mark.textContent ?? ""), mark);
    parents.add(parent);
  }
  parents.forEach((p) => p.normalize());
  marks.length = 0;
}

/**
 * Wrap every case-insensitive occurrence of `query` in the rendered pane's text
 * with a `<mark>`, returned in document order. Only text within one node is
 * matched: a phrase split by inline markup (say, a link mid-phrase) is not
 * found — enough for a find bar over a rendered document.
 */
function highlightMatches(host: HTMLElement, query: string): HTMLElement[] {
  const pattern = new RegExp(
    query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "gi",
  );
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue?.trim()) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (parent?.closest("script,style")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes: Text[] = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode as Text);

  const marks: HTMLElement[] = [];
  for (const node of textNodes) {
    const hits = Array.from(node.data.matchAll(pattern), (m) => ({
      at: m.index!,
      len: m[0].length,
    }));
    if (hits.length === 0) continue;
    // Split from the end so the earlier offsets keep pointing at the prefix.
    const local: HTMLElement[] = [];
    for (let i = hits.length - 1; i >= 0; i--) {
      const match = node.splitText(hits[i].at);
      match.splitText(hits[i].len);
      const mark = document.createElement("mark");
      mark.className = FIND_HIT_CLASS;
      match.parentNode!.insertBefore(mark, match);
      mark.appendChild(match);
      local.unshift(mark);
    }
    marks.push(...local);
  }
  return marks;
}

type Status = "loading" | "ready" | "binary" | "oversize" | "error";

/** A built diff view (inline `EditorView` or split `MergeView`), normalized. */
interface BuiltDiff {
  dom: HTMLElement;
  destroy: () => void;
  measure: () => void;
  views: EditorView[];
}

/** The element that previews each media kind, with controls where they apply. */
function mediaElement(kind: MediaKind, src: string): HTMLElement {
  if (kind === "image") {
    const img = document.createElement("img");
    img.className = "weditor__media";
    img.src = src;
    return img;
  }
  const el = document.createElement(kind === "audio" ? "audio" : "video");
  el.className = "weditor__media";
  el.controls = true;
  el.src = src;
  return el;
}

/**
 * The right-hand editor pane: a tab bar over the open files plus the active
 * file's editor. Tree files are editable (Cmd/Ctrl+S saves). Diff files are
 * read-only and rendered with a real diff editor — inline (unified) or
 * side-by-side, switchable via the title-bar toggle. Markdown files render as
 * a sanitized HTML document (headings, tables, relative images fetched through
 * the authenticated preview path), with the raw source one toggle away. Each
 * tab's live view lives in
 * the `editors` registry so switching tabs — or workspaces — preserves unsaved
 * edits, scroll, and undo. Long lines wrap or scroll sideways per tab, chosen by
 * the Auto-wrap/No-wrap toggle and seeded from the settings default at build
 * time.
 */
export function EditorArea({
  workspaceId,
  service,
  cwd,
  tabs,
  activeKey,
  diffLayout,
  actionsSlot,
  onActivate,
  onClose,
  onReorder,
  onCloseOthers,
  onCloseToRight,
  onCloseAll,
  onDiffLayout,
  onOpenInEditor,
  onRevealInTree,
}: {
  workspaceId: string;
  service: ServiceRef;
  cwd: string;
  tabs: OpenFile[];
  activeKey?: string;
  diffLayout: DiffLayout;
  /** Header element (in WorkspaceEditor's title bar) the tab actions render into. */
  actionsSlot: HTMLElement | null;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  onReorder: (fromKey: string, toKey: string) => void;
  onCloseOthers: (key: string) => void;
  onCloseToRight: (key: string) => void;
  onCloseAll: () => void;
  onDiffLayout: (layout: DiffLayout) => void;
  /** Open the given absolute path as an editable tab (from the diff view). */
  onOpenInEditor: (absPath: string) => void;
  /** Expand and scroll the file tree to the given absolute path. */
  onRevealInTree: (absPath: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [error, setError] = useState<string | null>(null);
  // Why a media file wasn't previewed (status `oversize`).
  const [oversizeNote, setOversizeNote] = useState<string | null>(null);
  // Per-tab dirty flags, mirrored from the registry so the tab bar re-renders.
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  // Per-tab "changed on disk" flags, mirrored from the registry so the notice
  // banner re-renders. The registry copy survives workspace switches.
  const [changed, setChanged] = useState<Record<string, boolean>>({});
  // Per-tab wrap choices, mirrored from the registry for the same reason.
  const [wraps, setWraps] = useState<Record<string, boolean>>({});
  // Per-tab markdown/SVG preview-vs-source choices, mirrored the same way.
  const [docPrev, setDocPrev] = useState<Record<string, boolean>>({});
  // Per-tab image preview zoom factors, mirrored from the registry the same way.
  const [zooms, setZooms] = useState<Record<string, number>>({});
  // Per-tab text zoom factors (1 = 100% of the settings font size), mirrored
  // the same way so the toolbar readout and the applied size stay in sync.
  const [textZooms, setTextZooms] = useState<Record<string, number>>({});
  // The area root, kept as state so the gesture listeners bind once it exists
  // (it is absent while the empty-state pane is shown).
  const [areaEl, setAreaEl] = useState<HTMLDivElement | null>(null);
  // The active tab's rendered HTML, or null while no preview is on screen.
  // `for` keys it to the tab so a switch never paints the previous tab's body.
  const [mdHtml, setMdHtml] = useState<{ for: string; html: string } | null>(
    null,
  );
  // The active SVG tab's preview URL, built from its live buffer. `for` keys it
  // to the tab so a switch never shows the previous tab's drawing.
  const [svgPreview, setSvgPreview] = useState<{
    for: string;
    url: string;
  } | null>(null);
  // Bumped when a disk reload rewrites the active SVG buffer while its preview
  // is already on screen; the preview effect reads the doc again.
  const [svgDocRev, setSvgDocRev] = useState(0);
  // In-preview find: the bar's visibility and query, the active match (mirrored
  // for the counter, with a ref for synchronous stepping), and the wraps the
  // last pass added to the rendered pane.
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [findTotal, setFindTotal] = useState(0);
  const findIndexRef = useRef(0);
  const findMarksRef = useRef<HTMLElement[]>([]);
  const findInputRef = useRef<HTMLInputElement>(null);
  // The rendered pane's host, for post-processing (image srcs, link targets).
  const mdHostRef = useRef<HTMLDivElement>(null);
  // The SVG preview's scroll container and image, for applying the zoom factor.
  const svgWrapRef = useRef<HTMLDivElement>(null);
  const svgImgRef = useRef<HTMLImageElement>(null);
  // Image previews behind the current rendered pane, by target path. A tab
  // switch re-mounts the HTML with its original relative srcs, so resolved
  // URLs are re-applied from here instead of refetching every image.
  const mdImagesRef = useRef<Map<string, Preview>>(new Map());
  // The document the image cache was built for, to refresh it when the same
  // tab's buffer changes (an edit followed by a re-render, or a disk reload).
  const mdDocRef = useRef<{ for: string; html: string } | null>(null);
  // Fallback for a tab with no choice of its own yet — its view isn't built.
  const defaultWrap = useStore((s) => s.editorWrapDefault);
  // Text zoom is a factor over this base, so a settings change rescales every
  // zoomed tab without resetting its percentage.
  const editorFontSize = useStore((s) => s.editorFontSize);
  // Refs the native gesture listener reads without re-binding on every zoom.
  const textZoomRef = useRef(1);
  const textSurfaceRef = useRef(false);
  const applyTextZoomRef = useRef<(zoom: number) => void>(() => {});
  // Drag-to-reorder state: the tab key being dragged, and the one hovered over.
  // A ref mirrors the source key so drag handlers read it synchronously,
  // without waiting for the state update from dragstart to flush.
  const dragKeyRef = useRef<string | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  // True while hovering the empty area past the last tab (drop = move to end).
  const [dragOverEnd, setDragOverEnd] = useState(false);
  // Right-click context menu: cursor position + the tab it targets.
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    key: string;
  } | null>(null);

  const active =
    tabs.find((t) => tabKey(t) === activeKey) ?? tabs[tabs.length - 1];
  const path = active?.path;
  const mode = active?.mode;
  const commit = active?.commit;
  const key = active ? tabKey(active) : undefined;
  // Image/audio/video tree files preview instead of loading into CodeMirror.
  // SVG is the exception: it stays editable text with a preview toggle.
  const media = mode === "edit" && path ? mediaForPath(path) : null;
  const isSvg = media?.ext === "svg";
  // Markdown and SVG files open a rendered preview, with the raw source one
  // toggle away. The choice belongs to the tab.
  const isMd = mode === "edit" && !!path && isMarkdownPath(path);
  const docRendered = (k: string) =>
    docPrev[k] ?? editors.getDocPreview(workspaceId, k) ?? true;
  const showMdPreview = !!key && isMd && docRendered(key);
  const showSvgPreview = !!key && isSvg && docRendered(key);
  // Whether a CodeMirror view is on screen, and whether the tab is a text
  // surface at all — the rendered Markdown pane has no CM view but zooms too.
  const cmOnScreen =
    status === "ready" &&
    !showMdPreview &&
    !showSvgPreview &&
    (!media || isSvg);
  const textSurface = status === "ready" && (cmOnScreen || showMdPreview);
  // Diff tab paths are repo-relative; edit tabs carry absolute paths already.
  const absPath = (p: string) =>
    p.startsWith("/") ? p : `${cwd.replace(/\/+$/, "")}/${p}`;
  // Each tab's text zoom factor, and the px size it resolves to against the
  // settings font size. Integer px keeps CodeMirror's cached metrics stable.
  const textZoomOf = (k: string) =>
    textZooms[k] ?? editors.getTextZoom(workspaceId, k) ?? 1;
  const textZoom = key ? textZoomOf(key) : 1;
  const tabPx = Math.round(editorFontSize * textZoom);
  textZoomRef.current = textZoom;
  textSurfaceRef.current = textSurface;

  const markDirty = (k: string, d: boolean) => {
    editors.setDirty(workspaceId, k, d);
    setDirty((m) => ({ ...m, [k]: d }));
  };

  const markChanged = (k: string, c: boolean) => {
    setChanged((m) => ({ ...m, [k]: c }));
  };

  /** Render a markdown tab's live buffer into sanitized HTML for the preview. */
  const renderMarkdownDoc = (k: string, view: EditorView) => {
    // Sanitized because a file (say, a cloned repo's README) can carry raw
    // HTML: it must never execute in the app's origin, which holds tokens.
    const html = DOMPurify.sanitize(
      marked.parse(view.state.doc.toString()) as string,
    );
    setMdHtml({ for: k, html });
  };

  const save = (k: string, filePath: string, view: EditorView): boolean => {
    // Suppress the staleness poll while our own write is in flight so its new
    // mtime isn't misread as an out-of-app change.
    editors.setSaving(workspaceId, k, true);
    writeFile(service, filePath, view.state.doc.toString())
      .then(({ mtime }) => {
        editors.setMtime(workspaceId, k, mtime);
        // Saving overwrites any pending disk-side change: the user kept theirs.
        editors.clearDiskChange(workspaceId, k, false);
        markDirty(k, false);
        markChanged(k, false);
      })
      .catch((e: unknown) =>
        setError(e instanceof Error ? e.message : String(e)),
      )
      .finally(() => editors.setSaving(workspaceId, k, false));
    return true;
  };

  /** Replace the buffer with the current on-disk contents (notice "Reload"). */
  const reloadFromDisk = (k: string, filePath: string) => {
    readFile(service, filePath)
      .then((fc) => {
        const view = editors.getView(workspaceId, k);
        if (!view) return; // tab closed while the read was in flight
        if (fc.truncated) {
          setError("File on disk is now binary or too large to reload.");
          return;
        }
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: fc.content },
        });
        editors.setMtime(workspaceId, k, fc.mtime);
        editors.clearDiskChange(workspaceId, k, false);
        markDirty(k, false);
        markChanged(k, false);
        // The preview pane (if up) must not keep showing the pre-reload body.
        if (isMarkdownPath(filePath) && docRendered(k)) {
          renderMarkdownDoc(k, view);
        }
        setSvgDocRev((n) => n + 1);
      })
      .catch((e: unknown) =>
        setError(e instanceof Error ? e.message : String(e)),
      );
  };

  /** Dismiss the notice, keeping the buffer (notice "Keep editing"). */
  const keepBuffer = (k: string) => {
    // Adopt the observed disk mtime so the notice only returns if the file
    // changes on disk again.
    editors.clearDiskChange(workspaceId, k, true);
    markChanged(k, false);
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !path || !mode || !key) return;

    let cancelled = false;
    let attachedDom: HTMLElement | null = null;
    setError(null);
    setOversizeNote(null);

    const attach = (
      dom: HTMLElement,
      measure?: () => void,
      focus?: EditorView,
    ) => {
      host.appendChild(dom);
      attachedDom = dom;
      requestAnimationFrame(() => {
        if (cancelled) return;
        measure?.();
        if (mode === "edit") focus?.focus();
        // After focus(), which scrolls the caret into view and would otherwise
        // override the position the tab was left at.
        editors.restoreScroll(workspaceId, key);
      });
    };

    /**
     * This tab's wrap choice, seeded from the global default the first time its
     * view is built and recorded so the tab keeps that value from then on. The
     * default is read through `getState` rather than subscribed to, keeping it
     * out of this effect's deps: a new default belongs to views built after it,
     * and must not tear down (or silently re-wrap) the ones on screen.
     */
    const wrapForTab = (): boolean => {
      const own = editors.getWrap(workspaceId, key);
      if (own !== undefined) return own;
      const seeded = useStore.getState().editorWrapDefault;
      editors.setWrap(workspaceId, key, seeded);
      return seeded;
    };

    const buildEditView = (content: string, wrap: boolean): EditorView =>
      new EditorView({
        state: EditorState.create({
          doc: content,
          extensions: [
            basicSetup,
            oneDark,
            langForPath(path),
            editors.wrapExtension(wrap),
            keymap.of([
              {
                key: "Mod-s",
                preventDefault: true,
                run: (v) => save(key, path, v),
              },
            ]),
            EditorView.updateListener.of((u) => {
              if (u.docChanged) markDirty(key, true);
            }),
          ],
        }),
      });

    // Read-only diff editor: inline (unified) or side-by-side, per `diffLayout`.
    const buildDiffView = (
      oldText: string,
      newText: string,
      layout: DiffLayout,
      wrap: boolean,
    ): BuiltDiff => {
      const readOnly = [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
      ];
      const lang = langForPath(path);
      const collapseUnchanged = { margin: 3, minSize: 4 };

      if (layout === "split") {
        const mv = new MergeView({
          a: {
            doc: oldText,
            extensions: [
              basicSetup,
              oneDark,
              lang,
              editors.wrapExtension(wrap),
              ...readOnly,
            ],
          },
          b: {
            doc: newText,
            extensions: [
              basicSetup,
              oneDark,
              lang,
              editors.wrapExtension(wrap),
              ...readOnly,
            ],
          },
          gutter: true,
          highlightChanges: true,
          collapseUnchanged,
        });
        return {
          dom: mv.dom,
          destroy: () => mv.destroy(),
          measure: () => {
            mv.a.requestMeasure();
            mv.b.requestMeasure();
          },
          views: [mv.a, mv.b],
        };
      }

      const view = new EditorView({
        state: EditorState.create({
          doc: newText,
          extensions: [
            basicSetup,
            oneDark,
            lang,
            editors.wrapExtension(wrap),
            ...readOnly,
            unifiedMergeView({
              original: oldText,
              mergeControls: false,
              gutter: true,
              collapseUnchanged,
            }),
          ],
        }),
      });
      return {
        dom: view.dom,
        destroy: () => view.destroy(),
        measure: () => view.requestMeasure(),
        views: [view],
      };
    };

    const registerDiff = (
      built: BuiltDiff,
      diff: { oldText: string; newText: string },
    ) => {
      editors.setDiffView(workspaceId, key, {
        dom: built.dom,
        destroy: built.destroy,
        measure: built.measure,
        views: built.views,
        layout: diffLayout,
        diff,
      });
    };

    const existing = editors.getEntry(workspaceId, key);

    if (mode === "diff") {
      if (existing && existing.layout === diffLayout) {
        // Same layout — re-parent the live view, preserving scroll.
        setStatus("ready");
        attach(existing.dom, existing.measure);
      } else if (existing?.diff) {
        // Layout toggled — rebuild from the cached sides (no refetch). Disposing
        // the view forgets the tab's wrap choice, so hold it across the rebuild.
        const { oldText, newText } = existing.diff;
        const wrap = wrapForTab();
        // Disposing forgets the tab's zoom; the new layout is the same tab, so
        // hold it across the rebuild the way the wrap choice is held.
        const keptZoom = editors.getTextZoom(workspaceId, key);
        editors.disposeTab(workspaceId, key);
        editors.setWrap(workspaceId, key, wrap);
        if (keptZoom !== undefined) {
          editors.setTextZoom(workspaceId, key, keptZoom);
        }
        const built = buildDiffView(oldText, newText, diffLayout, wrap);
        registerDiff(built, { oldText, newText });
        attach(built.dom, built.measure);
        setStatus("ready");
      } else {
        // First open — fetch both sides.
        setStatus("loading");
        const load = async () => {
          const fd = await gitFileDiff(service, cwd, commit ?? "WORKING", path);
          if (cancelled) return;
          if (fd.binary) {
            setStatus("binary");
            return;
          }
          const diff = { oldText: fd.old_text, newText: fd.new_text };
          const built = buildDiffView(
            diff.oldText,
            diff.newText,
            diffLayout,
            wrapForTab(),
          );
          registerDiff(built, diff);
          attach(built.dom, built.measure);
          setStatus("ready");
        };
        load().catch((e: unknown) => {
          if (cancelled) return;
          setError(e instanceof Error ? e.message : String(e));
          setStatus("error");
        });
      }
    } else if (media && !isSvg) {
      if (existing) {
        // Already fetched — re-parent the live element, so playback continues
        // from where it was and the cached bytes aren't downloaded twice.
        setStatus("ready");
        attach(existing.dom);
      } else {
        setStatus("loading");
        const load = async () => {
          // Stat first: an oversize file is never transferred at all.
          const st = await statPath(service, path);
          if (cancelled) return;
          // Read the cap at open time instead of subscribing: keeping it out of
          // this effect's deps avoids tearing down live CodeMirror views when an
          // unrelated setting changes. Raising the cap therefore applies to the
          // next open of an oversize tab, not retroactively to this one.
          const cap = useStore.getState().settings[PREVIEW_CAP_KEY[media.kind]];
          if (st.size > cap) {
            setOversizeNote(
              `This ${media.kind} is ${formatBytes(st.size)} — too large to preview (limit ${formatBytes(cap)}).`,
            );
            setStatus("oversize");
            return;
          }
          const preview = await openPreview(service, path, media.ext, st.mtime);
          if (cancelled) {
            preview.release(); // tab closed mid-fetch: don't leak the cache file
            return;
          }
          const wrap = document.createElement("div");
          wrap.className = "weditor__mediawrap";
          const el = mediaElement(media.kind, preview.url);
          wrap.appendChild(el);
          editors.setMediaView(workspaceId, key, {
            dom: wrap,
            destroy: () => {
              // Drop the source before releasing it, so nothing is still
              // streaming from the file we're about to delete.
              el.removeAttribute("src");
              if (el instanceof HTMLMediaElement) el.load();
              preview.release();
            },
          });
          attach(wrap);
          setStatus("ready");
        };
        load().catch((e: unknown) => {
          if (cancelled) return;
          setError(e instanceof Error ? e.message : String(e));
          setStatus("error");
        });
      }
    } else if (existing?.editor) {
      // Editable tab already built — re-parent, preserving edits/scroll.
      const view = existing.editor;
      setStatus("ready");
      attach(view.dom, () => view.requestMeasure(), view);
    } else {
      setStatus("loading");
      const load = async () => {
        const fc = await readFile(service, path);
        if (cancelled) return;
        if (fc.truncated) {
          setStatus("binary");
          return;
        }
        const view = buildEditView(fc.content, wrapForTab());
        editors.setView(workspaceId, key, view, fc.mtime);
        attach(view.dom, () => view.requestMeasure(), view);
        setStatus("ready");
      };
      load().catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setStatus("error");
      });
    }

    return () => {
      cancelled = true;
      // Detach (but don't destroy) so the view survives a tab/workspace switch.
      if (attachedDom && attachedDom.parentElement === host) {
        editors.saveScroll(workspaceId, key);
        host.removeChild(attachedDom);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, key, path, mode, commit, diffLayout]);

  // Markdown preview: whenever the rendered pane is (or becomes) the thing on
  // screen, render the active tab's buffer into HTML. Reads the live view's
  // doc, so unsaved edits show too; while the pane is up the buffer can only
  // change through a disk reload, which re-renders explicitly. A layout effect
  // so a tab switch fills the new tab's HTML in before the browser paints,
  // never flashing the previous tab's body.
  useLayoutEffect(() => {
    if (!key || !showMdPreview || status !== "ready") {
      setMdHtml(null);
      return;
    }
    const view = editors.getView(workspaceId, key);
    if (view) renderMarkdownDoc(key, view);
  }, [workspaceId, key, showMdPreview, status]);

  // SVG preview: turn the active tab's live buffer into a typed Blob URL. The
  // CodeMirror view stays hidden underneath, so toggling back to Source keeps
  // edits, scroll, and undo. Regenerates on tab/view switch, on returning from
  // Source, and after a disk reload — but not on every keystroke, since the
  // buffer can only be edited while this pane is hidden.
  useLayoutEffect(() => {
    if (!key || !showSvgPreview || status !== "ready") {
      setSvgPreview(null);
      return;
    }
    const view = editors.getView(workspaceId, key);
    if (!view) return;
    const url = URL.createObjectURL(
      new Blob([view.state.doc.toString()], { type: "image/svg+xml" }),
    );
    setSvgPreview({ for: key, url });
    return () => URL.revokeObjectURL(url);
  }, [workspaceId, key, showSvgPreview, status, svgDocRev]);

  // Re-fit a zoomed SVG after the preview pane appears, the zoom changes, or a
  // re-encoded image finishes decoding (pixel dimensions only exist then).
  useLayoutEffect(() => {
    const img = svgImgRef.current;
    const wrap = svgWrapRef.current;
    if (!img || !wrap || !key) return;
    editors.applyZoom(
      img,
      wrap,
      zooms[key] ?? editors.getZoom(workspaceId, key) ?? 1,
    );
  }, [workspaceId, key, zooms, svgPreview, showSvgPreview]);

  // Apply the active tab's font size before paint. Only the active tab's DOM is
  // attached, so one variable on the area root covers the CM view and the
  // rendered-Markdown pane alike; a settings font change rescales it too.
  useLayoutEffect(() => {
    areaEl?.style.setProperty("--tab-font-size", `${tabPx}px`);
  }, [areaEl, tabPx]);

  // Font size is measured by CodeMirror; tell just the visible tab to recompute
  // its line metrics. The view behind a Markdown preview is display:none, so
  // measuring it would cache geometry for a zero-layout box.
  useEffect(() => {
    if (!key || !cmOnScreen) return;
    editors.remeasureTab(workspaceId, key);
  }, [workspaceId, key, cmOnScreen, tabPx]);

  // Trackpad pinch zooms the active text tab. WebKit (the macOS webview) reports
  // pinch as proprietary gesture* events; Chromium/Firefox map it to wheel with
  // ctrlKey. Both listeners are non-passive so the webview's own page zoom can
  // be suppressed while a text surface is on screen.
  useEffect(() => {
    if (!areaEl) return;
    let wheelAcc = 0;
    let gestureActive = false;
    let gestureBase = 1;

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (!textSurfaceRef.current || gestureActive) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const delta = Math.max(-120, Math.min(120, e.deltaY * unit));
      if (!delta) return;
      // A direction change mid-gesture starts a fresh accumulation.
      if (Math.sign(delta) !== Math.sign(wheelAcc)) wheelAcc = 0;
      wheelAcc += delta;
      while (Math.abs(wheelAcc) >= 40) {
        const dir = wheelAcc < 0 ? 1 : -1;
        wheelAcc -= Math.sign(wheelAcc) * 40;
        applyTextZoomRef.current(textZoomRef.current + dir * 0.05);
      }
    };

    const onGestureStart = (e: Event) => {
      if (!textSurfaceRef.current) return;
      e.preventDefault();
      gestureActive = true;
      gestureBase = textZoomRef.current;
    };
    const onGestureChange = (e: Event) => {
      if (!textSurfaceRef.current) return;
      e.preventDefault();
      const scale = (e as Event & { scale?: number }).scale;
      if (typeof scale !== "number" || !Number.isFinite(scale)) return;
      applyTextZoomRef.current(gestureBase * scale);
    };
    const onGestureEnd = (e: Event) => {
      if (!textSurfaceRef.current) return;
      e.preventDefault();
      gestureActive = false;
      wheelAcc = 0;
    };

    areaEl.addEventListener("wheel", onWheel, {
      passive: false,
      capture: true,
    });
    areaEl.addEventListener("gesturestart", onGestureStart, {
      passive: false,
      capture: true,
    });
    areaEl.addEventListener("gesturechange", onGestureChange, {
      passive: false,
      capture: true,
    });
    areaEl.addEventListener("gestureend", onGestureEnd, {
      passive: false,
      capture: true,
    });
    return () => {
      areaEl.removeEventListener("wheel", onWheel, true);
      areaEl.removeEventListener("gesturestart", onGestureStart, true);
      areaEl.removeEventListener("gesturechange", onGestureChange, true);
      areaEl.removeEventListener("gestureend", onGestureEnd, true);
    };
  }, [areaEl]);

  // Post-process the rendered pane: give headings ids so `[x](#x)` TOC links
  // resolve, open links outside the app, and point relative image srcs at
  // authenticated previews. `<img src>` can't reach /api itself — every REST
  // request carries per-request MAC headers, nothing a plain URL could hold —
  // so each relative image is fetched like a media preview and its blob/asset
  // URL swapped in. Runs on every (re)mount of the pane: toggling or switching
  // tabs re-creates the DOM from the original HTML, with relative srcs back.
  useEffect(() => {
    const host = mdHostRef.current;
    if (!host || !mdHtml || !path) return;

    host.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach((h) => {
      if (h.id) return;
      const slug =
        h.textContent
          ?.trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s-]/gu, "")
          .replace(/\s+/g, "-") ?? "";
      if (slug) h.id = slug;
    });
    host.querySelectorAll("a").forEach((a) => {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    });

    // A different document in the same tab means its images may have changed
    // with it; a different tab keeps both tabs' images cached for switch-back.
    const prevDoc = mdDocRef.current;
    mdDocRef.current = { for: mdHtml.for, html: mdHtml.html };
    if (prevDoc && prevDoc.for === mdHtml.for && prevDoc.html !== mdHtml.html) {
      mdImagesRef.current.forEach((p) => p.release());
      mdImagesRef.current.clear();
    }

    let cancelled = false;
    const cache = mdImagesRef.current;
    for (const img of Array.from(host.querySelectorAll("img"))) {
      const raw = img.getAttribute("src") ?? "";
      const clean = raw.split("#")[0].split("?")[0];
      // Absolute URLs (badges, hotlinked screenshots) load directly; only
      // workspace-relative srcs need the authenticated hop.
      if (
        !clean ||
        /^[a-z][a-z0-9+.-]*:/i.test(clean) ||
        clean.startsWith("//")
      )
        continue;
      const target = resolveRelative(path, safeDecode(clean));
      if (!target) continue;
      const cached = cache.get(target);
      if (cached) {
        img.src = cached.url;
        continue;
      }
      statPath(service, target)
        .then((st) => {
          if (cancelled || !st.exists || st.is_dir) return null;
          const ext = target.split(".").pop()?.toLowerCase() ?? "";
          return openPreview(service, target, ext, st.mtime);
        })
        .then((preview) => {
          if (!preview) return;
          if (cancelled) {
            preview.release(); // pane went away mid-fetch: don't leak it
            return;
          }
          cache.set(target, preview);
          if (img.isConnected) img.src = preview.url;
        })
        .catch(() => {
          // Missing or undecodable image: leave the alt text where it is.
        });
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mdHtml]);

  // Release every fetched image preview when the workspace pane goes away.
  useEffect(
    () => () => {
      mdImagesRef.current.forEach((p) => p.release());
      mdImagesRef.current.clear();
    },
    [],
  );

  /** Make one of the wrapped matches current, and bring it into view. */
  const activateFind = (i: number) => {
    const marks = findMarksRef.current;
    if (!marks[i]) return;
    marks.forEach((m, j) => m.classList.toggle("is-active", j === i));
    marks[i].scrollIntoView({ block: "center" });
    findIndexRef.current = i;
    setFindIndex(i);
  };

  /** Step to the previous/next match, wrapping around the ends. */
  const stepFind = (dir: 1 | -1) => {
    const total = findMarksRef.current.length;
    if (total === 0) return;
    activateFind((findIndexRef.current + dir + total) % total);
  };

  // The find bar belongs to the preview it was opened on: switching tabs,
  // leaving the preview, or changing workspaces forgets the query.
  useEffect(() => {
    setFindOpen(false);
    setFindQuery("");
  }, [workspaceId, key, showMdPreview]);

  // Preview-only Ctrl/Cmd+F. A capture listener runs before the browser's own
  // find, and the effect only lives while the preview does — source mode keeps
  // CodeMirror's own find/replace untouched.
  useEffect(() => {
    if (!showMdPreview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && findOpen) {
        e.preventDefault();
        setFindOpen(false);
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "f"
      ) {
        e.preventDefault();
        e.stopPropagation();
        // Seed from a selection inside the pane, the way find boxes usually do.
        const sel = window.getSelection();
        const pane = mdHostRef.current;
        const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
        const picked =
          range && pane?.contains(range.commonAncestorContainer)
            ? (sel?.toString() ?? "")
            : "";
        if (picked && !picked.includes("\n")) setFindQuery(picked);
        setFindOpen(true);
        findInputRef.current?.focus();
        findInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [showMdPreview, findOpen]);

  // Focus (and select) the query field whenever the bar appears.
  useEffect(() => {
    if (!findOpen) return;
    findInputRef.current?.focus();
    findInputRef.current?.select();
  }, [findOpen]);

  // Wrap the query across the rendered pane. A layout effect so the highlights
  // land before paint; it re-runs when the HTML is replaced (a disk reload, or
  // another tab's body arriving). Only text is wrapped — the pane stays
  // non-editable and there is no replace action to offer.
  useLayoutEffect(() => {
    clearFindMarks(findMarksRef.current);
    findIndexRef.current = 0;
    setFindIndex(0);
    setFindTotal(0);
    const host = mdHostRef.current;
    if (!showMdPreview || !findOpen || !findQuery || !host) return;
    const found = highlightMatches(host, findQuery);
    findMarksRef.current = found;
    if (found.length === 0) return;
    setFindTotal(found.length);
    activateFind(0);
    return () => clearFindMarks(findMarksRef.current);
  }, [mdHtml, findOpen, findQuery, showMdPreview, key]);

  // Watch the ACTIVE edit tab for out-of-app changes: an immediate stat on
  // activation (so a change made while the tab was backgrounded surfaces the
  // moment you switch back), a slow poll while it stays active, and a re-check
  // on window focus (when outside edits most likely happened). The interval is
  // cleared on tab switch/close/unmount, so no polling ever outlives an open
  // file; a stat resolving after close finds no registry entry and is dropped.
  // Raster/audio/video previews are snapshots of the bytes at open time, so
  // they aren't polled. SVG (like markdown) keeps an editable source buffer, so
  // out-of-app changes still surface for it.
  useEffect(() => {
    if (
      !key ||
      !path ||
      mode !== "edit" ||
      (media && !isSvg) ||
      status !== "ready"
    )
      return;

    let cancelled = false;
    let inFlight = false;

    const check = async () => {
      if (cancelled || inFlight || document.hidden) return;
      // Nothing to do while a save is in flight or a notice is already shown.
      if (
        editors.isSaving(workspaceId, key) ||
        editors.isChangedOnDisk(workspaceId, key)
      )
        return;
      inFlight = true;
      try {
        const st = await statPath(service, path);
        if (cancelled) return;
        const entry = editors.getEntry(workspaceId, key);
        // Tab closed / workspace gone / save started meanwhile: drop the result.
        if (!entry?.editor || entry.saving) return;
        if (
          st.exists &&
          entry.mtime !== undefined &&
          st.mtime !== entry.mtime
        ) {
          editors.flagDiskChange(workspaceId, key, st.mtime);
          markChanged(key, true);
        }
      } catch {
        // Transient stat/network failure — try again on the next tick.
      } finally {
        inFlight = false;
      }
    };

    void check();
    const timer = setInterval(() => void check(), 3000);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, key, path, mode, status]);

  // Dispose the live views for a set of tab keys and forget their dirty flags.
  // The store still owns the tab list; this just tears down the CM editors.
  const disposeKeys = (keys: string[]) => {
    if (keys.length === 0) return;
    keys.forEach((k) => editors.disposeTab(workspaceId, k));
    setDirty((m) => {
      const next = { ...m };
      keys.forEach((k) => delete next[k]);
      return next;
    });
    setChanged((m) => {
      const next = { ...m };
      keys.forEach((k) => delete next[k]);
      return next;
    });
    setWraps((m) => {
      const next = { ...m };
      keys.forEach((k) => delete next[k]);
      return next;
    });
    setDocPrev((m) => {
      const next = { ...m };
      keys.forEach((k) => delete next[k]);
      return next;
    });
    setZooms((m) => {
      const next = { ...m };
      keys.forEach((k) => delete next[k]);
      return next;
    });
    setTextZooms((m) => {
      const next = { ...m };
      keys.forEach((k) => delete next[k]);
      return next;
    });
  };

  const closeTab = (k: string) => {
    disposeKeys([k]);
    onClose(k);
  };

  const keysOf = (list: OpenFile[]) => list.map((t) => tabKey(t));

  const closeOthers = (k: string) => {
    disposeKeys(keysOf(tabs).filter((tk) => tk !== k));
    onCloseOthers(k);
  };

  const closeToRight = (k: string) => {
    const idx = tabs.findIndex((t) => tabKey(t) === k);
    if (idx === -1) return;
    disposeKeys(keysOf(tabs.slice(idx + 1)));
    onCloseToRight(k);
  };

  const closeAll = () => {
    disposeKeys(keysOf(tabs));
    onCloseAll();
  };

  if (tabs.length === 0 || !active) {
    return (
      <div className="weditor__area weditor__area--empty">
        <p className="empty">Select a file to view or edit.</p>
      </div>
    );
  }

  const isDirty = (k: string) => dirty[k] ?? editors.isDirty(workspaceId, k);
  const isChanged = (k: string) =>
    changed[k] ?? editors.isChangedOnDisk(workspaceId, k);
  const isWrapped = (k: string) =>
    wraps[k] ?? editors.getWrap(workspaceId, k) ?? defaultWrap;

  /** Flip this tab between wrapped lines and horizontal scrolling. */
  const toggleWrap = (k: string) => {
    const next = !isWrapped(k);
    // The registry reconfigures the live view(s) in place — no rebuild, so the
    // tab keeps its edits, scroll position, and undo history.
    editors.setWrap(workspaceId, k, next);
    setWraps((m) => ({ ...m, [k]: next }));
  };

  /** Flip this markdown or SVG tab between its preview and the raw source. */
  const toggleDocPreview = (k: string, preview: boolean) => {
    // A recorded choice only — the buffer view stays alive behind the pane,
    // so switching back restores edits, scroll, and undo untouched.
    editors.setDocPreview(workspaceId, k, preview);
    setDocPrev((m) => ({ ...m, [k]: preview }));
  };

  // Preview zoom stops for image tabs: the fitted view plus a couple of
  // enlargements each way. `nextZoom` steps to the neighbour above/below the
  // current factor, so the label always reads a round percentage.
  const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3];
  const imageZoom = (k: string) =>
    zooms[k] ?? editors.getZoom(workspaceId, k) ?? 1;
  const nextZoom = (cur: number, dir: 1 | -1) => {
    const above = ZOOM_STEPS.find((s) => s > cur + 1e-9);
    const below = [...ZOOM_STEPS].reverse().find((s) => s < cur - 1e-9);
    return (dir > 0 ? above : below) ?? cur;
  };
  /** Zoom this image tab one step in/out, or snap it back to the fitted 100%. */
  const stepZoom = (k: string, dir: 1 | -1) => {
    const next = nextZoom(imageZoom(k), dir);
    if (next === imageZoom(k)) return;
    editors.setZoom(workspaceId, k, next);
    setZooms((m) => ({ ...m, [k]: next }));
  };
  const resetZoom = (k: string) => {
    editors.setZoom(workspaceId, k, 1);
    setZooms((m) => ({ ...m, [k]: 1 }));
  };

  /** Apply a text zoom factor to the active tab and mirror it for the toolbar. */
  const applyTextZoom = (zoom: number) => {
    if (!key) return;
    const next = quantizeTextZoom(zoom);
    if (Math.abs(next - textZoomOf(key)) < 1e-9) return;
    editors.setTextZoom(workspaceId, key, next);
    setTextZooms((m) => ({ ...m, [key]: next }));
  };
  applyTextZoomRef.current = applyTextZoom;

  /** The next toolbar stop above/below the current factor. */
  const nextTextZoom = (cur: number, dir: 1 | -1) => {
    const above = TEXT_ZOOM_STEPS.find((s) => s > cur + 1e-9);
    const below = [...TEXT_ZOOM_STEPS].reverse().find((s) => s < cur - 1e-9);
    return (dir > 0 ? above : below) ?? cur;
  };
  const stepTextZoom = (dir: 1 | -1) => {
    if (!key) return;
    const cur = textZoomOf(key);
    const next = nextTextZoom(cur, dir);
    if (next === cur) return;
    applyTextZoom(next);
  };
  const resetTextZoom = () => applyTextZoom(1);

  /**
   * Route a plain click inside the rendered pane. Nothing here may navigate
   * the app itself: external links open a new window, `#anchor` links scroll
   * the preview (marked emits no heading ids; the post-processing adds them),
   * and workspace-relative links open as an editor tab.
   */
  const onMdPaneClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    const a = (e.target as HTMLElement).closest("a");
    if (!a || !path) return;
    const href = a.getAttribute("href") ?? "";
    if (/^(https?:|mailto:)/i.test(href) || href.startsWith("//")) {
      e.preventDefault();
      window.open(href, "_blank", "noopener");
      return;
    }
    if (href.startsWith("#")) {
      e.preventDefault();
      document.getElementById(href.slice(1))?.scrollIntoView();
      return;
    }
    e.preventDefault();
    const clean = href.split("#")[0].split("?")[0];
    if (!clean) return;
    const target = resolveRelative(path, safeDecode(clean));
    if (!target) return;
    // Tree paths are absolute; a relative resolution needs the cwd in front.
    onOpenInEditor(
      target.startsWith("/") ? target : `${cwd.replace(/\/+$/, "")}/${target}`,
    );
  };

  const wrapped = !!key && isWrapped(key);
  const isImage = media?.kind === "image" && !!key;
  const zoom = key ? imageZoom(key) : 1;
  const canZoomIn = ZOOM_STEPS.some((s) => s > zoom + 1e-9);
  const canZoomOut = ZOOM_STEPS.some((s) => s < zoom - 1e-9);
  const canTextZoomIn = TEXT_ZOOM_STEPS.some((s) => s > textZoom + 1e-9);
  const canTextZoomOut = TEXT_ZOOM_STEPS.some((s) => s < textZoom - 1e-9);

  return (
    <div className="weditor__area" ref={setAreaEl}>
      <div className="weditor__tabbar">
        <div
          className={`weditor__tabs ${dragOverEnd ? "is-dragover-end" : ""}`}
          onDragOver={(e) => {
            // Fires only for the empty area past the tabs: tabs stopPropagation.
            if (!dragKeyRef.current) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            if (dragOverKey) setDragOverKey(null);
            if (!dragOverEnd) setDragOverEnd(true);
          }}
          onDrop={(e) => {
            e.preventDefault();
            const src = dragKeyRef.current;
            const lastKey = tabs.length ? tabKey(tabs[tabs.length - 1]) : null;
            if (src && lastKey && src !== lastKey) onReorder(src, lastKey);
            dragKeyRef.current = null;
            setDragKey(null);
            setDragOverKey(null);
            setDragOverEnd(false);
          }}
        >
          {tabs.map((t) => {
            const k = tabKey(t);
            const d = isDirty(k) && t.mode === "edit";
            return (
              <div
                key={k}
                className={`weditor__tab ${k === key ? "is-active" : ""} ${
                  k === dragKey ? "is-dragging" : ""
                } ${k === dragOverKey ? "is-dragover" : ""}`}
                title={t.mode === "diff" ? `${t.path} (diff)` : t.path}
                draggable
                onClick={() => onActivate(k)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCtxMenu({ x: e.clientX, y: e.clientY, key: k });
                }}
                onDragStart={(e) => {
                  dragKeyRef.current = k;
                  setDragKey(k);
                  e.dataTransfer.effectAllowed = "move";
                  // WebKit/Firefox only fire drop events if drag data is set.
                  e.dataTransfer.setData("text/plain", k);
                }}
                onDragOver={(e) => {
                  const src = dragKeyRef.current;
                  if (!src) return;
                  // Handle here so the container's end-drop zone stays inactive
                  // while pointing at a tab.
                  e.stopPropagation();
                  if (dragOverEnd) setDragOverEnd(false);
                  if (src === k) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dragOverKey !== k) setDragOverKey(k);
                }}
                onDragLeave={() => {
                  if (dragOverKey === k) setDragOverKey(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const src = dragKeyRef.current;
                  if (src && src !== k) onReorder(src, k);
                  dragKeyRef.current = null;
                  setDragKey(null);
                  setDragOverKey(null);
                  setDragOverEnd(false);
                }}
                onDragEnd={() => {
                  dragKeyRef.current = null;
                  setDragKey(null);
                  setDragOverKey(null);
                  setDragOverEnd(false);
                }}
              >
                <span className="weditor__tab-name">
                  {t.mode === "diff" ? "◈ " : ""}
                  {basename(t.path)}
                  {d ? " ●" : ""}
                </span>
                <button
                  className="weditor__tab-close"
                  title="Close tab"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(k);
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
        {/* Tab actions live in the workspace title bar (portal), not beside the
            tabs, so they never compete with tabs for width. */}
        {actionsSlot &&
          createPortal(
            <>
              {key && (isMd || isSvg) && (
                <div
                  className="weditor__seg"
                  role="radiogroup"
                  aria-label={isSvg ? "SVG view" : "Markdown view"}
                >
                  <button
                    role="radio"
                    aria-checked={isSvg ? showSvgPreview : showMdPreview}
                    className={`weditor__seg-opt ${
                      (isSvg ? showSvgPreview : showMdPreview)
                        ? "is-active"
                        : ""
                    }`}
                    title={
                      isSvg
                        ? "Show the rendered SVG"
                        : "Show the rendered document"
                    }
                    onClick={() => {
                      if (!(isSvg ? showSvgPreview : showMdPreview)) {
                        toggleDocPreview(key, true);
                      }
                    }}
                  >
                    Preview
                  </button>
                  <button
                    role="radio"
                    aria-checked={isSvg ? !showSvgPreview : !showMdPreview}
                    className={`weditor__seg-opt ${
                      (isSvg ? !showSvgPreview : !showMdPreview)
                        ? "is-active"
                        : ""
                    }`}
                    title={
                      isSvg
                        ? "Show the raw SVG source"
                        : "Show the raw markdown source"
                    }
                    onClick={() => {
                      if (isSvg ? showSvgPreview : showMdPreview) {
                        toggleDocPreview(key, false);
                      }
                    }}
                  >
                    Source
                  </button>
                </div>
              )}
              {isImage && key && (!isSvg || showSvgPreview) && (
                <div
                  className="weditor__seg"
                  role="group"
                  aria-label="Image zoom"
                >
                  <button
                    className="weditor__seg-opt"
                    title="Zoom out"
                    aria-label="Zoom out"
                    disabled={!canZoomOut}
                    onClick={() => stepZoom(key, -1)}
                  >
                    −
                  </button>
                  <button
                    className="weditor__seg-opt weditor__zoom-pct"
                    title="Reset to fit (100%)"
                    onClick={() => resetZoom(key)}
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    className="weditor__seg-opt"
                    title="Zoom in"
                    aria-label="Zoom in"
                    disabled={!canZoomIn}
                    onClick={() => stepZoom(key, 1)}
                  >
                    +
                  </button>
                </div>
              )}
              {textSurface && key && (
                <div
                  className="weditor__seg"
                  role="group"
                  aria-label="Text zoom"
                >
                  <button
                    className="weditor__seg-opt"
                    title="Zoom out text"
                    aria-label="Zoom out text"
                    disabled={!canTextZoomOut}
                    onClick={() => stepTextZoom(-1)}
                  >
                    −
                  </button>
                  <button
                    className="weditor__seg-opt weditor__zoom-pct"
                    title={`Text zoom (${tabPx} px) — click to reset to 100%`}
                    onClick={resetTextZoom}
                  >
                    {Math.round(textZoom * 100)}%
                  </button>
                  <button
                    className="weditor__seg-opt"
                    title="Zoom in text"
                    aria-label="Zoom in text"
                    disabled={!canTextZoomIn}
                    onClick={() => stepTextZoom(1)}
                  >
                    +
                  </button>
                </div>
              )}
              {key &&
                (!media || (isSvg && !showSvgPreview)) &&
                !showMdPreview && (
                  <div
                    className="weditor__wrap weditor__seg"
                    role="radiogroup"
                    aria-label="Line wrapping"
                  >
                    <button
                      role="radio"
                      aria-checked={wrapped}
                      className={`weditor__seg-opt ${wrapped ? "is-active" : ""}`}
                      title="Wrap long lines to the editor width"
                      onClick={() => {
                        if (!wrapped) toggleWrap(key);
                      }}
                    >
                      Auto-wrap
                    </button>
                    <button
                      role="radio"
                      aria-checked={!wrapped}
                      className={`weditor__seg-opt ${!wrapped ? "is-active" : ""}`}
                      title="Keep long lines on one row and scroll sideways"
                      onClick={() => {
                        if (wrapped) toggleWrap(key);
                      }}
                    >
                      No-wrap
                    </button>
                  </div>
                )}
              {mode === "diff" && (
                <div
                  className="weditor__seg"
                  role="radiogroup"
                  aria-label="Diff layout"
                >
                  <button
                    role="radio"
                    aria-checked={diffLayout === "inline"}
                    className={`weditor__seg-opt ${diffLayout === "inline" ? "is-active" : ""}`}
                    onClick={() => onDiffLayout("inline")}
                  >
                    Inline
                  </button>
                  <button
                    role="radio"
                    aria-checked={diffLayout === "split"}
                    className={`weditor__seg-opt ${diffLayout === "split" ? "is-active" : ""}`}
                    onClick={() => onDiffLayout("split")}
                  >
                    Side-by-side
                  </button>
                </div>
              )}
              {path && (
                <button
                  className="btn weditor__reveal"
                  title="Reveal this file in the file tree"
                  onClick={() => onRevealInTree(absPath(path))}
                >
                  Reveal in tree
                </button>
              )}
              {mode === "diff" && path && (
                <button
                  className="btn weditor__openeditor"
                  title="Open this file for editing in a new tab"
                  onClick={() => onOpenInEditor(absPath(path))}
                >
                  Open in editor
                </button>
              )}
              {mode === "edit" && key && (!media || isSvg) && (
                <button
                  className="btn weditor__save"
                  disabled={!isDirty(key)}
                  onClick={() => {
                    const view = editors.getView(workspaceId, key);
                    if (view) save(key, path!, view);
                  }}
                >
                  Save
                </button>
              )}
            </>,
            actionsSlot,
          )}
      </div>

      {mode === "edit" && key && isChanged(key) && (
        <div className="weditor__notice" role="alert">
          <span className="weditor__notice-text">
            This file changed on disk
            {isDirty(key)
              ? " — reloading will discard your unsaved edits."
              : "."}
          </span>
          <button
            className="btn weditor__notice-btn"
            onClick={() => reloadFromDisk(key, path!)}
          >
            Reload
          </button>
          <button
            className="btn weditor__notice-btn"
            onClick={() => keepBuffer(key)}
          >
            Keep editing
          </button>
        </div>
      )}
      {error && <p className="hint hint--error">{error}</p>}
      {status === "binary" && (
        <p className="hint">This file is binary or too large to display.</p>
      )}
      {status === "oversize" && oversizeNote && (
        <p className="hint">{oversizeNote}</p>
      )}
      {showMdPreview && findOpen && (
        <div className="weditor__find" role="search">
          <input
            ref={findInputRef}
            className="weditor__find-input"
            placeholder="Find in preview"
            aria-label="Find in preview"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                stepFind(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="weditor__find-count" aria-live="polite">
            {!findQuery
              ? ""
              : findTotal === 0
                ? "No results"
                : `${findIndex + 1} / ${findTotal}`}
          </span>
          <button
            className="weditor__find-btn"
            title="Previous match (Shift+Enter)"
            aria-label="Previous match"
            disabled={findTotal === 0}
            onClick={() => stepFind(-1)}
          >
            ↑
          </button>
          <button
            className="weditor__find-btn"
            title="Next match (Enter)"
            aria-label="Next match"
            disabled={findTotal === 0}
            onClick={() => stepFind(1)}
          >
            ↓
          </button>
          <button
            className="weditor__find-btn"
            title="Close (Esc)"
            aria-label="Close find"
            onClick={() => setFindOpen(false)}
          >
            ×
          </button>
        </div>
      )}
      {/* Editor mounts here; hidden (not unmounted) on binary/error states —
          and while a markdown or SVG tab shows its preview pane instead. */}
      <div
        className="weditor__cm"
        ref={hostRef}
        style={{
          display:
            status === "ready" && !showMdPreview && !showSvgPreview
              ? "block"
              : "none",
        }}
      />
      {showMdPreview && mdHtml?.for === key && (
        <div
          ref={mdHostRef}
          className="weditor__md"
          onClick={onMdPaneClick}
          dangerouslySetInnerHTML={{ __html: mdHtml.html }}
        />
      )}
      {showSvgPreview && svgPreview?.for === key && (
        <div ref={svgWrapRef} className="weditor__svg">
          <img
            ref={svgImgRef}
            className="weditor__media"
            src={svgPreview.url}
            alt={path ? basename(path) : "SVG preview"}
            onLoad={(e) => {
              const wrap = svgWrapRef.current;
              if (wrap) editors.applyZoom(e.currentTarget, wrap, zoom);
            }}
          />
        </div>
      )}
      {status === "loading" && <p className="hint">Loading…</p>}

      {ctxMenu &&
        (() => {
          const idx = tabs.findIndex((t) => tabKey(t) === ctxMenu.key);
          const isLast = idx === tabs.length - 1;
          const onlyOne = tabs.length <= 1;
          return (
            <ContextMenu
              x={ctxMenu.x}
              y={ctxMenu.y}
              onClose={() => setCtxMenu(null)}
              items={[
                { label: "Close", onClick: () => closeTab(ctxMenu.key) },
                {
                  label: "Close Others",
                  disabled: onlyOne,
                  onClick: () => closeOthers(ctxMenu.key),
                },
                {
                  label: "Close to the Right",
                  disabled: isLast,
                  onClick: () => closeToRight(ctxMenu.key),
                },
                { label: "Close All Tabs", onClick: () => closeAll() },
              ]}
            />
          );
        })()}
    </div>
  );
}
