import * as path from "node:path";

import {
  filesForLanguages,
  librariesForVhdl,
  targetLanguage,
} from "./plan";
import type {
  ValidationBackendConfiguration,
  ValidationBackendDescriptor,
  ValidationBackendId,
  ValidationCommand,
  ValidationProjectPlan,
} from "./types";

export const VALIDATION_BACKENDS: readonly ValidationBackendDescriptor[] = [
  {
    id: "verible-syntax",
    displayName: "Verible Syntax",
    languages: ["verilog", "systemverilog"],
    executableNames: ["verible-verilog-syntax"],
    purpose: "syntax",
    commercial: false,
    runtimeVerification: {
      status: "verified",
      evidence:
        "Windows x64, Verible v0.0-4298-g085eef05, concurrent real-process test",
    },
  },
  {
    id: "verible-lint",
    displayName: "Verible Lint",
    languages: ["verilog", "systemverilog"],
    executableNames: ["verible-verilog-lint"],
    purpose: "lint",
    commercial: false,
    runtimeVerification: {
      status: "verified",
      evidence:
        "Windows x64, Verible v0.0-4298-g085eef05, real syntax-error diagnostic",
    },
  },
  {
    id: "xvlog",
    displayName: "Vivado xvlog",
    languages: ["verilog", "systemverilog"],
    executableNames: ["xvlog"],
    purpose: "compile-only",
    commercial: true,
    runtimeVerification: {
      status: "verified",
      evidence:
        "Windows x64, Vivado Simulator 2026.1 and 2021.2 xvlog.bat",
    },
  },
  {
    id: "vlog",
    displayName: "Questa/ModelSim vlog",
    languages: ["verilog", "systemverilog"],
    executableNames: ["vlog"],
    purpose: "compile-only",
    commercial: true,
    runtimeVerification: {
      status: "unverified",
      evidence: "Questa/ModelSim is not installed in the verification environment.",
    },
  },
  {
    id: "iverilog",
    displayName: "Icarus Verilog",
    languages: ["verilog", "systemverilog"],
    executableNames: ["iverilog"],
    purpose: "compile-only",
    commercial: false,
    runtimeVerification: {
      status: "verified",
      evidence: "Fedora Linux WSL, Icarus Verilog 13.0 stable",
    },
  },
  {
    id: "verilator",
    displayName: "Verilator",
    languages: ["verilog", "systemverilog"],
    executableNames: ["verilator", "verilator_bin"],
    purpose: "lint",
    commercial: false,
    runtimeVerification: {
      status: "verified",
      evidence:
        "Fedora Linux 44 Remote-WSL x64, external Verilator 5.052: "
        + "3/3 real core checks plus a real VS Code backend host covering "
        + "available, positive completion, source-located failure, disable "
        + "cleanup, and workdir release; the parent 112/112 suite includes "
        + "the original 98 checks. The external runtime is not managed. "
        + "Linux desktop, Windows, macOS, and synthesis equivalence remain "
        + "unverified.",
    },
  },
  {
    id: "slang",
    displayName: "Slang",
    languages: ["verilog", "systemverilog"],
    executableNames: ["slang"],
    purpose: "compile-only",
    commercial: false,
    runtimeVerification: {
      status: "verified",
      evidence:
        "Fedora Linux 44 WSL, Slang 12.0.0+545f88b2e: real core checks and "
        + "a Remote-WSL 98/98 Icarus/Slang backend-host run. Other hosts and "
        + "platforms remain unverified.",
    },
  },
  {
    id: "xvhdl",
    displayName: "Vivado xvhdl",
    languages: ["vhdl"],
    executableNames: ["xvhdl"],
    purpose: "compile-only",
    commercial: true,
    runtimeVerification: {
      status: "verified",
      evidence: "Windows x64, Vivado Simulator 2026.1 xvhdl.bat",
    },
  },
  {
    id: "vcom",
    displayName: "Questa/ModelSim vcom",
    languages: ["vhdl"],
    executableNames: ["vcom"],
    purpose: "compile-only",
    commercial: true,
    runtimeVerification: {
      status: "unverified",
      evidence: "Questa/ModelSim is not installed in the verification environment.",
    },
  },
  {
    id: "ghdl",
    displayName: "GHDL",
    languages: ["vhdl"],
    executableNames: ["ghdl"],
    purpose: "compile-only",
    commercial: false,
    runtimeVerification: {
      status: "verified",
      evidence:
        "Windows x64, GHDL 6.0.0 mcode: real pkg/rtl named-library compilation "
        + "verified in the core adapter and development plus isolated-installed "
        + "VS Code hosts for the fixed 8ed candidate "
        + "(a3e491c02dca9b11d26f56250c768a3e34a60e48cfc7f886ca38ac6d25669589), "
        + "including source diagnostics and temporary-work cleanup. Unicode "
        + "source paths remain an expected-failure boundary in GHDL's own cf "
        + "parser for this version. Other platforms and future packages are "
        + "unverified.",
    },
  },
];

