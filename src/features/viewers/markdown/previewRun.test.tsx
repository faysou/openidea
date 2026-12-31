import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorContributions, type EditorDocContext } from "@/editor/api";
import * as actions from "@/platform/actions";
import { useProject } from "@/platform/project";
import { registerMarkdownLiveSource, useLiveMarkdown } from "./live";
import { MarkdownEditor, MarkdownPreview } from "./MarkdownEditor";
import * as isolated from "./isolatedPreview";
import { useMarkdownModes } from "./modes";

const path = "/p/docs/README.md";
const ctx: EditorDocContext = { doc: 1, path, language: "markdown", uiMode: null, readOnly: false };

describe("Markdown preview run button", () => {
  const disposers: Array<() => void> = [];
  let view: EditorView;

  beforeEach(() => {
    disposers.push(registerMarkdownLiveSource());
    const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
    view = new EditorView({
      state: EditorState.create({
        doc: ["# Run", "```sh", "$ echo hi # note", "echo there", "```", "```python", "print(1)", "```"].join("\n"),
        extensions: [live.extensions(ctx)],
      }),
    });
    useProject.setState({
      project: { root: "/p", name: "p", settings: {}, trusted: true, isGit: false },
      settings: { languages: { markdown: { runCommands: true, commandDirectory: "project" } } } as never,
    });
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
  });

  afterEach(() => {
    cleanup();
    view.destroy();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    useLiveMarkdown.setState({}, true);
    useProject.setState({ project: null, settings: null });
    vi.restoreAllMocks();
  });

  const open = () =>
    render(
      <MarkdownEditor path={path} tabId="t">
        <div />
      </MarkdownEditor>,
    );

  it("shows ▶ only on shell blocks and runs the block with parsed commands", async () => {
    const executed = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
    open();
    const run = await screen.findByRole("button", { name: "Run in Terminal" });
    expect(screen.getAllByRole("button", { name: "Run in Terminal" })).toHaveLength(1);
    expect(run.parentElement!.querySelectorAll("button")).toHaveLength(2);
    expect(run.parentElement!.querySelector("button")).toHaveAttribute("aria-label", "Copy Code");
    fireEvent.click(run);
    await waitFor(() =>
      expect(executed).toHaveBeenCalledWith("run.markdownBlock", {
        language: "sh",
        source: "$ echo hi # note\necho there",
        path,
        x: 0,
        y: 0,
      }),
    );
  });

  it.each([false, true])("reports only the clicked fence in the separate preview (split: %s)", async (sync) => {
    useProject.setState({ project: null });
    const report = vi.spyOn(isolated, "reportPreview").mockResolvedValue(undefined);
    const execute = vi.spyOn(actions, "executeAction");
    const preview = (revision?: number) => (
      <MarkdownPreview
        path={path}
        tabId="isolated"
        sync={sync}
        nativeRevision={revision}
        nativeRunCommands={revision !== undefined}
      />
    );
    const view = render(preview(7));
    fireEvent.click(await screen.findByRole("button", { name: "Run in Terminal" }));
    expect(report).toHaveBeenCalledWith({ type: "runBlock", revision: 7, line: 1, index: 0, x: 0, y: 0 });
    expect(execute).not.toHaveBeenCalled();
    view.rerender(preview());
    expect(screen.queryByRole("button", { name: "Run in Terminal" })).toBeNull();
  });

  it("reports source lines for native selection and code copies independently of command execution", async () => {
    const report = vi.spyOn(isolated, "reportPreview").mockResolvedValue(undefined);
    render(<MarkdownPreview path={path} tabId="isolated" sync={false} nativeRevision={7} nativeRunCommands={false} />);
    const button = (await screen.findAllByRole("button", { name: "Copy Code" }))[0]!;
    const code = button.parentElement!.querySelector("code")!;
    const range = document.createRange();
    range.selectNodeContents(code);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.copy(code);
    fireEvent.click(button);
    selection.removeAllRanges();
    expect(report).toHaveBeenCalledWith({
      type: "copy",
      revision: 7,
      selection: true,
      text: code.textContent,
      from: 3,
      to: 4,
    });
    expect(report).toHaveBeenCalledWith({
      type: "copy",
      revision: 7,
      selection: false,
      text: "$ echo hi # note\necho there",
      from: 3,
      to: 4,
    });
  });

  it("hides ▶ when running from Markdown is off or the project is not trusted", async () => {
    useProject.setState({ settings: { languages: { markdown: { runCommands: false } } } as never });
    open();
    expect(await screen.findByRole("heading", { name: "Run" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Run in Terminal" })).toBeNull();
    cleanup();
    useProject.setState({
      project: { root: "/p", name: "p", settings: {}, trusted: false, isGit: false },
      settings: { languages: { markdown: { runCommands: true, commandDirectory: "project" } } } as never,
    });
    open();
    expect(await screen.findByRole("heading", { name: "Run" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Run in Terminal" })).toBeNull();
  });
});
