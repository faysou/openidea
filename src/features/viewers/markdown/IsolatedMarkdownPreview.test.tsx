import { Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { copySourceOf } from "@/platform/clipboardSource";
import * as markdownLive from "./live";
import { Menu as NativeMenu, type CheckMenuItemOptions, type SubmenuOptions } from "@tauri-apps/api/menu";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeClipboardText } from "@/platform/clipboard";
import { registerAction } from "@/platform/actions";
import { useKeymap } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { PaneShownProvider } from "@/ui/paneShown";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invokeLocal } from "@/platform/tauriCore";
import { EditorDropHighlightProvider } from "@/workbench/contributions";
import { ContextMenuHost, hideContextMenu, showContextMenu, Menu } from "@/ui/Menu";
import { acquirePopup } from "@/ui/popupState";
import { useRef, useState } from "react";
import type { MarkdownPreviewRequest } from "@/bindings";
import { IsolatedMarkdownPreview } from "./IsolatedMarkdownPreview";
import { answerIsolatedMdx } from "./isolatedMdx";
import { publishPreviewTop, useLiveMarkdown } from "./live";
import * as isolated from "./isolatedPreview";
import { installPreviewModifierShortcuts, type PreviewUpdate } from "./isolatedPreview";
import { MarkdownEditor } from "./MarkdownEditor";
import { useMarkdownModes } from "./modes";

vi.mock("@tauri-apps/api/menu", () => ({ Menu: { new: vi.fn() } }));
vi.mock("@tauri-apps/api/window", async (original) => ({
  ...(await original<object>()),
  getCurrentWindow: vi.fn(() => ({ label: "main", setFocus: vi.fn(async () => {}) })),
}));
vi.mock("@/platform/clipboard", () => ({ writeClipboardText: vi.fn(async () => {}) }));
vi.mock("@/platform/tauriCore", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  invokeLocal: vi.fn(async () => {}),
}));
vi.mock("./previewLinks", () => ({ navigatePreviewLink: vi.fn() }));
vi.mock("./isolatedMdx", () => ({ answerIsolatedMdx: vi.fn(async () => {}) }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(async () => {
  cleanup();
  hideContextMenu();
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  useLiveMarkdown.setState({}, true);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it("forwards the configured double-modifier gesture to the workbench", async () => {
  const previous = useKeymap.getState();
  const id = "a".repeat(32);
  vi.stubGlobal("openideaMarkdownPreviewId", id);
  useKeymap.setState({ preset: "intellij-macos", overrides: { "navigate.searchEverywhere": ["Ctrl Ctrl"] } });
  const stop = installPreviewModifierShortcuts();
  const tap = (key: string, modifier: "ctrlKey" | "shiftKey") => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, [modifier]: true }));
    vi.advanceTimersByTime(40);
    window.dispatchEvent(new KeyboardEvent("keyup", { key }));
    vi.advanceTimersByTime(60);
  };
  try {
    tap("Shift", "shiftKey");
    tap("Shift", "shiftKey");
    expect(invokeLocal).not.toHaveBeenCalled();
    tap("Control", "ctrlKey");
    tap("Control", "ctrlKey");
    expect(invokeLocal).toHaveBeenCalledExactlyOnceWith("markdown_preview", {
      id,
      request: { type: "report", payload: JSON.stringify({ type: "modifierShortcut", binding: "Ctrl Ctrl" }) },
    });
    tap("Control", "ctrlKey");
    window.dispatchEvent(new MouseEvent("mousedown"));
    tap("Control", "ctrlKey");
    expect(invokeLocal).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    useKeymap.setState(previous, true);
  }
});

