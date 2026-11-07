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

export interface WaveformDocumentIdentity {
  readonly uri: string;
  readonly version: number;
  readonly generation: number;
}

export interface HostRenderMessage {
  readonly type: "render";
  readonly requestId: string;
  readonly uri: string;
  readonly fileName: string;
  readonly version: number;
  readonly generation: number;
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
  readonly version: number;
  readonly generation: number;
}

export interface HostPngRequestMessage extends WaveformDocumentIdentity {
  readonly type: "png-request";
  readonly requestId: string;
}

export interface HostExportStatusMessage extends WaveformDocumentIdentity {
  readonly type: "export-status";
  readonly requestId: string;
  readonly ok: boolean;
  readonly message: string;
}

export function createHostExportStatusMessage(
  identity: WaveformDocumentIdentity,
  requestIdValue: string,
  ok: boolean,
  message: string,
): HostExportStatusMessage {
  return {
    type: "export-status",
    requestId: requestIdValue,
    uri: identity.uri,
    version: identity.version,
    generation: identity.generation,
    ok,
    message,
  };
}

export interface HostSvaResultMessage {
  readonly type: "sva-result";
  readonly requestId: string;
  readonly uri: string;
  readonly version: number;
  readonly generation: number;
  readonly ok: boolean;
  readonly message: string;
  readonly preview?: string;
}

export interface HostTestClickMessage extends WaveformDocumentIdentity {
  readonly type: "test-click";
  readonly action:
    | "copy-image"
    | "export-png"
    | "export-svg"
    | "generate-sva"
    | "reveal";
  readonly svaDeliveryDelayMs?: number;
  readonly deliveryDelayMs?: number;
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
  readonly generation: number;
  readonly live: boolean;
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
  readonly generation: number;
  readonly message: string;
}

export interface WebviewRefreshMessage extends WaveformDocumentIdentity {
  readonly type: "refresh";
}

export interface WebviewToggleLiveMessage extends WaveformDocumentIdentity {
  readonly type: "toggle-live";
}

export interface WebviewOptionsMessage extends WaveformDocumentIdentity {
  readonly type: "options-changed";
  readonly skin: WaveformSkin;
}

export interface WebviewExportRequestMessage extends WaveformDocumentIdentity {
  readonly type: "export-request";
  readonly requestId: string;
  readonly format: WaveformExportFormat;
}

export interface WebviewPngResultMessage extends WaveformDocumentIdentity {
  readonly type: "png-result";
  readonly requestId: string;
  readonly ok: boolean;
  readonly data?: string;
  readonly width?: number;
  readonly height?: number;
  readonly message?: string;
}

export interface WebviewClipboardResultMessage extends WaveformDocumentIdentity {
  readonly type: "clipboard-result";
  readonly ok: boolean;
  readonly message: string;
  readonly width?: number;
  readonly height?: number;
  /** Present on clipboard results to prove the Webview received a real click. */
  readonly trustedClick?: boolean;
  readonly userActivation?: boolean;
}

export interface WebviewRevealMessage extends WaveformDocumentIdentity {
  readonly type: "reveal";
  readonly pointer: string;
}

export interface WebviewTestClickResultMessage extends WaveformDocumentIdentity {
  readonly type: "test-click-result";
  readonly action: HostTestClickMessage["action"];
  readonly clicked: boolean;
  readonly disabled: boolean;
  readonly hidden: boolean;
  readonly canGenerateSva: boolean;
  readonly testMode: boolean;
  readonly svaDeliveryDelayMs?: number;
  readonly deliveryDelayMs?: number;
}

