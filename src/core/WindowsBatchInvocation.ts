export interface WindowsBatchLauncher {
  readonly kind: "cmd-env-argv" | "custom";
  readonly executable: string;
  readonly argsBeforeScript: readonly string[];
  readonly argsAfterScript: readonly string[];
}

export interface WindowsBatchInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly batchScript: string;
  readonly forwardedArgs: readonly string[];
  readonly environment?: NodeJS.ProcessEnv;
}

export interface BuildWindowsBatchInvocationOptions {
  readonly batchScript: string;
  readonly launcher: WindowsBatchLauncher;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environmentPrefix: string;
}

export class WindowsBatchInvocationError extends Error {
  public override readonly name = "WindowsBatchInvocationError";

  public constructor(message: string) {
    super(message);
  }
}

export function buildWindowsBatchInvocation(
  options: BuildWindowsBatchInvocationOptions,
): WindowsBatchInvocation {
  if (options.launcher.kind === "custom") {
    return {
      executable: options.launcher.executable,
      args: [
        ...options.launcher.argsBeforeScript,
        options.batchScript,
        ...options.launcher.argsAfterScript,
        ...options.args,
      ],
      cwd: options.cwd,
      batchScript: options.batchScript,
      forwardedArgs: [...options.args],
    };
  }

  for (const [label, value] of [
    ["batch path", options.batchScript],
    ...options.args.map(
      (argument, index) =>
        [`argument ${String(index)}`, argument] as const,
    ),
  ] as const) {
    if (/["%\r\n\0]/u.test(value)) {
      throw new WindowsBatchInvocationError(
        `${label} cannot be passed through the safe cmd-env-argv launcher `
          + "because it contains a quote, percent sign, or line break.",
      );
    }
  }

  if (!/^[A-Z][A-Z0-9_]*$/u.test(options.environmentPrefix)) {
    throw new TypeError(
      "Windows batch environment prefix must be upper-case shell-safe text.",
    );
  }
  const scriptVariable = `${options.environmentPrefix}_SCRIPT`;
  const argumentVariables = options.args.map(
    (_, index) =>
      `${options.environmentPrefix}_ARG_${String(index).padStart(3, "0")}`,
  );
  const environment: NodeJS.ProcessEnv = {
    [scriptVariable]: `"${options.batchScript}"`,
  };
  options.args.forEach((argument, index) => {
    environment[argumentVariables[index]!] = `"${argument}"`;
  });
  return {
    executable: options.launcher.executable,
    args: [
      "/d",
      "/v:off",
      "/s",
      "/c",
      `%${scriptVariable}%`,
      ...argumentVariables.map((name) => `%${name}%`),
    ],
    cwd: options.cwd,
    batchScript: options.batchScript,
    forwardedArgs: [...options.args],
    environment,
  };
}
