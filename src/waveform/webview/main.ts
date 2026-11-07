import {
  parseHostMessage,
  matchesWaveformDocumentIdentity,
  type HostPngRequestMessage,
  type HostRenderMessage,
  type WaveformDocumentIdentity,
  type WaveformColorTheme,
  type WaveformDiagnosticView,
  type WaveformSkin,
  type WebviewClipboardResultMessage,
  type WebviewSvaRequestMessage,
  type WebviewToHostMessage,
} from "../host/protocol";
import type { JsonObject } from "../model";

declare function acquireVsCodeApi(): VsCodeApi;

interface VsCodeApi {
  postMessage(message: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

interface SkinModule {
  readonly default: readonly unknown[];
}

interface WavedromModule {
  readonly version: string;
  readonly onml: {
    stringify(value: readonly unknown[]): string;
  };
  renderAny(
    index: number,
    source: JsonObject,
    waveSkin: Readonly<Record<string, readonly unknown[]>>,
    notFirstSignal?: boolean,
  ): readonly unknown[];
}

interface RenderState extends WaveformDocumentIdentity {
  readonly uri: string;
  readonly version: number;
  readonly requestId: string;
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly colorTheme: WaveformColorTheme;
  readonly skin: WaveformSkin;
}

interface ElementIds {
  readonly status: HTMLElement;
  readonly view: HTMLElement;
  readonly documentName: HTMLElement;
  readonly documentVersion: HTMLElement;
  readonly live: HTMLButtonElement;
  readonly liveLabel: HTMLElement;
  readonly skin: HTMLSelectElement;
  readonly diagnostics: HTMLOListElement;
  readonly diagnosticCount: HTMLElement;
  readonly refresh: HTMLButtonElement;
  readonly exportPng: HTMLButtonElement;
  readonly exportSvg: HTMLButtonElement;
  readonly copyImage: HTMLButtonElement;
  readonly generateSva: HTMLButtonElement;
}

const vscode = acquireVsCodeApi();
const wavedrom = require("wavedrom") as WavedromModule;
const skins: Readonly<Record<string, readonly unknown[]>> = {
  default: (require("wavedrom/skins/default.js") as SkinModule).default,
  narrow: (require("wavedrom/skins/narrow.js") as SkinModule).default,
  narrower: (require("wavedrom/skins/narrower.js") as SkinModule).default,
  narrowerer: (require("wavedrom/skins/narrowerer.js") as SkinModule).default,
};
const root = requiredElement(document.documentElement, HTMLElement);
const ids: ElementIds = {
  status: requiredElement(document.getElementById("status"), HTMLElement),
  view: requiredElement(document.getElementById("view"), HTMLElement),
  documentName: requiredElement(document.getElementById("document-name"), HTMLElement),
  documentVersion: requiredElement(document.getElementById("document-version"), HTMLElement),
  live: requiredElement(document.getElementById("live"), HTMLButtonElement),
  liveLabel: requiredElement(document.getElementById("live-label"), HTMLElement),
  skin: requiredElement(document.getElementById("skin"), HTMLSelectElement),
  diagnostics: requiredElement(document.getElementById("diagnostics"), HTMLOListElement),
  diagnosticCount: requiredElement(
    document.getElementById("diagnostic-count"),
    HTMLElement,
  ),
  refresh: requiredElement(document.getElementById("refresh"), HTMLButtonElement),
  exportPng: requiredElement(document.getElementById("export-png"), HTMLButtonElement),
  exportSvg: requiredElement(document.getElementById("export-svg"), HTMLButtonElement),
  copyImage: requiredElement(document.getElementById("copy-image"), HTMLButtonElement),
  generateSva: requiredElement(
    document.getElementById("generate-sva"),
    HTMLButtonElement,
  ),
};

let boundUri: string | undefined;
let currentVersion = -1;
let currentGeneration = 0;
let renderState: RenderState | undefined;
let testMode = false;
let canGenerateSva = false;
let documentOpen = true;
let pendingSvaDeliveryDelayMs = 0;
let pendingDocumentDeliveryDelayMs = 0;
let pendingSvaRequest: {
  readonly requestId: string;
  readonly uri: string;
  readonly version: number;
  readonly generation: number;
} | undefined;

ids.refresh.addEventListener("click", () => postDocumentAction("refresh"));
ids.live.addEventListener("click", () => postDocumentAction("toggle-live"));
ids.skin.addEventListener("change", sendOptions);
ids.exportPng.addEventListener("click", () => requestExport("png"));
ids.exportSvg.addEventListener("click", () => requestExport("svg"));
ids.copyImage.addEventListener("click", (event) => void copyImage(event));
ids.generateSva.addEventListener("click", requestSva);

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const message = parseHostMessage(event.data);
  if (!message) {
    console.warn("Ignored an invalid waveform host message (including missing binding identity).");
    return;
  }
  switch (message.type) {
    case "render":
      void render(message);
      break;
    case "document-state":
      if (message.generation < currentGeneration) break;
      if (message.generation > currentGeneration && message.state === "open") {
        boundUri = message.uri;
        currentGeneration = message.generation;
        currentVersion = message.version;
      }
      if (message.uri === boundUri && message.generation === currentGeneration
        && message.version >= currentVersion) {
        if (message.state === "open") {
          currentVersion = message.version;
          ids.documentVersion.textContent = `v${String(message.version)}`;
          if (pendingSvaRequest
            && (pendingSvaRequest.generation !== currentGeneration
              || pendingSvaRequest.uri !== message.uri
              || pendingSvaRequest.version !== currentVersion)) {
            pendingSvaRequest = undefined;
            ids.generateSva.removeAttribute("aria-busy");
          }
        }
        setStatus(
          message.state === "open"
            ? `Document open at version ${String(message.version ?? 0)}.`
            : "The source document was closed. The last valid render is preserved.",
        );
        if (message.state === "closed") ids.live.disabled = true;
        else ids.live.disabled = false;
        documentOpen = message.state === "open";
        setBusy(false);
      }
      break;
    case "png-request":
      if (matchesCurrentDocument(message)) void sendPng(message);
      break;
    case "export-status":
      if (!matchesCurrentDocument(message)) break;
      setStatus(message.message, message.ok ? "info" : "error");
      break;
    case "sva-result":
      if (!matchesCurrentDocument(message)) {
        break;
      }
      if (pendingSvaRequest
        && pendingSvaRequest.requestId !== message.requestId) {
        break;
      }
      pendingSvaRequest = undefined;
      ids.generateSva.removeAttribute("aria-busy");
      ids.generateSva.disabled = !canGenerateSva;
      setStatus(
        message.preview
          ? `${message.message}\n${message.preview}`
          : message.message,
        message.ok ? "info" : "error",
      );
      break;
    case "test-click":
      if (testMode && matchesCurrentDocument(message)) {
        const button = message.action === "copy-image"
          ? ids.copyImage
          : message.action === "export-png"
            ? ids.exportPng
            : message.action === "export-svg"
              ? ids.exportSvg
              : ids.generateSva;
        const svaDeliveryDelayMs = message.action === "generate-sva"
          ? message.svaDeliveryDelayMs ?? 0
          : 0;
        const deliveryDelayMs = message.deliveryDelayMs ?? 0;
        pendingSvaDeliveryDelayMs =
          message.action === "generate-sva"
            ? svaDeliveryDelayMs
            : 0;
        pendingDocumentDeliveryDelayMs = deliveryDelayMs;
        const revealButton = message.action === "reveal"
          ? ids.diagnostics.querySelector<HTMLButtonElement>("button.diagnostic")
          : undefined;
        const actionButton = message.action === "reveal"
          ? revealButton
          : button;
        const clicked = !actionButton?.disabled
          && actionButton?.hidden !== true
          && actionButton !== undefined;
        actionButton?.click();
        post({
          type: "test-click-result",
          action: message.action,
          clicked,
          disabled: actionButton?.disabled ?? true,
          hidden: actionButton?.hidden ?? true,
          canGenerateSva,
          testMode,
          uri: boundUri ?? "",
          version: currentVersion,
          generation: currentGeneration,
          ...(svaDeliveryDelayMs > 0 ? { svaDeliveryDelayMs } : {}),
          ...(deliveryDelayMs > 0 ? { deliveryDelayMs } : {}),
        });
      }
      break;
  }
});

