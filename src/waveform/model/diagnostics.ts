import type {
  JwaveDiagnostic,
  JwaveDiagnosticCode,
  JwaveDiagnosticSeverity,
  JwaveSourceSpan,
} from "./types";

export function diagnostic(
  code: JwaveDiagnosticCode,
  severity: JwaveDiagnosticSeverity,
  pointer: string,
  message: string,
  span?: JwaveSourceSpan,
): JwaveDiagnostic {
  return { code, severity, pointer, message, span };
}

export function errorDiagnostic(
  code: JwaveDiagnosticCode,
  pointer: string,
  message: string,
  span?: JwaveSourceSpan,
): JwaveDiagnostic {
  return diagnostic(code, "error", pointer, message, span);
}

export function warningDiagnostic(
  code: JwaveDiagnosticCode,
  pointer: string,
  message: string,
  span?: JwaveSourceSpan,
): JwaveDiagnostic {
  return diagnostic(code, "warning", pointer, message, span);
}

export function infoDiagnostic(
  code: JwaveDiagnosticCode,
  pointer: string,
  message: string,
  span?: JwaveSourceSpan,
): JwaveDiagnostic {
  return diagnostic(code, "info", pointer, message, span);
}
