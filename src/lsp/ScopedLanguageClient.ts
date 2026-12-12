import { LanguageClient } from "vscode-languageclient/node";
import { FILE_OPERATION_METHODS } from "./RootBoundary";

export const BLOCKED_METHODS = new Set([
  // Server command names are global in VS Code and collide across workspace roots.
  "workspace/executeCommand",
  "textDocument/formatting",
  "textDocument/rangeFormatting",
  "textDocument/onTypeFormatting",
]);

/** Omit features entirely, including dynamic registrations, rather than
 * registering another formatter whose middleware merely returns no edits. */
export class ScopedLanguageClient extends LanguageClient {
  public override registerFeature(feature: Parameters<LanguageClient["registerFeature"]>[0]): void {
    if ("registrationType" in feature && (
      BLOCKED_METHODS.has(feature.registrationType.method)
      || (this.clientOptions.diagnosticCollectionName?.startsWith("hdlToolkit.verible.") && feature.registrationType.method === "textDocument/rename")
    )) return;
    if ("registrationType" in feature && FILE_OPERATION_METHODS.has(feature.registrationType.method)) {
      const initialize = feature.initialize.bind(feature);
      feature.initialize = (capabilities, selector): void => {
        // VHDL-LS 0.88 serializes an absent scheme as null. languageclient 9
        // treats null as a literal scheme, so no real file event can match.
        for (const registration of Object.values(capabilities.workspace?.fileOperations ?? {})) {
          for (const filter of registration.filters) {
            if (filter.scheme === null) delete filter.scheme;
          }
        }
        initialize(capabilities, selector);
      };
    }
    super.registerFeature(feature);
  }
}