post({ type: "ready" });

async function render(message: HostRenderMessage): Promise<void> {
  if (message.generation < currentGeneration
    || (message.generation === currentGeneration
      && (message.uri !== boundUri || message.version < currentVersion))) return;
  currentGeneration = message.generation;
  boundUri = message.uri;
  currentVersion = message.version;
  if (pendingSvaRequest
    && (pendingSvaRequest.generation !== currentGeneration
      || pendingSvaRequest.uri !== boundUri
      || pendingSvaRequest.version !== currentVersion)) {
    pendingSvaRequest = undefined;
    ids.generateSva.removeAttribute("aria-busy");
  }
  testMode = message.testMode;
  canGenerateSva = message.canGenerateSva;
  ids.documentName.textContent = message.fileName;
  ids.documentVersion.textContent = `v${String(message.version)}`;
  ids.skin.value = message.skin;
  ids.liveLabel.textContent = "Live";
  ids.live.setAttribute(
    "aria-label",
    message.live
      ? "Disable live waveform updates"
      : "Enable live waveform updates",
  );
  ids.live.title = message.live
    ? "Disable live waveform updates"
    : "Enable live waveform updates";
  ids.live.setAttribute("aria-pressed", String(message.live));
  ids.generateSva.hidden = !canGenerateSva;
  ids.generateSva.disabled = !canGenerateSva;
  ids.generateSva.title = canGenerateSva
    ? "Generate an SVA preview"
    : "SVA integration is not connected yet";
  applyTheme(message.colorTheme);
  renderDiagnostics(message.diagnostics, {
    uri: message.uri,
    version: message.version,
    generation: message.generation,
  });
  documentOpen = true;
  setBusy(true);
  if (!message.source) {
    renderState = undefined;
    ids.view.replaceChildren(emptyState("Fix the JWave source to render a waveform."));
    const error = message.diagnostics[0]?.message ?? "No renderable source.";
    setStatus(error, "error");
    post({
      type: "render-error",
      requestId: message.requestId,
      uri: message.uri,
      version: message.version,
      generation: message.generation,
      message: error,
    });
    setBusy(false);
    return;
  }

  try {
    const effectiveSkin = resolveSkin(message.skin);
    const source = structuredClone(message.source) as Record<string, unknown>;
    const config = source.config !== null
      && typeof source.config === "object"
      && !Array.isArray(source.config)
      ? source.config as Record<string, unknown>
      : {};
    source.config = { ...config, skin: effectiveSkin };
    const rawSvg = wavedrom.onml.stringify(
      wavedrom.renderAny(0, source as JsonObject, skins, false),
    );
    const sanitizedTheme = sanitizeSvg(rawSvg, message.colorTheme);
    const wrapper = document.createElement("div");
    wrapper.innerHTML = sanitizedTheme.svg;
    const svgElement = wrapper.querySelector("svg");
    if (!(svgElement instanceof SVGSVGElement) || svgElement.childElementCount === 0) {
      throw new Error("WaveDrom did not produce a non-empty SVG.");
    }
    svgElement.setAttribute("role", "img");
    svgElement.setAttribute("aria-label", `Waveform for ${message.fileName}`);
    const box = svgElement.getBBox();
    const width = Math.max(
      1,
      Math.ceil(Number(svgElement.getAttribute("width")) || box.width || 1),
    );
    const height = Math.max(
      1,
      Math.ceil(Number(svgElement.getAttribute("height")) || box.height || 1),
    );
    const sanitized = new XMLSerializer().serializeToString(svgElement);
    ids.view.replaceChildren(svgElement);
    await document.fonts.ready;
    if (!matchesCurrentDocument(message) || !documentOpen) return;
    const iconElements = [
      ...ids.view.ownerDocument.querySelectorAll<HTMLElement>(".actions .codicon"),
    ];
    const iconGlyphCount = iconElements.filter((element) => {
      const glyph = getComputedStyle(element, "::before");
      return getComputedStyle(element).fontFamily.includes("codicon")
        && glyph.content !== "none"
        && glyph.content !== "normal"
        && glyph.content !== '""';
    }).length;
    renderState = {
      uri: message.uri,
      version: message.version,
      generation: message.generation,
      requestId: message.requestId,
      svg: sanitized,
      width,
      height,
      colorTheme: message.colorTheme,
      skin: message.skin,
    };
    const toolbar = ids.view.ownerDocument.querySelector<HTMLElement>(".toolbar");
    const actions = ids.view.ownerDocument.querySelector<HTMLElement>(".actions");
    if (!toolbar || !actions) throw new Error("Waveform layout controls are missing.");
    const viewportWidth = ids.view.ownerDocument.documentElement.clientWidth;
    const toolbarRect = toolbar.getBoundingClientRect();
    const actionsRect = actions.getBoundingClientRect();
    const layout = {
      viewportWidth,
      viewportHeight: ids.view.ownerDocument.documentElement.clientHeight,
      toolbarHeight: toolbarRect.height,
      actionsTop: actionsRect.top,
      actionsRight: actionsRect.right,
      statusTop: ids.status.getBoundingClientRect().top,
      viewTop: ids.view.getBoundingClientRect().top,
      bodyScrollWidth: ids.view.ownerDocument.body.scrollWidth,
    };
    if (layout.bodyScrollWidth > viewportWidth + 1
      || layout.actionsRight > viewportWidth + 1) {
      throw new Error("Waveform controls overflow the Webview viewport.");
    }
    setStatus(
      `${message.live ? "Live preview" : "Manual preview"} rendered at ${String(width)} by ${String(height)} pixels.`,
    );
    setBusy(false);
    post({
      type: "rendered",
      requestId: message.requestId,
      uri: message.uri,
      version: message.version,
      generation: message.generation,
      live: message.live,
      svg: sanitized,
      width,
      height,
      skin: message.skin,
      colorTheme: message.colorTheme,
      waveDromVersion: wavedrom.version,
      toolbarIcons: ids.view.ownerDocument.querySelectorAll(
        ".actions .codicon",
      ).length,
      labelledControls: ids.view.ownerDocument.querySelectorAll(
        "button[title][aria-label],select[aria-label]",
      ).length,
      iconFontLoaded: document.fonts.check("16px codicon"),
      iconGlyphCount,
      backgroundTransparent: sanitizedTheme.backgroundTransparent,
      contrastRatio: sanitizedTheme.contrastRatio,
      layout,
    });
  } catch (error) {
    if (!matchesCurrentDocument(message) || !documentOpen) return;
    renderState = undefined;
    const text = error instanceof Error ? error.message : String(error);
    ids.view.replaceChildren(emptyState(text));
    setStatus(`Render failed: ${text}`, "error");
    setBusy(false);
    post({
      type: "render-error",
      requestId: message.requestId,
      uri: message.uri,
      version: message.version,
      generation: message.generation,
      message: text,
    });
  }
}

