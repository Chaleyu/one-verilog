import { isSystemVerilogIdentifier, parseSvaExpression } from "./expression";
import {
  getOperatorSupport,
  SVA_OPERATOR_SUPPORT,
} from "./operators";
import { analyzeProtocolSuggestions } from "./protocol";
import {
  provenanceHeader,
  SVA_ATTRIBUTION,
} from "./provenance";
import type {
  SvaArtifact,
  SvaDiagnostic,
  SvaDiagnosticCode,
  SvaEventKind,
  SvaExpectedLevel,
  SvaGeneratedProperty,
  SvaGenerationOptions,
  SvaGenerationResult,
  SvaGuardInput,
  SvaInput,
  SvaNode,
  SvaProtocolTemplate,
  SvaReset,
  SvaSignalDeclaration,
  SvaSourceMapping,
  SvaSourceRef,
  SvaStatistics,
  SvaTiming,
} from "./types";

const NON_OVERLAPPED_EXACT = new Set(["-|>", "-|->", "-|-", "-|", "|=>"]);
const FLEXIBLE_OPERATORS = new Set([
  "~>",
  "<-~>",
  "~->",
  "-~>",
  "-~",
  "~-",
  "~",
]);
const ALL_EVENTS = new Set<SvaEventKind>([
  "level",
  "rise",
  "fall",
  "change",
  "stable",
  "unknown",
]);
const MAX_CONFIG_INTEGER = 1_000_000;

interface CompiledProperty {
  readonly property: SvaGeneratedProperty;
  readonly guarded: boolean;
}

interface GuardCompilation {
  readonly ok: boolean;
  readonly iff: readonly string[];
  readonly disableIff: readonly string[];
  readonly identifiers: readonly string[];
}

interface TimingCompilation {
  readonly timing?: SvaTiming;
  readonly meaningful: boolean;
}

function diagnostic(
  code: SvaDiagnosticCode,
  severity: SvaDiagnostic["severity"],
  message: string,
  source?: SvaSourceRef,
): SvaDiagnostic {
  return {
    code,
    severity,
    message,
    ...(source === undefined ? {} : { source }),
  };
}

function levelExpression(
  signal: string,
  expectedLevel: SvaExpectedLevel | undefined,
): string | undefined {
  if (expectedLevel === "low") return `!${signal}`;
  if (expectedLevel === "high") return signal;
  return undefined;
}

function eventExpression(
  signal: string,
  event: SvaEventKind,
  expectedLevel?: SvaExpectedLevel,
): string | undefined {
  switch (event) {
    case "level":
      return levelExpression(signal, expectedLevel);
    case "rise":
      return `$rose(${signal})`;
    case "fall":
      return `$fell(${signal})`;
    case "change":
      return `$changed(${signal})`;
    case "stable":
      if (expectedLevel === undefined) return `$stable(${signal})`;
      return `($stable(${signal}) && ${
        expectedLevel === "low" ? `!${signal}` : signal
      })`;
    case "unknown":
      return undefined;
  }
}

function validInteger(value: unknown, minimum: number): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= minimum;
}

function compileGuards(
  guards: SvaGuardInput | undefined,
  source: SvaSourceRef | undefined,
  diagnostics: SvaDiagnostic[],
): GuardCompilation {
  const iff: string[] = [];
  const disableIff: string[] = [];
  const identifiers = new Set<string>();
  let failed = false;
  for (const [kind, expressions] of [
    ["iff", guards?.iff ?? []],
    ["disable-iff", guards?.disableIff ?? []],
  ] as const) {
    for (const expression of expressions) {
      const parsed = parseSvaExpression(expression, source);
      if (!parsed.ok || parsed.expression === undefined) {
        failed = true;
        diagnostics.push(
          parsed.diagnostic
          ?? diagnostic("invalid-guard", "error", `Invalid ${kind} guard.`, source),
        );
        continue;
      }
      if (kind === "iff") {
        iff.push(parsed.expression);
      } else {
        disableIff.push(parsed.expression);
      }
      for (const identifier of parsed.identifiers) identifiers.add(identifier);
    }
  }
  return {
    ok: !failed,
    iff,
    disableIff,
    identifiers: [...identifiers].sort(),
  };
}

