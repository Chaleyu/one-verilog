import { createHash } from "node:crypto";

const variableReference = /\$\{([^{}]+)\}/g;
const contextKinds = new Map([
  ["code", ["#comment", "#compiler-directive", "#git-conflict-marker"]],
  ["literal", []],
  ["macroString", ["#compiler-directive"]],
]);

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function interpolateString(value, resolveVariable) {
  return value.replace(variableReference, (_match, name) => resolveVariable(name));
}

export function expandGrammar(grammar) {
  const input = structuredClone(grammar);
  const variables = input.variables ?? {};
  const resolvedVariables = new Map();
  const resolving = new Set();
  const unresolved = new Set();

  const resolveVariable = (name) => {
    if (resolvedVariables.has(name)) {
      return resolvedVariables.get(name);
    }
    if (!Object.hasOwn(variables, name)) {
      throw new Error(`Unknown TextMate variable: ${name}`);
    }
    if (resolving.has(name)) {
      throw new Error(`Cyclic TextMate variable reference: ${name}`);
    }

    resolving.add(name);
    const resolved = interpolateString(String(variables[name]), resolveVariable);
    resolving.delete(name);
    resolvedVariables.set(name, resolved);
    return resolved;
  };

  const visit = (value) => {
    if (typeof value === "string") {
      const interpolated = interpolateString(value, resolveVariable);
      for (const match of interpolated.matchAll(variableReference)) {
        unresolved.add(match[0]);
      }
      return interpolated;
    }
    if (Array.isArray(value)) {
      return value.map(visit);
    }
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, visit(child)]),
      );
    }
    return value;
  };

  for (const name of Object.keys(variables)) {
    resolveVariable(name);
  }

  delete input.variables;
  const expanded = visit(input);
  if (unresolved.size > 0) {
    throw new Error(`Unresolved TextMate variables: ${[...unresolved].join(", ")}`);
  }
  return expanded;
}

export function prependContextIncludes(grammar) {
  const visit = (value) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") {
      return;
    }

    if (typeof value.begin === "string" && typeof value.end === "string") {
      const rawKind = value.contextKind;
      delete value.contextKind;
      const kind = rawKind ?? "code";
      if (typeof kind !== "string" || !contextKinds.has(kind)) {
        const ruleName = typeof value.name === "string" ? ` on rule "${value.name}"` : "";
        throw new Error(
          `Unknown contextKind "${String(rawKind)}"${ruleName}. `
          + `Expected one of: ${[...contextKinds.keys()].join(", ")}.`,
        );
      }
      const injected = contextKinds.get(kind).map((include) => ({ include }));
      value.patterns = [...injected, ...(value.patterns ?? [])];
    }

    Object.values(value).forEach(visit);
  };

  visit(grammar.repository);
  visit(grammar.patterns);
  const serialized = JSON.stringify(grammar);
  if (serialized.includes("contextKind")) {
    throw new Error("Internal contextKind metadata remained in the generated grammar.");
  }
  return grammar;
}

export function validateInternalIncludes(grammar) {
  const repository = new Set(Object.keys(grammar.repository ?? {}));
  const missing = new Set();

  const visit = (value) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") {
      return;
    }
    if (
      typeof value.include === "string"
      && value.include.startsWith("#")
      && !repository.has(value.include.slice(1))
    ) {
      missing.add(value.include);
    }
    Object.values(value).forEach(visit);
  };

  visit(grammar.patterns);
  visit(grammar.repository);
  if (missing.size > 0) {
    throw new Error(`Unresolved grammar includes: ${[...missing].join(", ")}`);
  }
}
