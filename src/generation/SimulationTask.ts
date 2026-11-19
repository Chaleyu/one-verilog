import {
  generationError,
  generationFailure,
  generationSuccess,
  type GenerationResult,
  type SimulationTaskOptions,
} from "./GenerationTypes";
import type { StaticDeclaration } from "../project/ProjectTypes";

interface VsCodeTask {
  readonly label: string;
  readonly type: "process";
  readonly command: string;
  readonly args?: readonly string[];
  readonly options?: { readonly cwd?: string };
  readonly dependsOn?: string | readonly string[];
  readonly problemMatcher: readonly [];
  readonly group?: "test";
  readonly presentation?: {
    readonly reveal: "always";
    readonly panel: "dedicated";
    readonly clear: true;
  };
}

interface TasksTemplate {
  readonly version: "2.0.0";
  readonly tasks: readonly VsCodeTask[];
}

function validate(options: SimulationTaskOptions): readonly ReturnType<typeof generationError>[] {
  const diagnostics = [];
  if (!options.top.trim()) {
    diagnostics.push(generationError("missing-value", "A simulation top name is required.", "top"));
  }
  if (options.top.includes("\0")) {
    diagnostics.push(generationError("invalid-option", "The simulation top contains a NUL character.", "top"));
  }
  if (!Array.isArray(options.files) || options.files.length === 0) {
    diagnostics.push(generationError(
      "missing-value",
      "At least one source file is required for a simulation task template.",
      "files",
    ));
  }
  for (const [index, file] of (options.files ?? []).entries()) {
    if (!file.trim() || file.includes("\0")) {
      diagnostics.push(generationError(
        "invalid-option",
        `Source file ${String(index + 1)} is empty or contains a NUL character.`,
        "files",
      ));
    }
  }
  for (const [index, directory] of (options.includeDirectories ?? []).entries()) {
    if (!directory.trim() || directory.includes("\0")) {
      diagnostics.push(generationError(
        "invalid-option",
        `Include directory ${String(index + 1)} is empty or contains a NUL character.`,
        "includeDirectories",
      ));
    }
  }
  for (const [index, definition] of (options.defines ?? []).entries()) {
    if (!definition.trim() || definition.includes("\0")) {
      diagnostics.push(generationError(
        "invalid-option",
        `Preprocessor definition ${String(index + 1)} is empty or contains a NUL character.`,
        "defines",
      ));
    }
  }
  if (options.topLibrary !== undefined && !isLibraryName(options.topLibrary)) {
    diagnostics.push(generationError(
      "invalid-option",
      "The top VHDL library must be a valid GHDL library name.",
      "topLibrary",
    ));
  }
  for (const [file, libraries] of Object.entries(
    options.sourceLibraries ?? {},
  )) {
    if (libraries.length > 1) {
      diagnostics.push(generationError(
        "incomplete-compilation-context",
        `Source ${file} belongs to more than one VHDL library; no library mapping was guessed.`,
        "sourceLibraries",
      ));
      continue;
    }
    if (libraries.some((library) => !isLibraryName(library))) {
      diagnostics.push(generationError(
        "invalid-option",
        `Source ${file} has an invalid VHDL library name.`,
        "sourceLibraries",
      ));
    }
  }
  if (options.command !== undefined && !options.command.trim()) {
    diagnostics.push(generationError(
      "invalid-option",
      "A custom simulation command must not be empty.",
      "command",
    ));
  }
  if (options.command === undefined && options.args !== undefined) {
    diagnostics.push(generationError(
      "invalid-option",
      "Custom simulation arguments require a custom command.",
      "args",
    ));
  }
  return diagnostics;
}

function isLibraryName(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/u.test(value);
}

function customTask(options: SimulationTaskOptions): VsCodeTask {
  return {
    label: options.taskLabel ?? `Simulate ${options.top.trim()}`,
    type: "process",
    command: options.command!.trim(),
    args: [...(options.args ?? [])],
    ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
    problemMatcher: [],
    group: "test",
    presentation: { reveal: "always", panel: "dedicated", clear: true },
  };
}