const INDEX = new Map(
  VALIDATION_BACKENDS.map((descriptor) => [descriptor.id, descriptor]),
);

export class ValidationArgumentError extends Error {
  public override readonly name = "ValidationArgumentError";

  public constructor(message: string) {
    super(message);
  }
}

export function backendDescriptor(
  id: ValidationBackendId,
): ValidationBackendDescriptor {
  const descriptor = INDEX.get(id);
  if (!descriptor) {
    throw new TypeError(`Unknown validation backend: ${id}`);
  }
  return descriptor;
}

export function enabledValidationBackendIds(
  backends: Partial<
    Record<ValidationBackendId, ValidationBackendConfiguration>
  >,
): readonly ValidationBackendId[] {
  return VALIDATION_BACKENDS
    .filter((descriptor) => backends[descriptor.id]?.enabled === true)
    .map((descriptor) => descriptor.id);
}

function optionMatches(
  argument: string,
  option: string,
  separator: "=" | ":" | "both" = "=",
): boolean {
  if (argument === option) {
    return true;
  }
  if (separator === "=") {
    return argument.startsWith(`${option}=`);
  }
  if (separator === ":") {
    return argument.startsWith(`${option}:`);
  }
  return argument.startsWith(`${option}=`)
    || argument.startsWith(`${option}:`);
}

function rejectSourceSelectionArgs(
  id: ValidationBackendId,
  args: readonly string[],
): void {
  if (
    id === "xvlog"
    && (
      args.some((argument) =>
        [
          "-f",
          "--file",
          "-prj",
          "--prj",
          "-work",
          "--work",
          "-L",
          "--lib",
        ].some(
          (option) => optionMatches(argument, option),
        ))
      || args.some((argument) =>
        optionMatches(argument, "-i")
        || optionMatches(argument, "-d"))
    )
  ) {
    throw new ValidationArgumentError(
      "xvlog custom args may not select filelists, includes, defines, or work libraries; use the unified validation plan instead.",
    );
  }
  if (
    id === "vlog"
    && (
      args.some((argument) =>
        ["-f", "-F", "-work", "-L"].some(
          (option) => optionMatches(argument, option),
        )
        || argument.startsWith("+incdir+")
        || argument.startsWith("+define+"))
    )
  ) {
    throw new ValidationArgumentError(
      "vlog custom args may not select filelists, includes, defines, or work libraries; use the unified validation plan instead.",
    );
  }
  if (
    id === "iverilog"
    && (
      args.some((argument) =>
        ["-c", "-f", "-y", "-Y", "-l"].some(
          (option) => optionMatches(argument, option),
        )
        || argument.startsWith("-I")
        || argument.startsWith("-D"))
    )
  ) {
    throw new ValidationArgumentError(
      "iverilog custom args may not select filelists, libraries, includes, or defines; use the unified validation plan instead.",
    );
  }
  if (
    (id === "verilator" || id === "slang")
    && (
      args.some((argument) =>
        [
          "-f",
          "-F",
          "--filelist",
          "--file-list",
          "-y",
          "--library",
          "--libdir",
        ].some(
          (option) => optionMatches(argument, option),
        )
        || argument.startsWith("-I")
        || argument.startsWith("-D"))
    )
  ) {
    throw new ValidationArgumentError(
      `${id} custom args may not select filelists, includes, or defines; use the unified validation plan instead.`,
    );
  }
  if (
    (id === "xvhdl" || id === "vcom")
    && args.some((argument) =>
      ["-f", "-F", "-work", "--work", "-L", "--lib", "--libdir"].some((option) =>
        optionMatches(argument, option)))
  ) {
    throw new ValidationArgumentError(
      `${id} custom args may not select filelists or work libraries; use the unified validation plan instead.`,
    );
  }
  if (
    id === "ghdl"
    && args.some((argument) =>
      optionMatches(argument, "--work", "both")
      || optionMatches(argument, "--workdir", "both")
      || argument.startsWith("-P"))
  ) {
    throw new ValidationArgumentError(
      "ghdl custom args may not select work libraries or search paths; use the unified validation plan instead.",
    );
  }
}

