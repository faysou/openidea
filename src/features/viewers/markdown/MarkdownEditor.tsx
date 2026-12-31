/**
 * Text editor wrapper of Markdown files: the editor, a live preview, or both,
 * switched from the tab strip or a floating toolbar. In the
 * split layout each pane follows the other's scroll position; Preview
 * only, it follows navigation in the hidden editor and reports the line on
 * screen (Structure's Autoscroll from Source).
 */
import {
  Suspense,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { Text } from "@codemirror/state";
import { editorController, useTabErrors, useTabs } from "@/editor/core/controller";
import { Direction, EditorView } from "@codemirror/view";
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { editorPrefs, useEditorPrefs } from "@/platform/editorSettings";
import { executeAction } from "@/platform/actions";
import {
  markdownCommandsEnabled,
  useMarkdownPreviewFontSize,
  useMarkdownPreviewLayout,
  useMarkdownSoftLineBreaks,
  useMdxExecutionPolicy,
} from "@/platform/languageSettings";
import { previewBlockCommands } from "@/platform/markdownCommands";
import { useProject } from "@/platform/project";
import { notifications, registerFontZoomSurface, usePaneShown } from "@/workbench/contributions";
import { useToolWindowLayout, viewModeOf } from "@/workbench/toolwindows/store";
import { editorsFor, setShownLine } from "@/editor/api";
import { POINTER_DRAG_SLOP } from "@/editor/core/cm/prefs";
import {
  Button,
  FloatingToolbar,
  Scrollbar,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  hideNativeScrollbar,
  lazyComponent,
  selectableText,
  useSelectionBoundary,
} from "@/ui";
import {
  FIND_CURRENT_HIGHLIGHT,
  FIND_HIGHLIGHT,
  SELECTION_MATCH_HIGHLIGHT,
  findPreviewMatches,
  invalidatePreviewIndex,
  openDetailsContaining,
  previewSelectionOf,
  revealPreviewRange,
  selectionMatchesInNode,
  usePreviewHighlights,
} from "./highlight";
import { followMarkdownSource } from "./splitScroll";
import {
  forwardDraftFocus,
  installMarkdownSourceScroll,
  recordPreviewLine,
  scrollMarkdownSource,
  publishPreviewSelection,
  publishPreviewTop,
  type LiveMarkdown,
  useLiveMarkdown,
} from "./live";
import { MarkdownFontZoomIndicator, useMarkdownFontZoomIndicator } from "./MarkdownFontZoomIndicator";
import { navigatePreviewLink } from "./previewLinks";
import { previewElementForLine, previewLineAtClick, pulsePreviewLine } from "./previewNavigation";
import { stabilizePreviewTarget } from "./previewReveal";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import { hasMermaid, MERMAID_SELECTOR, renderMermaidIn } from "./mermaid";
import { declaresMathMacros } from "@/editor/lsp/markdownMath";
import { renderMath } from "@/editor/lsp/renderMarkdownMath";
import type { renderMathSvg } from "./mathSvg";
import { renderParallelMath } from "./parallelMathSvg";
import { pinMarkdownMode, releaseMarkdownMode, useMarkdownMode } from "./modes";
import { MarkdownLayoutActions } from "./MarkdownLayoutActions";
import {
  ANCHOR_PREFIX,
  createMarkdownMarkupRenderer,
  markdownMarkupHtml,
  type MarkdownMarkup,
  headingLine,
  isRenderedFence,
  previewLineAtOffset,
  previewOffsetForLine,
  previewPositionAtOffset,
  remoteImageUrl,
  resolveLink,
  slugify,
} from "./render";
import { renderedCopySource } from "@/ui/selectableText";
import { applyImageZoomWidth, svgDataUrlSize } from "@/ui/svgSize";
import styles from "./Markdown.module.css";
import { writeClipboardText } from "@/platform/clipboard";
import { noteCopySource } from "@/platform/clipboardSource";
import { tx } from "@/platform/i18n";
import { isVirtualUri } from "@/platform/virtualDocs";
import { wheelZoomStep } from "@/platform/wheelZoom";
import { setContext } from "@/platform/context";
import { iconNode } from "@/ui/iconNode";
import { create } from "zustand";
import { isMdxPath } from "../fileKinds";
import { attachPanZoom } from "../panZoom";
import { createPreviewImageLoader, imageUrl, isPlaceholder, placeholderUrl, type ImageSize } from "../previewImages";
import { mediaBlobUrl, previewRoots, resolveDocsRootAssetPath } from "../previewMedia";
import { usePreviewSourcePath } from "../usePreviewSourcePath";
import { patchPreviewBlocks, hasPreviewBlocks, preparePreviewBlocks, needsPreviewPreparation } from "./previewBlocks";
import { reportPreviewCopy, trackMarkdownCopy } from "./markdownCopy";
import { fenceLanguage, fenceLocation } from "./previewCommands";
import { blocksOf } from "./previewGeometry";
import { startPreviewHighlight } from "./previewHighlight";
import { createPreviewCache } from "./previewCache";
import { ASYNC_PREVIEW_LENGTH, largePreview, previewMarkupWeight } from "./previewLayout";
import { createPreviewWorker } from "./previewWorker";
import { markTableMath, hasPreviewMathMarkup as hasMathMarkup } from "./tableMath";
import { syncBalancedTableColumns } from "./tableAutoBalance";
import { syncTableColumnWidths, useTableColumnResize } from "./tableColumnWidths";
import { IsolatedMarkdownPreview } from "./IsolatedMarkdownPreview";
import { reportPreview, requestPreviewImage, supportsIsolatedMarkdownPreview } from "./isolatedPreview";
import { analyzeAndPreprocessMdx } from "./mdxStatic";
import { isolatedMdx } from "./isolatedMdx";
import { PreviewFind } from "./PreviewFind";
import { previewFontZoomStep } from "./previewFontActions";

const LazyMdxLivePreview = lazyComponent(() => import("./MdxLivePreview").then((m) => m.MdxLivePreview));
const LazyMarkdownRichEditor = lazyComponent(() =>
  import("./richEditor/MarkdownRichEditor").then((m) => m.MarkdownRichEditor),
);

type MdxTabChoice = "run" | "safe";

export const useMdxTabExecution = create<{ byTab: Record<string, MdxTabChoice> }>(() => ({
  byTab: {},
}));

export function setMdxTabExecution(tabId: string, choice: MdxTabChoice): void {
  useMdxTabExecution.setState((s) => ({ byTab: { ...s.byTab, [tabId]: choice } }));
}

/** Wrapper that gives each preview image its own ⌘/Ctrl+wheel pan/zoom, like a Mermaid diagram. */
const IMAGE_ZOOM = "image-zoom";

function attachImagePanZoom(img: HTMLImageElement): void {
  if (img.closest(`.${IMAGE_ZOOM}`)) return;
  const box = document.createElement("span");
  box.className = IMAGE_ZOOM;
  img.replaceWith(box);
  box.append(img);
  attachPanZoom(box);
}

/** Puts a placeholder of the same size in place of a local image's data. */
function releaseImageData(img: HTMLImageElement): void {
  const src = img.getAttribute("src");
  if (!src?.startsWith("data:") || src === img.dataset.src || isPlaceholder(src)) return;
  const [w, h] =
    img.naturalWidth > 0 && img.naturalHeight > 0
      ? [img.naturalWidth, img.naturalHeight]
      : (img.style.aspectRatio.match(/[\d.]+/g) ?? []).map(Number);
  if (w && h) img.src = placeholderUrl({ w, h });
  else img.removeAttribute("src");
}

const SPLIT_STORAGE_KEY = "openidea.markdown.split";
const DEFAULT_SPLIT_LAYOUT = { editor: 50, preview: 50 };

function sideDockChanged(next: ReturnType<typeof useToolWindowLayout.getState>, prev: typeof next) {
  const docked = (state: typeof next, side: "left" | "right") =>
    [state.visible[side], state.visible[`${side}-split`]].some(
      (id) => id && viewModeOf(id, state.viewModes) !== "undock",
    );
  return (["left", "right"] as const).some((side) => docked(next, side) !== docked(prev, side));
}

export function MarkdownEditor({
  path,
  tabId,
  children,
  actionsInTabs = false,
  draftView,
}: {
  path: string;
  tabId: string;
  children: ReactNode;
  actionsInTabs?: boolean;
  draftView?: EditorView;
}) {
  const isMdx = !draftView && isMdxPath(path);
  const mode = useMarkdownMode(tabId, path);
  const tabError = useTabErrors((s) => s[tabId]);
  const shown = usePaneShown();
  const [inline, setInline] = useState(false);
  const separate = !draftView && !inline && actionsInTabs && supportsIsolatedMarkdownPreview() && !isVirtualUri(path);
  const fallback = useMemo(() => () => setInline(true), []);
  const stacked = useMarkdownPreviewLayout() === "stacked";
  const sourcePath = usePreviewSourcePath(path, tabId, !draftView && shown && mode !== "editor");
  const filePath = draftView ? "" : path;
  useEffect(() => pinMarkdownMode(tabId, path), [tabId, path]);
  useEffect(() => () => releaseMarkdownMode(tabId), [tabId]);
  const ref = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);

  const active = useTabs((s) => s.panes[s.activePane]?.active === tabId);
  const previewOnly = mode === "preview" && !tabError;

  useLayoutEffect(() => {
    if (!draftView || !shown || !active) return;
    setContext("markdownDraftTab", tabId);
    return () => setContext("markdownDraftTab", null);
  }, [draftView, shown, active, tabId]);

  useEffect(() => {
    if (draftView && shown && (mode === "editor" || mode === "split"))
      return forwardDraftFocus(draftView.dom, () => draftView.focus());
  }, [draftView, shown, mode]);

  useLayoutEffect(() => {
    if (!shown || !active || !previewOnly) return;
    setContext("markdownPreviewOnly", true);
    return () => setContext("markdownPreviewOnly", false);
  }, [shown, active, previewOnly]);

  useEffect(() => {
    if (mode === "split" && editorRef.current) return installMarkdownSourceScroll(editorRef.current);
  }, [mode]);

  useEffect(() => {
    const el = editorRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const viewOf = () =>
      draftView ?? editorsFor(sourcePath).find((ed) => ed.tabId === tabId || el.contains(ed.view.dom))?.view;
    let width = el.clientWidth;
    let anchor: ReturnType<typeof sourceResizeAnchor>;
    let pending = false;
    const unsubscribe = useToolWindowLayout.subscribe((next, prev) => {
      if (!sideDockChanged(next, prev)) return;
      const view = viewOf();
      if (!width || !view?.lineWrapping || !view.inView) return;
      if (anchor?.view !== view || anchor.doc !== view.state.doc || anchor.top !== view.scrollDOM.scrollTop) {
        anchor = sourceResizeAnchor(view);
      }
      pending = true;
    });
    const ro = new ResizeObserver(() => {
      const next = el.clientWidth;
      if (next === width) return;
      width = next;
      const restore = pending ? anchor : undefined;
      pending = false;
      anchor = undefined;
      if (next <= 0) return;
      const view = viewOf();
      if (!view) return;
      if (restore?.view === view && restore.doc === view.state.doc) {
        const topMargin = Math.max(
          0,
          ...view.state.facet(EditorView.scrollMargins).map((margin) => margin(view)?.top ?? 0),
        );
        view.dispatch({
          effects: EditorView.scrollIntoView(restore.pos, { y: "start", yMargin: restore.inset - topMargin }),
        });
        // Read the position after CodeMirror has applied the anchor in this resize frame.
        view.lineBlockAtHeight(0);
        anchor = { ...restore, top: view.scrollDOM.scrollTop };
      } else {
        view.requestMeasure();
      }
    });
    ro.observe(el);
    return () => {
      unsubscribe();
      ro.disconnect();
    };
  }, [sourcePath, tabId, draftView]);

  const splitBounds = mode === "split" ? { minSize: "10%", maxSize: "90%" } : {};
  const splitKey = draftView ? "openidea.markdown.draftSplit" : SPLIT_STORAGE_KEY;
  const storageKey = stacked ? `${splitKey}.stacked` : splitKey;
  if (tabError) {
    return (
      <div ref={ref} className={styles.split}>
        <div ref={editorRef} className={styles.editor}>
          {children}
        </div>
      </div>
    );
  }
  return (
    <div ref={ref} className={clsx(styles.split, styles[`mode-${mode}`])}>
      <SplitGroup
        orientation={stacked ? "vertical" : "horizontal"}
        className={styles.group}
        storageKey={mode === "split" ? storageKey : undefined}
        defaultLayout={mode === "split" ? DEFAULT_SPLIT_LAYOUT : undefined}
      >
        {/* Hidden but mounted in Preview only and Live Preview (its DocModel backs saves, dirty state,
            and external sync). Disabled, it leaves the group a single resizable panel. */}
        <SplitPanel
          id="editor"
          style={{ overflow: "hidden" }}
          disabled={mode === "preview" || mode === "live"}
          {...splitBounds}
        >
          <div ref={editorRef} className={styles.editor}>
            {children}
          </div>
        </SplitPanel>
        {mode === "split" && <SplitHandle aria-label={tx("Resize Markdown preview")} />}
        {mode !== "editor" && (
          <SplitPanel id="preview" style={{ overflow: "hidden" }} {...splitBounds}>
            <Suspense
              fallback={
                <div className={styles.preview}>
                  <Spinner label={tx("Loading")} />
                </div>
              }
            >
              {mode === "live" && !isMdx ? (
                <LazyMarkdownRichEditor path={sourcePath} filePath={filePath} tabId={tabId} draftView={draftView} />
              ) : isMdx ? (
                <MdxPreviewPane
                  path={sourcePath}
                  filePath={path}
                  tabId={tabId}
                  sync={mode === "split"}
                  separate={separate}
                  onFailure={fallback}
                />
              ) : separate ? (
                <IsolatedMarkdownPreview
                  tabId={tabId}
                  path={sourcePath}
                  filePath={path}
                  sync={mode === "split"}
                  shown={shown}
                  onFailure={fallback}
                />
              ) : (
                <MarkdownPreview
                  path={sourcePath}
                  filePath={filePath}
                  tabId={tabId}
                  sync={mode === "split"}
                  draftView={draftView}
                />
              )}
            </Suspense>
          </SplitPanel>
        )}
      </SplitGroup>
      {!actionsInTabs && (
        <FloatingToolbar targetRef={ref}>
          <MarkdownLayoutActions path={path} tabId={tabId} />
        </FloatingToolbar>
      )}
    </div>
  );
}

