import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getCurrentWindow, Window } from "@tauri-apps/api/window";
import { writeClipboardText } from "@/platform/clipboard";
import { noteCopySource, type CopySource } from "@/platform/clipboardSource";
import { useContextKeys } from "@/platform/context";
import { executeActionFrom } from "@/platform/actions";
import { onIdeEvent } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { forwardedModifierAction, isFindStroke, registerKeyClaim } from "@/platform/keymap";
import { dirname, useProject } from "@/platform/project";
import { markdownCommandsEnabled } from "@/platform/languageSettings";
import { isSameOrInside } from "@/platform/paths";
import { imageUrl } from "../previewImages";
import { invalidateMediaCache, previewRoots, resolveDocsRootAssetPath } from "../previewMedia";
import { subscribeTheme } from "@/platform/themeWatch";
import { editorsFor, setShownLine } from "@/editor/api";
import { editorController } from "@/editor/core/controller";
import { useEditorDropHighlight } from "@/workbench/contributions";
import { Spinner } from "@/ui";
import { navigatePreviewLink } from "./previewLinks";
import { ownsPreviewPane } from "./PreviewFind";
import { answerIsolatedMdx } from "./isolatedMdx";
import { analyzeAndPreprocessMdx } from "./mdxStatic";
import { commandAt } from "./previewCommands";
import {
  publishPreviewSelection,
  publishPreviewTop,
  recordPreviewLine,
  scrollMarkdownSource,
  stepMarkdownPreviewFontZoom,
  useLiveMarkdown,
} from "./live";
import {
  hasPreview,
  openPreview,
  previewPosition,
  previewRequest,
  releasePreview,
  type PreviewUpdate,
} from "./isolatedPreview";
import { savePreviewDiagram } from "./mermaidTools";
import { PREVIEW_SOURCE_EDIT_DELAY } from "./previewTasks";
import type { PreviewReport } from "./isolatedPreview";
import styles from "./Markdown.module.css";

