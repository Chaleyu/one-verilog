import {
  accessSync,
  constants as fsConstants,
  statSync,
} from "node:fs";
import * as path from "node:path";

import type { ToolRunOptions } from "../../core/ToolRunner";
import {
  buildWindowsBatchInvocation,
  WindowsBatchInvocationError,
} from "../../core/WindowsBatchInvocation";
import type { VivadoExecutableResolution } from "./types";

export interface ResolveVivadoOptions {
  readonly configuredPath?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

export interface VivadoRunLimits {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

export class VivadoLauncherError extends Error {
  public override readonly name = "VivadoLauncherError";
}

const WINDOWS_NAMES = [
  "vivado.exe",
  "vivado.bat",
  "vivado.cmd",
  "vivado",
] as const;
const POSIX_NAMES = ["vivado"] as const;

export function resolveVivadoExecutable(
  options: ResolveVivadoOptions = {},
): VivadoExecutableResolution {
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  const names = platform === "win32" ? WINDOWS_NAMES : POSIX_NAMES;
  const searchedExecutables: string[] = [];
  const configured = trimQuotes(options.configuredPath ?? "");

  if (configured) {
    const configuredPath = path.resolve(configured);
    if (isDirectory(configuredPath)) {
      const resolved = findInDirectory(
        configuredPath,
        names,
        searchedExecutables,
        platform,
      );
      if (resolved !== undefined) {
        return classifyResolution(resolved, searchedExecutables, environment, platform);
      }
      return {
        searchedExecutables,
        diagnostic:
          `Configured Vivado path does not contain ${names.join(" or ")}: `
          + configuredPath,
      };
    }
    if (isExecutableFile(configuredPath, platform)) {
      searchedExecutables.push(configuredPath);
      return classifyResolution(
        configuredPath,
        searchedExecutables,
        environment,
        platform,
      );
    }
    if (configured.includes("/") || configured.includes("\\") || path.isAbsolute(configured)) {
      searchedExecutables.push(configured);
      return {
        searchedExecutables,
        diagnostic: `Configured Vivado path is not an executable file: ${configured}`,
      };
    }
  }

  const pathValue = environment.PATH ?? environment.Path ?? "";
  for (const directory of pathValue.split(path.delimiter).map(trimQuotes).filter(Boolean)) {
    const resolved = findInDirectory(
      path.resolve(directory),
      configured
        && !configured.includes("/")
        && !configured.includes("\\")
        && path.extname(configured)
        ? [configured]
        : names,
      searchedExecutables,
      platform,
    );
    if (resolved !== undefined) {
      return classifyResolution(resolved, searchedExecutables, environment, platform);
    }
  }
  return {
    searchedExecutables,
    diagnostic:
      "Vivado was not found in hdlToolkit.pinCheck.vivadoPath or PATH. "
      + "No download was attempted.",
  };
}

export function buildVivadoRunOptions(
  resolution: VivadoExecutableResolution,
  args: readonly string[],
  limits: VivadoRunLimits,
): ToolRunOptions {
  if (resolution.batchScript !== undefined) {
    const comSpec = process.env.ComSpec ?? process.env.COMSPEC;
    if (!comSpec) {
      throw new VivadoLauncherError(
        `Vivado batch launcher ${resolution.batchScript} requires ComSpec.`,
      );
    }
    try {
      const invocation = buildWindowsBatchInvocation({
        batchScript: resolution.batchScript,
        launcher: {
          kind: "cmd-env-argv",
          executable: comSpec,
          argsBeforeScript: [],
          argsAfterScript: [],
        },
        args,
        cwd: limits.cwd,
        environmentPrefix: "HDL_TOOLKIT_PINCHECK",
      });
      return {
        executable: invocation.executable,
        args: invocation.args,
        cwd: invocation.cwd,
        env: {
          ...process.env,
          ...invocation.environment,
        },
        timeoutMs: limits.timeoutMs,
        maxOutputBytes: limits.maxOutputBytes,
        ...(limits.signal === undefined ? {} : { signal: limits.signal }),
      };
    } catch (error) {
      if (error instanceof WindowsBatchInvocationError) {
        throw new VivadoLauncherError(error.message);
      }
      throw error;
    }
  }
  if (resolution.executable === undefined) {
    throw new VivadoLauncherError(
      resolution.diagnostic ?? "Vivado executable resolution is incomplete.",
    );
  }
  return {
    executable: resolution.executable,
    args: [...args],
    cwd: limits.cwd,
    timeoutMs: limits.timeoutMs,
    maxOutputBytes: limits.maxOutputBytes,
    ...(limits.signal === undefined ? {} : { signal: limits.signal }),
  };
}

function classifyResolution(
  executable: string,
  searchedExecutables: readonly string[],
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): VivadoExecutableResolution {
  if (/\.(?:bat|cmd)$/iu.test(executable)) {
    if (platform !== "win32") {
      return {
        searchedExecutables,
        diagnostic: `Windows batch Vivado launcher is unsupported on ${platform}: ${executable}`,
      };
    }
    if (!(environment.ComSpec ?? environment.COMSPEC)) {
      return {
        searchedExecutables,
        diagnostic:
          `Vivado batch script ${executable} requires a native ComSpec launcher.`,
      };
    }
    return { batchScript: executable, searchedExecutables };
  }
  return { executable, searchedExecutables };
}

function findInDirectory(
  directory: string,
  names: readonly string[],
  searched: string[],
  platform: NodeJS.Platform,
): string | undefined {
  for (const name of names) {
    const candidate = path.join(directory, name);
    searched.push(candidate);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return undefined;
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(
      candidate,
      platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

function trimQuotes(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("\"") && trimmed.endsWith("\"")
    ? trimmed.slice(1, -1)
    : trimmed;
}