function sourceResizeAnchor(view: EditorView) {
  const scroller = view.scrollDOM;
  const top = scroller.scrollTop;
  if (top <= 0 || scroller.scrollHeight - scroller.clientHeight - top <= 1) return;
  const viewport = scroller.getBoundingClientRect();
  const content = view.contentDOM.getBoundingClientRect();
  const pos = view.posAtCoords({
    x: view.textDirection === Direction.LTR ? content.left + 1 : content.right - 1,
    y: viewport.top + 2,
  });
  const coords = pos !== null ? view.coordsAtPos(pos) : null;
  if (pos !== null && coords) return { view, doc: view.state.doc, pos, inset: coords.top - viewport.top, top };
}

let svgRenderer: Promise<typeof renderMathSvg | null> | undefined;

function loadSvgRenderer() {
  return (svgRenderer ??= import("./mathSvg").then(
    (module) => module.renderMathSvg,
    () => null,
  ));
}

// At most 12 MiB of serialized markup across both soft-break modes.
const previewMarkupCache = {
  standard: createPreviewCache<Text, MarkdownMarkup>(6 * 1024 * 1024, 8),
  break: createPreviewCache<Text, MarkdownMarkup>(6 * 1024 * 1024, 8),
};
// Large DOM trees are rebuilt in tasks on reopen, rather than held by kept editors.
const parkedPreviews = createPreviewCache<
  EditorView,
  { source: Text; root: HTMLElement; markup: MarkdownMarkup; breaks: boolean }
>(20_000, 4);
const previewGraphics = new WeakMap<HTMLElement, Map<string, HTMLElement[]>>();
const highlightedCode = new WeakSet<HTMLElement>();
const EMPTY_PREVIEW_MARKUP: MarkdownMarkup = [];

function previewMarkup(
  source: Text,
  render: (text: string) => MarkdownMarkup,
  view: EditorView | null | undefined,
  breaks: boolean,
) {
  const parked = view && parkedPreviews.get(view);
  if (parked?.source === source && parked.breaks === breaks) return parked.markup;
  const cache = breaks ? previewMarkupCache.break : previewMarkupCache.standard;
  let markup = cache.get(source);
  if (markup === undefined && source.length <= ASYNC_PREVIEW_LENGTH) {
    markup = render(source.toString());
    cache.set(source, markup, previewMarkupWeight(markup));
  }
  return markup;
}

function reusePreviewGraphics(content: HTMLElement, previous: HTMLElement) {
  const inputs = [...content.querySelectorAll<HTMLElement>("[data-math], [data-mermaid]")];
  // A declaration can change the meaning of a later formula with identical source.
  const declaresMacros = inputs.some((el) => el.hasAttribute("data-math") && declaresMathMacros(el.textContent ?? ""));
  const available = new Map<string, HTMLElement[]>();
  const rendered = new Map<string, HTMLElement[]>();
  const retained = new Set<HTMLElement>();
  for (const [key, copies] of previewGraphics.get(previous) ?? []) {
    const kept = [];
    const detached = [];
    for (const copy of copies) {
      if (content.contains(copy)) {
        kept.push(copy);
        retained.add(copy);
      } else detached.push(copy);
    }
    if (kept.length) rendered.set(key, kept);
    if (detached.length) available.set(key, detached);
  }
  for (const input of inputs) {
    if (retained.has(input)) continue;
    if (input.hasAttribute("data-math") && (declaresMacros || input.childElementCount)) continue;
    const key = input.outerHTML;
    const found = available.get(key)?.pop();
    if (found) input.replaceWith(found);
    const copies = rendered.get(key);
    if (copies) copies.push(found ?? input);
    else rendered.set(key, [found ?? input]);
  }
  for (const copies of rendered.values()) copies.reverse();
  return rendered;
}

function attachCodeCopy(pre: HTMLElement, source: string, revision: { current: number | undefined }) {
  const parent = pre.parentElement;
  if (parent?.querySelector(`:scope > .${styles.codeCopy}`)) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = styles.codeCopy!;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const setCopied = (copied: boolean) => {
    const label = copied ? tx("Copied") + "!" : tx("Copy Code");
    button.title = label;
    button.setAttribute("aria-label", label);
    button.replaceChildren(iconNode(copied ? "check" : "copy", 14));
    button.toggleAttribute("data-copied", copied);
  };
  setCopied(false);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    // Drop the blank lines around the code, but keep the first line's indentation.
    const text = source.replace(/^\s*\n/, "").trimEnd();
    const range = pre.ownerDocument.createRange();
    range.selectNodeContents(pre);
    const copy = renderedCopySource(pre, range);
    const copied =
      revision.current !== undefined
        ? reportPreviewCopy(text, copy, revision.current, false)
        : writeClipboardText(text);
    void copied.then(
      () => {
        if (revision.current === undefined) noteCopySource(text, copy);
        clearTimeout(timer);
        setCopied(true);
        timer = setTimeout(() => setCopied(false), 1500);
      },
      (error: unknown) => {
        notifications().notify({
          level: "error",
          title: tx("Cannot access the clipboard"),
          body: error instanceof Error ? error.message : String(error),
        });
      },
    );
  });

  if (parent?.matches(MERMAID_SELECTOR)) {
    parent.append(button);
    return;
  }

  // A control inside <pre> interferes with WebKit's selection of the block
  const block = document.createElement("div");
  block.className = styles.codeBlock!;
  pre.replaceWith(block);
  block.append(pre, button);
}

/** Adds or removes the preview's ▶ button for one fence, next to Copy Code. */
function syncCodeRun(
  pre: HTMLElement,
  source: string,
  language: string | null,
  path: string,
  allowed: boolean,
  nativeRevision?: number,
) {
  const parent = pre.parentElement;
  if (!parent) return;
  parent.querySelector(`:scope > .${styles.codeRun}`)?.remove();
  const commands = allowed ? previewBlockCommands(language, source) : [];
  if (!commands.length) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = styles.codeRun!;
  const label = tx("Run in Terminal");
  button.title = label;
  button.setAttribute("aria-label", label);
  button.replaceChildren(iconNode("run", 14));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    // Below the button, so a menu also opens in place from the keyboard.
    const { left, bottom } = button.getBoundingClientRect();
    if (nativeRevision !== undefined) {
      const location = fenceLocation(pre);
      if (location)
        void reportPreview({ type: "runBlock", revision: nativeRevision, ...location, x: left, y: bottom }).catch(
          () => {},
        );
      return;
    }
    void executeAction("run.markdownBlock", { language, source, path, x: left, y: bottom });
  });
  parent.append(button);
}