it("dispatches a reported modifier binding only from the visible native preview", async () => {
  const previous = useKeymap.getState();
  const search = vi.fn();
  const unrelated = vi.fn();
  const disposeSearch = registerAction({ id: "navigate.searchEverywhere", title: "Search Everywhere", run: search });
  const disposeUnrelated = registerAction({ id: "test.unrelated", title: "Unrelated", run: unrelated });
  useKeymap.setState({ preset: "intellij-macos", overrides: { "test.unrelated": ["Alt Alt"] } });
  const path = "/project/shortcut.md";
  publishPreviewTop(path, 0);
  const failure = vi.fn();
  const preview = (shown: boolean) => (
    <IsolatedMarkdownPreview tabId="shortcut" path={path} sync={false} shown={shown} onFailure={failure} />
  );
  try {
    const view = render(preview(true));
    const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
    const report = globalThis.openideaMarkdownPreviewReport!;
    act(() => {
      report(id, { type: "ready" });
      report(id, { type: "contentReady", revision: 1 });
    });
    await act(async () => {
      report(id, { type: "modifierShortcut", binding: "Shift Shift" });
      report(id, { type: "modifierShortcut", binding: "Alt Alt" });
      report(id, { type: "modifierShortcut", binding: "Meta+O" });
    });
    expect(search).toHaveBeenCalledOnce();
    expect(unrelated).not.toHaveBeenCalled();
    expect(getCurrentWindow).toHaveBeenCalledOnce();
    view.rerender(preview(false));
    await act(async () => report(id, { type: "modifierShortcut", binding: "Shift Shift" }));
    expect(search).toHaveBeenCalledOnce();
  } finally {
    disposeSearch();
    disposeUnrelated();
    useKeymap.setState(previous, true);
  }
});

it("creates the native preview at pane size with the editor background before placing it", async () => {
  const path = "/project/README.md";
  let opened!: () => void;
  const nativeWindow = new Promise<void>((resolve) => {
    opened = resolve;
  });
  vi.mocked(invokeLocal).mockReturnValueOnce(nativeWindow);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 300, 500));
  document.documentElement.style.setProperty("--bg-editor", "#202936");
  try {
    publishPreviewTop(path, 0);
    render(<IsolatedMarkdownPreview tabId="readme" path={path} sync={false} shown onFailure={vi.fn()} />);
    const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
    const report = globalThis.openideaMarkdownPreviewReport!;
    const place = { id, request: { type: "place", x: 10, y: 20, width: 300, height: 500 } };
    act(() => {
      report(id, { type: "ready" });
      report(id, { type: "contentReady", revision: 1 });
    });
    await act(() => vi.advanceTimersByTimeAsync(50));

    expect(invokeLocal).toHaveBeenNthCalledWith(1, "markdown_preview", {
      id,
      request: { type: "open", width: 300, height: 500, background: "#202936" },
    });
    expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", place);
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();

    opened();
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(invokeLocal).toHaveBeenCalledWith("markdown_preview", place);
    await act(() => vi.advanceTimersByTimeAsync(750));
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
  } finally {
    document.documentElement.style.removeProperty("--bg-editor");
  }
});

it("keeps a native preview visible when a file tab context menu opens", async () => {
  const path = "/project/menu.md";
  const select = vi.fn();
  const popup = vi.fn(async () => {
    const [options] = vi.mocked(NativeMenu.new).mock.calls[0]!;
    const [submenu] = options!.items as SubmenuOptions[];
    const [action] = submenu!.items as CheckMenuItemOptions[];
    action!.action!("selected");
  });
  const close = vi.fn(async () => {});
  vi.mocked(NativeMenu.new).mockResolvedValue({ popup, close } as unknown as NativeMenu);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 300, 500));
  publishPreviewTop(path, 0);
  render(
    <>
      <button
        role="tab"
        onContextMenu={(event) => {
          event.preventDefault();
          showContextMenu({ x: event.clientX, y: event.clientY }, [
            { label: "Actions", submenu: [{ label: "A&B", checked: true, run: select }] },
          ]);
        }}
      >
        menu.md
      </button>
      <IsolatedMarkdownPreview tabId="menu" path={path} sync={false} shown onFailure={vi.fn()} />
      <ContextMenuHost />
    </>,
  );
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => {
    report(id, { type: "ready" });
    report(id, { type: "contentReady", revision: 1 });
  });
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(invokeLocal).toHaveBeenCalledWith("markdown_preview", {
    id,
    request: { type: "place", x: 10, y: 20, width: 300, height: 500 },
  });

  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("tab", { name: "menu.md" }), { clientX: 25, clientY: 30 });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(popup).toHaveBeenCalledWith(expect.objectContaining({ x: 25, y: 30 }));
  expect(close).toHaveBeenCalledOnce();
  expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", { id, request: { type: "hide" } });
  const item = { text: "A&&B", enabled: true, checked: true, action: expect.any(Function) };
  expect(NativeMenu.new).toHaveBeenCalledWith({ items: [{ text: "Actions", enabled: true, items: [item] }] });
  expect(select).toHaveBeenCalledOnce();

  let release!: () => void;
  act(() => {
    release = acquirePopup();
  });
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", { id, request: { type: "hide" } });

  // An HTML popup gets the last rendered frame before the native window is hidden.
  act(() => showContextMenu({ x: 25, y: 30 }, [{ label: "Close", keepOpen: true }]));
  await act(() => vi.advanceTimersByTimeAsync(50));
  const snapshot = vi
    .mocked(invokeLocal)
    .mock.calls.find(([, args]) => (args as { request?: { type: string } }).request?.type === "snapshot")![1] as {
    request: { request: number };
  };
  expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", { id, request: { type: "hide" } });
  const image = document.querySelector<HTMLImageElement>("[data-native-preview] img")!;
  const png = "c25hcHNob3Q=";
  act(() => report(id, { type: "snapshot", request: snapshot.request.request, png }));
  expect(image.src).toBe(`data:image/png;base64,${png}`);
  expect(image.hidden).toBe(true);
  expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", { id, request: { type: "hide" } });
  await act(async () => fireEvent.load(image));
  expect(image.hidden).toBe(false);
  const paintRequest = (parent: boolean) =>
    vi.mocked(invokeLocal).mock.calls.findLast(([, args]) => {
      const request = (args as { request: { type: string; parent?: boolean } }).request;
      return request.type === "paint" && request.parent === parent;
    })![1] as { request: { request: number } };
  const parentPaint = paintRequest(true);
  expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", { id, request: { type: "hide" } });
  act(() => report(id, { type: "painted", request: parentPaint.request.request }));
  expect(invokeLocal).toHaveBeenCalledWith("markdown_preview", { id, request: { type: "hide" } });
  act(hideContextMenu);
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(image.hidden).toBe(false);
  const previewPaint = paintRequest(false);
  act(() => report(id, { type: "painted", request: parentPaint.request.request }));
  expect(image.hidden).toBe(false);
  act(() => report(id, { type: "painted", request: previewPaint.request.request }));
  expect(image.hidden).toBe(true);
  expect(image.getAttribute("src")).toBeNull();
  act(release);
  expect(invokeLocal).toHaveBeenCalledWith("markdown_preview", {
    id,
    request: { type: "place", x: 10, y: 20, width: 300, height: 500 },
  });
});