function alignAndDelay(
  source: SvaNode,
  target: SvaNode,
  sampleDelta: number,
  period: number,
  phase: number,
  sourceRef: SvaSourceRef | undefined,
  diagnostics: SvaDiagnostic[],
): TimingCompilation {
  if (!Number.isSafeInteger(sampleDelta)) {
    diagnostics.push(diagnostic(
      "non-integer-delay",
      "error",
      "Edge sampleDelta must be an integer visual time delta.",
      sourceRef,
    ));
    return { meaningful: false };
  }
  if (sampleDelta < 0) {
    diagnostics.push(diagnostic(
      "negative-delay",
      "error",
      "Edge sampleDelta is negative and is never rewritten to an absolute value.",
      sourceRef,
    ));
    return { meaningful: false };
  }
  const impliedDelta = target.sampleTime - source.sampleTime;
  if (impliedDelta !== sampleDelta) {
    diagnostics.push(diagnostic(
      "invalid-edge",
      "error",
      `Edge sampleDelta ${String(sampleDelta)} does not match target/source times (${String(impliedDelta)}).`,
      sourceRef,
    ));
    return { meaningful: false };
  }
  const sourceAligned = (source.sampleTime - phase) % period === 0;
  const targetAligned = (target.sampleTime - phase) % period === 0;
  if (!sourceAligned || !targetAligned) {
    diagnostics.push(diagnostic(
      "non-sampling-node",
      "error",
      `Nodes must be positioned on the selected clock sampling grid (period ${String(period)}, phase ${String(phase)}).`,
      sourceRef,
    ));
    return { meaningful: false };
  }
  const visualDelta = sampleDelta;
  if (visualDelta % period !== 0) {
    diagnostics.push(diagnostic(
      "non-integer-delay",
      "error",
      `Visual delta ${String(visualDelta)} is not an integer number of selected clock cycles.`,
      sourceRef,
    ));
    return { meaningful: false };
  }
  return {
    meaningful: true,
    timing: {
      sourceSampleIndex: source.waveIndex,
      targetSampleIndex: target.waveIndex,
      sourceSampleTime: source.sampleTime,
      targetSampleTime: target.sampleTime,
      visualDelta,
      delayCycles: visualDelta / period,
      totalDelayCycles: visualDelta / period,
    },
  };
}

function assertTimingSemantics(
  operator: string,
  timing: SvaTiming,
  sourceRef: SvaSourceRef | undefined,
  diagnostics: SvaDiagnostic[],
): string | undefined {
  if (operator === "+" && timing.delayCycles !== 0) {
    diagnostics.push(diagnostic(
      "invalid-conjunction-timing",
      "error",
      "The + operator is a same-cycle conjunction and requires aligned source and target samples.",
      sourceRef,
    ));
    return undefined;
  }
  if (NON_OVERLAPPED_EXACT.has(operator) && timing.delayCycles === 0) {
    diagnostics.push(diagnostic(
      "same-cycle-nonoverlap",
      "error",
      `${operator} starts its consequent at cycle 1 and cannot represent same-cycle nodes; use |-> for a same-cycle relation.`,
      sourceRef,
    ));
    return undefined;
  }
  return operator;
}

function statementBody(
  operator: string,
  sourceExpression: string,
  targetExpression: string,
  timing: SvaTiming,
  guards: GuardCompilation,
  flexibleBounds: { readonly min: number; readonly max: number } | undefined,
  sourceRef: SvaSourceRef | undefined,
  diagnostics: SvaDiagnostic[],
): string | undefined {
  const antecedentParts = [sourceExpression, ...guards.iff];
  const antecedent = antecedentParts.length === 1
    ? antecedentParts[0]!
    : `(${antecedentParts.join(" && ")})`;
  if (operator === "+") {
    const conjunction = `(${sourceExpression} && ${targetExpression})`;
    return guards.iff.length === 0
      ? conjunction
      : `${antecedent} |-> ${conjunction}`;
  }
  if (FLEXIBLE_OPERATORS.has(operator)) {
    if (flexibleBounds === undefined) {
      diagnostics.push(diagnostic(
        "flexible-bounds-required",
        "error",
        `${operator} requires an explicit finite clock-cycle response range.`,
        sourceRef,
      ));
      return undefined;
    }
    return `${antecedent} |-> ##[${String(flexibleBounds.min)}:${String(flexibleBounds.max)}] ${targetExpression}`;
  }
  if (NON_OVERLAPPED_EXACT.has(operator)) {
    const extra = timing.totalDelayCycles - 1;
    const consequent = extra === 0
      ? targetExpression
      : `##${String(extra)} ${targetExpression}`;
    return `${antecedent} |=> ${consequent}`;
  }
  const consequent = timing.totalDelayCycles === 0
    ? targetExpression
    : `##${String(timing.totalDelayCycles)} ${targetExpression}`;
  return `${antecedent} |-> ${consequent}`;
}

