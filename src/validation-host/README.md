# Validation host

`ValidationController` owns VS Code collections, save/manual scheduling, and
the single shared `ValidationManager`. It does not register commands or change
the extension manifest; Peirce owns that wiring.

## Shared project input

The only source of compiler order is:

```ts
type ValidationProjectInputProvider = (
  root: ValidationHostRoot,
) => Promise<ValidationCompilationContext | undefined>;
```

The context supplies `generation`, authoritative `orderedFiles`, include
directories, defines, VHDL libraries, optional file hashes, and
`complete/reason`. The host never scans `.f`, sorts project sources, or falls
back to `ProjectWorkspaceController.sources()` for compile order. An absent or
incomplete context produces `project-context-unavailable`.

## Settings

Each backend is read independently from the resource-scoped `hdlToolkit`
workspace configuration:

- `validation.<id>.enabled`, default `false`
- `validation.<id>.path`, default empty
- `validation.<id>.args`, default empty string array

The supported ids are exactly `VALIDATION_BACKEND_IDS` from
`src/validation/types.ts`. `vlog`/`vcom`, `xvlog`/`xvhdl`, Icarus, Verilator,
Slang, and GHDL can be enabled together. There is no global enum selector.
Each short-lived run defaults to 30 seconds; one manager provides the shared
host semaphore.

`verible-syntax` and `verible-lint` external CLIs are disabled by default. The
LSP already owns ordinary Verible diagnostics:

```ts
controller.setVeribleDiagnosticsEnabled(enabled, resource);
controller.isVeribleDiagnosticsEnabled(resource);
```

The optional `onVeribleDiagnosticsChanged` callback is the filter boundary for
Peirce's LSP wiring.

## Commands/API

`controller.commandHandlers()` exposes:

- `hdlToolkit.validation.runDocument`
- `hdlToolkit.validation.runAll`
- `hdlToolkit.validation.stop`
- `hdlToolkit.validation.availability`

Other integration methods:

- `validateDocument`
- `validateRoot`
- `handleSavedDocument`
- `clearBackend`
- `setBackendEnabled`
- `availability`
- `projectSources`
- `projectGenerationDidChange`

There is one VS Code `DiagnosticCollection` per `(root, backend)`.
`Diagnostic.source` remains the exact tool id. A configuration change, stop,
root removal, or failed current attempt clears only that backend's collection.
Project generation and editor document version are checked before publishing;
late results are marked `stale` and do not mutate collections.

## Real host test

After a successful TypeScript build:

```text
node scripts/run-validation-host-tests.mjs
```

The test uses isolated VS Code user data and a temporary multi-root workspace.
It runs real Verible syntax and Vivado `xvlog` concurrently, checks on-save and
manual execution, source paths containing spaces/CJK, independent diagnostic
clear, cancellation, mixed-root VHDL `xvhdl`, work-directory cleanup, and the
unverified Questa status. It does not claim Questa runtime support.