function renderDiagnostics(
  diagnostics: readonly WaveformDiagnosticView[],
  identity: WaveformDocumentIdentity,
): void {
  ids.diagnosticCount.textContent = String(diagnostics.length);
  ids.diagnostics.replaceChildren(...diagnostics.map((diagnostic) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "diagnostic";
    button.dataset.severity = diagnostic.severity;
    button.title = "Reveal this location in the JWave source";
    const marker = document.createElement("span");
    marker.className = "diagnostic-marker";
    marker.setAttribute("aria-hidden", "true");
    const copy = document.createElement("span");
    copy.className = "diagnostic-copy";
    const message = document.createElement("strong");
    message.textContent = diagnostic.message;
    const pointer = document.createElement("span");
    pointer.className = "diagnostic-pointer";
    pointer.textContent = diagnostic.pointer || "/";
    copy.append(message, pointer);
    button.append(marker, copy);
    button.addEventListener("click", () => {
      const message = {
        type: "reveal" as const,
        pointer: diagnostic.pointer,
        ...identity,
      };
      const delay = consumeDocumentDeliveryDelay();
      if (delay > 0) window.setTimeout(() => post(message), delay);
      else post(message);
    });
    item.append(button);
    return item;
  }));
}

function sendOptions(): void {
  const skin = ids.skin.value as WaveformSkin;
  const identity = currentDocumentIdentity();
  if (identity) post({ type: "options-changed", skin, ...identity });
}

