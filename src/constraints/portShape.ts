import type {
  ConstraintPortShape,
  ConstraintTopPort,
} from "./types";

export type ConstraintShapeLanguage =
  | "verilog"
  | "systemverilog"
  | "vhdl";

export interface ConstraintPortDimensionInput {
  readonly text: string;
  readonly expressions: readonly string[];
}

export interface ConstraintPortShapeInput {
  readonly typeText?: string;
  readonly hasDeclaredDirection?: boolean;
  readonly packedDimensions: readonly ConstraintPortDimensionInput[];
  readonly unpackedDimensions: readonly ConstraintPortDimensionInput[];
}

export interface ConstraintNetTarget {
  readonly port: ConstraintTopPort;
  readonly canonicalName: string;
  readonly bitIndex?: number;
}

export type ConstraintNetTargetResolution =
  | {
    readonly ok: true;
    readonly target: ConstraintNetTarget;
  }
  | {
    readonly ok: false;
    readonly reason: string;
  };

const SIMPLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/u;
const LITERAL_INDEX = /^(?:0|[1-9][0-9]*)$/u;
const SELECTED_IDENTIFIER =
  /^([A-Za-z_][A-Za-z0-9_$]*)(?:\[(0|[1-9][0-9]*)\]|<(0|[1-9][0-9]*)>)$/u;
const SIMPLE_BIT_TYPE =
  /^(?:bit|logic|reg|tri|wire)(?:\s+(?:signed|unsigned))?$/u;

export function classifyConstraintPortShape(
  language: ConstraintShapeLanguage,
  input: ConstraintPortShapeInput,
): ConstraintPortShape {
  return language === "vhdl"
    ? classifyVhdlShape(input)
    : classifyVerilogShape(input);
}

export function createConstraintTopPortMap(
  ports: readonly ConstraintTopPort[] | undefined,
): ReadonlyMap<string, ConstraintTopPort> {
  const result = new Map<string, ConstraintTopPort>();
  for (const port of ports ?? []) {
    validateTopPort(port);
    if (result.has(port.name)) {
      throw new TypeError(`Duplicate known top port: ${port.name}`);
    }
    result.set(port.name, port);
  }
  return result;
}

export function constraintPortSignature(
  ports: readonly ConstraintTopPort[],
): string {
  return JSON.stringify(ports
    .map((port) => [
      port.name,
      port.direction,
      port.shape,
      port.typeText ?? null,
      port.dimensions,
    ])
    .sort((left, right) =>
      String(left[0]) < String(right[0])
        ? -1
        : String(left[0]) > String(right[0])
          ? 1
          : 0));
}

export function resolveConstraintNetTarget(
  netName: string,
  ports: ReadonlyMap<string, ConstraintTopPort>,
): ConstraintNetTargetResolution {
  const name = netName.trim();
  if (SIMPLE_IDENTIFIER.test(name)) {
    const port = ports.get(name);
    if (!port) {
      return {
        ok: false,
        reason: `${netName} is not a selected static top-level port.`,
      };
    }
    if (port.shape.kind === "ambiguous") {
      return {
        ok: false,
        reason: `${netName} has an unresolved port shape: ${port.shape.reason}`,
      };
    }
    return {
      ok: true,
      target: {
        port,
        canonicalName: port.name,
      },
    };
  }

  const selected = SELECTED_IDENTIFIER.exec(name);
  if (!selected) {
    return {
      ok: false,
      reason:
        `${netName} is not an exact selected top-level port or non-negative literal bit selector.`,
    };
  }
  const baseName = selected[1]!;
  const port = ports.get(baseName);
  if (!port) {
    return {
      ok: false,
      reason: `${baseName} is not a selected static top-level port.`,
    };
  }
  if (port.shape.kind === "ambiguous") {
    return {
      ok: false,
      reason: `${baseName} has an unresolved port shape: ${port.shape.reason}`,
    };
  }
  if (port.shape.kind === "scalar") {
    return {
      ok: false,
      reason: `${netName} selects a bit from a scalar top-level port.`,
    };
  }
  const indexText = selected[2] ?? selected[3];
  const bitIndex = literalIndex(indexText);
  if (
    bitIndex === undefined
    || !rangeContains(port.shape.range.left, port.shape.range.right, bitIndex)
  ) {
    return {
      ok: false,
      reason:
        `${netName} selects a bit outside the declared literal range `
        + `[${String(port.shape.range.left)}:${String(port.shape.range.right)}].`,
    };
  }
  return {
    ok: true,
    target: {
      port,
      canonicalName: `${baseName}[${String(bitIndex)}]`,
      bitIndex,
    },
  };
}

export function isWholeScalarTarget(
  target: ConstraintNetTarget,
): boolean {
  return target.bitIndex === undefined && target.port.shape.kind === "scalar";
}

export function isWholeVectorTarget(
  target: ConstraintNetTarget,
): boolean {
  return target.bitIndex === undefined && target.port.shape.kind === "vector";
}

