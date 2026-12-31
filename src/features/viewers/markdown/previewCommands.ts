import { isRenderedFence, parseMarkdownBlocks, sanitizePreviewHtml } from "./render";

export function fenceLanguage(code: HTMLElement): string | null {
  return [...code.classList].find((name) => name.startsWith("language-"))?.slice("language-".length) ?? null;
}

function fences(block: ParentNode) {
  return Array.from(block.querySelectorAll<HTMLElement>("pre > code")).filter((code) =>
    isRenderedFence(code.parentElement!),
  );
}

export function fenceLocation(pre: HTMLElement) {
  const block = pre.closest<HTMLElement>("[data-preview-blocks] > [data-line]");
  if (!block) return;
  return { line: Number(block.dataset.line), index: fences(block).findIndex((code) => code.parentElement === pre) };
}

// The child supplies a location. Resolve the command from the editor's document only on click.
export function commandAt(source: string, line: number, index: number) {
  const block = parseMarkdownBlocks(source).find((block) => block.line === line);
  if (!block) return;
  const template = document.createElement("template");
  template.innerHTML = sanitizePreviewHtml(block.html);
  const code = fences(template.content)[index];
  if (!code) return;
  return { language: fenceLanguage(code), source: (code.textContent ?? "").replace(/\n+$/, "") };
}