it("discards a late snapshot when a popup closes and recovers from a failed capture", async () => {
  const path = "/project/snapshot.md";
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 300, 500));
  publishPreviewTop(path, 350);
  render(
    <>
      <IsolatedMarkdownPreview tabId="snapshot" path={path} sync={false} shown onFailure={vi.fn()} />
      <ContextMenuHost />
    </>,
  );
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => {
    report(id, { type: "ready" });
    report(id, { type: "contentReady", revision: 1 });
  });
  await act(() => vi.advanceTimersByTimeAsync(50));
  const hide = { id, request: { type: "hide" } };
  const image = document.querySelector<HTMLImageElement>("[data-native-preview] img")!;
  const open = () => showContextMenu({ x: 25, y: 30 }, [{ label: "Toggle", keepOpen: true }]);
  const requests = () =>
    vi.mocked(invokeLocal).mock.calls.flatMap(([, args]) => {
      const request = (args as { request?: { type: string; request?: number } }).request;
      return request?.type === "snapshot" ? [request.request!] : [];
    });
  act(open);
  await act(() => vi.advanceTimersByTimeAsync(50));
  const [first] = requests();
  expect(first).toBeDefined();
  act(hideContextMenu);
  await act(() => vi.advanceTimersByTimeAsync(50));
  act(() => report(id, { type: "snapshot", request: first!, png: "bGF0ZQ==" }));
  expect(image.getAttribute("src")).toBeNull();
  expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", hide);
  act(open);
  await act(() => vi.advanceTimersByTimeAsync(50));
  const second = requests()[1]!;
  act(() => report(id, { type: "snapshot", request: second, png: "cGFpbnQ=" }));
  await act(async () => fireEvent.load(image));
  const paint = vi
    .mocked(invokeLocal)
    .mock.calls.findLast(([, args]) => (args as { request: { type: string } }).request.type === "paint")![1] as {
    request: { request: number };
  };
  act(hideContextMenu);
  await act(() => vi.advanceTimersByTimeAsync(50));
  act(() => report(id, { type: "painted", request: paint.request.request }));
  expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", hide);
  expect(image.getAttribute("src")).toBeNull();
  act(open);
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(requests()).toHaveLength(3);
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(invokeLocal).toHaveBeenCalledWith("markdown_preview", hide);
  expect(image.hidden).toBe(true);
  act(hideContextMenu);
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(invokeLocal).toHaveBeenLastCalledWith("markdown_preview", {
    id,
    request: { type: "place", x: 10, y: 20, width: 300, height: 500 },
  });
  expect(useLiveMarkdown.getState()[path]?.previewTop).toBe(350);
});

