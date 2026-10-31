import type { CstModule } from "../project/VeribleCst";
import type { StaticDeclaration } from "../project/ProjectTypes";
import type { VhdlSourceEntity } from "../project/VhdlSource";
import {
  defaultInstanceName,
  defaultTestbenchName,
  escapeIdentifier,
  escapeVerilogIdentifier,
  escapeVhdlIdentifier,
  isSafeVerilogIdentifier,
  verilogIdentifierIssue,
  vhdlIdentifierIssue,
} from "./Identifiers";
import {
  formatPortDeclaration,
  localParameterLines,
  renderInstantiation,
  targetForTestbench,
  targetFromVeribleModule,
  targetFromVhdlEntity,
  type TargetDeclaration,
  type TargetPort,
  validateTestbenchTarget,
} from "./Instantiation";
import {
  generationError,
  generationFailure,
  generationSuccess,
  type GenerationResult,
  type HdlTestbenchOptions,
} from "./GenerationTypes";

function verilogPortLines(ports: readonly TargetPort[], indent: string): readonly string[] {
  return ports.map((port) => `${indent}${formatPortDeclaration(port, "systemverilog").trimStart()}`);
}

function vhdlPortLines(ports: readonly TargetPort[], indent: string): readonly string[] {
  return ports.map((port) => `${indent}${formatPortDeclaration(port, "vhdl").trimStart()}`);
}

function testbenchContent(
  target: TargetDeclaration,
  options: HdlTestbenchOptions,
): GenerationResult<string> {
  const validated = validateTestbenchTarget(target);
  if (!validated.ok) return validated;
  const indent = options.indent ?? "  ";
  const lineEnding = options.lineEnding ?? "\n";
  const testbenchName = options.testbenchName
    ?? defaultTestbenchName(target.name, target.language);
  const testbenchNameIssue = target.language === "vhdl"
    ? vhdlIdentifierIssue(testbenchName)
    : verilogIdentifierIssue(testbenchName);
  if (testbenchNameIssue) {
    return generationFailure([generationError(
      "invalid-option",
      `Testbench name: ${testbenchNameIssue}`,
      "testbenchName",
    )]);
  }
  if (target.language !== "vhdl" && options.architectureName !== undefined) {
    return generationFailure([generationError(
      "invalid-option",
      "architectureName is only valid for a VHDL testbench.",
      "architectureName",
    )]);
  }
  if (target.language === "vhdl") {
    const architectureIssue = vhdlIdentifierIssue(
      options.architectureName ?? "sim",
    );
    if (architectureIssue) {
      return generationFailure([generationError(
        "invalid-option",
        `Testbench architecture name: ${architectureIssue}`,
        "architectureName",
      )]);
    }
  }
  const locals = localParameterLines(target, options);
  if (!locals.ok) return locals;
  if (target.language !== "vhdl") {
    const unsafeOverrides = Object.keys(options.parameterOverrides ?? {})
      .filter((name) => target.parameters.some((parameter) =>
        parameter.name === name && !isSafeVerilogIdentifier(parameter.name)));
    if (unsafeOverrides.length > 0) {
      return generationFailure(unsafeOverrides.map((name) =>
        generationError(
          "unsupported-type",
          `Parameter ${name} requires an escaped identifier; keep its declaration default because this Verible version cannot parse the named override.`,
          name,
        )));
    }
  }
  const parameterValues = Object.fromEntries(
    target.parameters
      .filter((parameter) =>
        target.language === "vhdl"
        || isSafeVerilogIdentifier(parameter.name))
      .map((parameter) => [
        parameter.name,
        escapeIdentifier(parameter.name, target.language),
      ]),
  );
  const instantiation = renderInstantiation(target, {
    ...options,
    // The local declarations preserve parameter types and defaults. Passing
    // every local value explicitly keeps dependent defaults in testbench scope.
    parameterOverrides: parameterValues,
    indent,
    lineEnding,
  });
  if (!instantiation.ok) return instantiation;

  if (target.language === "vhdl") {
    const escapedTestbenchName = escapeVhdlIdentifier(testbenchName);
    const architectureName = escapeVhdlIdentifier(
      options.architectureName ?? "sim",
    );
    const lines = [
      "library ieee;",
      "use ieee.std_logic_1164.all;",
      "use ieee.numeric_std.all;",
      "",
      `entity ${escapedTestbenchName} is`,
      `end entity ${escapedTestbenchName};`,
      "",
      `architecture ${architectureName} of ${escapedTestbenchName} is`,
      ...locals.content.lines,
      "",
      ...vhdlPortLines(target.ports, indent),
      "begin",
      `  -- TODO: Add stimulus. No clock, reset, or protocol behavior is inferred.`,
      ...instantiation.content.lines.map((line) => `${indent}${line}`),
      `end architecture ${architectureName};`,
      "",
    ];
    return generationSuccess(lines.join(lineEnding));
  }

  const escapedTestbenchName = escapeVerilogIdentifier(testbenchName);
  const lines = [
    `module ${escapedTestbenchName};`,
    ...locals.content.lines,
    "",
    ...verilogPortLines(target.ports, indent),
    "",
    `  // TODO: Add stimulus. No clock, reset, or protocol behavior is inferred.`,
    ...instantiation.content.lines.map((line) => `${indent}${line}`),
    "endmodule",
    "",
  ];
  return generationSuccess(lines.join(lineEnding));
}

export function generateHdlTestbench(
  declaration: StaticDeclaration,
  options: HdlTestbenchOptions = {},
): GenerationResult<string> {
  const target = targetForTestbench(declaration);
  if (!target.ok) return target;
  return testbenchContent(target.content, options);
}

export function generateVeribleModuleTestbench(
  module: CstModule,
  language: "verilog" | "systemverilog",
  options: HdlTestbenchOptions = {},
): GenerationResult<string> {
  return testbenchContent(
    targetFromVeribleModule(module, language),
    options,
  );
}

export function generateVhdlEntityTestbench(
  entity: VhdlSourceEntity,
  options: HdlTestbenchOptions = {},
): GenerationResult<string> {
  return testbenchContent(
    targetFromVhdlEntity(entity),
    options,
  );
}

export function defaultTestbenchInstanceName(
  declarationName: string,
  language: "verilog" | "systemverilog" | "vhdl",
): string {
  return defaultInstanceName(declarationName, language);
}

export function defaultTestbenchEntityName(
  declarationName: string,
  language: "verilog" | "systemverilog" | "vhdl",
): string {
  return escapeIdentifier(
    defaultTestbenchName(declarationName, language),
    language,
  );
}