function propertyText(
  name: string,
  body: string,
  clockSignal: string,
  clockEdge: "posedge" | "negedge",
  disableExpression?: string,
): {
  readonly property: string;
  readonly assertion: string;
} {
  const clockHeader = disableExpression === undefined
    ? `  @(${clockEdge} ${clockSignal})`
    : `  @(${clockEdge} ${clockSignal}) disable iff (${disableExpression})`;
  return {
    property: [
      `property ${name};`,
      clockHeader,
      `    ${body};`,
      "endproperty",
    ].join("\n"),
    assertion: [
      `${name}_check: assert property (${name})`,
      `  else $error(${JSON.stringify(`one-verilog SVA check ${name} failed`)});`,
    ].join("\n"),
  };
}

function buildModuleCode(
  moduleName: string,
  signals: readonly string[],
  declarations: ReadonlyMap<string, SvaSignalDeclaration>,
  properties: readonly SvaGeneratedProperty[],
  wrapInModule: boolean,
): string {
  const renderedProperties = properties.flatMap((entry) =>
    [entry.property, entry.assertion, ""]);
  if (!wrapInModule) {
    return [
      provenanceHeader(),
      "",
      ...renderedProperties,
    ].join("\n").trimEnd();
  }
  const ports = signals.map((signal) => {
    const declaration = declarations.get(signal);
    const kind = declaration?.kind ?? "logic";
    const width = declaration?.width;
    const type = width === undefined
      ? kind
      : `${kind} [${String(width - 1)}:0]`;
    return `  input ${type} ${signal}`;
  });
  return [
    provenanceHeader(),
    "",
    `module ${moduleName} (`,
    ports.join(",\n"),
    ");",
    "",
    ...renderedProperties,
    "endmodule",
  ].join("\n").trimEnd();
}

function emptyStatistics(
  input: SvaInput,
  diagnostics: readonly SvaDiagnostic[],
  protocolSuggestions: number,
): SvaStatistics {
  return {
    inputEdges: input.edges.length,
    inputSegments: input.edges.length,
    generatedProperties: 0,
    exact: 0,
    immediate: 0,
    flexible: 0,
    stability: 0,
    change: 0,
    guarded: 0,
    withReset: 0,
    protocolTemplates: 0,
    protocolSuggestions,
    errors: diagnostics.filter((entry) => entry.severity === "error").length,
    warnings: diagnostics.filter((entry) => entry.severity === "warning").length,
  };
}

function failure(
  input: SvaInput,
  diagnostics: readonly SvaDiagnostic[],
  suggestions: ReturnType<typeof analyzeProtocolSuggestions>,
): SvaGenerationResult {
  return {
    ok: false,
    artifact: null,
    diagnostics,
    statistics: emptyStatistics(input, diagnostics, suggestions.length),
    protocolSuggestions: suggestions,
    ...(input.metadata === undefined ? {} : { waveMetadata: input.metadata }),
  };
}

function compileReset(
  reset: SvaReset | null | undefined,
  diagnostics: SvaDiagnostic[],
): string | undefined {
  if (reset == null) return undefined;
  if (!isSystemVerilogIdentifier(reset.signal)) {
    diagnostics.push(diagnostic(
      "invalid-reset",
      "error",
      `Reset signal is not a supported regular SystemVerilog identifier: ${JSON.stringify(reset.signal)}`,
    ));
    return undefined;
  }
  if (reset.active !== "high" && reset.active !== "low") {
    diagnostics.push(diagnostic(
      "invalid-reset",
      "error",
      "Reset polarity must be explicitly high or low.",
    ));
    return undefined;
  }
  return reset.active === "low" ? `!${reset.signal}` : reset.signal;
}