it.each(["bottom-start", "top-end"] as const)("uses the native path for an ordinary %s dropdown", async (placement) => {
  const select = vi.fn();
  const close = vi.fn(async () => {});
  let dismiss!: () => void;
  const popup = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        dismiss = resolve;
      }),
  );
  vi.mocked(NativeMenu.new).mockResolvedValue({ popup, close } as unknown as NativeMenu);
  function ToolbarMenu() {
    const anchor = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    return (
      <>
        <button ref={anchor} onClick={() => setOpen(true)} aria-expanded={open}>
          Options
        </button>
        <Menu
          open={open}
          onClose={() => setOpen(false)}
          anchor={anchor}
          placement={placement}
          title={placement === "top-end" ? "Status" : undefined}
          items={[{ label: "Select", run: select }]}
        />
      </>
    );
  }
  const path = "/project/toolbar.md";
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 300, 500));
  publishPreviewTop(path, 0);
  render(
    <>
      <ToolbarMenu />
      <IsolatedMarkdownPreview tabId="toolbar" path={path} sync={false} shown onFailure={vi.fn()} />
    </>,
  );
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  act(() => {
    const report = globalThis.openideaMarkdownPreviewReport!;
    report(id, { type: "ready" });
    report(id, { type: "contentReady", revision: 1 });
  });
  await act(() => vi.advanceTimersByTimeAsync(50));
  const button = screen.getByRole("button", { name: "Options" });
  fireEvent.click(button);
  await act(async () => {
    await vi.waitFor(() => expect(popup).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(popup).toHaveBeenCalledWith(expect.objectContaining({ x: 10, y: placement === "bottom-start" ? 520 : 20 }));
  expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", { id, request: { type: "hide" } });
  const items = vi.mocked(NativeMenu.new).mock.calls[0]![0]!.items as CheckMenuItemOptions[];
  if (placement === "top-end") expect(items[0]).toEqual({ text: "Status", enabled: false });
  await act(async () => {
    items.find((item) => item.text === "Select")!.action?.("select");
    dismiss();
  });
  expect(select).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(button).toHaveAttribute("aria-expanded", "false");
});

it("shows a loading indicator only when a visible preview takes longer to open", async () => {
  const preview = (shown: boolean) => (
    <IsolatedMarkdownPreview tabId="notes" path="/project/notes.md" sync={false} shown={shown} onFailure={vi.fn()} />
  );
  const view = render(preview(true));

  await act(() => vi.advanceTimersByTimeAsync(749));
  expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();

  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByRole("status", { name: "Loading" })).toBeVisible();

  view.rerender(preview(false));
  expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
});

it("mirrors pane drop shading without hiding or replacing the native preview", async () => {
  const path = "/project/drag.md";
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-editor-drop-highlight")
      ? new DOMRect(this.dataset.edge === "right" ? 125 : -50, 5, 175, 520)
      : new DOMRect(10, 20, 300, 500);
  });
  publishPreviewTop(path, 0);
  const onFailure = vi.fn();
  const pane = (edge: "left" | "right" | null) => (
    <div role="tabpanel">
      <EditorDropHighlightProvider value={edge}>
        <IsolatedMarkdownPreview tabId="drag" path={path} sync={false} shown onFailure={onFailure} />
      </EditorDropHighlightProvider>
      {edge && <div data-editor-drop-highlight data-edge={edge} />}
    </div>
  );
  const view = render(pane(null));
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => {
    report(id, { type: "ready" });
    report(id, { type: "contentReady", revision: 1 });
  });
  await act(() => vi.advanceTimersByTimeAsync(50));
  vi.mocked(invokeLocal).mockClear();

  view.rerender(pane("right"));
  await act(() => vi.advanceTimersByTimeAsync(50));
  view.rerender(pane("left"));
  await act(() => vi.advanceTimersByTimeAsync(50));
  view.rerender(pane(null));
  await act(() => vi.advanceTimersByTimeAsync(50));

  const shade = (rect: { top: number; left: number; width: number; height: number } | null) => [
    "markdown_preview",
    { id, request: { type: "update", payload: JSON.stringify({ type: "dropHighlight", rect }) } },
  ];
  expect(vi.mocked(invokeLocal).mock.calls).toEqual([
    shade({ top: -15, left: 115, width: 175, height: 520 }),
    shade({ top: -15, left: -60, width: 175, height: 520 }),
    shade(null),
  ]);
});

