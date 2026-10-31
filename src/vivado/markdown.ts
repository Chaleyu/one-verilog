import type { VivadoCommand } from "./types";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function isSectionHeading(line: string): boolean {
  return /^(Description|Syntax|Usage|Categories|Returns|Arguments|Examples|See Also|描述|语法|用法|类别|返回值|参数|示例|参见):\s*$/u
    .test(line.trim());
}

function seeAlsoCommand(line: string): string | undefined {
  const match = /^\s*[*+-]\s+([a-zA-Z0-9_]+)\s*$/.exec(line);
  return match?.[1];
}

export function renderVivadoHelpBody(
  text: string,
  commandName: string,
  knownCommands: ReadonlySet<string>,
): string {
  const normalized = text.replaceAll("\r\n", "\n").trim();
  const withoutTitle = normalized.startsWith(`${commandName}\n`)
    ? normalized.slice(commandName.length).trim()
    : normalized;
  const lines = withoutTitle.split("\n");
  const output: string[] = [];
  let inSeeAlso = false;
  let inPreformatted = false;

  const closePreformatted = (): void => {
    if (inPreformatted) {
      output.push("</pre>");
      inPreformatted = false;
    }
  };

  for (const line of lines) {
    if (isSectionHeading(line)) {
      closePreformatted();
      inSeeAlso = /^(See Also|参见):\s*$/u.test(line.trim());
      output.push(`<h3>${escapeHtml(line.trim().slice(0, -1))}</h3>`);
      if (inSeeAlso) output.push("<ul class=\"see-also\">");
      continue;
    }

    const linkedCommand = inSeeAlso ? seeAlsoCommand(line) : undefined;
    if (linkedCommand) {
      output.push(
        knownCommands.has(linkedCommand)
          ? `<li><button type="button" class="command-link" data-command="${escapeHtml(linkedCommand)}">${escapeHtml(linkedCommand)}</button></li>`
          : `<li>${escapeHtml(linkedCommand)}</li>`,
      );
      continue;
    }

    if (inSeeAlso) {
      output.push(`<li class="raw-see-also">${escapeHtml(line)}</li>`);
      continue;
    }
    if (!inPreformatted) {
      output.push("<pre class=\"help-text\">");
      inPreformatted = true;
    }
    output.push(escapeHtml(line));
  }

  closePreformatted();
  if (inSeeAlso) output.push("</ul>");
  return output.join("\n");
}

export interface VivadoHelpDocumentModel {
  readonly title: string;
  readonly bodyHtml: string;
  readonly language: "en" | "zh-cn";
  readonly languageLabel: string;
  readonly toggleLabel?: string;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly versionLabel: string;
  readonly emptyMessage?: string;
}

export function createHelpDocumentModel(options: {
  readonly command?: VivadoCommand;
  readonly helpText?: string;
  readonly language: "en" | "zh-cn";
  readonly knownCommands: ReadonlySet<string>;
  readonly translationAvailable: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}): VivadoHelpDocumentModel {
  if (!options.command || !options.helpText) {
    return {
      title: options.language === "zh-cn"
        ? "Vivado 命令帮助"
        : "Vivado command help",
      bodyHtml: "",
      language: options.language,
      languageLabel: options.language === "zh-cn" ? "中文来源" : "English source",
      canGoBack: options.canGoBack,
      canGoForward: options.canGoForward,
      versionLabel: "Vivado 2024.2 data baseline",
      emptyMessage: options.language === "zh-cn"
        ? "将光标放在命令上，或在命令上执行“显示 Vivado 帮助”。"
        : "Place the cursor on a command, or run Show Vivado Help on a command.",
    };
  }
  const bodyHtml = renderVivadoHelpBody(
    options.helpText,
    options.command.name,
    options.knownCommands,
  );
  return {
    title: options.command.name,
    bodyHtml,
    language: options.language,
    languageLabel: options.language === "zh-cn"
      ? "中文来源"
      : "English source",
    ...(options.translationAvailable
      ? {
        toggleLabel: options.language === "zh-cn"
          ? "Show English source"
          : "显示中文来源",
      }
      : {}),
    canGoBack: options.canGoBack,
    canGoForward: options.canGoForward,
    versionLabel: "Vivado 2024.2 data baseline",
  };
}

export function renderVivadoHelpHtml(
  model: VivadoHelpDocumentModel,
  nonce: string,
): string {
  const empty = model.emptyMessage
    ? `<p class="empty">${escapeHtml(model.emptyMessage)}</p>`
    : "";
  return `<!DOCTYPE html>
<html lang="${model.language === "zh-cn" ? "zh-CN" : "en"}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <title>${escapeHtml(model.title)}</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      padding: 0 16px 24px;
      color: var(--vscode-foreground);
      background: var(--vscode-panel-background);
      font-family: var(--vscode-font-family);
    }
    header {
      position: sticky;
      top: 0;
      z-index: 1;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 0;
      background: var(--vscode-panel-background);
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    h1 {
      flex: 1;
      margin: 0;
      overflow: hidden;
      color: var(--vscode-foreground);
      font-size: 16px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    button {
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 2px;
      font: inherit;
    }
    button:hover:not(:disabled) {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    button:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 2px;
    }
    button:disabled { opacity: .5; }
    .history { min-width: 32px; padding: 3px 8px; }
    .language { padding: 3px 8px; }
    .meta {
      margin: 10px 0 0;
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }
    h3 {
      margin: 18px 0 6px;
      padding-bottom: 4px;
      border-bottom: 1px solid var(--vscode-panel-border);
      font-size: 13px;
    }
    .help-text {
      margin: 0;
      overflow-x: auto;
      color: var(--vscode-editor-foreground);
      font-family: var(--vscode-editor-font-family);
      font-size: var(--vscode-editor-font-size);
      white-space: pre-wrap;
    }
    .see-also {
      margin: 4px 0 12px;
      padding-left: 22px;
    }
    .command-link {
      padding: 0;
      color: var(--vscode-textLink-foreground);
      background: transparent;
      border: 0;
      text-align: left;
    }
    .command-link:hover { text-decoration: underline; }
    .raw-see-also { color: var(--vscode-descriptionForeground); }
    .empty { margin-top: 24px; color: var(--vscode-descriptionForeground); }
  </style>
</head>
<body>
  <header>
    <button id="back" class="history" type="button" title="Back" aria-label="Back" ${model.canGoBack ? "" : "disabled"}>←</button>
    <button id="forward" class="history" type="button" title="Forward" aria-label="Forward" ${model.canGoForward ? "" : "disabled"}>→</button>
    <h1>${escapeHtml(model.title)}</h1>
    ${model.toggleLabel
      ? `<button id="language" class="language" type="button">${escapeHtml(model.toggleLabel)}</button>`
      : ""}
  </header>
  <p class="meta">${escapeHtml(model.versionLabel)} · ${escapeHtml(model.languageLabel)}</p>
  ${empty}
  ${model.bodyHtml}
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('back')?.addEventListener('click', () => vscode.postMessage({ type: 'back' }));
    document.getElementById('forward')?.addEventListener('click', () => vscode.postMessage({ type: 'forward' }));
    document.getElementById('language')?.addEventListener('click', () => vscode.postMessage({ type: 'toggleLanguage' }));
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('[data-command]') : null;
      const command = target?.getAttribute('data-command');
      if (command) vscode.postMessage({ type: 'navigate', command });
    });
  </script>
</body>
</html>`;
}
