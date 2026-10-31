import type { SvaWaveHandoff } from "../waveform/model";
import { projectWaveformHandoff } from "./adapter";
import { generateSva } from "./generator";
import type {
  SvaGenerationOptions,
  SvaGenerationResult,
} from "./types";

/**
 * Renderer-facing entry point after `toSvaWaveInput(document)` succeeds.
 * The caller supplies the explicit clock/reset policy; no metadata is inferred.
 */
export function generateSvaFromWaveHandoff(
  handoff: SvaWaveHandoff,
  options: SvaGenerationOptions,
): SvaGenerationResult {
  return generateSva(
    projectWaveformHandoff(handoff).input,
    options,
  );
}