it("identifies safe MDX to the native renderer and returns media to the editor preview", () => {
  const path = "/project/docs.mdx";
  const text = 'import Card from "./Card.jsx"\n\n# Static heading';
  const onFailure = vi.fn();
  publishPreviewTop(path, 0);
  useLiveMarkdown.setState((s) => ({ [path]: { ...s[path]!, text: Text.of(text.split("\n")) } }));
  const onInlineMedia = vi.fn();
  const onMdxModeChange = vi.fn();
  render(
    <IsolatedMarkdownPreview
      tabId="docs"
      path={path}
      sync
      shown
      mdx
      mdxTrusted={false}
      onInlineMedia={onInlineMedia}
      onMdxModeChange={onMdxModeChange}
      onFailure={onFailure}
    />,
  );
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;

  act(() => report(id, { type: "ready" }));

  const document = vi.mocked(invokeLocal).mock.calls.flatMap(([, args]) => {
    const request = (args as { request: MarkdownPreviewRequest }).request;
    if (request.type !== "update") return [];
    const update = JSON.parse(request.payload) as PreviewUpdate;
    return update.type === "document" ? [update] : [];
  });
  expect(document).toEqual([
    expect.objectContaining({ type: "document", revision: 1, path, sync: true, mdx: true, text }),
  ]);

  act(() => {
    report(id, { type: "mdxMode", live: true });
    report(id, { type: "inlineMedia" });
  });
  expect(onMdxModeChange).not.toHaveBeenCalled();
  expect(onInlineMedia).toHaveBeenCalledOnce();
  expect(onFailure).not.toHaveBeenCalled();
});

it("switches MDX modes without waiting for the previous render or replacing the WebView", () => {
  const path = "/project/guide.mdx";
  const text = "# Guide";
  publishPreviewTop(path, 0);
  useLiveMarkdown.setState((s) => ({ [path]: { ...s[path]!, text: Text.of([text]) } }));
  const onFailure = vi.fn();
  const onMdxModeChange = vi.fn();
  const preview = (liveMdx: boolean) => (
    <IsolatedMarkdownPreview
      tabId="guide"
      path={path}
      sync={false}
      shown
      mdx
      mdxTrusted
      liveMdx={liveMdx}
      onMdxModeChange={onMdxModeChange}
      onFailure={onFailure}
    />
  );
  const view = render(preview(false));
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  act(() => globalThis.openideaMarkdownPreviewReport!(id, { type: "ready" }));

  act(() => globalThis.openideaMarkdownPreviewReport!(id, { type: "mdxMode", live: true }));
  view.rerender(preview(true));
  act(() => globalThis.openideaMarkdownPreviewReport!(id, { type: "mdxMode", live: false }));
  view.rerender(preview(false));

  expect(onMdxModeChange.mock.calls).toEqual([[true], [false]]);
  const requests = vi
    .mocked(invokeLocal)
    .mock.calls.map(([, args]) => args as { id: string; request: MarkdownPreviewRequest });
  expect(requests.filter(({ request }) => request.type !== "update").map(({ request }) => request.type)).toEqual([
    "open",
  ]);
  expect(
    requests.flatMap(({ id: owner, request }) => {
      if (request.type !== "update") return [];
      const message = JSON.parse(request.payload) as PreviewUpdate;
      return message.type === "document"
        ? [{ owner, revision: message.revision, liveMdx: message.liveMdx, text: message.text }]
        : [];
    }),
  ).toEqual([
    { owner: id, revision: 1, liveMdx: false, text },
    { owner: id, revision: 2, liveMdx: true, text },
    { owner: id, revision: 3, liveMdx: false, text },
  ]);
});

it("handles local media requests in trusted Safe Mode without compiling JSX", () => {
  const path = "/project/guide.mdx";
  render(
    <IsolatedMarkdownPreview
      tabId="media"
      path={path}
      sync={false}
      shown
      mdx
      mdxTrusted
      liveMdx={false}
      onFailure={vi.fn()}
    />,
  );
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  const media = { kind: "media", src: "./demo.mp4" } as const;

  act(() => {
    report(id, { type: "mdxRequest", request: 1, operation: { kind: "bundle" } });
    report(id, { type: "mdxRequest", request: 2, operation: media });
  });

  expect(answerIsolatedMdx).toHaveBeenCalledExactlyOnceWith(
    media,
    path,
    expect.any(Function),
    expect.any(Function),
    expect.any(Function),
  );
  expect(vi.mocked(answerIsolatedMdx).mock.calls[0]?.[3]()).toBe(true);
});