const NON_COMPILE_ARGUMENTS: Record<
  ValidationBackendId,
  readonly string[]
> = {
  "verible-syntax": ["-help", "--help", "-version", "--version"],
  "verible-lint": ["-help", "--help", "-version", "--version"],
  "xvlog": ["-h", "-help", "--help", "-version", "--version"],
  "vlog": ["-help", "-version"],
  "iverilog": ["-h", "-V"],
  "verilator": ["--help", "--version"],
  "slang": ["--help", "--version"],
  "xvhdl": ["-help", "--help", "-version", "--version"],
  "vcom": ["-help", "-version"],
  "ghdl": ["--help", "--version"],
};

function rejectNonCompileArgs(
  id: ValidationBackendId,
  args: readonly string[],
): void {
  const flag = args.find((argument) =>
    NON_COMPILE_ARGUMENTS[id].includes(argument));
  if (flag !== undefined) {
    throw new ValidationArgumentError(
      `${id} custom args may not use ${flag} because it switches the tool `
      + "into help/version mode instead of compiling the unified source plan.",
    );
  }
}

function customArgs(
  id: ValidationBackendId,
  config: ValidationBackendConfiguration,
): readonly string[] {
  const args = config.args ?? [];
  if (args.some((argument) => typeof argument !== "string")) {
    throw new ValidationArgumentError(
      `${id} custom args must be an argv array of strings.`,
    );
  }
  rejectNonCompileArgs(id, args);
  rejectSourceSelectionArgs(id, args);
  return args;
}

function validWorkLibrary(value: string | undefined, fallback = "work"): string {
  const result = value?.trim() || fallback;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(result)) {
    throw new ValidationArgumentError(
      `Work library must be a simple logical name inside the temporary directory: ${result}`,
    );
  }
  return result;
}

function includesAsPairs(
  plan: ValidationProjectPlan,
  flag: string,
): readonly string[] {
  return plan.includeDirectories.flatMap((directory) => [
    flag,
    directory,
  ]);
}

function includesAsAttached(
  plan: ValidationProjectPlan,
  flag: string,
): readonly string[] {
  return plan.includeDirectories.map((directory) =>
    `${flag}${directory}`);
}

function definesAsPairs(
  plan: ValidationProjectPlan,
  flag: string,
): readonly string[] {
  return plan.defines.flatMap((definition) => [flag, definition]);
}

function definesAsAttached(
  plan: ValidationProjectPlan,
  flag: string,
): readonly string[] {
  return plan.defines.map((definition) => `${flag}${definition}`);
}

function command(
  args: readonly string[],
  requiredDirectories?: readonly string[],
  responseFile?: ValidationCommand["responseFile"],
): ValidationCommand {
  return { args, requiredDirectories, responseFile };
}

const XVLOG_COMMAND_BUDGET = 6_000;
const XVLOG_RESPONSE_FILE = "xvlog-files.f";

function estimatedWindowsLauncherLength(args: readonly string[]): number {
  return 128 + args.reduce(
    (total, argument) => total + Math.max(32, argument.length + 3),
    0,
  );
}

function asciiPath(value: string): boolean {
  return /^[\x00-\x7f]*$/u.test(value);
}