function normalizeRootPath(p: string): string {
  const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return norm || "/";
}

function isPathInsideRoot(path: string, root: string): boolean {
  const normPath = normalizeRootPath(path);
  const normRoot = normalizeRootPath(root);
  if (normRoot === "/") return normPath.startsWith("/");
  return normPath === normRoot || normPath.startsWith(`${normRoot}/`);
}

function owningProjectRoot(project: ProjectInfo | null, path: string): string | null {
  if (!project || isVirtualUri(path)) return null;
  if (project.workspace) {
    const member = project.workspace.projects
      .filter((r) => isPathInsideRoot(path, r))
      .sort((a, b) => b.length - a.length)[0];
    if (member) return member;
  }
  return isPathInsideRoot(path, project.root) ? project.root : null;
}

function MdxPreviewPane({
  path,
  filePath,
  tabId,
  sync,
  separate,
  onFailure,
}: {
  path: string;
  tabId: string;
  sync: boolean;
  filePath: string;
  separate: boolean;
  onFailure: () => void;
}) {
  const shown = usePaneShown();
  const rawText = useLiveMarkdown((s) => s[path]?.text) ?? Text.empty;
  const fontZoom = useLiveMarkdown((s) => s[path]?.fontZoom ?? 0);
  const fontSize = useMarkdownPreviewFontSize();
  const policy = useMdxExecutionPolicy();
  const project = useProject((s) => s.project);
  const tabChoice = useMdxTabExecution((s) => s.byTab[tabId]);
  const changeMdxMode = useMemo(() => (live: boolean) => setMdxTabExecution(tabId, live ? "run" : "safe"), [tabId]);
  const [inlineMedia, setInlineMedia] = useState(false);
  const showInlineMedia = useMemo(() => () => setInlineMedia(true), []);

  const rawString = useMemo(() => rawText.toString(), [rawText]);
  const analysis = useMemo(() => analyzeAndPreprocessMdx(rawString), [rawString]);
  const staticText = useMemo(() => Text.of(analysis.markdownText.split("\n")), [analysis.markdownText]);

  const virtualDoc = isVirtualUri(filePath);
  const ownerRoot = useMemo(() => owningProjectRoot(project, filePath), [filePath, project]);
  const needsOwnerTrustCheck =
    project?.trusted === true && ownerRoot !== null && (Boolean(project.workspace) || ownerRoot !== project.root);
  const [ownerTrust, setOwnerTrust] = useState<{ root: string; trusted: boolean | null } | null>(null);
  const trustCheckRef = useRef<{ seq: number; ownerRoot: string | null; mounted: boolean }>({
    seq: 0,
    ownerRoot: null,
    mounted: true,
  });

  useEffect(() => {
    const tracker = trustCheckRef.current;
    tracker.mounted = true;
    return () => {
      tracker.mounted = false;
      tracker.seq++;
    };
  }, []);

  const fetchOwnerTrust = useMemo(
    () => (targetRoot: string) => {
      const tracker = trustCheckRef.current;
      const mySeq = ++tracker.seq;
      void call(commands.projectTrustStatus(targetRoot)).then(
        (status) => {
          if (tracker.mounted && mySeq === tracker.seq && tracker.ownerRoot === targetRoot) {
            setOwnerTrust({ root: targetRoot, trusted: status.trusted });
          }
        },
        () => {
          if (tracker.mounted && mySeq === tracker.seq && tracker.ownerRoot === targetRoot) {
            setOwnerTrust({ root: targetRoot, trusted: false });
          }
        },
      );
    },
    [],
  );

  useEffect(() => {
    const tracker = trustCheckRef.current;
    tracker.ownerRoot = ownerRoot;
    if (!needsOwnerTrustCheck || !ownerRoot) return;
    fetchOwnerTrust(ownerRoot);
    const off = onIdeEvent("projectTrustChanged", () => {
      setOwnerTrust({ root: ownerRoot, trusted: null });
      fetchOwnerTrust(ownerRoot);
    });
    return () => {
      tracker.seq++;
      off();
    };
  }, [needsOwnerTrustCheck, ownerRoot, fetchOwnerTrust]);

  const resolvedOwnerTrust = ownerTrust && ownerTrust.root === ownerRoot ? ownerTrust.trusted : null;
  const ownerTrustChecking = needsOwnerTrustCheck && resolvedOwnerTrust === null;
  // Require a current, affirmative trust result for the file's owning project on BOTH auto and manual Run JSX.
  const ownerTrusted =
    project?.trusted === true && ownerRoot !== null && (needsOwnerTrustCheck ? resolvedOwnerTrust === true : true);
  const restricted = !ownerTrusted && !ownerTrustChecking;
  const canTrustProject = project !== null && (project.trusted === false || ownerRoot !== null);
  const liveActive =
    !virtualDoc &&
    ownerTrusted &&
    policy !== "off" &&
    (tabChoice === "run" || (tabChoice === undefined && policy === "trusted" && analysis.hasExecutableCode));
  const mdxTrusted = ownerTrusted && policy !== "off";
  const nativePreview = separate && (mdxTrusted || !inlineMedia);

  if (liveActive && !separate) {
    return (
      <LazyMdxLivePreview
        key={filePath}
        path={filePath}
        text={rawString}
        fontSize={Math.max(4, fontSize + fontZoom)}
        onExitLive={() => changeMdxMode(false)}
      />
    );
  }

  const trustOwner = () => {
    if (project?.trusted !== false && ownerRoot && ownerRoot !== project?.root) {
      const tracker = trustCheckRef.current;
      const mySeq = ++tracker.seq;
      setOwnerTrust({ root: ownerRoot, trusted: null });
      void call(commands.projectTrustSet(ownerRoot, true, false)).then(
        () => {
          if (tracker.mounted && mySeq === tracker.seq && tracker.ownerRoot === ownerRoot) {
            fetchOwnerTrust(ownerRoot);
          }
        },
        () => {
          if (tracker.mounted && mySeq === tracker.seq && tracker.ownerRoot === ownerRoot) {
            setOwnerTrust({ root: ownerRoot, trusted: false });
          }
        },
      );
      return;
    }
    void executeAction("project.trust");
  };

  const showBanner =
    !virtualDoc && policy !== "off" && (ownerTrusted || analysis.hasExecutableCode) && !(nativePreview && ownerTrusted);

  return (
    <div className={styles.mdxPreviewStack}>
      {showBanner && (
        <div className={styles.mdxBanner} role="status">
          <span className={styles.mdxBannerText}>
            {restricted ? (
              <T>Restricted Mode: trust the project to run JSX components in MDX preview.</T>
            ) : analysis.hasExecutableCode ? (
              <T>This MDX file contains JSX components or imports.</T>
            ) : (
              <T>Safe Mode</T>
            )}
          </span>
          <div className={styles.mdxBannerActions}>
            {restricted ? (
              canTrustProject ? (
                <Button size="small" onClick={trustOwner}>
                  <T>Trust Project</T>
                </Button>
              ) : null
            ) : ownerTrusted && !liveActive ? (
              <Button
                variant={analysis.hasExecutableCode ? "primary" : "secondary"}
                size="small"
                onClick={() => changeMdxMode(true)}
              >
                <T>Run JSX</T>
              </Button>
            ) : null}
          </div>
        </div>
      )}
      {!nativePreview && (
        <MarkdownPreview path={path} filePath={filePath} tabId={tabId} sync={sync} overrideSource={staticText} />
      )}
      {nativePreview && (
        <IsolatedMarkdownPreview
          path={path}
          filePath={filePath}
          tabId={tabId}
          sync={sync && !liveActive}
          shown={shown}
          mdx
          mdxTrusted={mdxTrusted}
          liveMdx={liveActive}
          onMdxModeChange={changeMdxMode}
          onInlineMedia={showInlineMedia}
          onFailure={onFailure}
        />
      )}
    </div>
  );
}

/** The source editor behind the preview in tab `tabId`. */
function sourceViewOf(path: string, tabId: string, draftView: EditorView | undefined): EditorView | null {
  return (
    draftView ??
    editorController().slotFor(tabId)?.live ??
    editorsFor(path).find((ed) => ed.tabId === tabId)?.view ??
    editorsFor(path)[0]?.view ??
    null
  );
}

