import type { JsonObject } from "../model";

export type WaveformColorTheme =
  | "light"
  | "dark"
  | "high-contrast-light"
  | "high-contrast-dark";
export type WaveformSkin =
  | "auto"
  | "narrow"
  | "narrower"
  | "narrowerer";
export type WaveformExportFormat = "png" | "svg";

export interface WaveformDiagnosticView {
  readonly code: string;
  readonly severity: "error" | "warning" | "info";
  readonly pointer: string;
  readonly message: string;
}

export interface WaveformLayoutMetrics {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly toolbarHeight: number;
  readonly actionsTop: number;
  readonly actionsRight: number;
  readonly statusTop: number;
  readonly viewTop: number;
  readonly bodyScrollWidth: number;
}

export interface HostRenderMessage {
  readonly type: "render";
  readonly requestId: string;
  readonly uri: string;
  readonly fileName: string;
  readonly version: number;
  readonly source: JsonObject | null;
  readonly diagnostics: readonly WaveformDiagnosticView[];
  readonly colorTheme: WaveformColorTheme;
  readonly skin: WaveformSkin;
  readonly live: boolean;
  readonly canGenerateSva: boolean;
  readonly testMode: boolean;
}

export interface HostDocumentStateMessage {
  readonly type: "document-state";
  readonly uri: string;
  readonly state: "open" | "closed";
  readonly version?: number;
}

export interface HostPngRequestMessage {
  readonly type: "png-request";
  readonly requestId: string;
}

export interface HostExportStatusMessage {
  readonly type: "export-status";
  readonly requestId: string;
  readonly ok: boolean;
  readonly message: string;
}

export interface HostSvaResultMessage {
  readonly type: "sva-result";
  readonly requestId: string;
  readonly ok: boolean;
  readonly message: string;
  readonly preview?: string;
}

export interface HostTestClickMessage {
  readonly type: "test-click";
  readonly action:
    | "copy-image"
    | "export-png"
    | "export-svg"
    | "generate-sva";
}

export type HostToWebviewMessage =
  | HostRenderMessage
  | HostDocumentStateMessage
  | HostPngRequestMessage
  | HostExportStatusMessage
  | HostSvaResultMessage
  | HostTestClickMessage;

export interface WebviewReadyMessage {
  readonly type: "ready";
}

export interface WebviewRenderedMessage {
  readonly type: "rendered";
  readonly requestId: string;
  readonly uri: string;
  readonly version: number;
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly skin: WaveformSkin;
  readonly colorTheme: WaveformColorTheme;
  readonly waveDromVersion: string;
  readonly toolbarIcons: number;
  readonly labelledControls: number;
  readonly iconFontLoaded: boolean;
  readonly iconGlyphCount: number;
  readonly backgroundTransparent: boolean;
  readonly contrastRatio: number;
  readonly layout: WaveformLayoutMetrics;
}

export interface WebviewRenderErrorMessage {
  readonly type: "render-error";
  readonly requestId: string;
  readonly uri: string;
  readonly version: number;
  readonly message: string;
}

export interface WebviewRefreshMessage {
  readonly type: "refresh";
}

export interface WebviewToggleLiveMessage {
  readonly type: "toggle-live";
}

export interface WebviewOptionsMessage {
  readonly type: "options-changed";
  readonly skin: WaveformSkin;
}

export interface WebviewExportRequestMessage {
  readonly type: "export-request";
  readonly requestId: string;
  readonly format: WaveformExportFormat;
}

export interface WebviewPngResultMessage {
  readonly type: "png-result";
  readonly requestId: string;
  readonly ok: boolean;
  readonly data?: string;
  readonly width?: number;
  readonly height?: number;
  readonly message?: string;
}

export interface WebviewClipboardResultMessage {
  readonly type: "clipboard-result";
  readonly ok: boolean;
  readonly message: string;
  readonly width?: number;
  readonly height?: number;
  /** Present on clipboard results to prove the Webview received a real click. */
  readonly trustedClick?: boolean;
  readonly userActivation?: boolean;
}