export interface WebviewSvaRequestMessage extends WaveformDocumentIdentity {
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
  | WebviewTestClickResultMessage
  | WebviewSvaRequestMessage;

const MAX_MESSAGE_TEXT = 64 * 1024;
const MAX_SVG_TEXT = 16 * 1024 * 1024;
const MAX_PNG_BASE64 = 32 * 1024 * 1024;
const MAX_DIAGNOSTICS = 256;
const REQUEST_ID = /^[A-Za-z0-9._-]{1,96}$/;

export function parseWebviewMessage(value: unknown): WebviewToHostMessage | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  if (value.type === "ready") return { type: "ready" };
  const generation = safeGeneration(value.generation);
  if (generation === undefined) return undefined;
  switch (value.type) {
    case "rendered": {
      const id = requestId(value.requestId);
      const uri = text(value.uri, MAX_MESSAGE_TEXT);
      const version = safeVersion(value.version);
      const live = booleanValue(value.live);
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
      return id && uri && version !== undefined && live !== undefined && svg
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
          live,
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
          generation,
        }
        : undefined;
    }
    case "render-error": {
      const requestIdValue = requestId(value.requestId);
      const uri = text(value.uri, MAX_MESSAGE_TEXT);
      const version = safeVersion(value.version);
      const message = text(value.message, MAX_MESSAGE_TEXT);
      return requestIdValue && uri && version !== undefined && message
        ? { type: "render-error", requestId: requestIdValue, uri, version, message, generation }
        : undefined;
    }
    case "refresh":
    case "toggle-live": {
      const identity = documentIdentity(value);
      return identity ? { type: value.type, ...identity } : undefined;
    }
    case "options-changed": {
      const skin = skinValue(value.skin);
      const identity = documentIdentity(value);
      return skin && identity ? { type: "options-changed", skin, ...identity } : undefined;
    }
    case "export-request": {
      const id = requestId(value.requestId);
      const format = exportFormat(value.format);
      const identity = documentIdentity(value);
      return id && format && identity
        ? { type: "export-request", requestId: id, format, ...identity }
        : undefined;
    }
    case "png-result": {
      const id = requestId(value.requestId);
      const ok = booleanValue(value.ok);
      const identity = documentIdentity(value);
      if (!id || ok === undefined || !identity) return undefined;
      if (!ok) {
        const message = text(value.message, MAX_MESSAGE_TEXT);
        return message
          ? { type: "png-result", requestId: id, ok, message, ...identity }
          : undefined;
      }
      const data = text(value.data, MAX_PNG_BASE64);
      const width = dimension(value.width);
      const height = dimension(value.height);
      return data && width && height
        ? {
          type: "png-result",
          requestId: id,
          ok,
          data,
          width,
          height,
          ...identity,
        }
        : undefined;
    }
    case "clipboard-result": {
      const ok = booleanValue(value.ok);
      const message = text(value.message, MAX_MESSAGE_TEXT);
      const identity = documentIdentity(value);
      if (ok === undefined || !message || !identity) return undefined;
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
            ...identity,
            width,
            height,
            trustedClick,
            userActivation,
          };
    }
    case "reveal": {
      const pointer = text(value.pointer, 4096);
      const identity = documentIdentity(value);
      return pointer !== undefined && identity
        ? { type: "reveal", pointer, ...identity }
        : undefined;
    }
    case "test-click-result": {
      const action = testClickAction(value.action);
      const clicked = booleanValue(value.clicked);
      const disabled = booleanValue(value.disabled);
      const hidden = booleanValue(value.hidden);
      const canGenerateSva = booleanValue(value.canGenerateSva);
      const testMode = booleanValue(value.testMode);
      const identity = documentIdentity(value);
      const svaDeliveryDelayMs = value.svaDeliveryDelayMs === undefined
        ? undefined
        : testDelay(value.svaDeliveryDelayMs);
      const deliveryDelayMs = value.deliveryDelayMs === undefined
        ? undefined
        : testDelay(value.deliveryDelayMs);
      return action && clicked !== undefined && disabled !== undefined
        && hidden !== undefined && canGenerateSva !== undefined
        && testMode !== undefined && identity
        && (value.svaDeliveryDelayMs === undefined
          || svaDeliveryDelayMs !== undefined)
        && (value.deliveryDelayMs === undefined || deliveryDelayMs !== undefined)
        ? {
          type: "test-click-result",
          action,
          clicked,
          disabled,
          hidden,
          canGenerateSva,
          testMode,
          ...identity,
          ...(svaDeliveryDelayMs === undefined ? {} : { svaDeliveryDelayMs }),
          ...(deliveryDelayMs === undefined ? {} : { deliveryDelayMs }),
        }
        : undefined;
    }
    case "sva-request": {
      const id = requestId(value.requestId);
      const uri = text(value.uri, MAX_MESSAGE_TEXT);
      const version = safeVersion(value.version);
      return id && uri && version !== undefined
        ? { type: "sva-request", requestId: id, uri, version, generation }
        : undefined;
    }
    default:
      return undefined;
  }
}