const LOADING_INDICATOR_DELAY = 750;
const SNAPSHOT_TIMEOUT = 500;
let nextPresentationRequest = 0;
const mermaidFence = /^ {0,3}(?:`{3,}|~{3,})[ \t]*mermaid(?=[ \t\n]|$)/im;

export function IsolatedMarkdownPreview({
  tabId,
  path,
  filePath = path,
  sync,
  shown,
  mdx,
  mdxTrusted,
  liveMdx,
  onMdxModeChange,
  onInlineMedia,
  onFailure,
}: {
  tabId: string;
  path: string;
  filePath?: string;
  sync: boolean;
  shown: boolean;
  mdx?: boolean;
  mdxTrusted?: boolean;
  liveMdx?: boolean;
  onMdxModeChange?: (live: boolean) => void;
  onInlineMedia?: () => void;
  onFailure: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const snapshot = useRef<HTMLImageElement>(null);
  const dropHighlight = useEditorDropHighlight();
  const highlighted = useRef(dropHighlight);
  const visibleTab = useRef(shown);
  const syncScroll = useRef(sync);
  const liveMode = useRef(liveMdx);
  const updateVisibility = useRef<(() => void) | null>(null);
  const previewKey = JSON.stringify([tabId, filePath, mdxTrusted]);
  const [started, setStarted] = useState(() => shown || hasPreview(previewKey));
  const [displayed, setDisplayed] = useState<string>();
  const [loading, setLoading] = useState<string>();
  // A background tab opens its WebView on its first visit and then keeps it until closed.
  if (shown && !started) setStarted(true);
  useLayoutEffect(() => {
    visibleTab.current = shown;
    syncScroll.current = sync;
    liveMode.current = liveMdx;
    highlighted.current = dropHighlight;
    updateVisibility.current?.();
  }, [shown, sync, liveMdx, dropHighlight]);

  useEffect(() => {
    if (!shown || displayed === previewKey) return;
    const timer = setTimeout(() => setLoading(previewKey), LOADING_INDICATOR_DELAY);
    return () => clearTimeout(timer);
  }, [displayed, previewKey, shown]);

  useEffect(() => {
    const element = host.current;
    if (!started || !element) return;
    const surface = openPreview(previewKey, element.getBoundingClientRect());
    const { id } = surface;
    let live = true;
    let nativeReady = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;
    let placeTimer: ReturnType<typeof setTimeout> | undefined;
    let previousBox = "";
    let previousHighlight = "null";
    let placed = false;
    let placementPending = false;
    let snapshotRequest: number | undefined;
    let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
    let snapshotAttempted = false;
    let paint: { request: number; parent: boolean; done: () => void } | undefined;
    let paintTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelPaint = () => {
      clearTimeout(paintTimer);
      paint = undefined;
    };
    const finishPaint = (request: number) => {
      if (paint?.request !== request) return;
      const done = paint.done;
      cancelPaint();
      done();
    };
    const awaitPaint = (parent: boolean, done: () => void) => {
      cancelPaint();
      const request = ++nextPresentationRequest;
      paint = { request, parent, done };
      paintTimer = setTimeout(() => finishPaint(request), SNAPSHOT_TIMEOUT);
      void previewRequest(id, { type: "paint", request, parent }).catch(() => finishPaint(request));
    };
    const image = snapshot.current!;
    const clearSnapshot = () => {
      clearTimeout(snapshotTimer);
      snapshotRequest = undefined;
      image.onload = null;
      image.onerror = null;
    };
    const discardSnapshot = () => {
      cancelPaint();
      clearSnapshot();
      image.hidden = true;
      image.removeAttribute("src");
    };
    const completeSnapshot = (request: number, png: string | null) => {
      if (snapshotRequest !== request) return;
      const finish = (loaded: boolean) => {
        if (snapshotRequest !== request) return;
        clearTimeout(snapshotTimer);
        image.onload = null;
        image.onerror = null;
        image.hidden = !loaded;
        const done = () => {
          if (snapshotRequest !== request) return;
          clearSnapshot();
          place();
        };
        if (loaded) awaitPaint(true, done);
        else done();
      };
      if (!png) return finish(false);
      image.onload = () => finish(true);
      image.onerror = () => finish(false);
      image.src = `data:image/png;base64,${png}`;
    };
    const fail = () => {
      if (live) onFailure();
    };
    const post = (update: PreviewUpdate) => {
      void previewRequest(id, { type: "update", payload: JSON.stringify(update) }).catch(fail);
    };

    const place = () => {
      cancelAnimationFrame(frame);
      clearTimeout(placeTimer);
      frame = 0;
      if (!live || !nativeReady || !surface.ready || !surface.presented) return;
      const rect = element.getBoundingClientRect();
      const popup = !!useContextKeys.getState().popupLayerOpen;
      const shown = visibleTab.current && rect.width > 0 && rect.height > 0;
      if (!shown) discardSnapshot();
      if (!popup) {
        if (paint?.parent) cancelPaint();
        clearSnapshot();
        snapshotAttempted = false;
      } else if (shown && placed) {
        if (paint && !paint.parent) cancelPaint();
        // Keep the last rendered frame in the workbench beneath HTML popups.
        if (!snapshotAttempted) {
          snapshotAttempted = true;
          const request = ++nextPresentationRequest;
          snapshotRequest = request;
          snapshotTimer = setTimeout(() => completeSnapshot(request, null), SNAPSHOT_TIMEOUT);
          void previewRequest(id, { type: "snapshot", request }).catch(() => completeSnapshot(request, null));
        }
        if (snapshotRequest !== undefined) return;
      }
      const visible = shown && !popup;
      const overlay =
        visible && highlighted.current
          ? element.closest('[role="tabpanel"]')?.querySelector("[data-editor-drop-highlight]")?.getBoundingClientRect()
          : null;
      const highlight =
        overlay &&
        overlay.right > rect.left &&
        overlay.left < rect.right &&
        overlay.bottom > rect.top &&
        overlay.top < rect.bottom
          ? {
              top: overlay.top - rect.top,
              left: overlay.left - rect.left,
              width: overlay.width,
              height: overlay.height,
            }
          : null;
      const highlightKey = JSON.stringify(highlight);
      if (previousHighlight !== highlightKey) {
        previousHighlight = highlightKey;
        post({ type: "dropHighlight", rect: highlight });
      }
      const request = visible
        ? ({
            type: "place",
            x: Math.max(0, rect.x),
            y: Math.max(0, rect.y),
            width: rect.width,
            height: rect.height,
          } as const)
        : ({ type: "hide" } as const);
      const box = JSON.stringify(request);
      if (box === previousBox) {
        if (visible && !paint && placed && !placementPending) discardSnapshot();
        return;
      }
      if (visible && paint && !paint.parent) cancelPaint();
      previousBox = box;
      placed = visible;
      placementPending = visible;
      void previewRequest(id, request).then(() => {
        if (box !== previousBox) return;
        placementPending = false;
        if (live && visible && !useContextKeys.getState().popupLayerOpen) {
          if (image.hidden) discardSnapshot();
          else awaitPaint(false, discardSnapshot);
          setDisplayed(previewKey);
        }
      }, fail);
    };
    const schedulePlace = () => {
      if (frame) return;
      frame = requestAnimationFrame(place);
      placeTimer = setTimeout(place, 50);
    };
    const theme = () => {
      if (!surface.ready) return;
      const root = document.documentElement;
      post({
        type: "theme",
        dataset: { ...root.dataset },
        style: root.style.cssText,
        settings: useProject.getState().settings,
        runCommands: markdownCommandsEnabled(useProject.getState()),
      });
    };
    const send = () => {
      clearTimeout(timer);
      if (!visibleTab.current || !surface.ready || !surface.latest) return;
      const sentMode = surface.sent?.liveMdx;
      if (surface.waiting && sentMode === liveMode.current) return;
      const liveState = useLiveMarkdown.getState()[path];
      if (!liveState) return;
      const sync = syncScroll.current;
      const position = previewPosition(liveState);
      const positionJson = JSON.stringify({ sync, position });
      if (surface.sent?.text === surface.latest.text && sentMode === liveMode.current) {
        if (positionJson !== surface.previousPosition) post({ type: "position", sync, position });
        surface.previousPosition = positionJson;
        return;
      }

      let changesMermaid = false;
      const { text } = surface.latest;
      const changes = sentMode === liveMode.current ? surface.latest.changes : null;
      if (surface.sent && changes) {
        changes.iterChangedRanges((from, to, start, end) => {
          if (changesMermaid) return;
          changesMermaid =
            surface.fences.some((fence) => from <= fence.to && to >= fence.from) ||
            mermaidFence.test(text.sliceString(text.lineAt(start).from, text.lineAt(end).to));
        });
      } else if (surface.sent) {
        changesMermaid = surface.fences.length > 0 || mermaidFence.test(text.toString());
      }
      const delay = PREVIEW_SOURCE_EDIT_DELAY - (Date.now() - surface.lastEdit);
      if (sentMode === liveMode.current && changesMermaid && delay > 0) {
        timer = setTimeout(send, delay);
        return;
      }

      surface.waiting = true;
      const revision = ++surface.nextRevision;
      surface.sent = { text, changes, revision, liveMdx: liveMode.current };
      surface.latest = { text, changes: null };
      surface.previousPosition = positionJson;
      post({
        type: "document",
        revision,
        path: filePath,
        sync,
        mdx,
        mdxTrusted,
        liveMdx: liveMode.current,
        position,
        ...(changes ? { changes: changes.toJSON() } : { text: text.toString() }),
      });
    };
    const follow = () => {
      const state = useLiveMarkdown.getState()[path];
      if (!state) return;
      if (surface.latest?.text !== state.text) {
        const edit = state.edit;
        const delta = edit && edit.before === surface.latest?.text && edit.after === state.text ? edit.changes : null;
        const changes =
          surface.latest?.text === surface.sent?.text
            ? delta
            : delta && surface.latest?.changes
              ? surface.latest.changes.compose(delta)
              : null;
        surface.latest = { text: state.text, changes };
        surface.lastEdit = state.editedAt ?? Date.now();
      } else if (state.editedAt) {
        surface.lastEdit = state.editedAt;
      }
      send();
    };
    const currentDocument = (revision: number) => {
      const sent = surface.sent;
      return live &&
        visibleTab.current &&
        surface.presented &&
        !surface.waiting &&
        !liveMode.current &&
        sent?.revision === revision &&
        sent?.text === useLiveMarkdown.getState()[path]?.text
        ? sent
        : undefined;
    };
    const receive = (report: PreviewReport) => {
      if (!live) return;
      if ((report.type === "contentReady" || report.type === "settled") && report.revision !== surface.sent?.revision)
        return;
      switch (report.type) {
        case "ready":
          clearTimeout(startup);
          discardSnapshot();
          placed = false;
          placementPending = false;
          snapshotAttempted = false;
          surface.presented = false;
          surface.sent = undefined;
          surface.waiting = false;
          surface.fences = [];
          previousBox = "";
          previousHighlight = "null";
          surface.previousPosition = "";
          if (surface.latest) surface.latest = { text: surface.latest.text, changes: null };
          theme();
          follow();
          break;
        case "contentReady":
          surface.presented = true;
          schedulePlace();
          break;
        case "snapshot":
          completeSnapshot(report.request, report.png);
          break;
        case "painted":
          finishPaint(report.request);
          break;
        case "modifierShortcut": {
          if (!visibleTab.current || !surface.presented || useContextKeys.getState().popupOpen) break;
          if (typeof report.binding !== "string") break;
          const action = forwardedModifierAction(report.binding);
          if (action) {
            void getCurrentWindow()
              .setFocus()
              .catch(() => {})
              .then(() => {
                if (live && visibleTab.current && !useContextKeys.getState().popupOpen)
                  void executeActionFrom("keyboard", action);
              });
          }
          break;
        }
        case "inlineMedia":
          if (!liveMode.current) (onInlineMedia ?? fail)();
          break;
        case "mdxMode":
          if (
            mdxTrusted &&
            visibleTab.current &&
            typeof report.live === "boolean" &&
            report.live !== liveMode.current
          ) {
            onMdxModeChange?.(report.live);
          }
          break;
        case "mdxRequest":
          if (mdxTrusted && Number.isSafeInteger(report.request)) {
            const kind = report.operation?.kind;
            if (!kind || (!liveMode.current && kind !== "media")) break;
            const needsVisible = kind === "workspaceLink" || kind === "openExternal";
            void answerIsolatedMdx(
              report.operation,
              filePath,
              () => surface.sent?.text.toString(),
              () => live && (kind === "media" || !!liveMode.current) && (!needsVisible || visibleTab.current),
              (reply) =>
                previewRequest(id, {
                  type: "update",
                  payload: JSON.stringify({
                    type: "mdxResult",
                    request: report.request,
                    reply,
                  } satisfies PreviewUpdate),
                }),
            ).catch(fail);
          }
          break;
        case "settled":
          surface.fences = report.fences;
          surface.waiting = false;
          surface.presented = true;
          schedulePlace();
          send();
          break;
        case "navigate": {
          const docsLink =
            mdx && report.docsHref
              ? { filePath, href: report.docsHref, roots: previewRoots(useProject.getState().project, filePath) }
              : undefined;
          void navigatePreviewLink(report.target, () => live && visibleTab.current, docsLink);
          break;
        }
        case "scroll":
          if (visibleTab.current && surface.presented) publishPreviewTop(path, report.top, report.anchor);
          break;
        case "shownLine":
          if (visibleTab.current) setShownLine(path, report.line);
          break;
        case "zoom":
          stepMarkdownPreviewFontZoom(path, element, report.delta);
          break;
        case "selection":
          if (currentDocument(report.revision) && typeof report.text === "string")
            publishPreviewSelection(path, report.text);
          break;
        case "sourceClick":
        case "sourceScroll": {
          const sent = currentDocument(report.revision);
          const { line } = report;
          if (!sent || !Number.isFinite(line) || line < 0 || line >= sent.text.lines) break;
          const slot = editorController().slotFor(tabId);
          const view = slot?.live ?? editorsFor(path).find((editor) => editor.tabId === tabId)?.view;
          if (!view || view.state.doc !== sent.text) break;
          if (report.type === "sourceScroll") {
            if (syncScroll.current) scrollMarkdownSource(view, line, report.atEnd === true);
          } else if (syncScroll.current && !report.reveal && slot) {
            editorController().recordClickedLine(slot, line);
          } else {
            recordPreviewLine(view, path, line, syncScroll.current, report.reveal ? "select.reveal" : "select.pointer");
          }
          break;
        }
        case "copy": {
          const { text, from, to, selection } = report;
          if (typeof text !== "string" || !visibleTab.current) break;
          const sent = currentDocument(report.revision);
          const source: CopySource | null =
            sent &&
            !mdx &&
            from !== undefined &&
            to !== undefined &&
            Number.isSafeInteger(from) &&
            Number.isSafeInteger(to) &&
            from > 0 &&
            from < to &&
            to <= sent.text.lines
              ? { kind: "file", path: filePath, from, to }
              : null;
          if (selection) noteCopySource(text, source, true);
          else
            void writeClipboardText(text)
              .then(() => noteCopySource(text, source))
              .catch(() => {});
          break;
        }
        case "runBlock": {
          const sent = surface.sent;
          const current = () =>
            placed &&
            !useContextKeys.getState().popupOpen &&
            currentDocument(report.revision) === sent &&
            markdownCommandsEnabled(useProject.getState());
          if (!sent || !current()) break;
          const { line, index, x, y } = report;
          if (
            !Number.isSafeInteger(line) ||
            line < 0 ||
            line >= sent.text.lines ||
            !Number.isSafeInteger(index) ||
            index < 0 ||
            !Number.isFinite(x) ||
            !Number.isFinite(y)
          )
            break;
          const text = sent.text.toString();
          const block = commandAt(mdx ? analyzeAndPreprocessMdx(text).markdownText : text, line, index);
          if (!block) break;
          const rect = element.getBoundingClientRect();
          void getCurrentWindow()
            .setFocus()
            .then(() => {
              if (current())
                void executeActionFrom("toolbar", "run.markdownBlock", {
                  ...block,
                  path: filePath,
                  x: rect.left + x,
                  y: rect.top + y,
                  confirm: true,
                });
            })
            .catch(() => {});
          break;
        }
        case "saveDiagram":
          void savePreviewDiagram(report.png);
          break;
        case "image": {
          const { project } = useProject.getState();
          const root = project?.root ?? dirname(filePath);
          const resolved =
            mdx && report.docsSrc?.trim().startsWith("/")
              ? resolveDocsRootAssetPath(filePath, report.docsSrc, previewRoots(project, filePath))
              : Promise.resolve(null);
          void resolved
            .then((path) => {
              if (path) return imageUrl(path);
              return isSameOrInside(report.path, root) ? imageUrl(report.path) : null;
            })
            .catch(() => null)
            .then((data) => {
              if (live) post({ type: "image", request: report.request, data });
            });
          break;
        }
      }
    };
    surface.receive = receive;
    updateVisibility.current = () => {
      if (visibleTab.current) {
        follow();
        schedulePlace();
      } else {
        place();
      }
    };
    const offText = useLiveMarkdown.subscribe(follow);
    const offTheme = subscribeTheme(theme);
    const offSettings = useProject.subscribe((next, previous) => {
      if (next.settings !== previous.settings || next.project?.trusted !== previous.project?.trusted) theme();
    });
    const offContext = useContextKeys.subscribe((next, previous) => {
      if (next.popupLayerOpen !== previous.popupLayerOpen) schedulePlace();
    });
    const offFind = registerKeyClaim((event, stroke) => {
      if (
        syncScroll.current ||
        liveMode.current ||
        !visibleTab.current ||
        !surface.presented ||
        useContextKeys.getState().popupOpen
      )
        return false;
      if (!isFindStroke(stroke)) return false;
      if (!(event.target instanceof Node) || !ownsPreviewPane(element, event.target)) return false;
      event.preventDefault();
      post({ type: "find" });
      void Window.getByLabel(`markdown-preview-${getCurrentWindow().label}-${id}`)
        .then((preview) => preview?.setFocus())
        .catch(() => {});
      return true;
    });
    const offFiles =
      mdxTrusted &&
      onIdeEvent("fsChanged", () => {
        invalidateMediaCache();
        if (liveMode.current) post({ type: "mdxRefresh" });
      });
    const offDocs =
      mdxTrusted &&
      onIdeEvent("docPatched", () => {
        if (liveMode.current) post({ type: "mdxRefresh" });
      });
    const resize = new ResizeObserver(schedulePlace);
    resize.observe(element);
    window.addEventListener("resize", schedulePlace);
    window.addEventListener("scroll", schedulePlace, true);
    void surface.opened.then(() => {
      if (!live) return;
      nativeReady = true;
      schedulePlace();
    }, fail);
    const startup = setTimeout(fail, 8000);
    if (surface.ready) {
      clearTimeout(startup);
      theme();
      follow();
      schedulePlace();
    }
    return () => {
      live = false;
      updateVisibility.current = null;
      offText();
      offTheme();
      offSettings();
      offContext();
      offFind();
      if (offFiles) offFiles();
      if (offDocs) offDocs();
      resize.disconnect();
      window.removeEventListener("resize", schedulePlace);
      window.removeEventListener("scroll", schedulePlace, true);
      setShownLine(path, null);
      publishPreviewSelection(path, "");
      clearTimeout(startup);
      clearTimeout(timer);
      discardSnapshot();
      cancelAnimationFrame(frame);
      clearTimeout(placeTimer);
      if (previousHighlight !== "null") post({ type: "dropHighlight", rect: null });
      releasePreview(previewKey, surface);
    };
  }, [started, tabId, path, filePath, mdx, mdxTrusted, onMdxModeChange, onInlineMedia, previewKey, onFailure]);
  return (
    <div
      ref={host}
      className={styles.previewPane}
      data-native-preview={shown && displayed === previewKey ? "" : undefined}
    >
      <img ref={snapshot} className={styles.previewSnapshot} alt="" aria-hidden="true" hidden />
      {shown && loading === previewKey && displayed !== previewKey && (
        <div className={styles.preview}>
          <Spinner label={tx("Loading")} />
        </div>
      )}
    </div>
  );
}
