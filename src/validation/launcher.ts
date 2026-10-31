import {
  accessSync,
  constants as fsConstants,
  statSync,
} from "node:fs";
import * as path from "node:path";

import {
  backendDescriptor,
  ValidationArgumentError,
} from "./backends";
import type {
  ValidationBackendConfiguration,
  ValidationBackendId,
  ValidationExecutableResolution,
  ValidationInvocation,
} from "./types";

export interface ResolveValidationExecutableOptions {
  readonly backendId: ValidationBackendId;
  readonly configuration: ValidationBackendConfiguration;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

function environmentValue(
  environment: NodeJS.ProcessEnv,
  key: string,
): string | undefined {
  const direct = environment[key];
  if (direct !== undefined) return direct;
  const match = Object.keys(environment).find((candidate) =>
    candidate.toLowerCase() === key.toLowerCase());
  return match === undefined ? undefined : environment[match];
}

function trimQuotes(value: string): string {
  return value.trim().replace(/^"(.*)"$/, "$1");
}

function isWindowsBatch(value: string): boolean {
  return /\.(?:bat|cmd)$/i.test(value);
}

function isExecutable(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const info = statSync(candidate);
    if (!info.isFile()) return false;
    accessSync(
      candidate,
      platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

function executableCandidates(
  names: readonly string[],
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): readonly string[] {
  if (platform !== "win32") return names;
  const pathExt = (
    environmentValue(environment, "PATHEXT")
    ?? ".COM;.EXE;.BAT;.CMD"
  )
    .split(";")
    .map((value) => value.trim())
    .filter(Boolean);
  return names.flatMap((name) => {
    if (path.win32.extname(name)) return [name];
    return [
      ...pathExt.map((extension) => `${name}${extension}`),
      name,
    ];
  });
}

function pathDirectories(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): readonly string[] {
  const value =
    environmentValue(environment, "PATH")
    ?? environmentValue(environment, "Path")
    ?? "";
  return value
    .split(platform === "win32" ? ";" : ":")
    .map(trimQuotes)
    .filter(Boolean);
}

function batchResolution(
  executable: string,
  searchedExecutables: readonly string[],
  configuration: ValidationBackendConfiguration,
  environment: NodeJS.ProcessEnv,
): ValidationExecutableResolution {
  const batchScript = executable;
  const configuredLauncher = configuration.windowsBatchLauncher;
  if (configuredLauncher) {
    if (
      !configuredLauncher.executable.trim()
      || isWindowsBatch(configuredLauncher.executable)
      || (configuredLauncher.argsBeforeScript ?? []).some(
        (argument) => typeof argument !== "string",
      )
      || (configuredLauncher.argsAfterScript ?? []).some(
        (argument) => typeof argument !== "string",
      )
    ) {
      return {
        batchScript,
        searchedExecutables,
        failureCode: "invalid-executable",
        diagnostic:
          "windowsBatchLauncher.executable must be a native executable, and all launcher args must be strings.",
      };
    }
    return {
      batchScript,
      searchedExecutables,
      launcher: {
        kind: "custom",
        executable: configuredLauncher.executable,
        argsBeforeScript: configuredLauncher.argsBeforeScript ?? [],
        argsAfterScript: configuredLauncher.argsAfterScript ?? [],
      },
    };
  }

  const commandProcessor =
    environmentValue(environment, "ComSpec")
    ?? environmentValue(environment, "COMSPEC");
  if (!commandProcessor || isWindowsBatch(commandProcessor)) {
    return {
      batchScript,
      searchedExecutables,
      failureCode: "invalid-executable",
      diagnostic:
        `Windows batch launcher ${batchScript} requires a native ComSpec or an explicit native windowsBatchLauncher.`,
    };
  }
  return {
    batchScript,
    launcher: {
      kind: "cmd-env-argv",
      executable: commandProcessor,
      argsBeforeScript: [],
      argsAfterScript: [],
    },
    searchedExecutables,
  };
}

export function resolveValidationExecutable(
  options: ResolveValidationExecutableOptions,
): ValidationExecutableResolution {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const descriptor = backendDescriptor(options.backendId);
  const names = executableCandidates(
    descriptor.executableNames,
    platform,
    environment,
  );
  const searchedExecutables: string[] = [];
  const configured = options.configuration.executable?.trim();
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  if (configured) {
    const value = trimQuotes(configured);
    try {
      const info = statSync(value);
      if (info.isDirectory()) {
        for (const name of names) {
          const candidate = pathApi.join(value, name);
          searchedExecutables.push(candidate);
          if (!isExecutable(candidate, platform)) continue;
          return platform === "win32" && isWindowsBatch(candidate)
            ? batchResolution(
                candidate,
                searchedExecutables,
                options.configuration,
                environment,
              )
            : {
                executable: candidate,
                searchedExecutables,
              };
        }
        return {
          searchedExecutables,
          failureCode: "executable-not-found",
          diagnostic:
            `Configured ${descriptor.displayName} path does not contain `
            + `${names.join(" or ")}: ${value}`,
        };
      }
      if (info.isFile() && isExecutable(value, platform)) {
        if (platform === "win32" && !path.win32.extname(value)) {
          const preferred = executableCandidates([value], platform, environment);
          for (const candidate of preferred) {
            if (candidate === value || !isExecutable(candidate, platform)) {
              continue;
            }
            searchedExecutables.push(candidate);
            return isWindowsBatch(candidate)
              ? batchResolution(
                  candidate,
                  searchedExecutables,
                  options.configuration,
                  environment,
                )
              : {
                  executable: candidate,
                  searchedExecutables,
                };
          }
        }
        searchedExecutables.push(value);
        return platform === "win32" && isWindowsBatch(value)
          ? batchResolution(
              value,
              searchedExecutables,
              options.configuration,
              environment,
            )
          : {
              executable: value,
              searchedExecutables,
            };
      }
      searchedExecutables.push(value);
      return {
        searchedExecutables,
        failureCode: "invalid-executable",
        diagnostic:
          `Configured ${descriptor.displayName} path is not an executable file: ${value}`,
      };
    } catch {
      if (pathApi.isAbsolute(value) || value.includes("/") || value.includes("\\")) {
        searchedExecutables.push(value);
        return {
          searchedExecutables,
          failureCode: "executable-not-found",
          diagnostic:
            `Configured ${descriptor.displayName} path does not exist: ${value}`,
        };
      }
    }
  }

  const explicitNames = configured && !configured.includes("/")
    && !configured.includes("\\")
    ? executableCandidates([trimQuotes(configured)], platform, environment)
    : names;
  for (const directory of pathDirectories(platform, environment)) {
    for (const name of explicitNames) {
      const candidate = pathApi.join(directory, name);
      searchedExecutables.push(candidate);
      if (!isExecutable(candidate, platform)) continue;
      return platform === "win32" && isWindowsBatch(candidate)
        ? batchResolution(
            candidate,
            searchedExecutables,
            options.configuration,
            environment,
          )
        : {
            executable: candidate,
            searchedExecutables,
          };
    }
  }

  return {
    searchedExecutables,
    failureCode: "executable-not-found",
    diagnostic:
      `${descriptor.displayName} was not found in the configured path or PATH. `
      + "No installation was attempted.",
  };
}

export function buildValidationInvocation(
  resolution: ValidationExecutableResolution,
  args: readonly string[],
  cwd: string,
): ValidationInvocation {
  if (resolution.batchScript) {
    if (!resolution.launcher) {
      throw new TypeError(
        "A Windows batch tool requires a native windowsBatchLauncher.",
      );
    }
    if (resolution.launcher.kind === "custom") {
      return {
        executable: resolution.launcher.executable,
        args: [
          ...resolution.launcher.argsBeforeScript,
          resolution.batchScript,
          ...resolution.launcher.argsAfterScript,
          ...args,
        ],
        cwd,
        batchScript: resolution.batchScript,
        forwardedArgs: [...args],
      };
    }
    for (const [label, value] of [
      ["batch path", resolution.batchScript],
      ...args.map(
        (argument, index) =>
          [`argument ${String(index)}`, argument] as const,
      ),
    ] as const) {
      if (/["%\r\n\0]/.test(value)) {
        throw new ValidationArgumentError(
          `${label} cannot be passed through the safe cmd-env-argv launcher because it contains a quote, percent sign, or line break.`,
        );
      }
    }
    const scriptVariable = "HDL_TOOLKIT_VALIDATION_SCRIPT";
    const argumentVariables = args.map(
      (_, index) => `HDL_TOOLKIT_VALIDATION_ARG_${String(index).padStart(3, "0")}`,
    );
    const environment: NodeJS.ProcessEnv = {
      [scriptVariable]: `"${resolution.batchScript}"`,
    };
    args.forEach((argument, index) => {
      environment[argumentVariables[index]] = `"${argument}"`;
    });
    return {
      executable: resolution.launcher.executable,
      args: [
        "/d",
        "/v:off",
        "/s",
        "/c",
        `%${scriptVariable}%`,
        ...argumentVariables.map((name) => `%${name}%`),
      ],
      cwd,
      batchScript: resolution.batchScript,
      forwardedArgs: [...args],
      environment,
    };
  }
  if (!resolution.executable) {
    throw new TypeError("Validation executable resolution is incomplete.");
  }
  return {
    executable: resolution.executable,
    args: [...args],
    cwd,
  };
}