function classifyVerilogShape(
  input: ConstraintPortShapeInput,
): ConstraintPortShape {
  if (
    input.unpackedDimensions.length > 0
    || input.packedDimensions.length > 1
  ) {
    return ambiguous(
      "A port with unpacked or multiple packed dimensions is not treated as a scalar bus.",
    );
  }
  const packed = input.packedDimensions[0];
  if (packed !== undefined) {
    const range = literalRange(packed.expressions);
    if (!range) {
      return ambiguous(
        "The packed range is not a single non-negative literal range.",
      );
    }
    if (!knownVerilogBitBase(input.typeText, packed.text)) {
      return ambiguous(
        "The packed port type is not a recognized integral vector type.",
      );
    }
    return { kind: "vector", range };
  }
  if (
    input.hasDeclaredDirection !== true
    && (input.typeText === undefined || input.typeText.trim() === "")
  ) {
    return ambiguous(
      "The port has neither an explicit direction nor a readable type.",
    );
  }
  if (knownVerilogBitBase(input.typeText)) {
    return { kind: "scalar" };
  }
  return ambiguous(
    "The Verilog/SystemVerilog port type is not a recognized one-bit type.",
  );
}

function classifyVhdlShape(
  input: ConstraintPortShapeInput,
): ConstraintPortShape {
  const typeText = normalizeWhitespace(input.typeText ?? "").toLowerCase();
  if (
    typeText === "bit"
    || typeText === "std_logic"
    || typeText === "std_ulogic"
  ) {
    return { kind: "scalar" };
  }
  const vector = /^std_(?:logic|ulogic)_vector\s*\(\s*(0|[1-9][0-9]*)\s+(downto|to)\s+(0|[1-9][0-9]*)\s*\)$/u.exec(
    typeText,
  );
  if (vector) {
    const left = literalIndex(vector[1]);
    const right = literalIndex(vector[3]);
    const direction = vector[2];
    if (
      left !== undefined
      && right !== undefined
      && !(
        (direction === "downto" && left < right)
        || (direction === "to" && left > right)
      )
    ) {
      return { kind: "vector", range: { left, right } };
    }
    return ambiguous("The VHDL vector range is a null range.");
  }
  return ambiguous(
    "The VHDL port type is not a known scalar bit or literal std_logic/std_ulogic vector subtype.",
  );
}

function knownVerilogBitBase(
  typeText: string | undefined,
  packedText?: string,
): boolean {
  let base = normalizeWhitespace(typeText ?? "");
  if (packedText !== undefined) {
    const dimension = normalizeWhitespace(packedText);
    if (!base.endsWith(dimension)) return false;
    base = base.slice(0, -dimension.length).trim();
  }
  if (base.includes("[") || base.includes("]")) return false;
  if (base === "") return true;
  return SIMPLE_BIT_TYPE.test(base)
    || /^(?:wire|tri)\s+logic(?:\s+(?:signed|unsigned))?$/u.test(base)
    || /^var\s+logic(?:\s+(?:signed|unsigned))?$/u.test(base);
}

function literalRange(
  expressions: readonly string[],
): { readonly left: number; readonly right: number } | undefined {
  if (expressions.length !== 2) return undefined;
  const left = literalIndex(expressions[0]);
  const right = literalIndex(expressions[1]);
  return left === undefined || right === undefined
    ? undefined
    : { left, right };
}

function literalIndex(value: string | undefined): number | undefined {
  if (value === undefined || !LITERAL_INDEX.test(value.trim())) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function rangeContains(left: number, right: number, index: number): boolean {
  return index >= Math.min(left, right) && index <= Math.max(left, right);
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

function validateTopPort(port: ConstraintTopPort): void {
  if (
    typeof port !== "object"
    || port === null
    || typeof port.name !== "string"
    || port.name.trim() === ""
    || !["input", "output", "inout", "unknown"].includes(port.direction)
    || !Array.isArray(port.dimensions)
    || port.dimensions.some((dimension) => typeof dimension !== "string")
    || (
      port.typeText !== undefined
      && typeof port.typeText !== "string"
    )
  ) {
    throw new TypeError(
      "knownTopPorts entries require a name, direction, typed shape, and dimensions array.",
    );
  }
  const shape = port.shape;
  if (
    typeof shape !== "object"
    || shape === null
    || (
      shape.kind === "scalar"
      && "range" in shape
    )
    || (
      shape.kind === "vector"
      && (
        typeof shape.range !== "object"
        || shape.range === null
        || !Number.isSafeInteger(shape.range.left)
        || shape.range.left < 0
        || !Number.isSafeInteger(shape.range.right)
        || shape.range.right < 0
      )
    )
    || (
      shape.kind === "ambiguous"
      && (
        typeof shape.reason !== "string"
        || shape.reason.trim() === ""
      )
    )
    || (
      shape.kind !== "scalar"
      && shape.kind !== "vector"
      && shape.kind !== "ambiguous"
    )
  ) {
    throw new TypeError(
      "knownTopPorts entries require a scalar, literal-vector, or ambiguous shape.",
    );
  }
}

function ambiguous(reason: string): ConstraintPortShape {
  return { kind: "ambiguous", reason };
}
