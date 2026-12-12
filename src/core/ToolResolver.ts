import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import * as path from "node:path";

export type ToolResolutionSource = "cache" | "explicit" | "path";

export interface ToolResolution {
  readonly executable?: string;
  readonly source?: ToolResolutionSource;
  readonly searchedExecutables: readonly string[];
  readonly diagnostic?: string;
}

export interface ResolveToolOptions {
  readonly name: string;
  readonly explicitDirectory?: string;
  readonly verifiedCachedPaths?: readonly string[];
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

export type ToolResolutionProvider = (
  toolId: string,
  executableName: string,
  explicitDirectory?: string,
) => Promise<ToolResolution>;

function trimDirectory(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2
    && trimmed.startsWith("\"")
    && trimmed.endsWith("\"")
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export class ToolResolver {
  public async resolve(options: ResolveToolOptions): Promise<ToolResolution> {
    if (!options.name.trim()) {
      throw new TypeError("Tool name must not be empty.");
    }

    const platform = options.platform ?? process.platform;
    const environment = options.environment ?? process.env;
    const executableNames = this.executableNames(options.name, platform);
    const searchedExecutables: string[] = [];
    const explicitDirectory = options.explicitDirectory?.trim();
    const label = options.name.startsWith("verible-") ? "Verible" : options.name;

    if (explicitDirectory) {
      const directory = path.resolve(trimDirectory(explicitDirectory));
      const directoryIsValid = await this.isDirectory(directory);
      if (!directoryIsValid) {
        return {
          searchedExecutables,
          diagnostic:
            `Configured ${label} path is not a readable directory: ${directory}`,
        };
      }

      for (const executableName of executableNames) {
        const candidate = path.join(directory, executableName);
        searchedExecutables.push(candidate);
        if (await this.isExecutableFile(candidate, platform)) {
          return {
            executable: candidate,
            source: "explicit",
            searchedExecutables,
          };
        }
      }
      return {
        searchedExecutables,
        diagnostic:
          `Configured ${label} directory does not contain ${executableNames.join(" or ")}: ${directory}`,
      };
    }

    for (const cachedPath of options.verifiedCachedPaths ?? []) {
      const candidate = path.resolve(cachedPath);
      searchedExecutables.push(candidate);
      if (await this.isExecutableFile(candidate, platform)) {
        return {
          executable: candidate,
          source: "cache",
          searchedExecutables,
        };
      }
    }

    const pathValue = environment.PATH ?? environment.Path ?? "";
    const pathDirectories = pathValue
      .split(path.delimiter)
      .map(trimDirectory)
      .filter(Boolean);

    for (const directory of pathDirectories) {
      for (const executableName of executableNames) {
        const candidate = path.resolve(directory, executableName);
        searchedExecutables.push(candidate);
        if (await this.isExecutableFile(candidate, platform)) {
          return {
            executable: candidate,
            source: "path",
            searchedExecutables,
          };
        }
      }
    }

    return {
      searchedExecutables,
      diagnostic:
        `${options.name} was not found in the configured directory, the verified cache, or PATH. `
        + "No download was attempted.",
    };
  }

  private executableNames(
    name: string,
    platform: NodeJS.Platform,
  ): readonly string[] {
    if (platform !== "win32" || path.extname(name)) {
      return [name];
    }
    return [`${name}.exe`];
  }

  private async isDirectory(candidate: string): Promise<boolean> {
    try {
      const info = await stat(candidate);
      if (!info.isDirectory()) {
        return false;
      }
      await access(candidate, fsConstants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  private async isExecutableFile(
    candidate: string,
    platform: NodeJS.Platform,
  ): Promise<boolean> {
    try {
      const info = await stat(candidate);
      if (!info.isFile()) {
        return false;
      }
      await access(
        candidate,
        platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
      );
      return true;
    } catch {
      return false;
    }
  }
}