export interface WebviewRevealMessage {
  readonly type: "reveal";
  readonly pointer: string;
  readonly version: number;
}

export interface WebviewSvaRequestMessage {
  readonly type: "sva-request";
  readonly requestId: string;
}

export type WebviewToHostMessage =
  | WebviewReadyMessage
  | WebviewRenderedMessage
  | WebviewRenderErrorMessage
  | WebviewRefreshMessage
  | WebviewToggleLiveMessage
  | WebviewOptionsMessage
  | WebviewExportRequestMessage
  | WebviewPngResultMessage
  | WebviewClipboardResultMessage
  | WebviewRevealMessage
  | WebviewSvaRequestMessage;

const MAX_MESSAGE_TEXT = 64 * 1024;
const MAX_SVG_TEXT = 16 * 1024 * 1024;
const MAX_PNG_BASE64 = 32 * 1024 * 1024;
const MAX_DIAGNOSTICS = 256;
const REQUEST_ID = /^[A-Za-z0-9._-]{1,96}$/;

export function parseWebviewMessage(value: unknown): WebviewToHostMessage | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  switch (value.type) {
    case "ready":
      return { type: "ready" };
    case "rendered": {
      const id = requestId(value.requestId);
      const uri = text(value.uri, MAX_MESSAGE_TEXT);
      const version = safeVersion(value.version);
      const svg = text(value.svg, MAX_SVG_TEXT);
      const width = dimension(value.width);
      const height = dimension(value.height);
      const skin = skinValue(value.skin);
      const colorTheme = colorThemeValue(value.colorTheme);
      const waveDromVersion = text(value.waveDromVersion, 80);
      const toolbarIcons = controlCount(value.toolbarIcons);
      const labelledControls = controlCount(value.labelledControls);
      const iconFontLoaded = booleanValue(value.iconFontLoaded);
      const iconGlyphCount = controlCount(value.iconGlyphCount);
      const backgroundTransparent = booleanValue(value.backgroundTransparent);
      const contrastRatio = typeof value.contrastRatio === "number"
        && Number.isFinite(value.contrastRatio)
        && value.contrastRatio >= 1
        && value.contrastRatio <= 21
        ? value.contrastRatio
        : undefined;
      const layout = layoutMetrics(value.layout);
      return id && uri && version !== undefined && svg
        && width && height && skin && colorTheme && waveDromVersion
        && toolbarIcons !== undefined && labelledControls !== undefined
        && iconFontLoaded !== undefined && iconGlyphCount !== undefined
        && backgroundTransparent !== undefined && contrastRatio !== undefined
        && layout !== undefined
        ? {
          type: "rendered",
          requestId: id,
          uri,
          version,
          svg,
          width,
          height,
          skin,
          colorTheme,
          waveDromVersion,
          toolbarIcons,
          labelledControls,
          iconFontLoaded,
          iconGlyphCount,
          backgroundTransparent,
          contrastRatio,
          layout,
        }
        : undefined;
    }
    case "render-error": {
      const requestIdValue = requestId(value.requestId);
      const uri = text(value.uri, MAX_MESSAGE_TEXT);
      const version = safeVersion(value.version);
      const message = text(value.message, MAX_MESSAGE_TEXT);
      return requestIdValue && uri && version !== undefined && message
        ? { type: "render-error", requestId: requestIdValue, uri, version, message }
        : undefined;
    }
    case "refresh":
      return { type: "refresh" };
    case "toggle-live":
      return { type: "toggle-live" };
    case "options-changed": {
      const skin = skinValue(value.skin);
      return skin ? { type: "options-changed", skin } : undefined;
    }
    case "export-request": {
      const id = requestId(value.requestId);
      const format = exportFormat(value.format);
      return id && format ? { type: "export-request", requestId: id, format } : undefined;
    }
    case "png-result": {
      const id = requestId(value.requestId);
      const ok = booleanValue(value.ok);
      if (!id || ok === undefined) return undefined;
      if (!ok) {
        const message = text(value.message, MAX_MESSAGE_TEXT);
        return message ? { type: "png-result", requestId: id, ok, message } : undefined;
      }
      const data = text(value.data, MAX_PNG_BASE64);
      const width = dimension(value.width);
      const height = dimension(value.height);
      return data && width && height
        ? { type: "png-result", requestId: id, ok, data, width, height }
        : undefined;
    }
    case "clipboard-result": {
      const ok = booleanValue(value.ok);
      const message = text(value.message, MAX_MESSAGE_TEXT);
      if (ok === undefined || !message) return undefined;
      const width = optionalDimension(value.width);
      const height = optionalDimension(value.height);
      const trustedClick = value.trustedClick === undefined
        ? undefined
        : booleanValue(value.trustedClick);
      const userActivation = value.userActivation === undefined
        ? undefined
        : booleanValue(value.userActivation);
      return width === null || height === null
        || (value.trustedClick !== undefined && trustedClick === undefined)
        || (value.userActivation !== undefined && userActivation === undefined)
        ? undefined
        : {
            type: "clipboard-result",
            ok,
            message,
            width,
            height,
            trustedClick,
            userActivation,
          };
    }
    case "reveal": {
      const pointer = text(value.pointer, 4096);
      const version = safeVersion(value.version);
      return pointer !== undefined && version !== undefined
        ? { type: "reveal", pointer, version }
        : undefined;
    }
    case "sva-request": {
      const id = requestId(value.requestId);
      return id ? { type: "sva-request", requestId: id } : undefined;
    }
    default:
      return undefined;
  }
}