function compileProtocolTemplates(
  templates: readonly SvaProtocolTemplate[],
  samplingClock: string,
  resetCondition: string | undefined,
  diagnostics: SvaDiagnostic[],
  guardSignals: Set<string>,
): readonly SvaGeneratedProperty[] {
  const properties: SvaGeneratedProperty[] = [];
  for (const [index, template] of templates.entries()) {
    const source = template.source;
    if (!isSystemVerilogIdentifier(template.name)) {
      diagnostics.push(diagnostic(
        "protocol-template",
        "error",
        `Protocol template name is not a safe SystemVerilog identifier: ${JSON.stringify(template.name)}`,
        source,
      ));
      continue;
    }
    const signals = [template.triggerSignal, template.responseSignal];
    if (signals.some((signal) => !isSystemVerilogIdentifier(signal))) {
      diagnostics.push(diagnostic(
        "protocol-template",
        "error",
        "Protocol template contains an invalid signal identifier.",
        source,
      ));
      continue;
    }
    if (
      !validInteger(template.minCycles, 0)
      || !validInteger(template.maxCycles, 0)
      || template.maxCycles < template.minCycles
    ) {
      diagnostics.push(diagnostic(
        "protocol-template",
        "error",
        "Protocol template latency must be a finite inclusive integer cycle range.",
        source,
      ));
      continue;
    }
    if (
      (template.triggerEvent === "level" && template.triggerLevel === undefined)
      || (template.responseEvent === "level" && template.responseLevel === undefined)
    ) {
      diagnostics.push(diagnostic(
        "protocol-template",
        "error",
        "Protocol template level events require an explicit low/high expected level.",
        source,
      ));
      continue;
    }
    const trigger = eventExpression(
      template.triggerSignal,
      template.triggerEvent,
      template.triggerLevel,
    );
    const response = eventExpression(
      template.responseSignal,
      template.responseEvent,
      template.responseLevel,
    );
    if (trigger === undefined || response === undefined) {
      diagnostics.push(diagnostic(
        "protocol-template",
        "error",
        "Protocol template events must be explicitly supported.",
        source,
      ));
      continue;
    }
    const guards = compileGuards(template.guards, source, diagnostics);
    if (!guards.ok) continue;
    for (const signal of guards.identifiers) guardSignals.add(signal);
    const antecedent = guards.iff.length === 0
      ? trigger
      : `(${[trigger, ...guards.iff].join(" && ")})`;
    const body =
      `${antecedent} |-> ##[${String(template.minCycles)}:${String(template.maxCycles)}] ${response}`;
    const name = `sva_protocol_${String(index).padStart(3, "0")}_${template.name}`;
    const disabled = [
      ...(resetCondition === undefined ? [] : [resetCondition]),
      ...guards.disableIff,
    ];
    const rendered = propertyText(
      name,
      body,
      samplingClock,
      "posedge",
      disabled.length === 0 ? undefined : disabled.join(" || "),
    );
    const property = rendered.property;
    properties.push({
      name,
      property,
      assertion: rendered.assertion,
      sourceMapping: {
        generatedName: name,
        edgeIndex: -1,
        segmentIndex: -1,
        sourceNode: template.triggerSignal,
        targetNode: template.responseSignal,
        operator: "explicit-protocol-template",
        relation: "flexible",
        sourceEvent: template.triggerEvent,
        targetEvent: template.responseEvent,
        ...(template.triggerLevel === undefined
          ? {}
          : { sourceExpectedLevel: template.triggerLevel }),
        ...(template.responseLevel === undefined
          ? {}
          : { targetExpectedLevel: template.responseLevel }),
        timing: {
          sourceSampleIndex: 0,
          targetSampleIndex: 0,
          sourceSampleTime: 0,
          targetSampleTime: template.maxCycles,
          visualDelta: 0,
          delayCycles: template.minCycles,
          totalDelayCycles: template.maxCycles,
          flexibleMinCycles: template.minCycles,
          flexibleMaxCycles: template.maxCycles,
        },
        ...(source?.pointer === undefined ? {} : { pointer: source.pointer }),
        ...(source?.span === undefined ? {} : { span: source.span }),
      },
    });
  }
  return properties;
}