export function parseHostMessage(value: unknown): HostToWebviewMessage | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  const generation = safeGeneration(value.generation);
  if (generation === undefined) return undefined;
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
          generation,
        }
        : undefined;
    }
    case "document-state": {
      const uri = text(value.uri, MAX_MESSAGE_TEXT);
      const state = value.state === "open" || value.state === "closed"
        ? value.state
        : undefined;
      const version = safeVersion(value.version);
      return uri && state && version !== undefined
        ? { type: "document-state", uri, state, version, generation }
        : undefined;
    }
    case "png-request": {
      const id = requestId(value.requestId);
      const identity = documentIdentity(value);
      return id && identity
        ? { type: "png-request", requestId: id, ...identity }
        : undefined;
    }
    case "export-status": {
      const id = requestId(value.requestId);
      const ok = booleanValue(value.ok);
      const message = text(value.message, MAX_MESSAGE_TEXT);
      const identity = documentIdentity(value);
      return id && ok !== undefined && message && identity
        ? { type: "export-status", requestId: id, ok, message, ...identity }
        : undefined;
    }
    case "sva-result": {
      const id = requestId(value.requestId);
      const uri = text(value.uri, MAX_MESSAGE_TEXT);
      const version = safeVersion(value.version);
      const ok = booleanValue(value.ok);
      const message = text(value.message, MAX_MESSAGE_TEXT);
      const preview = value.preview === undefined
        ? undefined
        : text(value.preview, 256 * 1024);
      return id && uri && version !== undefined
        && ok !== undefined && message
        && (value.preview === undefined || preview !== undefined)
        ? {
          type: "sva-result",
          requestId: id,
          uri,
          version,
          ok,
          message,
          preview,
          generation,
        }
        : undefined;
    }
    case "test-click": {
      const action = value.action === "copy-image"
        || value.action === "export-png"
        || value.action === "export-svg"
        || value.action === "generate-sva"
        || value.action === "reveal"
        ? value.action
        : undefined;
      const svaDeliveryDelayMs = value.svaDeliveryDelayMs === undefined
        ? undefined
        : testDelay(value.svaDeliveryDelayMs);
      const deliveryDelayMs = value.deliveryDelayMs === undefined
        ? undefined
        : testDelay(value.deliveryDelayMs);
      const identity = documentIdentity(value);
      return action && identity
        && (value.svaDeliveryDelayMs === undefined
          || svaDeliveryDelayMs !== undefined)
        && (value.deliveryDelayMs === undefined || deliveryDelayMs !== undefined)
        ? {
          ...identity,
          type: "test-click",
          action,
          ...(svaDeliveryDelayMs === undefined ? {} : { svaDeliveryDelayMs }),
          ...(deliveryDelayMs === undefined ? {} : { deliveryDelayMs }),
        }
        : undefined;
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

function documentIdentity(
  value: Record<string, unknown>,
): WaveformDocumentIdentity | undefined {
  const uri = text(value.uri, MAX_MESSAGE_TEXT);
  const version = safeVersion(value.version);
  const generation = safeGeneration(value.generation);
  return uri && version !== undefined && generation !== undefined
    ? { uri, version, generation } : undefined;
}

function safeGeneration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value : undefined;
}

export function matchesWaveformDocumentIdentity(
  left: WaveformDocumentIdentity,
  right: WaveformDocumentIdentity,
): boolean {
  return left.generation === right.generation
    && left.uri === right.uri && left.version === right.version;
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

function testClickAction(
  value: unknown,
): HostTestClickMessage["action"] | undefined {
  return value === "copy-image"
    || value === "export-png"
    || value === "export-svg"
    || value === "generate-sva"
    || value === "reveal"
    ? value
    : undefined;
}

function testDelay(value: unknown): number | undefined {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 0
    && value <= 5_000
    ? value
    : undefined;
}
