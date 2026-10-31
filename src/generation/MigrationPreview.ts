import {
  generationError,
  generationFailure,
  generationSuccess,
  type GenerationDiagnostic,
  type GenerationResult,
  type MigrationPreview,
  type MigrationPreviewEntry,
  type MigrationPreviewOptions,
  type MigrationRule,
} from "./GenerationTypes";

function stableValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableValue).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableValue((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameValue(left: unknown, right: unknown): boolean {
  return stableValue(left) === stableValue(right);
}

function validateRules(
  rules: readonly MigrationRule[],
): GenerationDiagnostic[] {
  const diagnostics: GenerationDiagnostic[] = [];
  const sources = new Set<string>();
  const targets = new Set<string>();
  for (const rule of rules) {
    if (!rule.sourceKey.trim() || !rule.targetKey.trim()) {
      diagnostics.push(generationError(
        "invalid-option",
        "Migration source and target keys must be non-empty.",
      ));
      continue;
    }
    if (sources.has(rule.sourceKey)) {
      diagnostics.push(generationError(
        "duplicate-member",
        `Migration rule source ${rule.sourceKey} appears more than once.`,
        rule.sourceKey,
      ));
    }
    if (targets.has(rule.targetKey)) {
      diagnostics.push(generationError(
        "duplicate-member",
        `Migration rule target ${rule.targetKey} is produced by more than one source.`,
        rule.targetKey,
      ));
    }
    sources.add(rule.sourceKey);
    targets.add(rule.targetKey);
  }
  return diagnostics;
}

/**
 * Build an explicit, side-effect-free migration preview. Unknown source keys
 * are reported as unsupported, and conflicting target values are never put in
 * the proposed settings.
 */
export function createMigrationPreview(
  options: MigrationPreviewOptions,
): GenerationResult<MigrationPreview> {
  const ruleDiagnostics = validateRules(options.rules);
  if (ruleDiagnostics.length > 0) return generationFailure(ruleDiagnostics);

  const rulesBySource = new Map(
    options.rules.map((rule) => [rule.sourceKey, rule] as const),
  );
  const existing = options.existingTargetSettings ?? {};
  const proposed = new Map<string, unknown>();
  const entries: MigrationPreviewEntry[] = [];
  const diagnosticList: GenerationDiagnostic[] = [];
  const handled = new Set<string>();
  let complete = true;

  for (const [sourceKey, sourceValue] of Object.entries(options.sourceSettings)) {
    const rule = rulesBySource.get(sourceKey);
    if (!rule) {
      complete = false;
      entries.push({
        sourceKey,
        sourceValue,
        status: "unsupported",
        message: "No explicit migration rule exists; the value was left unchanged.",
      });
      continue;
    }
    handled.add(sourceKey);
    let proposedValue: unknown;
    try {
      proposedValue = rule.transform ? rule.transform(sourceValue) : sourceValue;
    } catch (error) {
      complete = false;
      const message = `Migration transform for ${sourceKey} failed: ${error instanceof Error ? error.message : String(error)}`;
      entries.push({
        sourceKey,
        targetKey: rule.targetKey,
        sourceValue,
        status: "failed",
        message,
      });
      diagnosticList.push(generationError("invalid-option", message, sourceKey));
      continue;
    }

    if (Object.hasOwn(existing, rule.targetKey)) {
      if (sameValue(existing[rule.targetKey], proposedValue)) {
        proposed.set(rule.targetKey, existing[rule.targetKey]);
        entries.push({
          sourceKey,
          targetKey: rule.targetKey,
          sourceValue,
          proposedValue,
          status: "unchanged",
          message: "The target already has the same value.",
        });
      } else {
        complete = false;
        entries.push({
          sourceKey,
          targetKey: rule.targetKey,
          sourceValue,
          proposedValue,
          status: "conflict",
          message: "The target already has a different value; the proposed value was withheld.",
        });
      }
      continue;
    }

    proposed.set(rule.targetKey, proposedValue);
    entries.push({
      sourceKey,
      targetKey: rule.targetKey,
      sourceValue,
      proposedValue,
      status: "mapped",
      message: "Explicit migration rule applied.",
    });
  }

  for (const rule of options.rules) {
    if (handled.has(rule.sourceKey)) continue;
    entries.push({
      sourceKey: rule.sourceKey,
      targetKey: rule.targetKey,
      status: "unsupported",
      message: "The source value is absent; no target value was generated.",
    });
  }

  return generationSuccess({
    proposedSettings: Object.fromEntries(proposed),
    entries,
    complete,
    writesFiles: false,
  }, diagnosticList);
}