function validateDeclarations(
  declarations: readonly SvaSignalDeclaration[] | undefined,
  diagnostics: SvaDiagnostic[],
): Map<string, SvaSignalDeclaration> {
  const output = new Map<string, SvaSignalDeclaration>();
  for (const declaration of declarations ?? []) {
    if (!isSystemVerilogIdentifier(declaration.name)) {
      diagnostics.push(diagnostic(
        "invalid-signal",
        "error",
        `Signal declaration name is invalid: ${JSON.stringify(declaration.name)}`,
      ));
      continue;
    }
    if (output.has(declaration.name)) {
      diagnostics.push(diagnostic(
        "invalid-signal",
        "error",
        `Signal declaration is duplicated: ${declaration.name}`,
      ));
      continue;
    }
    if (
      declaration.kind !== undefined
      && declaration.kind !== "logic"
      && declaration.kind !== "wire"
    ) {
      diagnostics.push(diagnostic(
        "invalid-signal",
        "error",
        `Signal declaration kind is invalid for ${declaration.name}.`,
      ));
      continue;
    }
    if (
      declaration.width !== undefined
      && !validInteger(declaration.width, 1)
    ) {
      diagnostics.push(diagnostic(
        "invalid-signal",
        "error",
        `Signal width must be a positive integer: ${declaration.name}`,
      ));
      continue;
    }
    output.set(declaration.name, declaration);
  }
  return output;
}

/**
 * Pure, deterministic conversion. No source expression is evaluated and no
 * arbitrary text is copied into generated SystemVerilog.
 */
