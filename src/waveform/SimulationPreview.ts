import { DEFAULT_JWAVE_LIMITS } from "./model/types";
import type { VcdToJwaveResult } from "./vcd/VcdToJwave";

interface PreviewOptions {
  title: string;
  maxSteps: number;
  maxSignals: number;
}

// Cap lane count before computing samples. Large buses can still exceed the
// parser budget, so check the exact serialized bytes that the webview receives.
export function simulationPreview<T extends {signals(): readonly unknown[]}>(
    input:T, title:string, convert:(document:T, options:PreviewOptions) => VcdToJwaveResult) {
  const maxSignals = Math.max(1,Math.min(input.signals().length,64));
  let maxSteps = Math.min(1000,Math.floor(8192/maxSignals));
  while (true) {
    const result = convert(input,{title,maxSignals,maxSteps});
    const content = JSON.stringify(result.document) + "\n";
    if (Buffer.byteLength(content,"utf8") <= DEFAULT_JWAVE_LIMITS.maxBytes) return {...result,content};
    if (maxSteps===1) throw new Error("One waveform sample exceeds the preview byte limit.");
    maxSteps = Math.max(1,Math.floor(Math.min(result.steps,maxSteps)/2));
  }
}