it("accepts interactions during an update and advances the queue only for its matching acknowledgment", () => {
  const path = "/project/README.md";
  const filePath = "/project/docs/README.md";
  publishPreviewTop(path, 0);
  const change = (text: string) =>
    useLiveMarkdown.setState((state) => ({ [path]: { ...state[path]!, text: Text.of([text]) } }));
  const updates = () =>
    vi.mocked(invokeLocal).mock.calls.flatMap(([, args]) => {
      const request = (args as { request?: MarkdownPreviewRequest } | undefined)?.request;
      if (request?.type !== "update") return [];
      const payload = JSON.parse(request.payload) as PreviewUpdate;
      return payload.type === "document"
        ? [{ revision: payload.revision, path: payload.path, text: payload.text }]
        : [];
    });
  change("first");
  render(<IsolatedMarkdownPreview tabId="readme" path={path} filePath={filePath} sync shown onFailure={vi.fn()} />);
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => {
    report(id, { type: "ready" });
    change("second");
    report(id, { type: "copy", text: "Visible selection", revision: 1, selection: false });
    report(id, { type: "settled", revision: 0, fences: [] });
  });
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("Visible selection");
  expect(updates()).toEqual([{ revision: 1, path: filePath, text: "first" }]);

  act(() => report(id, { type: "settled", revision: 1, fences: [] }));
  expect(updates()).toEqual([
    { revision: 1, path: filePath, text: "first" },
    { revision: 2, path: filePath, text: "second" },
  ]);
});

it("maps selection and code copies to the current file and rejects stale or invalid ranges", async () => {
  const path = "/project/guide.md";
  publishPreviewTop(path, 0);
  useLiveMarkdown.setState((state) => ({ [path]: { ...state[path]!, text: Text.of(["one", "two", "three"]) } }));
  render(<IsolatedMarkdownPreview tabId="copy" path={path} sync={false} shown onFailure={vi.fn()} />);
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  const copy = { type: "copy", revision: 1, selection: true, text: "two\nthree", from: 2, to: 3 } as const;
  const source = { kind: "file", path, from: 2, to: 3 };
  act(() => {
    report(id, { type: "ready" });
    report(id, { type: "settled", revision: 1, fences: [] });
    report(id, copy);
  });
  expect(copySourceOf("two\n\nthree")).toEqual(source);
  expect(writeClipboardText).not.toHaveBeenCalled();
  for (const invalid of [{ revision: 0 }, { from: 0 }, { to: 4 }, { from: 3 }]) {
    report(id, { ...copy, ...invalid });
    expect(copySourceOf(copy.text)).toBeNull();
  }
  await act(async () => report(id, { ...copy, selection: false }));
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(copy.text);
  expect(copySourceOf(copy.text)).toEqual(source);
});

it("sends gestures to the matching source tab and ignores stale or hidden previews", () => {
  const path = "/project/guide.md";
  const editor = new EditorView({ doc: "one\ntwo\nthree" });
  const scroll = vi.spyOn(markdownLive, "scrollMarkdownSource").mockImplementation(() => {});
  const handle: TextEditorHandle = {
    view: editor,
    tabId: "guide",
    ctx: { doc: 1, path, language: "markdown", uiMode: null, readOnly: false },
  };
  _addEditor(handle);
  const preview = (sync: boolean, shown = true) => (
    <IsolatedMarkdownPreview tabId="guide" path={path} sync={sync} shown={shown} onFailure={vi.fn()} />
  );
  try {
    publishPreviewTop(path, 0);
    useLiveMarkdown.setState((state) => ({ [path]: { ...state[path]!, text: editor.state.doc } }));
    const view = render(preview(true));
    const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
    const report = globalThis.openideaMarkdownPreviewReport!;
    const gesture = { type: "sourceScroll", revision: 1, line: 1.5, atEnd: false } as const;
    act(() => {
      report(id, { type: "ready" });
      report(id, { type: "settled", revision: 1, fences: [] });
      report(id, gesture);
      report(id, { ...gesture, revision: 0 });
      report(id, { type: "selection", revision: 1, text: "two" });
    });
    expect(useLiveMarkdown.getState()[path]?.previewSelection).toBe("two");
    view.rerender(preview(false));
    act(() => {
      report(id, gesture);
      report(id, { type: "sourceClick", revision: 1, line: 2, reveal: false });
    });
    expect(editor.state.selection.main.head).toBe(8);
    view.rerender(preview(true, false));
    report(id, gesture);
    expect(scroll).toHaveBeenCalledExactlyOnceWith(editor, 1.5, false);
  } finally {
    _removeEditor(handle);
    editor.destroy();
  }
});