export function generateSva(
  input: SvaInput,
  options: SvaGenerationOptions,
): SvaGenerationResult {
  const diagnostics: SvaDiagnostic[] = [...(input.diagnostics ?? [])];
  const declarationMetadataKeys = input.metadata === undefined
    ? []
    : [
        ["clock", input.metadata.clock],
        ["reset", input.metadata.reset],
      ].flatMap(([key, value]) => value === undefined ? [] : [key]);
  if (declarationMetadataKeys.length > 0) {
    diagnostics.push(diagnostic(
      "metadata-not-executed",
      "warning",
      `Preserved WaveSVA metadata (${declarationMetadataKeys.join(", ")}) is not inferred. Clock and reset require explicit typed options.`,
    ));
  }
  const executableMetadataKeys = input.metadata === undefined
    ? []
    : [
        ["condition", input.metadata.condition],
        ["conditions", input.metadata.conditions],
        ["properties", input.metadata.properties],
        ["custom_properties", input.metadata.customProperties],
        ["extended_config", input.metadata.extendedConfig],
      ].flatMap(([key, value]) => value === undefined ? [] : [key]);
  if (executableMetadataKeys.length > 0) {
    diagnostics.push(diagnostic(
      "metadata-not-executed",
      "error",
      `WaveSVA executable metadata (${executableMetadataKeys.join(", ")}) is preserved but cannot be evaluated implicitly. Map it to validated guards or explicit protocol templates.`,
    ));
  }
  const suggestions = analyzeProtocolSuggestions(input.nodes);
  const sampling = options.sampling;
  if (
    sampling === undefined
    || !isSystemVerilogIdentifier(sampling.clockSignal)
    || (sampling.clockEdge !== "posedge" && sampling.clockEdge !== "negedge")
  ) {
    diagnostics.push(diagnostic(
      "invalid-sampling",
      "error",
      "Clock signal, clock edge, integer period, and integer phase must be explicit.",
    ));
  } else {
    if (!validInteger(sampling.period, 1) || sampling.period > MAX_CONFIG_INTEGER) {
      diagnostics.push(diagnostic(
        "invalid-sampling",
        "error",
        "Sampling period must be a positive bounded integer.",
      ));
    }
    if (
      !Number.isSafeInteger(sampling.phase)
      || Math.abs(sampling.phase) > MAX_CONFIG_INTEGER
    ) {
      diagnostics.push(diagnostic(
        "invalid-sampling",
        "error",
        "Sampling phase must be a bounded integer.",
      ));
    }
  }
  const resetCondition = compileReset(options.reset, diagnostics);
  const moduleName = options.module?.name ?? "hdl_sva_checks";
  if (!isSystemVerilogIdentifier(moduleName)) {
    diagnostics.push(diagnostic(
      "invalid-input",
      "error",
      `Module name is invalid: ${JSON.stringify(moduleName)}`,
    ));
  }
  const declarations = validateDeclarations(
    options.module?.signalDeclarations,
    diagnostics,
  );
  const undeclaredSignalPolicy =
    options.module?.undeclaredSignalPolicy ?? "error";
  if (
    undeclaredSignalPolicy !== "error"
    && undeclaredSignalPolicy !== "scalar"
  ) {
    diagnostics.push(diagnostic(
      "invalid-input",
      "error",
      "undeclaredSignalPolicy must be error or scalar.",
    ));
  }
  const nodes = new Map<string, SvaNode>();
  for (const node of input.nodes) {
    if (node.id === "" || nodes.has(node.id)) {
      diagnostics.push(diagnostic(
        "duplicate-node",
        "error",
        `Node ID must be unique and non-empty: ${JSON.stringify(node.id)}`,
        node.source,
      ));
      continue;
    }
    if (!isSystemVerilogIdentifier(node.signal)) {
      diagnostics.push(diagnostic(
        "invalid-signal",
        "error",
        `Node ${node.id} has an unsupported signal name: ${JSON.stringify(node.signal)}`,
        node.source,
      ));
    }
    if (!ALL_EVENTS.has(node.event)) {
      diagnostics.push(diagnostic(
        "invalid-event",
        "error",
        `Node ${node.id} has an invalid event kind.`,
        node.source,
      ));
    }
    if (!validInteger(node.waveIndex, 0)) {
      diagnostics.push(diagnostic(
        "invalid-node",
        "error",
        `Node ${node.id} wave index must be a non-negative integer.`,
        node.source,
      ));
    }
    if (!Number.isSafeInteger(node.sampleTime)) {
      diagnostics.push(diagnostic(
        "invalid-node",
        "error",
        `Node ${node.id} sample time must be an integer.`,
        node.source,
      ));
    }
    nodes.set(node.id, node);
  }
  if (input.edges.length === 0) {
    diagnostics.push(diagnostic(
      "no-edges",
      "error",
      "At least one typed waveform edge is required.",
    ));
  }

  const compiled: CompiledProperty[] = [];
  const signals = new Set<string>();
  const guardSignals = new Set<string>();
  if (typeof sampling?.clockSignal === "string"
    && isSystemVerilogIdentifier(sampling.clockSignal)) {
    signals.add(sampling.clockSignal);
  }
  if (
    options.reset != null
    && isSystemVerilogIdentifier(options.reset.signal)
  ) {
    if (options.reset.signal === sampling?.clockSignal) {
      diagnostics.push(diagnostic(
        "invalid-reset",
        "error",
        "Reset and clock signals must be different.",
      ));
    }
    signals.add(options.reset.signal);
  }
  for (const node of input.nodes) {
    if (isSystemVerilogIdentifier(node.signal)) signals.add(node.signal);
  }
  const samplingUsable =
    typeof sampling?.clockSignal === "string"
    && isSystemVerilogIdentifier(sampling.clockSignal)
    && (sampling.clockEdge === "posedge" || sampling.clockEdge === "negedge")
    && validInteger(sampling.period, 1)
    && sampling.period <= MAX_CONFIG_INTEGER
    && Number.isSafeInteger(sampling.phase)
    && Math.abs(sampling.phase) <= MAX_CONFIG_INTEGER;

  for (const [edgeIndex, edge] of input.edges.entries()) {
    const sourceNode = nodes.get(edge.sourceNode);
    const targetNode = nodes.get(edge.targetNode);
    if (sourceNode === undefined || targetNode === undefined) {
      diagnostics.push(diagnostic(
        "unknown-node",
        "error",
        `Edge references unknown node ${JSON.stringify(
          sourceNode === undefined ? edge.sourceNode : edge.targetNode,
        )}.`,
        edge.source,
      ));
      continue;
    }
    if (sourceNode.id === targetNode.id) {
      diagnostics.push(diagnostic(
        "invalid-edge",
        "error",
        "An edge must connect two distinct nodes.",
        edge.source,
      ));
      continue;
    }
    const support = getOperatorSupport(edge.operator);
    if (support === undefined) {
      diagnostics.push(diagnostic(
        "unknown-operator",
        "error",
        `Unknown WaveDrom edge operator ${JSON.stringify(edge.operator)}.`,
        edge.source,
      ));
      continue;
    }
    if (!support.supported) {
      diagnostics.push(diagnostic(
        "unsupported-operator",
        "error",
        `WaveDrom operator ${edge.operator} has no supported SVA mapping.`,
        edge.source,
      ));
      continue;
    }
    const operatorDefinesEvent =
      support.family === "stability" || support.family === "change";
    if (
      !operatorDefinesEvent
      && (sourceNode.event === "unknown" || targetNode.event === "unknown")
    ) {
      diagnostics.push(diagnostic(
        "invalid-event",
        "error",
        "Unknown node event is not replaced with a permanently true assertion.",
        edge.source,
      ));
      continue;
    }
    if (
      !operatorDefinesEvent
      && (
        (sourceNode.event === "level" && sourceNode.expectedLevel === undefined)
        || (targetNode.event === "level" && targetNode.expectedLevel === undefined)
      )
    ) {
      diagnostics.push(diagnostic(
        "invalid-event",
        "error",
        "A level node must retain an explicit low/high expectedLevel; it is not emitted as an unconditional signal test.",
        edge.source,
      ));
      continue;
    }
    const sourceExpression =
      support.family === "stability"
        ? eventExpression(sourceNode.signal, "stable", sourceNode.expectedLevel)
        : support.family === "change"
          ? eventExpression(sourceNode.signal, "change")
          : eventExpression(
              sourceNode.signal,
              sourceNode.event,
              sourceNode.expectedLevel,
            );
    const targetExpression =
      support.family === "stability"
        ? eventExpression(targetNode.signal, "stable", targetNode.expectedLevel)
        : support.family === "change"
          ? eventExpression(targetNode.signal, "change")
          : eventExpression(
              targetNode.signal,
              targetNode.event,
              targetNode.expectedLevel,
            );
    if (sourceExpression === undefined || targetExpression === undefined) {
      diagnostics.push(diagnostic(
        "invalid-event",
        "error",
        "Node event cannot be represented by the supported SVA predicate subset.",
        edge.source,
      ));
      continue;
    }
    if (!samplingUsable) continue;
    const timed = alignAndDelay(
      sourceNode,
      targetNode,
      edge.sampleDelta,
      sampling.period,
      sampling.phase,
      edge.source,
      diagnostics,
    );
    if (!timed.meaningful || timed.timing === undefined) continue;
    const operator = assertTimingSemantics(
      edge.operator,
      timed.timing,
      edge.source,
      diagnostics,
    );
    if (operator === undefined) continue;
    const guards = compileGuards(edge.guards, edge.source, diagnostics);
    if (!guards.ok) continue;
    for (const signal of guards.identifiers) guardSignals.add(signal);
    let flexibleBounds: { readonly min: number; readonly max: number } | undefined;
    if (support.requiresExplicitBounds) {
      if (
        edge.flexibleDelay === undefined
        || !validInteger(edge.flexibleDelay.minCycles, 0)
        || !validInteger(edge.flexibleDelay.maxCycles, 0)
        || edge.flexibleDelay.maxCycles < edge.flexibleDelay.minCycles
      ) {
        diagnostics.push(diagnostic(
          "invalid-flexible-bounds",
          "error",
          `${edge.operator} requires minCycles/maxCycles as a valid finite integer range.`,
          edge.source,
        ));
        continue;
      }
      flexibleBounds = {
        min: edge.flexibleDelay.minCycles,
        max: edge.flexibleDelay.maxCycles,
      };
    }
    const body = statementBody(
      operator,
      sourceExpression,
      targetExpression,
      {
        ...timed.timing,
        ...(flexibleBounds === undefined
          ? {}
          : {
              flexibleMinCycles: flexibleBounds.min,
              flexibleMaxCycles: flexibleBounds.max,
            }),
      },
      guards,
      flexibleBounds,
      edge.source,
      diagnostics,
    );
    if (body === undefined) continue;
    const generatedName =
      `sva_edge_${String(edgeIndex).padStart(3, "0")}`;
    const disabled = [
      ...(resetCondition === undefined ? [] : [resetCondition]),
      ...guards.disableIff,
    ];
    const rendered = propertyText(
      generatedName,
      body,
      sampling.clockSignal,
      sampling.clockEdge,
      disabled.length === 0 ? undefined : disabled.join(" || "),
    );
    const property = rendered.property;
    const sourceMapping: SvaSourceMapping = {
      generatedName,
      edgeIndex: edge.source?.edgeIndex ?? edgeIndex,
      segmentIndex: edge.source?.segmentIndex ?? 0,
      sourceNode: edge.sourceNode,
      targetNode: edge.targetNode,
      operator: edge.operator,
      relation: support.family,
      sourceEvent: sourceNode.event,
      targetEvent: targetNode.event,
      ...(sourceNode.expectedLevel === undefined
        ? {}
        : { sourceExpectedLevel: sourceNode.expectedLevel }),
      ...(targetNode.expectedLevel === undefined
        ? {}
        : { targetExpectedLevel: targetNode.expectedLevel }),
      timing: {
        ...timed.timing,
        ...(NON_OVERLAPPED_EXACT.has(edge.operator)
          ? {
              consequentDelayCycles: timed.timing.totalDelayCycles - 1,
            }
          : {}),
        ...(flexibleBounds === undefined
          ? {}
          : {
              flexibleMinCycles: flexibleBounds.min,
              flexibleMaxCycles: flexibleBounds.max,
            }),
      },
      ...(edge.source?.pointer === undefined ? {} : { pointer: edge.source.pointer }),
      ...(edge.source?.span === undefined ? {} : { span: edge.source.span }),
    };
    compiled.push({
      guarded: guards.iff.length > 0 || guards.disableIff.length > 0,
      property: {
        name: generatedName,
        property,
        assertion: rendered.assertion,
        sourceMapping,
      },
    });
  }

  const protocolProperties = compileProtocolTemplates(
    options.protocolTemplates ?? [],
    sampling.clockSignal,
    resetCondition,
    diagnostics,
    guardSignals,
  );
  for (const signal of guardSignals) signals.add(signal);
  for (const template of options.protocolTemplates ?? []) {
    if (isSystemVerilogIdentifier(template.triggerSignal)) {
      signals.add(template.triggerSignal);
    }
    if (isSystemVerilogIdentifier(template.responseSignal)) {
      signals.add(template.responseSignal);
    }
  }
  const wrapInModule = options.wrapInModule ?? true;
  if (wrapInModule && undeclaredSignalPolicy === "error") {
    const implicitScalarSignals = new Set([
      sampling.clockSignal,
      ...(options.reset == null ? [] : [options.reset.signal]),
    ]);
    for (const signal of signals) {
      if (
        !implicitScalarSignals.has(signal)
        && !declarations.has(signal)
      ) {
        diagnostics.push(diagnostic(
          "undeclared-signal",
          "error",
          `Signal ${signal} has no explicit declaration; width and type are unknown, so the module wrapper will not scalarize it.`,
        ));
      }
    }
  }
  if (diagnostics.some((entry) => entry.severity === "error")) {
    return failure(input, diagnostics, suggestions);
  }
  for (const signal of signals) {
    if (declarations.has(signal) && !isSystemVerilogIdentifier(signal)) {
      diagnostics.push(diagnostic(
        "invalid-signal",
        "error",
        `Invalid declared signal ${JSON.stringify(signal)}.`,
      ));
    }
  }
  if (diagnostics.some((entry) => entry.severity === "error")) {
    return failure(input, diagnostics, suggestions);
  }
  const properties = [
    ...compiled.map((entry) => entry.property),
    ...protocolProperties,
  ];
  const orderedSignals = [...signals].sort((left, right) =>
    left === sampling.clockSignal
      ? -1
      : right === sampling.clockSignal
        ? 1
        : left.localeCompare(right));
  const code = buildModuleCode(
    moduleName,
    orderedSignals,
    declarations,
    properties,
    wrapInModule,
  );
  const sourceMappings = properties.map((entry) => entry.sourceMapping);
  const statistics: SvaStatistics = {
    inputEdges: input.edges.length,
    inputSegments: input.edges.length,
    generatedProperties: properties.length,
    exact: sourceMappings.filter((entry) => entry.relation === "exact").length,
    immediate: sourceMappings.filter((entry) => entry.relation === "immediate").length,
    flexible: sourceMappings.filter((entry) => entry.relation === "flexible").length,
    stability: sourceMappings.filter((entry) => entry.relation === "stability").length,
    change: sourceMappings.filter((entry) => entry.relation === "change").length,
    guarded: compiled.filter((entry) => entry.guarded).length,
    withReset: resetCondition === undefined ? 0 : properties.length,
    protocolTemplates: protocolProperties.length,
    protocolSuggestions: suggestions.length,
    errors: 0,
    warnings: diagnostics.filter((entry) => entry.severity === "warning").length,
  };
  const artifact: SvaArtifact = {
    moduleName,
    code,
    properties,
    sourceMappings,
    signals: orderedSignals,
    statistics,
    protocolSuggestions: suggestions,
    attribution: SVA_ATTRIBUTION,
    ...(input.metadata === undefined ? {} : { waveMetadata: input.metadata }),
  };
  return { ok: true, artifact, diagnostics };
}

export { SVA_OPERATOR_SUPPORT };