function applyTheme(colorTheme: WaveformColorTheme): void {
  root.dataset.colorTheme = colorTheme;
}

function requestExport(format: "png" | "svg"): void {
  const identity = currentRenderIdentity();
  if (!identity) {
    setStatus("Render the waveform before exporting it.", "error");
    return;
  }
  setStatus(`Choose a destination for the ${format.toUpperCase()} file.`);
  const message = {
    type: "export-request",
    requestId: requestId(),
    format,
    ...identity,
  } as const;
  const delay = consumeDocumentDeliveryDelay();
  if (delay > 0) window.setTimeout(() => post(message), delay);
  else post(message);
}

async function sendPng(request: HostPngRequestMessage): Promise<void> {
  const owner = currentRenderIdentity();
  try {
    if (!owner
      || owner.uri !== request.uri
      || !matchesWaveformDocumentIdentity(owner, request)) {
      throw new Error("The waveform document changed before PNG generation.");
    }
    const canvas = await renderCanvas(owner);
    const blob = await canvasBlob(canvas);
    post({
      type: "png-result",
      requestId: request.requestId,
      uri: request.uri,
      version: request.version,
      generation: request.generation,
      ok: true,
      data: await dataUrlBase64(blob),
      width: canvas.width,
      height: canvas.height,
    });
  } catch (error) {
    post({
      type: "png-result",
      requestId: request.requestId,
      uri: request.uri,
      version: request.version,
      generation: request.generation,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function copyImage(click: MouseEvent): Promise<void> {
  const owner = currentDocumentIdentity();
  const deliveryDelay = consumeDocumentDeliveryDelay();
  ids.copyImage.disabled = true;
  ids.copyImage.setAttribute("aria-busy", "true");
  ids.copyImage.title = "Copying waveform image";
  ids.copyImage.setAttribute("aria-label", "Copying waveform image");
  if (!owner) {
    const message = "Could not copy waveform image: No current waveform is available.";
    setStatus(message, "error");
    finishClipboardAction();
    return;
  }
  try {
    const trustedClick = click.isTrusted;
    const userActivation = navigator.userActivation?.isActive === true;
    if (!trustedClick || !userActivation) {
      throw new Error(
        "Image clipboard requires a focused, trusted user click.",
      );
    }
    if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
      throw new Error("Image clipboard access is unavailable in this Webview.");
    }
    const canvasPromise = renderCanvas(owner);
    const blobPromise = canvasPromise.then((canvas) => canvasBlob(canvas));
    if (!matchesCurrentDocument(owner)) {
      throw new Error(
        "The waveform document changed before clipboard write.",
      );
    }
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": blobPromise }),
    ]);
    const canvas = await canvasPromise;
    const message = `Waveform image copied (${String(canvas.width)} by ${String(canvas.height)} pixels).`;
    if (matchesCurrentDocument(owner)) setStatus(message);
    postClipboardResult(owner, {
      ok: true,
      message,
      width: canvas.width,
      height: canvas.height,
      trustedClick,
      userActivation,
    }, deliveryDelay);
  } catch (error) {
    const message = `Could not copy waveform image: ${error instanceof Error ? error.message : String(error)}`;
    if (matchesCurrentDocument(owner)) setStatus(message, "error");
    postClipboardResult(owner, { ok: false, message }, deliveryDelay);
  } finally {
    if (matchesCurrentDocument(owner)) finishClipboardAction();
  }
}

function postClipboardResult(
  owner: WaveformDocumentIdentity,
  result: Omit<WebviewClipboardResultMessage, "type" | keyof WaveformDocumentIdentity>,
  delay: number,
): void {
  const message: WebviewClipboardResultMessage = {
    type: "clipboard-result",
    uri: owner.uri,
    version: owner.version,
    generation: owner.generation,
    ...result,
  };
  if (delay > 0) window.setTimeout(() => post(message), delay);
  else post(message);
}

function finishClipboardAction(): void {
  ids.copyImage.disabled = !documentOpen;
  ids.copyImage.removeAttribute("aria-busy");
  ids.copyImage.title = "Copy waveform image";
  ids.copyImage.setAttribute("aria-label", "Copy waveform image");
}

function currentDocumentIdentity(): WaveformDocumentIdentity | undefined {
  return boundUri && currentVersion >= 0
    ? { uri: boundUri, version: currentVersion, generation: currentGeneration }
    : undefined;
}

function currentRenderIdentity(): WaveformDocumentIdentity | undefined {
  const identity = currentDocumentIdentity();
  return identity
    && renderState?.uri === identity.uri
    && matchesWaveformDocumentIdentity(renderState, identity)
    ? identity
    : undefined;
}

function matchesCurrentDocument(identity: WaveformDocumentIdentity): boolean {
  const current = currentDocumentIdentity();
  return current !== undefined && matchesWaveformDocumentIdentity(identity, current);
}

function consumeDocumentDeliveryDelay(): number {
  const delay = pendingDocumentDeliveryDelayMs;
  pendingDocumentDeliveryDelayMs = 0;
  return delay;
}

async function renderCanvas(
  owner: WaveformDocumentIdentity,
): Promise<HTMLCanvasElement> {
  const snapshot = renderState;
  if (!snapshot
    || snapshot.uri !== owner.uri
    || !matchesWaveformDocumentIdentity(snapshot, owner)) {
    throw new Error("The rendered waveform no longer matches its document.");
  }
  const svgBlob = new Blob([snapshot.svg], { type: "image/svg+xml" });
  const objectUrl = URL.createObjectURL(svgBlob);
  try {
    const image = await loadImage(objectUrl);
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(32_767, snapshot.width * scale);
    canvas.height = Math.min(32_767, snapshot.height * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas 2D is unavailable.");
    context.fillStyle = themePalette(snapshot.colorTheme).background;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function requestSva(): void {
  if (!canGenerateSva) {
    setStatus("SVA integration is not connected yet.", "error");
    return;
  }
  if (!boundUri || currentVersion < 0) {
    setStatus("Render the waveform before generating SVA.", "error");
    return;
  }
  ids.generateSva.disabled = true;
  const svaRequestId = requestId();
  pendingSvaRequest = {
    requestId: svaRequestId,
    uri: boundUri,
    version: currentVersion,
    generation: currentGeneration,
  };
  ids.generateSva.setAttribute("aria-busy", "true");
  const message: WebviewSvaRequestMessage = {
    type: "sva-request",
    requestId: svaRequestId,
    uri: boundUri,
    version: currentVersion,
    generation: currentGeneration,
  };
  const deliveryDelay = pendingSvaDeliveryDelayMs;
  pendingSvaDeliveryDelayMs = 0;
  if (deliveryDelay > 0) {
    window.setTimeout(() => post(message), deliveryDelay);
  } else {
    post(message);
  }
}

function setBusy(busy: boolean): void {
  ids.refresh.title = busy ? "Rendering waveform" : "Refresh waveform";
  ids.refresh.setAttribute(
    "aria-label",
    busy ? "Rendering waveform" : "Refresh waveform",
  );
  ids.refresh.disabled = busy || !documentOpen;
  ids.live.disabled = busy || !documentOpen;
  ids.skin.disabled = busy || !documentOpen;
  ids.exportPng.disabled = busy || !documentOpen;
  ids.exportSvg.disabled = busy || !documentOpen;
  ids.copyImage.disabled = busy || !documentOpen;
  ids.generateSva.disabled = busy
    || !documentOpen
    || !canGenerateSva
    || pendingSvaRequest !== undefined;
  root.setAttribute("aria-busy", String(busy));
}

function setStatus(message: string, kind: "info" | "error" = "info"): void {
  ids.status.textContent = message;
  ids.status.dataset.kind = kind;
}

function postDocumentAction(type: "refresh" | "toggle-live"): void {
  const identity = currentDocumentIdentity();
  if (identity) post({ type, ...identity });
}

function post(message: WebviewToHostMessage): void {
  vscode.postMessage(message);
}

function sanitizeSvg(
  rawSvg: string,
  colorTheme: WaveformColorTheme,
): {
  readonly svg: string;
  readonly backgroundTransparent: boolean;
  readonly contrastRatio: number;
} {
  const parsed = new DOMParser().parseFromString(rawSvg, "image/svg+xml");
  if (parsed.querySelector("parsererror")) {
    throw new Error("WaveDrom returned malformed SVG.");
  }
  const svg = parsed.documentElement;
  if (svg.localName !== "svg") throw new Error("WaveDrom did not return an SVG root.");
  sanitizeElement(svg);
  const backgroundRect = svg.querySelector("#waves_0 > rect");
  backgroundRect?.remove();
  const palette = themePalette(colorTheme);
  const themeStyle = parsed.createElementNS(
    "http://www.w3.org/2000/svg",
    "style",
  );
  themeStyle.textContent = [
    `text{fill:${palette.foreground}!important;stroke:none!important}`,
    `.info{fill:${palette.accent}!important}`,
    `.warning{fill:${palette.warning}!important}`,
    `.error{fill:${palette.error}!important}`,
    `.s1,.s2,.s3,.s4,.s16{stroke:${palette.foreground}!important;fill:none!important}`,
    `.s5{fill:none!important;stroke:none!important}`,
    `.s6{fill:${palette.foreground}!important}`,
    `.s15,marker path{fill:${palette.accent}!important;stroke:${palette.accent}!important}`,
    `.s7{fill:${palette.chart[0]}!important;stroke:${palette.foreground}!important}`,
    `.s8{fill:${palette.chart[1]}!important;stroke:${palette.foreground}!important}`,
    `.s9{fill:${palette.chart[2]}!important;stroke:${palette.foreground}!important}`,
    `.s10{fill:${palette.chart[3]}!important;stroke:${palette.foreground}!important}`,
    `.s11{fill:${palette.chart[4]}!important;stroke:${palette.foreground}!important}`,
    `.s12{fill:${palette.chart[5]}!important;stroke:${palette.foreground}!important}`,
    `.s13{fill:${palette.chart[6]}!important;stroke:${palette.foreground}!important}`,
    `.s14{fill:${palette.chart[7]}!important;stroke:${palette.foreground}!important}`,
  ].join("");
  svg.append(themeStyle);
  const serialized = new XMLSerializer().serializeToString(svg);
  if (!serialized.startsWith("<svg")) {
    throw new Error("Sanitized SVG has no root element.");
  }
  const forbiddenElement = /<(?:script|iframe|object|embed|foreignObject|image)\b/i.exec(serialized);
  if (forbiddenElement) {
    throw new Error(`SVG safety filter rejected element ${forbiddenElement[0]}.`);
  }
  for (const match of serialized.matchAll(/<([a-z][\w:-]*)(\s[^>]*)?>/gi)) {
    const attributes = match[2] ?? "";
    const eventAttribute = /(?:^|\s)(on[a-z]+)\s*=/i.exec(attributes);
    if (eventAttribute) {
      throw new Error(`SVG safety filter rejected attribute ${eventAttribute[1]}.`);
    }
    const resource = /(?:^|\s)(?:href|src)\s*=\s*["']([^"']*)["']/i.exec(attributes);
    if (resource && !resource[1].startsWith("#")) {
      throw new Error("SVG safety filter rejected an external resource.");
    }
    if (/\sstyle\s*=\s*["'][^"']*(?:javascript:|expression\s*\(|url\s*\(\s*["']?(?!#))/i
      .test(attributes)) {
      throw new Error("SVG safety filter rejected unsafe inline style.");
    }
  }
  for (const style of serialized.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    if (unsafeCss(style[1])) {
      throw new Error("SVG safety filter rejected unsafe stylesheet content.");
    }
  }
  return {
    svg: serialized,
    backgroundTransparent: svg.querySelector("#waves_0 > rect") === null,
    contrastRatio: contrastRatio(palette.foreground, palette.background),
  };
}

function sanitizeElement(element: Element): void {
  sanitizeAttributes(element);
  for (const child of [...element.children]) {
    if (!ALLOWED_SVG_TAGS.has(child.localName)) {
      child.remove();
      continue;
    }
    sanitizeAttributes(child);
    if (child.localName === "style" && unsafeCss(child.textContent ?? "")) {
      child.textContent = "";
    } else if (child.localName === "style") {
      child.textContent = (child.textContent ?? "").replace(
        /font-family:Helvetica/g,
        'font-family:var(--vscode-font-family, "Segoe UI", sans-serif)',
      );
    }
    sanitizeElement(child);
  }
}

function unsafeCss(value: string): boolean {
  return /@import|expression\s*\(|javascript:|url\s*\(\s*["']?(?!#)/i.test(value);
}

function resolveSkin(skin: WaveformSkin): string {
  return skin === "auto" ? "default" : skin;
}

function themePalette(colorTheme: WaveformColorTheme): {
  readonly foreground: string;
  readonly background: string;
  readonly accent: string;
  readonly warning: string;
  readonly error: string;
  readonly chart: readonly string[];
} {
  const styles = getComputedStyle(root);
  const fallbackForeground = colorTheme === "light"
    || colorTheme === "high-contrast-light"
    ? "#1f1f1f"
    : "#f0f0f0";
  const fallbackBackground = colorTheme === "light"
    || colorTheme === "high-contrast-light"
    ? "#ffffff"
    : "#1f1f1f";
  const read = (name: string, fallback: string): string =>
    styles.getPropertyValue(name).trim() || fallback;
  const foreground = normalizeColor(
    read("--vscode-editor-foreground", fallbackForeground),
    fallbackForeground,
  );
  const accent = normalizeColor(
    read("--vscode-textLink-foreground", foreground),
    foreground,
  );
  return {
    foreground,
    background: normalizeColor(
      read("--vscode-editor-background", fallbackBackground),
      fallbackBackground,
    ),
    accent,
    warning: normalizeColor(
      read("--vscode-editorWarning-foreground", accent),
      accent,
    ),
    error: normalizeColor(
      read("--vscode-errorForeground", accent),
      accent,
    ),
    chart: [
      read("--vscode-charts-blue", accent),
      read("--vscode-charts-yellow", accent),
      read("--vscode-charts-orange", accent),
      read("--vscode-charts-red", accent),
      read("--vscode-charts-purple", accent),
      read("--vscode-charts-green", accent),
      read("--vscode-charts-foreground", foreground),
      read("--vscode-charts-lines", foreground),
    ].map((value, index) =>
      normalizeColor(
        value,
        index === 6 ? foreground : index === 7 ? foreground : accent,
      )),
  };
}

function normalizeColor(value: string, fallback: string): string {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return fallback;
  context.fillStyle = fallback;
  context.fillStyle = value;
  return context.fillStyle;
}

function contrastRatio(foreground: string, background: string): number {
  const foregroundRgb = parseCssColor(foreground);
  const backgroundRgb = parseCssColor(background);
  if (!foregroundRgb || !backgroundRgb) return 1;
  const foregroundLuminance = luminance(foregroundRgb);
  const backgroundLuminance = luminance(backgroundRgb);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCssColor(value: string): readonly [number, number, number] | undefined {
  if (/^#[0-9a-f]{6}$/i.test(value)) {
    return [
      Number.parseInt(value.slice(1, 3), 16),
      Number.parseInt(value.slice(3, 5), 16),
      Number.parseInt(value.slice(5, 7), 16),
    ];
  }
  const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(value);
  return match
    ? [
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
    ]
    : undefined;
}

function luminance(color: readonly [number, number, number]): number {
  const channels = color.map((value) => {
    const normalized = value / 255;
    return normalized <= 0.04045
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob && blob.type === "image/png") resolve(blob);
      else reject(new Error("Canvas did not produce a PNG image."));
    }, "image/png");
  });
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
        reject(new Error("The SVG image has no drawable dimensions."));
      } else {
        resolve(image);
      }
    };
    image.onerror = () => reject(new Error("The SVG image could not be decoded."));
    image.src = url;
  });
}

function dataUrlBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("Could not read the PNG data."));
        return;
      }
      const comma = reader.result.indexOf(",");
      if (comma < 0) {
        reject(new Error("Could not encode the PNG data."));
        return;
      }
      resolve(reader.result.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("PNG read failed."));
    reader.readAsDataURL(blob);
  });
}