it("resolves a run request from the current document only while the preview is visible and allowed", async () => {
  const project = useProject.getState();
  const path = "/project/docs/README.md";
  const run = vi.fn();
  const dispose = registerAction({ id: "run.markdownBlock", title: "Run Markdown Code Block", run });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 300, 500));
  const preview = (shown: boolean) => (
    <IsolatedMarkdownPreview tabId="commands" path={path} sync={false} shown={shown} onFailure={vi.fn()} />
  );
  try {
    useProject.setState({
      project: { root: "/project", name: "project", settings: {}, trusted: true, isGit: false },
      settings: null,
    });
    publishPreviewTop(path, 0);
    const text = Text.of(["# Setup", "> ```sh", "> echo first", "> ```", ">", "> ```bash", "> $ echo second", "> ```"]);
    useLiveMarkdown.setState((state) => ({ [path]: { ...state[path]!, text } }));
    const view = render(preview(true));
    const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
    const report = globalThis.openideaMarkdownPreviewReport!;
    const request = { type: "runBlock", revision: 1, line: 1, index: 1, x: 12, y: 30 } as const;
    act(() => {
      report(id, { type: "ready" });
      report(id, { type: "settled", revision: 1, fences: [] });
    });
    await act(() => vi.advanceTimersByTimeAsync(50));
    const forged = { ...request, path: "/other.md", source: "wrong" };
    await act(async () => report(id, forged));
    expect(run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        arg: { path, language: "bash", source: "$ echo second", x: 22, y: 50, confirm: true },
      }),
    );
    run.mockClear();
    await act(async () => {
      report(id, { ...request, revision: 0 });
      report(id, { ...request, index: 2 });
      report(id, { ...request, line: 0 });
    });
    view.rerender(preview(false));
    await act(async () => report(id, request));
    view.rerender(preview(true));
    await act(() => vi.advanceTimersByTimeAsync(50));
    useProject.setState({ project: { ...useProject.getState().project!, trusted: false } });
    await act(async () => report(id, request));
    useProject.setState({
      project: { ...useProject.getState().project!, trusted: true },
      settings: { languages: { markdown: { runCommands: false } } } as never,
    });
    await act(async () => report(id, request));
    expect(run).not.toHaveBeenCalled();
  } finally {
    dispose();
    cleanup();
    useProject.setState(project, true);
  }
});

it("reuses rendered tabs in a trusted project with default Markdown command detection", async () => {
  vi.spyOn(isolated, "supportsIsolatedMarkdownPreview").mockReturnValue(true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 300, 500));
  const project = useProject.getState();
  const modes = useMarkdownModes.getState();
  const paths = ["/project/first.md", "/project/second.md"];
  const tabs = (active: string) =>
    paths.map((path) => (
      <PaneShownProvider key={path} value={path === active}>
        <MarkdownEditor tabId={path} path={path} actionsInTabs>
          <div />
        </MarkdownEditor>
      </PaneShownProvider>
    ));
  const requests = () =>
    vi.mocked(invokeLocal).mock.calls.map(([, args]) => args as { id: string; request: MarkdownPreviewRequest });
  try {
    useProject.setState({
      project: { root: "/project", name: "project", settings: {}, trusted: true, isGit: false },
      settings: null,
    });
    useMarkdownModes.setState({ byTab: { [paths[0]!]: "preview", [paths[1]!]: "preview" } });
    for (const path of paths) publishPreviewTop(path, 0);
    const view = render(tabs(paths[0]!));
    const show = async (path: string) => {
      view.rerender(tabs(path));
      const opened = requests().filter(({ request }) => request.type === "open");
      expect(opened).toHaveLength(1);
      const id = opened[0]!.id;
      act(() => {
        const report = globalThis.openideaMarkdownPreviewReport!;
        report(id, { type: "ready" });
        report(id, { type: "contentReady", revision: 1 });
        report(id, { type: "settled", revision: 1, fences: [] });
      });
      await act(() => vi.advanceTimersByTimeAsync(50));
      vi.mocked(invokeLocal).mockClear();
      return id;
    };
    const first = await show(paths[0]!);
    expect(await show(paths[1]!)).not.toBe(first);
    view.rerender(tabs(paths[0]!));
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(
      requests()
        .filter(({ request }) => request.type === "place")
        .map(({ id }) => id),
    ).toEqual([first]);
    expect(requests().filter(({ request }) => ["open", "close", "update"].includes(request.type))).toEqual([]);
  } finally {
    cleanup();
    useProject.setState(project, true);
    useMarkdownModes.setState(modes, true);
  }
});