export function MarkdownPreview({
  path,
  filePath = path,
  tabId,
  sync,
  overrideSource,
  draftView,
  mdx = isMdxPath(filePath),
  nativeMdxMedia = false,
  nativeRevision,
  nativeRunCommands,
  findRequest,
  onContentReady,
  onSettled,
  awaitingPresentation,
}: {
  path: string;
  filePath?: string;
  tabId: string;
  sync: boolean;
  overrideSource?: Text;
  draftView?: EditorView;
  mdx?: boolean;
  nativeMdxMedia?: boolean;
  nativeRevision?: number;
  nativeRunCommands?: boolean;
  findRequest?: number;
  onContentReady?: (text: Text) => void;
  onSettled?: (text: Text, preview: HTMLElement) => void;
  awaitingPresentation?: boolean;
}) {
  const shown = usePaneShown();
  const setPreviewHighlight = usePreviewHighlights();
  const project = useProject((s) => s.project);
  const localRunCommands = useProject(markdownCommandsEnabled);
  const runCommands = nativeRunCommands ?? localRunCommands;
  const allowedRoots = useMemo(() => previewRoots(project, path), [path, project]);
  const liveText = useLiveMarkdown((s) => s[path]?.text);
  const edit = useLiveMarkdown((s) => s[path]?.edit ?? null);
  const text = overrideSource ?? liveText;
  const fontZoom = useLiveMarkdown((s) => s[path]?.fontZoom ?? 0);
  const fontSize = useMarkdownPreviewFontSize();
  const zoomScale = Number((Math.max(4, fontSize + fontZoom) / fontSize).toFixed(4));
  const follower = useRef<ReturnType<typeof followMarkdownSource> | null>(null);
  const caretLine = useLiveMarkdown((s) => s[path]?.caretLine ?? 0);
  const caretSeq = useLiveMarkdown((s) => s[path]?.caretSeq ?? 0);
  const navSeq = useLiveMarkdown((s) => s[path]?.navSeq ?? 0);
  const find = useLiveMarkdown((s) => (sync ? (s[path]?.find ?? null) : null));
  const editorSelection = useLiveMarkdown((s) => s[path]?.editorSelection ?? "");
  const highlightSelection = useEditorPrefs().codeEditing.highlightSelection;
  const breaks = useMarkdownSoftLineBreaks() === "break";
  const previewPaneRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const { stepZoom, indicator: zoomIndicator } = useMarkdownFontZoomIndicator(path, ref, fontSize, fontZoom, () =>
    ref.current?.focus(),
  );
  const imageLoader = useRef<ReturnType<typeof createPreviewImageLoader> | null>(null);
  const approvedRemoteImagesRef = useRef(new Set<string>());
  useEffect(() => {
    approvedRemoteImagesRef.current.clear();
  }, [path]);
  useSelectionBoundary(ref);
  const nextSource = text ?? Text.empty;
  useEffect(() => {
    const el = ref.current;
    if (el && draftView && shown && !sync) return forwardDraftFocus(el, () => el.focus());
  }, [draftView, shown, sync]);
  const render = useMemo(() => createMarkdownMarkupRenderer({ breaks }), [breaks]);
  const slot = editorController().slotFor(tabId);
  const [rendered, setRendered] = useState(() => {
    const markup = previewMarkup(nextSource, render, slot?.live, breaks);
    const parked = slot?.live && parkedPreviews.get(slot.live);
    const reusable = parked?.source === nextSource && parked.breaks === breaks && parked.markup === markup;
    return {
      source: markup === undefined ? Text.empty : nextSource,
      breaks,
      markup: markup ?? EMPTY_PREVIEW_MARKUP,
      ready: markup !== undefined && (!largePreview(markup) || reusable),
    };
  });
  const [renderError, setRenderError] = useState(false);
  const [retryPreparation, setRetryPreparation] = useState(0);
  const prepared = useRef<{ markup: MarkdownMarkup; content: HTMLElement } | null>(null);
  const { source: renderedSource, breaks: renderedBreaks } = rendered;
  const markup = rendered.ready ? rendered.markup : EMPTY_PREVIEW_MARKUP;
  const revision = useRef(nativeRevision);
  useLayoutEffect(() => {
    revision.current = nativeRevision;
  }, [nativeRevision]);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || draftView || overrideSource) return;
    return trackMarkdownCopy(
      root,
      path,
      () => {
        const current = nativeRevision === undefined ? slot?.live?.state.doc : useLiveMarkdown.getState()[path]?.text;
        return rendered.ready && current === renderedSource ? renderedSource : undefined;
      },
      undefined,
      nativeRevision,
    );
  }, [path, renderedSource, rendered.ready, slot, draftView, overrideSource, nativeRevision]);
  const worker = useRef<ReturnType<typeof createPreviewWorker> | null>(null);
  useEffect(
    () => () => {
      worker.current?.dispose();
      worker.current = null;
      prepared.current = null;
    },
    [path, shown, breaks],
  );
  useEffect(() => {
    const modeChanged = renderedBreaks !== breaks;
    if (!shown || (!worker.current && rendered.ready && nextSource === renderedSource && !modeChanged)) return;
    setRenderError(false);
    if (!rendered.ready && !modeChanged && renderedSource === nextSource && largePreview(rendered.markup)) {
      // A markup-cache hit can outlive its DOM budget. Rebuild it in tasks too,
      // without parsing or sanitizing an already verified document a second time.
      const controller = new AbortController();
      void preparePreviewBlocks(rendered.markup, controller.signal).then(
        (content) => {
          if (controller.signal.aborted) return;
          prepared.current = { markup: rendered.markup, content };
          setRendered({ ...rendered, ready: true });
        },
        () => {
          if (!controller.signal.aborted) setRenderError(true);
        },
      );
      return () => controller.abort();
    }
    const parser = (worker.current ??= createPreviewWorker(
      render,
      (preview) => {
        (breaks ? previewMarkupCache.break : previewMarkupCache.standard).set(
          preview.source,
          preview.markup,
          previewMarkupWeight(preview.markup),
        );
        setRenderError(false);
        setRendered({ ...preview, breaks, ready: true });
      },
      rendered.ready ? rendered : null,
      breaks,
      {
        onError: () => setRenderError(true),
        renderBlocks: async (blocks, signal) => {
          const markup = await render.renderAsync(blocks, signal);
          // Keep the previous complete preview while a cold open or bulk update
          // constructs the next document in tasks. Small edits keep DOM identity.
          if (largePreview(markup) && needsPreviewPreparation(ref.current?.firstElementChild, markup)) {
            const content = await preparePreviewBlocks(markup, signal);
            signal.throwIfAborted();
            prepared.current = { markup, content };
          }
          return markup;
        },
      },
    ));
    parser.queue(
      nextSource,
      !modeChanged && edit?.after === nextSource ? edit : null,
      (source, block) => sync && sourceEditingBlock(slot?.live, source, block.line, block.endLine),
      modeChanged,
    );
  }, [nextSource, edit, rendered, renderedSource, renderedBreaks, render, breaks, shown, slot, sync, retryPreparation]);

  const sourceOffsets = useMemo(() => {
    if (!sync) return undefined;
    const offsets = [0];
    for (let n = 2; n <= renderedSource.lines; n++) offsets.push(renderedSource.line(n).from);
    offsets.push(renderedSource.length);
    return offsets;
  }, [renderedSource, sync]);
  const hasMath =
    typeof markup === "string" ? hasMathMarkup(markup) : markup.some((block) => hasMathMarkup(block.html));
  const renderSvg = hasMath ? use(loadSvgRenderer()) : null;
  const shortcutFocus = useRef(false);
  const setShortcutFocus = useCallback((focused: boolean) => {
    if (shortcutFocus.current === focused) return;
    shortcutFocus.current = focused;
    setContext("markdownPreviewShortcutFocus", focused);
  }, []);
  useLayoutEffect(() => () => setShortcutFocus(false), [shown, setShortcutFocus]);
  const linkRequest = useRef(0);
  /** Where the pointer went down, the selection before the browser started a new one, and whether it dragged since. */
  const pointerDown = useRef<{ x: number; y: number; selection: SelectionEnds | null; dragged: boolean } | null>(null);
  const mathFlight = useRef<ReturnType<typeof renderParallelMath>>(undefined);
  const blocks = useRef<ReturnType<typeof blocksOf>>([]);
  const theme = useSyncExternalStore(subscribeTheme, themeKey, () => "");
  const diagrams = useRef<Node[]>([]);
  const [graphicsDrawn, setGraphicsDrawn] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const seenCaret = useRef(caretSeq);
  const seenNav = useRef(navSeq);
  const cancelPulse = useRef<(() => void) | null>(null);
  const cancelReveal = useRef<(() => void) | null>(null);
  const seenFindMatch = useRef<number | null>(find?.currentMatchIndex ?? null);
  /** scrollTop set by navigation, whose scroll event isn't the user's. */
  const scrolledTo = useRef<number | null>(null);
  /** The offset a mount restore clamped short of (content not drawn yet), retried on the next settle. */
  const restoreRetry = useRef<number | null>(null);
  const restoreAnchor = useRef<LiveMarkdown["previewAnchor"]>(undefined);
  const restoreAtTop = useRef(false);
  const scrollFrame = useRef(0);
  /** `<details>` the reader opened or closed, by position: each edit re-renders them as written. */
  const toggled = useRef(new Map<number, boolean>());

  useLayoutEffect(() => {
    toggled.current.clear();
  }, [path]);
  useLayoutEffect(
    () => () => {
      linkRequest.current++;
      cancelReveal.current?.();
      cancelReveal.current = null;
    },
    [path, shown],
  );
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const view = slot?.live;
    const parked = view && parkedPreviews.get(view);
    if (view) parkedPreviews.delete(view);
    const cached = parked?.markup === markup && parked.breaks === renderedBreaks ? parked.root : null;
    if (cached !== root) {
      if (cached) {
        root.replaceChildren(...cached.children);
        const graphics = previewGraphics.get(cached);
        if (graphics) previewGraphics.set(root, graphics);
      } else {
        const previous = parked?.root ?? root;
        const previousContent = previous.firstElementChild;
        const patch =
          typeof markup !== "string" &&
          !markup.some((block) => hasMathMarkup(block.html) && declaresMathMacros(block.html));
        const ready = prepared.current?.markup === markup ? prepared.current.content : null;
        const content =
          ready ??
          (patch && previousContent instanceof HTMLElement && hasPreviewBlocks(previousContent)
            ? previousContent
            : newPreviewContent(patch ? "" : markdownMarkupHtml(markup)));
        prepared.current = null;
        if (patch && !ready) patchPreviewBlocks(content, markup);
        if (hasMath && content.querySelector("table")) markTableMath(content);
        previewGraphics.set(root, reusePreviewGraphics(content, previous));
        // Wrap fences before publishing a new tree. Adding each copy button
        // to the live preview makes WebKit invalidate styles across the document.
        content.querySelectorAll<HTMLElement>("pre > code").forEach((code) => {
          const pre = code.parentElement!;
          if (!isRenderedFence(pre)) return;
          const source = (code.textContent ?? "").replace(/\n+$/, "");
          attachCodeCopy(pre, source, revision);
          syncCodeRun(pre, source, fenceLanguage(code), path, runCommands, nativeRevision);
        });
        if (content.parentElement !== root) root.replaceChildren(content);
      }
    }
    const content = root.firstElementChild;
    if (hasMath && content instanceof HTMLElement) {
      const renderRemaining = () => {
        renderSvg?.(content);
        renderMath(content);
      };
      if (renderSvg) {
        const line = useLiveMarkdown.getState()[path]?.topLine ?? 0;
        const math = renderParallelMath(content, root, line, () => {
          renderRemaining();
          setGraphicsDrawn((n) => n + 1);
        });
        mathFlight.current = math;
        if (math && onContentReady) {
          content.setAttribute("data-equations-pending", "");
          void math.done.then(() => {
            if (mathFlight.current === math) content.removeAttribute("data-equations-pending");
          });
        }
      }
      if (!mathFlight.current) renderRemaining();
    }
    root.querySelectorAll("details").forEach((d, i) => {
      const open = toggled.current.get(i);
      if (open !== undefined) d.open = open;
    });
    syncTableColumnWidths(root, filePath);
    syncBalancedTableColumns(root);
    blocks.current = blocksOf(root, renderedSource);
    invalidatePreviewIndex(root);
    return () => {
      mathFlight.current?.stop();
      mathFlight.current = undefined;
      content?.removeAttribute("data-equations-pending");
      if (view && rendered.ready && !largePreview(markup)) {
        parkedPreviews.set(
          view,
          { source: renderedSource, markup, root, breaks: renderedBreaks },
          root.querySelectorAll("*").length,
        );
      }
    };
  }, [
    markup,
    renderedSource,
    renderedBreaks,
    rendered.ready,
    slot,
    renderSvg,
    hasMath,
    onContentReady,
    path,
    filePath,
    runCommands,
    nativeRevision,
  ]);

  const { handleRef: tableColHandleRef, handleProps: tableColHandleProps } = useTableColumnResize(
    previewPaneRef,
    ref,
    filePath,
    markup,
  );

  useLayoutEffect(() => {
    const root = ref.current;
    if (root) syncBalancedTableColumns(root);
  }, [fontSize, fontZoom]);

  const editingMarkdown = edit !== null;
  // Reuse cached diagrams before paint and keep their SVGs visible during source edits
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !shown) return;
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const cancelSettling = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
    const settle = () => {
      if (!onSettled || !rendered.ready) return;
      cancelSettling();
      const ready = () => {
        cancelSettling();
        const anchor = restoreAnchor.current;
        if (!sync && restoreAtTop.current && !awaitingPresentation) {
          root.scrollTop = 0;
          scrolledTo.current = 0;
          restoreAtTop.current = false;
        }
        if (!sync && anchor && !awaitingPresentation) {
          const offset = () => previewOffsetForLine(blocks.current, anchor.line, root.scrollHeight) + anchor.offset;
          root.scrollTop = offset();
          scrolledTo.current = root.scrollTop;
          restoreAnchor.current = undefined;
          const target = previewElementForLine(root, anchor.line);
          if (target) cancelReveal.current = stabilizePreviewTarget(root, target, undefined, offset);
          publishPreviewTop(path, root.scrollTop, anchor);
          void reportPreview({ type: "scroll", top: root.scrollTop, anchor }).catch(() => {});
        }
        onSettled(renderedSource, root);
      };
      const afterMath = () => {
        if (!live) return;
        // The native presentation callback handles the first paint of a hidden WebView.
        if (awaitingPresentation || document.visibilityState === "hidden") {
          queueMicrotask(() => {
            if (live) ready();
          });
          return;
        }
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(ready);
        });
        timer = setTimeout(ready, 1000);
      };
      if (mathFlight.current) void mathFlight.current.done.then(afterMath);
      else afterMath();
    };
    if (!hasMermaid(root)) {
      settle();
      return () => {
        live = false;
        cancelSettling();
      };
    }
    const editor = slot?.live;
    let waiting = false;
    let pass: ReturnType<typeof renderMermaidIn> | undefined;
    const shouldDefer = (hasPrevious: boolean) => {
      if (!hasPrevious || !editor || !editingMarkdown || !sync) {
        return false;
      }
      return (
        nextSource !== renderedSource ||
        (!overrideSource && editor.state.doc !== renderedSource) ||
        editor.contentDOM.ownerDocument.activeElement === editor.contentDOM
      );
    };
    const draw = () => {
      pass?.cancel();
      waiting = false;
      const next = renderMermaidIn(root, diagrams.current, (hasPrevious) => {
        if (!shouldDefer(hasPrevious)) return false;
        waiting = true;
        return true;
      });
      pass = next;
      if (next.async) {
        void next.done.then(
          () => {
            if (!live || pass !== next) return;
            setGraphicsDrawn((n) => n + 1);
            settle();
          },
          () => {
            if (live && pass === next) settle();
          },
        );
      } else {
        settle();
      }
    };
    const resume = () => {
      if (!live) return;
      worker.current?.flush();
      if (waiting && !shouldDefer(true)) draw();
    };
    const afterBlur = () => queueMicrotask(resume);
    const off = useLiveMarkdown.subscribe((next, previous) => {
      if (next[path]?.caretSeq !== previous[path]?.caretSeq) queueMicrotask(resume);
    });
    editor?.dom.addEventListener("focusout", afterBlur);
    draw();
    return () => {
      live = false;
      pass?.cancel();
      cancelSettling();
      off();
      editor?.dom.removeEventListener("focusout", afterBlur);
    };
  }, [
    editingMarkdown,
    markup,
    nextSource,
    onSettled,
    awaitingPresentation,
    overrideSource,
    path,
    rendered.ready,
    renderedSource,
    shown,
    slot,
    sync,
    theme,
  ]);

  // Images and code highlighting after each render.
  useEffect(() => {
    const root = ref.current;
    if (!root || !shown) return;
    let live = true;
    const boxOf = (img: HTMLImageElement) => img.closest<HTMLElement>(`.${IMAGE_ZOOM}`) ?? img;
    /** Sizes an image from its own dimensions. Returns whether that changed its layout. */
    const size = (img: HTMLImageElement, intrinsic: ImageSize) => {
      const box = boxOf(img);
      const layout = () => `${box.style.getPropertyValue("--image-width")} ${img.style.aspectRatio}`;
      const before = layout();
      applyImageZoomWidth(img, intrinsic, box);
      // Holds the height while the data is not there; the image's own ratio wins once it is.
      img.style.aspectRatio = `auto ${intrinsic.w} / ${intrinsic.h}`;
      return layout() !== before;
    };
    const resetImageSize = (img: HTMLImageElement) => {
      const box = boxOf(img);
      delete img.dataset.naturalWidth;
      delete box.dataset.naturalWidth;
      box.style.removeProperty("--image-width");
      img.style.removeProperty("aspect-ratio");
    };
    const bindImageUrl = (img: HTMLImageElement, url: string, asyncLoad: boolean) => {
      const shownUrl = img.getAttribute("src");
      const changed = shownUrl !== url;
      const reserved = isPlaceholder(shownUrl);
      if (changed && shownUrl !== null && !reserved) {
        resetImageSize(img);
        applyImageZoomWidth(img, null, boxOf(img));
      }
      const svgSize = svgDataUrlSize(url);
      if (svgSize && size(img, svgSize) && asyncLoad) {
        setGraphicsDrawn((n) => n + 1);
      }
      const sizeLoaded = () =>
        !svgSize &&
        img.naturalWidth > 0 &&
        img.naturalHeight > 0 &&
        size(img, { w: img.naturalWidth, h: img.naturalHeight });
      img.onload = () => {
        if (!live) return;
        if (sizeLoaded() || (asyncLoad && changed && !reserved)) setGraphicsDrawn((n) => n + 1);
      };
      if (changed) img.src = url;
      // Only trust synchronous naturalWidth when `src` did not change: right after assigning a new `src`,
      // browsers still report the previous image's `complete` / `naturalWidth` until the new decode finishes.
      if (!changed && img.complete && sizeLoaded() && asyncLoad) setGraphicsDrawn((n) => n + 1);
    };
    const images = createPreviewImageLoader(
      (img, url) => {
        img.classList.remove(styles.blocked!);
        bindImageUrl(img, url, true);
      },
      (img) => {
        resetImageSize(img);
        img.removeAttribute("src");
        img.classList.add(styles.blocked!);
        setGraphicsDrawn((n) => n + 1);
      },
      {
        root,
        reserve(sizes) {
          for (const [img, intrinsic] of sizes) {
            img.classList.remove(styles.blocked!);
            size(img, intrinsic);
            img.src = placeholderUrl(intrinsic);
          }
          setGraphicsDrawn((n) => n + 1);
        },
      },
    );
    imageLoader.current = images;
    const held: HTMLButtonElement[] = [];
    const loadRemoteImage = (img: HTMLImageElement, url: string, asyncLoad: boolean) => {
      img.classList.remove(styles.blocked!);
      img.removeAttribute("title");
      img.setAttribute("referrerpolicy", "no-referrer");
      img.onerror = () => {
        if (!live) return;
        img.onload = null;
        img.onerror = null;
        resetImageSize(img);
        img.removeAttribute("src");
        img.classList.add(styles.blocked!);
        img.title = tx`Unable to load image: ${url}`;
        setGraphicsDrawn((n) => n + 1);
      };
      bindImageUrl(img, url, asyncLoad);
    };
    const imgs = [...root.querySelectorAll<HTMLImageElement>("img[data-src]")];
    imgs.forEach((img) => {
      attachImagePanZoom(img);
      const box = boxOf(img);
      applyImageZoomWidth(img, null, box);
      box.hidden = false;
      img.hidden = false;
      const src = img.dataset.src ?? "";
      if (/^data:image\//i.test(src)) {
        bindImageUrl(img, src, false);
        return;
      }
      if (mdx && !onSettled && src.trim().startsWith("/")) {
        void resolveDocsRootAssetPath(filePath, src, allowedRoots).then((resolved) => {
          if (!live) return;
          if (resolved) {
            images.load(img, resolved);
            return;
          }
          const target = resolveLink(filePath, src);
          if (target?.kind === "file") images.load(img, target.path);
          else img.classList.add(styles.blocked!);
        });
        return;
      }
      const target = resolveLink(filePath, src);
      if (target?.kind !== "file") {
        const remote = remoteImageUrl(src);
        if (remote) {
          if (approvedRemoteImagesRef.current.has(remote.url)) {
            loadRemoteImage(img, remote.url, img.getAttribute("src") !== remote.url);
            return;
          }
          const load = document.createElement("button");
          load.type = "button";
          load.className = styles.loadImage!;
          load.textContent = tx`Load image from ${remote.host}`;
          load.title = remote.url;
          load.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!live) return;
            approvedRemoteImagesRef.current.add(remote.url);
            load.remove();
            box.hidden = false;
            img.hidden = false;
            loadRemoteImage(img, remote.url, true);
          };
          box.hidden = true;
          img.hidden = true;
          box.before(load);
          held.push(load);
          return;
        }
        img.classList.add(styles.blocked!);
        img.title = tx("Remote images are not loaded");
        return;
      }
      if (onSettled) {
        void requestPreviewImage(target.path, mdx && src.trim().startsWith("/") ? src : undefined).then(
          (url) => {
            if (live) bindImageUrl(img, url, true);
          },
          () => {
            if (live) img.classList.add(styles.blocked!);
          },
        );
      } else {
        images.load(img, target.path);
      }
    });
    const mediaUrls = new Map<string, Promise<string | null>>();
    const mediaEls = [...root.querySelectorAll<HTMLMediaElement>("video[data-src], audio[data-src]")];
    mediaEls.forEach((media) => {
      const src = media.dataset.src ?? "";
      if (/^data:(?:video|audio)\//i.test(src)) {
        if (!media.getAttribute("preload")) media.preload = "metadata";
        if (media.getAttribute("src") !== src) media.src = src;
        return;
      }
      if (nativeMdxMedia) {
        let pending = mediaUrls.get(src);
        if (!pending) {
          pending = isolatedMdx
            .media(src)
            .then((data) => {
              if (!live || !data) return null;
              return URL.createObjectURL(new Blob([data.bytes], { type: data.mime }));
            })
            .catch(() => null);
          mediaUrls.set(src, pending);
        }
        void pending.then((url) => {
          if (!live) return;
          if (url) {
            if (!media.getAttribute("preload")) media.preload = "metadata";
            media.src = url;
            setGraphicsDrawn((n) => n + 1);
          } else media.classList.add(styles.blocked!);
        });
        return;
      }
      const loadMediaPath = (targetPath: string) => {
        mediaBlobUrl(targetPath).then(
          (blobUrl) => {
            if (!live) return;
            if (!media.getAttribute("preload")) media.preload = "metadata";
            if (media.getAttribute("src") !== blobUrl) {
              media.src = blobUrl;
              setGraphicsDrawn((n) => n + 1);
            }
          },
          () => live && media.classList.add(styles.blocked!),
        );
      };
      if (mdx && src.trim().startsWith("/")) {
        void resolveDocsRootAssetPath(filePath, src, allowedRoots).then((resolved) => {
          if (!live) return;
          if (resolved) {
            loadMediaPath(resolved);
            return;
          }
          const target = resolveLink(filePath, src);
          if (target?.kind === "file") loadMediaPath(target.path);
          else media.classList.add(styles.blocked!);
        });
        return;
      }
      const target = resolveLink(filePath, src);
      if (target?.kind !== "file") {
        media.classList.add(styles.blocked!);
        media.title = "Remote media is not loaded";
        return;
      }
      loadMediaPath(target.path);
    });
    root.querySelectorAll<HTMLVideoElement>("video[data-poster]").forEach((video) => {
      const poster = video.dataset.poster ?? "";
      if (/^data:image\//i.test(poster)) {
        video.poster = poster;
        return;
      }
      if (nativeMdxMedia) {
        const target = resolveLink(filePath, poster);
        if (target?.kind === "file") {
          void requestPreviewImage(target.path, poster.trim().startsWith("/") ? poster : undefined)
            .then((url) => {
              if (live) video.poster = url;
            })
            .catch(() => {});
        }
        return;
      }
      if (mdx && poster.trim().startsWith("/")) {
        void resolveDocsRootAssetPath(filePath, poster, allowedRoots).then((resolved) => {
          if (live && resolved) {
            void imageUrl(resolved).then((url) => {
              if (live) video.poster = url;
            });
          }
        });
        return;
      }
      const target = resolveLink(filePath, poster);
      if (target?.kind === "file") {
        void imageUrl(target.path).then((url) => {
          if (live) video.poster = url;
        });
      }
    });
    const highlighting = startPreviewHighlight(root, highlightedCode);
    return () => {
      live = false;
      highlighting.dispose();
      images.dispose();
      for (const load of held) load.remove();
      for (const img of imgs) {
        img.onload = null;
        img.onerror = null;
      }
      for (const pending of mediaUrls.values())
        void pending.then((url) => {
          if (url) URL.revokeObjectURL(url);
        });
    };
  }, [allowedRoots, filePath, markup, mdx, nativeMdxMedia, onSettled, shown]);

  // A hidden or parked preview keeps the layout of its local images, not their data.
  useEffect(() => {
    const root = ref.current;
    if (!root || !shown) return;
    return () => {
      for (const img of root.querySelectorAll<HTMLImageElement>("img[data-src]")) releaseImageData(img);
      imageLoader.current?.forget();
    };
  }, [shown]);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !sync || !shown) return;
    const follow = followMarkdownSource(
      path,
      root,
      (line) => (line <= 0 ? 0 : previewOffsetForLine(blocks.current, line, root.scrollHeight, sourceOffsets)),
      (offset) => previewPositionAtOffset(blocks.current, offset, root.scrollHeight, sourceOffsets),
      (line, atEnd) => {
        if (revision.current !== undefined) {
          void reportPreview({ type: "sourceScroll", revision: revision.current, line, atEnd }).catch(() => {});
          return;
        }
        const view = sourceViewOf(path, tabId, draftView);
        if (view) scrollMarkdownSource(view, line, atEnd);
      },
    );
    follower.current = follow;
    return () => {
      follow.dispose();
      follower.current = null;
    };
  }, [path, tabId, draftView, shown, sync, sourceOffsets]);

  useLayoutEffect(() => {
    follower.current?.align();
  }, [path, sync, markup, sourceOffsets, graphicsDrawn, fontZoom, fontSize, awaitingPresentation]);

  useEffect(() => {
    const root = ref.current;
    if (!root || !window.IntersectionObserver || !window.ResizeObserver) return;
    let width = 0;
    let settled = 0;
    let viewportWidth = root.clientWidth;
    let visibilityPaused = false;
    const visibility = new IntersectionObserver(
      (entries) => {
        // Changing which blocks use the live width can move the anchor between resize passes.
        if (width !== settled || root.clientWidth !== viewportWidth) {
          visibilityPaused = true;
          return;
        }
        for (const entry of entries) entry.target.toggleAttribute("data-in-viewport", entry.isIntersecting);
      },
      { root, rootMargin: "100% 0px" },
    );
    const containerSelector = ":scope > [data-preview-blocks]";
    let container: Element | null = null;
    const observeBlocks = () => {
      const next = root.querySelector(containerSelector);
      if (next !== container) {
        container = next;
        replaced.disconnect();
        replaced.observe(root, { childList: true });
        if (container) replaced.observe(container, { childList: true });
      }
      visibility.disconnect();
      for (const block of container?.children ?? []) {
        if (block.hasAttribute("data-line")) visibility.observe(block);
      }
    };
    const replaced = new MutationObserver((records) => {
      if (records.some((record) => record.target === root)) {
        observeBlocks();
        return;
      }
      for (const record of records) {
        for (const block of record.removedNodes) {
          if (block instanceof Element) visibility.unobserve(block);
        }
        for (const block of record.addedNodes) {
          if (block instanceof Element && block.hasAttribute("data-line")) visibility.observe(block);
        }
      }
    });
    replaced.observe(root, { childList: true });
    observeBlocks();

    let timer: number | undefined;
    let restoredTop: number | undefined;
    let anchor: { line: number; within: number; atBottom: boolean } | undefined;
    const rememberPosition = () => {
      const top = root.scrollTop;
      if (root.clientWidth !== viewportWidth || top === restoredTop) return;
      restoredTop = undefined;
      const end = root.scrollHeight;
      const line = previewLineAtOffset(blocks.current, top);
      anchor =
        top > 0
          ? {
              line,
              within: top - previewOffsetForLine(blocks.current, line, end),
              atBottom: top + root.clientHeight >= end - 1,
            }
          : undefined;
    };
    const restorePosition = () => {
      if (anchor) {
        root.scrollTop = anchor.atBottom
          ? root.scrollHeight
          : previewOffsetForLine(blocks.current, anchor.line, root.scrollHeight) + anchor.within;
        restoredTop = root.scrollTop;
      }
      viewportWidth = root.clientWidth;
      if (width === settled) {
        follower.current?.resume();
        if (visibilityPaused) {
          visibilityPaused = false;
          observeBlocks();
        }
      }
    };
    const apply = () => {
      if (!width || width === settled) return;
      const initial = !settled;
      settled = width;
      root.removeAttribute("data-constrain-blocks");
      root.style.setProperty("--markdown-block-width", `${width}px`);
      syncBalancedTableColumns(root, width);
      const follow = follower.current;
      if (initial && follow) follow.align();
      else restorePosition();
    };
    const schedule = () => {
      if (width === settled) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!document.querySelector('[data-drag-cursor-surface$="resize"], [data-separator="active"]')) apply();
      }, 150);
    };
    // When a resize starts, the blocks in and near the viewport by their position: they reflow
    // live even where the observer has not reported them (yet).
    const markVisible = () => {
      const top = root.scrollTop - root.clientHeight;
      const bottom = root.scrollTop + 2 * root.clientHeight;
      const nodes = root.querySelectorAll<HTMLElement>(":scope > [data-preview-blocks] > [data-line]");
      let lo = 0,
        hi = nodes.length;
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if (nodes[mid]!.offsetTop + nodes[mid]!.offsetHeight < top) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < nodes.length && nodes[i]!.offsetTop <= bottom; i++) {
        nodes[i]!.toggleAttribute("data-in-viewport", true);
      }
    };
    const sizes = new ResizeObserver(([entry]) => {
      if (!entry || width === entry.contentRect.width) return;
      width = entry.contentRect.width;
      if (settled && width !== settled) markVisible();
      root.toggleAttribute("data-constrain-blocks", width < settled);
      if (!settled) apply();
      else {
        // Visible blocks reflow at the new width before ResizeObserver runs.
        follower.current?.pause();
        restorePosition();
        schedule();
      }
    });
    rememberPosition();
    root.addEventListener("scroll", rememberPosition, { passive: true });
    sizes.observe(root);
    document.addEventListener("pointerup", schedule, true);
    document.addEventListener("pointercancel", schedule, true);
    window.addEventListener("blur", schedule);
    return () => {
      visibility.disconnect();
      replaced.disconnect();
      sizes.disconnect();
      window.clearTimeout(timer);
      root.removeEventListener("scroll", rememberPosition);
      document.removeEventListener("pointerup", schedule, true);
      document.removeEventListener("pointercancel", schedule, true);
      window.removeEventListener("blur", schedule);
      root.style.removeProperty("--markdown-block-width");
      root.removeAttribute("data-constrain-blocks");
      follower.current?.resume();
    };
  }, []);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const measure = () => setContentHeight(root.scrollHeight);
    measure();
    root.addEventListener("toggle", measure, true);
    return () => root.removeEventListener("toggle", measure, true);
  }, [markup, graphicsDrawn, fontZoom, fontSize]);

  // Restore Preview Only after a mode change or eviction from the kept tabs.
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const interrupt = () => {
      if (restoreAnchor.current) restoreRetry.current = null;
      restoreAnchor.current = undefined;
      restoreAtTop.current = false;
    };
    const onScroll = () => {
      // The native window can scroll during its first presentation.
      if (awaitingPresentation || restoreAnchor.current) return;
      if (restoreAtTop.current) {
        // WebKit can scroll after presenting the window, while equations still settle.
        if (root.scrollTop !== 0) root.scrollTop = 0;
        return;
      }
      // A clamped restore keeps the saved offset until it is applied in full.
      if (restoreRetry.current !== null && Math.abs(root.scrollTop - (scrolledTo.current ?? -1)) < 1) return;
      const top = root.scrollTop;
      let anchor: LiveMarkdown["previewAnchor"];
      if (!sync && top > 0 && blocks.current.length > 0) {
        let line = previewLineAtOffset(blocks.current, top);
        let offset = top - previewOffsetForLine(blocks.current, line, root.scrollHeight);
        const next = blocks.current.find((block) => block.line > line);
        if (next && Math.abs(next.top - top) < Math.abs(offset)) {
          line = next.line;
          offset = top - next.top;
        }
        anchor = { line, offset };
      }
      publishPreviewTop(path, top, anchor);
      if (onSettled) reportPreview({ type: "scroll", top, anchor }).catch(() => {});
    };
    const surface = root.parentElement?.parentElement ?? root;
    const events = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
    for (const event of events) surface.addEventListener(event, interrupt, { capture: true, passive: true });
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      for (const event of events) surface.removeEventListener(event, interrupt, true);
      root.removeEventListener("scroll", onScroll);
    };
  }, [path, sync, onSettled, awaitingPresentation]);

  // Restore it on mount; in split mode the sync effect positions the preview.
  useLayoutEffect(() => {
    const root = ref.current;
    restoreAnchor.current = undefined;
    if (!root) return;
    if (sync) {
      restoreAtTop.current = false;
      return;
    }
    const state = useLiveMarkdown.getState()[path];
    const saved = state?.previewTop ?? 0;
    restoreAnchor.current = saved > 0 ? state?.previewAnchor : undefined;
    if (onSettled && awaitingPresentation) restoreAtTop.current = saved === 0;
    if (saved <= 0 && awaitingPresentation !== false) return;
    const anchor = restoreAnchor.current;
    const target =
      anchor && blocks.current.length
        ? previewOffsetForLine(blocks.current, anchor.line, root.scrollHeight) + anchor.offset
        : saved;
    root.scrollTop = target;
    scrolledTo.current = root.scrollTop;
    // Images and diagrams draw after this first paint; a clamped offset is
    // applied again by the settle effect below.
    restoreRetry.current = root.scrollTop < target ? target : null;
  }, [path, sync, awaitingPresentation, onSettled]);

  // Equation and image layout can change the height of blocks above the reader.
  useLayoutEffect(() => {
    const root = ref.current;
    const content = root?.firstElementChild;
    if (
      !root ||
      !content ||
      sync ||
      !shown ||
      !restoreAnchor.current ||
      !rendered.ready ||
      renderedSource !== nextSource
    )
      return;
    const restore = () => {
      const anchor = restoreAnchor.current;
      if (!anchor || !root.isConnected || !blocks.current.length || anchor.line >= renderedSource.lines) return;
      root.scrollTop = previewOffsetForLine(blocks.current, anchor.line, root.scrollHeight) + anchor.offset;
      scrolledTo.current = root.scrollTop;
      restoreRetry.current = null;
      setShownLine(path, previewLineAtOffset(blocks.current, root.scrollTop));
    };
    restore();
    if (!window.ResizeObserver) return;
    const observer = new ResizeObserver(restore);
    observer.observe(content);
    return () => observer.disconnect();
  }, [markup, graphicsDrawn, fontZoom, fontSize, path, sync, shown, rendered.ready, renderedSource, nextSource]);

  // A restore that clamped to the not-yet-drawn document is applied again on
  // each settle, until it fits or a scroll hands the position back to the reader.
  useLayoutEffect(() => {
    const root = ref.current;
    const saved = restoreRetry.current;
    if (!root || sync || saved === null) return;
    if (scrolledTo.current === null) {
      restoreRetry.current = null;
      return;
    }
    root.scrollTop = saved;
    scrolledTo.current = root.scrollTop;
    if (root.scrollTop >= saved) restoreRetry.current = null;
  }, [markup, graphicsDrawn, fontZoom, fontSize, path, sync]);

  // Preview only: go where the hidden editor's caret was sent (Structure, Go to Symbol, Back/Forward…).
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !shown || caretSeq === seenCaret.current || awaitingPresentation) return;
    // First-open navigation can arrive before the destination’s Markdown is rendered.
    if (!sync && renderedSource !== text) return;
    seenCaret.current = caretSeq;
    const navigated = navSeq !== seenNav.current;
    seenNav.current = navSeq;
    if (sync) return;
    restoreAnchor.current = undefined;
    restoreAtTop.current = false;
    if (find && find.currentMatchIndex >= 0) {
      const { current } = findPreviewMatches(root, find);
      if (current) {
        openDetailsContaining(current, root, toggled.current);
        if (revealPreviewRange(current, root)) {
          scrolledTo.current = root.scrollTop;
          restoreRetry.current = null;
          setShownLine(path, caretLine);
          return;
        }
      }
    }
    // Back / Forward return to the line on screen: keep the restored offset within it.
    const atCaret = previewLineAtOffset(blocks.current, root.scrollTop) === caretLine;
    const caretOffset = () => previewOffsetForLine(blocks.current, caretLine, root.scrollHeight);
    const withinLine = atCaret ? root.scrollTop - caretOffset() : 0;
    if (!atCaret) {
      root.scrollTop = caretOffset();
      scrolledTo.current = root.scrollTop;
      restoreRetry.current = null;
    }
    setShownLine(path, caretLine);
    const target = previewElementForLine(root, caretLine);
    if (target) {
      cancelReveal.current = stabilizePreviewTarget(
        root,
        target,
        () => {
          scrolledTo.current = root.scrollTop;
          restoreRetry.current = null;
        },
        () => caretOffset() + withinLine,
      );
    }
    if (navigated) cancelPulse.current = pulsePreviewLine(root, caretLine, styles.navPulse ?? "");
  }, [caretSeq, caretLine, navSeq, shown, sync, path, find, renderedSource, text, awaitingPresentation]);

  // Search (⌘F) and selection occurrence highlights in the preview.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !shown) return;
    const applyFind = () => {
      if (awaitingPresentation) return;
      if (!find) {
        seenFindMatch.current = null;
        setPreviewHighlight(FIND_HIGHLIGHT, root, []);
        setPreviewHighlight(FIND_CURRENT_HIGHLIGHT, root, []);
        return;
      }
      const { ranges, current } = findPreviewMatches(root, find);
      if (current) {
        openDetailsContaining(current, root, toggled.current);
        if (seenFindMatch.current !== find.currentMatchIndex) {
          restoreAnchor.current = undefined;
          restoreAtTop.current = false;
          seenFindMatch.current = find.currentMatchIndex;
          if (revealPreviewRange(current, root) && !sync) {
            scrolledTo.current = root.scrollTop;
            restoreRetry.current = null;
          }
        }
      } else {
        seenFindMatch.current = find.currentMatchIndex;
      }
      setPreviewHighlight(FIND_HIGHLIGHT, root, current ? ranges.filter((r) => r !== current) : ranges);
      setPreviewHighlight(FIND_CURRENT_HIGHLIGHT, root, current ? [current] : []);
    };
    const publishSelection = (text: string) => {
      if (nativeRevision !== undefined && (useLiveMarkdown.getState()[path]?.previewSelection ?? "") !== text)
        void reportPreview({ type: "selection", revision: nativeRevision, text }).catch(() => {});
      publishPreviewSelection(path, text);
    };
    let editorSelectionShown = false;
    const applySelection = () => {
      editorSelectionShown = false;
      if (!highlightSelection) {
        publishSelection("");
        setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, []);
        return;
      }
      const domSel = previewSelectionOf(root);
      if (domSel) {
        publishSelection(domSel.text);
        setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, selectionMatchesInNode(root, domSel.text, domSel.range));
        return;
      }
      publishSelection("");
      if (editorSelection) {
        setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, selectionMatchesInNode(root, editorSelection, null));
        editorSelectionShown = true;
        return;
      }
      setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, []);
    };
    // Selecting in the source editor fires this too, for each step of a drag.
    const onSelectionChange = () => {
      if (!editorSelectionShown || previewSelectionOf(root)) applySelection();
    };
    const applyAll = () => {
      applySelection();
      applyFind();
    };
    applyAll();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      invalidatePreviewIndex(root);
      clearTimeout(timer);
      timer = setTimeout(applyAll, 120);
    });
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    document.addEventListener("selectionchange", onSelectionChange);
    root.addEventListener("toggle", applyAll, true);
    return () => {
      if (observer.takeRecords().length) invalidatePreviewIndex(root);
      observer.disconnect();
      clearTimeout(timer);
      document.removeEventListener("selectionchange", onSelectionChange);
      root.removeEventListener("toggle", applyAll, true);
    };
  }, [
    markup,
    path,
    shown,
    sync,
    find,
    editorSelection,
    highlightSelection,
    setPreviewHighlight,
    awaitingPresentation,
    nativeRevision,
  ]);

  useEffect(() => {
    const root = ref.current;
    return () => {
      cancelPulse.current?.();
      cancelPulse.current = null;
      if (root) invalidatePreviewIndex(root);
      publishPreviewSelection(path, "");
    };
  }, [path]);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const zoomPreview = (delta: number) => {
      if (onSettled) reportPreview({ type: "zoom", delta }).catch(() => {});
      else stepZoom(delta);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const delta = previewFontZoomStep(event);
      if (!delta) return;
      event.preventDefault();
      event.stopPropagation();
      zoomPreview(delta);
    };
    const onWheel = (e: WheelEvent) => {
      if (!editorPrefs().general.wheelZoom) return;
      const zoom = wheelZoomStep(e);
      if (zoom === null) return;
      // a zoomed-in diagram or image keeps the wheel for its own zoom
      if ((e.target as Element | null)?.closest?.('[data-zoomed="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      if (zoom) zoomPreview(zoom);
    };
    const onPreviewWheel = (e: WheelEvent) => {
      if (
        e.defaultPrevented ||
        !e.cancelable ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.shiftKey ||
        e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
        !e.deltaY ||
        Math.abs(e.deltaY) < Math.abs(e.deltaX)
      )
        return;
      const max = root.scrollHeight - root.clientHeight;
      if (max <= root.clientHeight || (e.deltaY > 0 ? root.scrollTop >= max : root.scrollTop <= 0)) return;
      for (let el = e.target instanceof Element ? e.target : null; el && el !== root; el = el.parentElement) {
        // A code block's last line can overflow it by a pixel; that doesn't make it a vertical scroller.
        const vertical =
          el.scrollHeight - el.clientHeight > 1 &&
          (e.deltaY > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0);
        if (!vertical && (!e.deltaX || el.scrollWidth <= el.clientWidth)) continue;
        const style = getComputedStyle(el);
        if (
          (vertical && /^(auto|scroll)$/.test(style.overflowY)) ||
          (e.deltaX && el.scrollWidth > el.clientWidth && /^(auto|scroll)$/.test(style.overflowX))
        )
          return;
      }
      // WebKit decides on the first wheel event whether it can scroll ahead of paint for the entire gesture.
      e.preventDefault();
      // Set the offsets rather than scrollBy: WebKit's compositor can fall behind a run of
      // scrollBy calls and show a stale offset whose content was never painted.
      root.scrollLeft += e.deltaX;
      root.scrollTop += e.deltaY;
    };
    root.addEventListener("wheel", onPreviewWheel, { passive: false });
    root.addEventListener("wheel", onWheel, { capture: true, passive: false });
    if (onSettled) root.addEventListener("keydown", onKeyDown);
    const release = registerFontZoomSurface(root, zoomPreview);
    return () => {
      root.removeEventListener("wheel", onWheel, { capture: true });
      root.removeEventListener("wheel", onPreviewWheel);
      if (onSettled) root.removeEventListener("keydown", onKeyDown);
      release();
      const focused = document.activeElement;
      if (!focused || focused === document.body || root.contains(focused)) setContext("markdownPreviewFocus", false);
    };
  }, [path, onSettled, stepZoom]);

  // Preview only: the line on screen when shown, then as the user scrolls;
  // cleared when the editor is back or the preview goes away.
  useEffect(() => {
    const root = ref.current;
    if (!root || sync || !shown || awaitingPresentation) return;
    const line = previewLineAtOffset(blocks.current, root.scrollTop);
    setShownLine(path, line);
    if (onSettled) reportPreview({ type: "shownLine", line }).catch(() => {});
    return () => setShownLine(path, null);
  }, [onSettled, sync, path, shown, awaitingPresentation]);
  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), []);

  const onScroll = () => {
    const root = ref.current;
    if (!root || sync || scrollFrame.current || awaitingPresentation || restoreAnchor.current || restoreAtTop.current)
      return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      const own = scrolledTo.current !== null && Math.abs(root.scrollTop - scrolledTo.current) < 1;
      if (own) return;
      scrolledTo.current = null;
      restoreRetry.current = null;
      const line = previewLineAtOffset(blocks.current, root.scrollTop);
      setShownLine(path, line);
      if (onSettled) reportPreview({ type: "shownLine", line }).catch(() => {});
    });
  };

  const recordLine = (line: number, userEvent: "select.pointer" | "select.reveal") => {
    if (nativeRevision !== undefined) {
      void reportPreview({
        type: "sourceClick",
        revision: nativeRevision,
        line,
        reveal: userEvent === "select.reveal",
      }).catch(() => {});
      return;
    }
    const view = sourceViewOf(path, tabId, draftView);
    if (view) recordPreviewLine(view, path, line, sync, userEvent);
  };

  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const root = ref.current;
    const el = e.target instanceof Element ? e.target : e.target instanceof Node ? e.target.parentElement : null;
    const a = el?.closest<HTMLAnchorElement>("a[href]") ?? null;
    if (!a) {
      const details = el?.closest("summary")?.parentElement;
      if (details instanceof HTMLDetailsElement && root) {
        toggled.current.set([...root.querySelectorAll("details")].indexOf(details), !details.open);
        return;
      }
      if (!root || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      // In Split mode the source editor keeps its own caret: a click in the preview is reading, not navigating.
      if (sync) return;
      // The click ending a drag or double-click selection is reading too, and recording it would let
      // CodeMirror move the DOM selection into the hidden editor, dropping the selected text. A plain
      // click on an older selection still records: the browser collapses that one only after the click.
      const selection = document.getSelection();
      const down = pointerDown.current;
      if (
        selection &&
        !selection.isCollapsed &&
        root.contains(selection.anchorNode) &&
        (e.detail > 1 || down?.dragged || !sameSelectionEnds(selectionEnds(selection), down?.selection ?? null))
      )
        return;
      const clickedLine = previewLineAtClick(root, blocks.current, el, e.clientY, renderedSource.lines);
      if (clickedLine !== null) recordLine(clickedLine, "select.pointer");
      return;
    }
    e.preventDefault();
    const rawHref = a.getAttribute("href") ?? "";
    const target = resolveLink(filePath, rawHref);
    if (!target) return;
    const request = ++linkRequest.current;
    const originLine = root ? previewLineAtClick(root, blocks.current, a, e.clientY, renderedSource.lines) : null;
    const scrollTo = (id: string) => {
      if (!root) return;
      const anchor =
        root.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`) ??
        root.querySelector<HTMLElement>(`[id="${CSS.escape(ANCHOR_PREFIX + slugify(id))}"]`);
      if (originLine !== null) recordLine(originLine, "select.pointer");
      anchor?.scrollIntoView();
      if (!sync) {
        scrolledTo.current = root.scrollTop;
        restoreRetry.current = null;
      }
      const destLine =
        (anchor
          ? previewLineAtClick(root, blocks.current, anchor, anchor.getBoundingClientRect().top, renderedSource.lines)
          : null) ?? headingLine(renderedSource.toString(), id);
      if (destLine !== null) {
        recordLine(destLine, "select.reveal");
        if (!sync) cancelPulse.current = pulsePreviewLine(root, destLine, styles.navPulse ?? "");
      }
      if (anchor) {
        cancelReveal.current = stabilizePreviewTarget(root, anchor, () => {
          scrolledTo.current = root.scrollTop;
          restoreRetry.current = null;
        });
      }
    };
    if (target.kind === "anchor") scrollTo(target.id);
    else if (target.kind === "file" && target.path === filePath && target.anchor) scrollTo(target.anchor);
    else if (onSettled) {
      if (target.kind === "file" && originLine !== null) recordLine(originLine, "select.pointer");
      const docsHref = mdx && rawHref.trim().startsWith("/") ? rawHref : undefined;
      void reportPreview({ type: "navigate", target, docsHref }).catch(() => {});
    } else {
      if (target.kind === "file" && originLine !== null) {
        if (sync && slot) editorController().recordClickedLine(slot, originLine);
        else recordLine(originLine, "select.pointer");
      }
      const docsLink =
        mdx && rawHref.trim().startsWith("/") ? { filePath, href: rawHref, roots: allowedRoots } : undefined;
      void navigatePreviewLink(target, () => request === linkRequest.current, docsLink);
    }
  };

  useEffect(() => {
    if (!shown || !onContentReady || !rendered.ready) return;
    const math = mathFlight.current;
    if (!math) {
      onContentReady(renderedSource);
      return;
    }
    let live = true;
    void math.first.then(() => {
      if (live) onContentReady(renderedSource);
    });
    return () => {
      live = false;
    };
  }, [onContentReady, rendered.ready, renderedSource, shown]);

  return (
    <div
      className={styles.previewStack}
      onFocus={() => setShortcutFocus(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setShortcutFocus(false);
      }}
    >
      <PreviewFind root={ref} shown={shown} native={!!onSettled} previewOnly={!sync} request={findRequest} />
      <div ref={previewPaneRef} className={styles.previewPane}>
        <div
          ref={ref}
          className={clsx(styles.preview, hideNativeScrollbar, shown && selectableText)}
          style={
            {
              "--markdown-preview-font-size": `${fontSize}px`,
              "--markdown-font-zoom": `${fontZoom}px`,
              "--markdown-zoom-scale": String(zoomScale),
            } as CSSProperties
          }
          tabIndex={draftView ? 0 : -1}
          role="document"
          aria-label={tx("Markdown preview")}
          aria-busy={!renderError && (!rendered.ready || nextSource !== renderedSource)}
          onFocus={() => setContext("markdownPreviewFocus", true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("markdownPreviewFocus", false);
          }}
          onMouseDown={(e) => {
            pointerDown.current = {
              x: e.clientX,
              y: e.clientY,
              selection: selectionEnds(document.getSelection()),
              dragged: false,
            };
          }}
          onMouseMove={(e) => {
            // Same threshold as the editor's own drag detection (caretGlide in prefs.ts).
            const down = pointerDown.current;
            if (down && e.buttons & 1 && Math.hypot(e.clientX - down.x, e.clientY - down.y) > POINTER_DRAG_SLOP)
              down.dragged = true;
          }}
          onClick={onClick}
          onScroll={onScroll}
        />
        {!renderError && (!rendered.ready || (renderedSource.length === 0 && nextSource.length > 0)) && (
          <div className={styles.previewStatus} role="status">
            <Spinner label={tx("Loading")} />
          </div>
        )}
        {renderError && (
          <div className={styles.previewStatus} role="alert">
            <T>Markdown preview could not be loaded.</T>
            <Button
              size="small"
              onClick={() => {
                setRenderError(false);
                if (worker.current) worker.current.retry();
                else setRetryPreparation((n) => n + 1);
              }}
            >
              <T>Retry</T>
            </Button>
          </div>
        )}
        <div ref={tableColHandleRef} {...tableColHandleProps} />
        <Scrollbar target={ref} contentHeight={contentHeight} />
        <MarkdownFontZoomIndicator indicator={zoomIndicator} />
      </div>
    </div>
  );
}

type SelectionEnds = Pick<Selection, "anchorNode" | "anchorOffset" | "focusNode" | "focusOffset">;

const selectionEnds = (s: Selection | null): SelectionEnds | null =>
  s && { anchorNode: s.anchorNode, anchorOffset: s.anchorOffset, focusNode: s.focusNode, focusOffset: s.focusOffset };

const sameSelectionEnds = (a: SelectionEnds | null, b: SelectionEnds | null) =>
  a?.anchorNode === b?.anchorNode &&
  a?.anchorOffset === b?.anchorOffset &&
  a?.focusNode === b?.focusNode &&
  a?.focusOffset === b?.focusOffset;

function newPreviewContent(html: string): HTMLElement {
  const content = document.createElement("div");
  content.dataset.previewBlocks = "";
  if (html) content.innerHTML = html;
  return content;
}

function sourceEditingBlock(
  editor: EditorView | null | undefined,
  rendered: Text,
  line: number,
  endLine: number,
): boolean {
  if (!editor) return false;
  if (editor.state.doc !== rendered) return true;
  if (editor.contentDOM.ownerDocument.activeElement !== editor.contentDOM) return false;
  const caret = editor.state.doc.lineAt(editor.state.selection.main.head).number - 1;
  return caret >= line && caret < endLine;
}