export function parseHostMessage(value: unknown): HostToWebviewMessage | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  switch (value.type) {
    case "render": {
      const id = requestId(value.requestId);
      const uri = text(value.uri, MAX_MESSAGE_TEXT);
      const fileName = text(value.fileName, MAX_MESSAGE_TEXT);
      const version = safeVersion(value.version);
      const source = value.source === null
        ? null
        : isRecord(value.source) ? value.source as JsonObject : undefined;
      const diagnostics = diagnosticViews(value.diagnostics);
      const colorTheme = colorThemeValue(value.colorTheme);
      const skin = skinValue(value.skin);
      const live = booleanValue(value.live);
      const canGenerateSva = booleanValue(value.canGenerateSva);
      const testMode = booleanValue(value.testMode);
      return id && uri && fileName && version !== undefined
        && source !== undefined && diagnostics && colorTheme && skin
        && live !== undefined && canGenerateSva !== undefined && testMode !== undefined
        ? {
          type: "render",
          requestId: id,
          uri,
          fileName,
          version,
          source,
          diagnostics,
          colorTheme,
          skin,
          live,
          canGenerateSva,
          testMode,
        }
        : undefined;
    }
    case "document-state": {
      const uri = text(value.uri, MAX_MESSAGE_TEXT);
      const state = value.state === "open" || value.state === "closed"
        ? value.state
        : undefined;
      const version = value.version === undefined
        ? undefined
        : safeVersion(value.version);
      return uri && state && (value.version === undefined || version !== undefined)
        ? { type: "document-state", uri, state, version }
        : undefined;
    }
    case "png-request": {
      const id = requestId(value.requestId);
      return id ? { type: "png-request", requestId: id } : undefined;
    }
    case "export-status": {
      const id = requestId(value.requestId);
      const ok = booleanValue(value.ok);
      const message = text(value.message, MAX_MESSAGE_TEXT);
      return id && ok !== undefined && message
        ? { type: "export-status", requestId: id, ok, message }
        : undefined;
    }
    case "sva-result": {
      const id = requestId(value.requestId);
      const ok = booleanValue(value.ok);
      const message = text(value.message, MAX_MESSAGE_TEXT);
      const preview = value.preview === undefined
        ? undefined
        : text(value.preview, 256 * 1024);
      return id && ok !== undefined && message
        && (value.preview === undefined || preview !== undefined)
        ? { type: "sva-result", requestId: id, ok, message, preview }
        : undefined;
    }
    case "test-click": {
      const action = value.action === "copy-image"
        || value.action === "export-png"
        || value.action === "export-svg"
        || value.action === "generate-sva"
        ? value.action
        : undefined;
      return action ? { type: "test-click", action } : undefined;
    }
    default:
      return undefined;
  }
}