it("retains both WebViews and their in-flight renders across a split and closes them with the tabs", async () => {
  const paths = ["/project/README.md", "/project/notes.md"];
  for (const path of paths) publishPreviewTop(path, 0);
  const onFailure = vi.fn();
  const layout = (key: string) => (
    <div key={key}>
      {paths.map((path) => (
        <IsolatedMarkdownPreview key={path} tabId={path} path={path} sync={false} shown onFailure={onFailure} />
      ))}
    </div>
  );
  const requests = () =>
    vi.mocked(invokeLocal).mock.calls.map(([, args]) => args as { id: string; request: MarkdownPreviewRequest });
  const view = render(layout("original"));
  const ids = requests()
    .filter(({ request }) => request.type === "open")
    .map(({ id }) => id);
  expect(ids).toHaveLength(2);
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => {
    for (const id of ids) report(id, { type: "ready" });
    report(ids[0]!, { type: "settled", revision: 1, fences: [] });
  });
  const before = requests().length;
  view.rerender(layout("split"));
  act(() => report(ids[1]!, { type: "settled", revision: 1, fences: [] }));
  await act(() => vi.advanceTimersByTimeAsync(50));

  const after = requests().slice(before);
  expect(after.filter(({ request }) => ["open", "close"].includes(request.type))).toEqual([]);
  expect(
    after.flatMap(({ request }) =>
      request.type === "update" && (JSON.parse(request.payload) as PreviewUpdate).type === "document" ? [request] : [],
    ),
  ).toEqual([]);

  act(() => {
    useLiveMarkdown.setState((state) => ({ [paths[1]!]: { ...state[paths[1]!]!, text: Text.of(["After the move"]) } }));
  });
  const last = requests().at(-1)!;
  expect(last.id).toBe(ids[1]);
  expect(last.request.type).toBe("update");
  if (last.request.type !== "update") throw new Error("Expected a document update");
  expect(JSON.parse(last.request.payload)).toMatchObject({ type: "document", revision: 2, text: "After the move" });

  view.unmount();
  await act(() => vi.runOnlyPendingTimersAsync());
  expect(
    requests()
      .filter(({ request }) => request.type === "close")
      .map(({ id }) => id),
  ).toEqual(ids);
  expect(onFailure).not.toHaveBeenCalled();
});

it("updates scroll sync without reopening the WebView or resending the document", () => {
  const path = "/project/paper.md";
  publishPreviewTop(path, 42);
  useLiveMarkdown.setState((state) => ({ [path]: { ...state[path]!, navSeq: 3, scrollFromPreview: true } }));
  const onFailure = vi.fn();
  const preview = (sync: boolean) => (
    <IsolatedMarkdownPreview tabId="paper" path={path} sync={sync} shown onFailure={onFailure} />
  );
  const view = render(preview(true));
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => report(id, { type: "ready" }));

  vi.mocked(invokeLocal).mockClear();
  view.rerender(preview(false));
  expect(invokeLocal).not.toHaveBeenCalled();
  act(() => report(id, { type: "settled", revision: 1, fences: [] }));
  view.rerender(preview(true));

  expect(
    vi.mocked(invokeLocal).mock.calls.map(([command, args]) => {
      const { id, request } = args as { id: string; request: MarkdownPreviewRequest };
      return { command, id, type: request.type, payload: request.type === "update" && JSON.parse(request.payload) };
    }),
  ).toEqual(
    [false, true].map((sync) => ({
      command: "markdown_preview",
      id,
      type: "update",
      payload: {
        type: "position",
        sync,
        position: {
          topLine: 0,
          sourceAtEnd: false,
          scrollSeq: 0,
          scrollFromPreview: true,
          fontZoom: 0,
          caretLine: 0,
          caretSeq: 0,
          navSeq: 3,
          previewTop: 42,
          previewAnchor: null,
        },
      },
    })),
  );
});