function emptyState(message: string): HTMLElement {
  const element = document.createElement("div");
  element.className = "empty";
  element.textContent = message;
  return element;
}

function requiredElement<T extends Element>(
  value: Element | null,
  constructor: new () => T,
): T {
  if (!(value instanceof constructor)) {
    throw new Error(`Required Webview element is missing: ${constructor.name}`);
  }
  return value;
}

function sanitizeAttributes(element: Element): void {
  for (const attribute of [...element.attributes]) {
    const name = attribute.name.toLowerCase();
    if (name.startsWith("on")
      || (!ALLOWED_SVG_ATTRIBUTES.has(attribute.localName)
        && !name.startsWith("xmlns"))) {
      element.removeAttribute(attribute.name);
      continue;
    }
    if ((name === "href" || name === "xlink:href")
      && !attribute.value.trim().startsWith("#")) {
      element.removeAttribute(attribute.name);
    } else if (name === "style" && unsafeCss(attribute.value)) {
      element.removeAttribute(attribute.name);
    }
  }
}

function requestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const ALLOWED_SVG_TAGS = new Set([
  "circle",
  "defs",
  "desc",
  "ellipse",
  "g",
  "line",
  "marker",
  "path",
  "polygon",
  "polyline",
  "rect",
  "style",
  "svg",
  "text",
  "title",
  "tspan",
  "use",
]);

const ALLOWED_SVG_ATTRIBUTES = new Set([
  "class",
  "color",
  "cx",
  "cy",
  "d",
  "dominant-baseline",
  "fill",
  "fill-opacity",
  "font-family",
  "font-size",
  "font-stretch",
  "font-style",
  "font-variant",
  "font-weight",
  "height",
  "href",
  "id",
  "marker-end",
  "marker-height",
  "marker-mid",
  "marker-start",
  "marker-units",
  "marker-width",
  "orient",
  "overflow",
  "pathLength",
  "points",
  "r",
  "refX",
  "refY",
  "role",
  "rx",
  "ry",
  "src",
  "stroke",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-opacity",
  "stroke-width",
  "style",
  "text-anchor",
  "transform",
  "viewBox",
  "width",
  "x",
  "xlink:href",
  "xmlns",
  "xmlns:xlink",
  "xml:space",
  "y",
]);