function defaultTasks(options: SimulationTaskOptions): readonly VsCodeTask[] {
  const top = options.top.trim();
  const files = [...options.files];
  if (options.toolchain === "vivado") {
    const snapshot = `${top}_sim`;
    const vhdl = options.language === "vhdl";
    const compile = `Compile ${top} (${vhdl ? "xvhdl" : "xvlog"})`;
    const elaborate = `Elaborate ${top} (xelab)`;
    if (vhdl) {
      return [
        {
          label: compile,
          type: "process",
          command: options.toolPaths?.xvhdl ?? "xvhdl",
          args: [...files],
          ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
          problemMatcher: [],
          presentation: { reveal: "always", panel: "dedicated", clear: true },
        },
        {
          label: elaborate,
          type: "process",
          command: options.toolPaths?.xelab ?? "xelab",
          args: ["-debug", "typical", "-s", snapshot, top],
          ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
          dependsOn: compile,
          problemMatcher: [],
          presentation: { reveal: "always", panel: "dedicated", clear: true },
        },
        {
          label: `Simulate ${top}`,
          type: "process",
          command: options.toolPaths?.xsim ?? "xsim",
          args: [snapshot, "-runall"],
          ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
          dependsOn: elaborate,
          problemMatcher: [],
          group: "test",
          presentation: { reveal: "always", panel: "dedicated", clear: true },
        },
      ];
    }
    return [
      {
        label: compile,
        type: "process",
        command: options.toolPaths?.xvlog ?? "xvlog",
        args: [
          ...(options.language === "systemverilog" ? ["--sv"] : []),
          ...(options.includeDirectories ?? []).flatMap((directory) => ["-i", directory]),
          ...(options.defines ?? []).flatMap((definition) => ["-d", definition]),
          ...files,
        ],
        ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
        problemMatcher: [],
        presentation: { reveal: "always", panel: "dedicated", clear: true },
      },
      {
        label: elaborate,
        type: "process",
        command: options.toolPaths?.xelab ?? "xelab",
        args: ["-debug", "typical", "-s", snapshot, top],
        ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
        dependsOn: compile,
        problemMatcher: [],
        presentation: { reveal: "always", panel: "dedicated", clear: true },
      },
      {
        label: `Simulate ${top}`,
        type: "process",
        command: options.toolPaths?.xsim ?? "xsim",
        args: [snapshot, "-runall"],
        ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
        dependsOn: elaborate,
        problemMatcher: [],
        group: "test",
        presentation: { reveal: "always", panel: "dedicated", clear: true },
      },
    ];
  }
  if (options.language === "vhdl") {
    const groups = groupVhdlSources(options);
    const analyzeTasks: VsCodeTask[] = [];
    let previousAnalyze: string | undefined;
    for (const [index, group] of groups.entries()) {
      const label = groups.length === 1
        ? `Analyze ${top}`
        : `Analyze ${top} ${String(index + 1)}: ${group.library}`;
      analyzeTasks.push({
        label,
        type: "process",
        command: options.toolPaths?.ghdl ?? "ghdl",
        args: [
          "-a",
          ...(group.library === "work" ? [] : [`--work=${group.library}`]),
          ...group.files,
        ],
        ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
        ...(previousAnalyze ? { dependsOn: previousAnalyze } : {}),
        problemMatcher: [],
        presentation: { reveal: "always", panel: "dedicated", clear: true },
      });
      previousAnalyze = label;
    }
    const elaborate = `Elaborate ${top}`;
    const topLibrary = options.topLibrary ?? "work";
    return [
      ...analyzeTasks,
      {
        label: elaborate,
        type: "process",
        command: options.toolPaths?.ghdl ?? "ghdl",
        args: [
          "-e",
          ...(topLibrary === "work" ? [] : [`--work=${topLibrary}`]),
          top,
        ],
        ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
        dependsOn: previousAnalyze,
        problemMatcher: [],
        presentation: { reveal: "always", panel: "dedicated", clear: true },
      },
      {
        label: `Simulate ${top}`,
        type: "process",
        command: options.toolPaths?.ghdl ?? "ghdl",
        args: [
          "-r",
          ...(topLibrary === "work" ? [] : [`--work=${topLibrary}`]),
          top,
          `--stop-time=${options.stopTime ?? "1us"}`,
        ],
        ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
        dependsOn: elaborate,
        problemMatcher: [],
        group: "test",
        presentation: { reveal: "always", panel: "dedicated", clear: true },
      },
    ];
  }
  const label = `Simulate ${top}`;
  const output =
    `\${workspaceFolder}/simulation-${safeArtifactStem(top)}.vvp`;
  return [
    {
      label: `Compile ${top}`,
      type: "process",
      command: options.toolPaths?.iverilog ?? "iverilog",
      args: [
        options.language === "systemverilog" ? "-g2012" : "-g2005",
        ...(options.includeDirectories ?? []).map((directory) =>
          `-I${directory}`),
        ...(options.defines ?? []).map((definition) =>
          `-D${definition}`),
        "-s",
        top,
        "-o",
        output,
        ...files,
      ],
      ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
      problemMatcher: [],
      presentation: { reveal: "always", panel: "dedicated", clear: true },
    },
    {
      label,
      type: "process",
      command: options.toolPaths?.vvp ?? "vvp",
      args: [output],
      ...(options.cwd ? { options: { cwd: options.cwd } } : {}),
      dependsOn: `Compile ${top}`,
      problemMatcher: [],
      group: "test",
      presentation: { reveal: "always", panel: "dedicated", clear: true },
    },
  ];
}

function safeArtifactStem(value: string): string {
  const stem = value
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .replace(/^\.+/u, "")
    .replace(/[._]+$/u, "");
  return stem || "top";
}

function groupVhdlSources(
  options: SimulationTaskOptions,
): readonly {
  readonly library: string;
  readonly files: readonly string[];
}[] {
  const groups: {
    library: string;
    files: string[];
  }[] = [];
  for (const file of options.files) {
    const libraries = options.sourceLibraries?.[file] ?? [];
    const library = libraries[0] ?? "work";
    const previous = groups.at(-1);
    if (previous?.library === library) previous.files.push(file);
    else groups.push({ library, files: [file] });
  }
  return groups;
}

/** Generate a VS Code tasks.json snippet. Tasks only run when the user starts one. */
export function generateSimulationTask(
  options: SimulationTaskOptions,
): GenerationResult<string> {
  const diagnostics = validate(options);
  if (diagnostics.length > 0) return generationFailure(diagnostics);
  const template: TasksTemplate = {
    version: "2.0.0",
    tasks: options.command === undefined
      ? defaultTasks(options)
      : [customTask(options)],
  };
  return generationSuccess(`${JSON.stringify(template, null, 2)}\n`);
}

export function generateSimulationTaskForDeclaration(
  declaration: StaticDeclaration,
  files: readonly string[],
  options: Omit<SimulationTaskOptions, "language" | "top" | "files"> = {},
): GenerationResult<string> {
  return generateSimulationTask({
    ...options,
    language: declaration.language,
    top: declaration.name,
    files,
  });
}