function xvlogResponseLine(file: string): string {
  if (/["\r\n\0]/u.test(file)) {
    throw new ValidationArgumentError(
      `xvlog response paths cannot contain quotes or line breaks: ${file}`,
    );
  }
  return `"${file.replaceAll("\\", "/")}"`;
}

export function buildValidationCommands(
  id: ValidationBackendId,
  plan: ValidationProjectPlan,
  config: ValidationBackendConfiguration,
  workDirectory: string,
  platform: NodeJS.Platform = process.platform,
): readonly ValidationCommand[] {
  const descriptor = backendDescriptor(id);
  if (!descriptor.languages.includes(targetLanguage(plan))) {
    return [];
  }
  const custom = customArgs(id, config);
  const verilogFiles = filesForLanguages(
    plan,
    ["verilog", "systemverilog"],
  );
  const hasSystemVerilog = plan.orderedFiles.some((file) =>
    file.language === "systemverilog");

  switch (id) {
    case "verible-syntax":
    case "verible-lint":
      return [command([...custom, ...verilogFiles])];
    case "xvlog": {
      const fixedArgs = ["--nolog"];
      if (hasSystemVerilog) fixedArgs.push("-sv");
      fixedArgs.push(...includesAsPairs(plan, "-i"));
      fixedArgs.push(...definesAsPairs(plan, "-d"));
      fixedArgs.push(...custom);
      if (platform !== "win32") {
        return [command([...fixedArgs, ...verilogFiles])];
      }
      if (
        estimatedWindowsLauncherLength([...fixedArgs, ...verilogFiles])
          <= XVLOG_COMMAND_BUDGET
      ) {
        return [command([...fixedArgs, ...verilogFiles])];
      }
      if (verilogFiles.every(asciiPath)) {
        if (
          estimatedWindowsLauncherLength(
            [...fixedArgs, "-f", XVLOG_RESPONSE_FILE],
          ) > XVLOG_COMMAND_BUDGET
        ) {
          throw new ValidationArgumentError(
            "xvlog fixed options exceed the safe Windows launcher budget.",
          );
        }
        const responsePath = path.join(workDirectory, XVLOG_RESPONSE_FILE);
        return [command(
          [...fixedArgs, "-f", XVLOG_RESPONSE_FILE],
          [workDirectory],
          {
            path: responsePath,
            content: `${verilogFiles.map(xvlogResponseLine).join("\r\n")}\r\n`,
          },
        )];
      }
      throw new ValidationArgumentError(
        "Windows xvlog cannot safely preserve the unified compilation-unit semantics "
        + "for this non-ASCII source list: Windows response files do not "
        + "decode these paths, and splitting would create multiple "
        + "compilation units. No validation process was started.",
      );
    }
    case "vlog": {
      const args = [
        "-nologo",
        "-work",
        validWorkLibrary(config.workLibrary),
      ];
      if (hasSystemVerilog) args.push("-sv");
      args.push(
        ...plan.includeDirectories.map((directory) =>
          `+incdir+${directory}`),
        ...plan.defines.map((definition) => `+define+${definition}`),
        ...custom,
        ...verilogFiles,
      );
      return [command(args)];
    }
    case "iverilog": {
      const args = [
        "-t",
        "null",
        hasSystemVerilog ? "-g2012" : "-g2005",
      ];
      args.push(
        ...includesAsPairs(plan, "-I"),
        ...definesAsPairs(plan, "-D"),
        ...custom,
        ...verilogFiles,
      );
      return [command(args)];
    }
    case "verilator": {
      const args = hasSystemVerilog
        ? ["-sv", "--lint-only"]
        : ["--lint-only"];
      args.push(
        ...includesAsAttached(plan, "-I"),
        ...definesAsAttached(plan, "-D"),
        ...custom,
        ...verilogFiles,
      );
      return [command(args)];
    }
    case "slang": {
      const args = [
        ...includesAsPairs(plan, "-I"),
        ...definesAsPairs(plan, "-D"),
        ...custom,
        ...verilogFiles,
      ];
      return [command(args)];
    }
    case "xvhdl":
      return librariesForVhdl(plan).map((library) =>
        command([
          "--nolog",
          "--2008",
          "--work",
          validWorkLibrary(library.name),
          ...custom,
          ...library.files,
        ]));
    case "vcom":
      return librariesForVhdl(plan).map((library) =>
        command([
          "-nologo",
          "-2008",
          "-work",
          validWorkLibrary(library.name),
          ...custom,
          ...library.files,
        ]));
    case "ghdl": {
      const ghdlDirectory = path.join(workDirectory, "ghdl");
      return librariesForVhdl(plan).map((library) =>
        command(
          [
            "-a",
            "--std=08",
            `--work=${validWorkLibrary(library.name)}`,
            `--workdir=${ghdlDirectory}`,
            `-P${ghdlDirectory}`,
            ...custom,
            ...library.files,
          ],
          [ghdlDirectory],
        ));
    }
  }
}