function diagnosticViews(value: unknown): readonly WaveformDiagnosticView[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_DIAGNOSTICS) return undefined;
  const result: WaveformDiagnosticView[] = [];
  for (const item of value) {
    if (!isRecord(item)) return undefined;
    const code = text(item.code, 200);
    const severity = item.severity === "error"
      || item.severity === "warning"
      || item.severity === "info"
      ? item.severity
      : undefined;
    const pointer = text(item.pointer, 4096);
    const message = text(item.message, MAX_MESSAGE_TEXT);
    if (!code || !severity || pointer === undefined || !message) return undefined;
    result.push({ code, severity, pointer, message });
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, maximum: number): string | undefined {
  return typeof value === "string"
    && value.length <= maximum
    && !value.includes("\0")
    ? value
    : undefined;
}

function requestId(value: unknown): string | undefined {
  return typeof value === "string" && REQUEST_ID.test(value) ? value : undefined;
}

function safeVersion(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function dimension(value: unknown): number | undefined {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value > 0
    && value <= 32_767
    ? value
    : undefined;
}

function controlCount(value: unknown): number | undefined {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= 100
    ? value
    : undefined;
}

function layoutMetrics(value: unknown): WaveformLayoutMetrics | undefined {
  if (!isRecord(value)) return undefined;
  const viewportWidth = boundedNumber(value.viewportWidth, 1, 32_767);
  const viewportHeight = boundedNumber(value.viewportHeight, 1, 32_767);
  const toolbarHeight = boundedNumber(value.toolbarHeight, 0, 32_767);
  const actionsTop = boundedNumber(value.actionsTop, 0, 32_767);
  const actionsRight = boundedNumber(value.actionsRight, 0, 32_767);
  const statusTop = boundedNumber(value.statusTop, 0, 32_767);
  const viewTop = boundedNumber(value.viewTop, 0, 32_767);
  const bodyScrollWidth = boundedNumber(value.bodyScrollWidth, 1, 32_767);
  return viewportWidth !== undefined
    && viewportHeight !== undefined
    && toolbarHeight !== undefined
    && actionsTop !== undefined
    && actionsRight !== undefined
    && statusTop !== undefined
    && viewTop !== undefined
    && bodyScrollWidth !== undefined
    ? {
      viewportWidth,
      viewportHeight,
      toolbarHeight,
      actionsTop,
      actionsRight,
      statusTop,
      viewTop,
      bodyScrollWidth,
    }
    : undefined;
}

function boundedNumber(
  value: unknown,
  minimum: number,
  maximum: number,
): number | undefined {
  return typeof value === "number"
    && Number.isFinite(value)
    && value >= minimum
    && value <= maximum
    ? value
    : undefined;
}

function optionalDimension(value: unknown): number | undefined | null {
  return value === undefined ? undefined : dimension(value) ?? null;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function colorThemeValue(value: unknown): WaveformColorTheme | undefined {
  return value === "light"
    || value === "dark"
    || value === "high-contrast-light"
    || value === "high-contrast-dark"
    ? value
    : undefined;
}

function skinValue(value: unknown): WaveformSkin | undefined {
  return value === "auto"
    || value === "narrow"
    || value === "narrower"
    || value === "narrowerer"
    ? value
    : undefined;
}

function exportFormat(value: unknown): WaveformExportFormat | undefined {
  return value === "png" || value === "svg" ? value : undefined;
}
