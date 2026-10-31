# M5 generation core

This directory is pure TypeScript generation logic. It reads no files, writes
no files, starts no processes, and does not mutate editor state. The extension
UI owns preview, confirmation, insertion, new-file collision checks, and task
execution.

## Stable entry points

Import from `src/generation/index.ts`:

- `instantiateHdl(staticDeclaration, options)`
- `instantiateVeribleModule(cstModule, language, options)`
- `instantiateVhdlEntity(vhdlEntity, options)`
- `generateHdlTestbench(staticDeclaration, options)`
- `generateVeribleModuleTestbench(cstModule, language, options)`
- `generateVhdlEntityTestbench(vhdlEntity, options)`
- `generateSimulationTask(options)`
- `generateSimulationTaskForDeclaration(declaration, files, options)`
- `createMigrationPreview(options)`

All generation functions return `GenerationResult<T>`. A successful result
contains `content`; a failed result contains only structured diagnostics. A
caller should not insert partial output after `ok: false`.

`StaticDeclaration` from `ProjectTypes.ts` is the preferred integration input.
The Verible/VHDL adapters are provided for callers that already hold the raw
source model.

## Association behavior

Port and parameter order comes from the declaration model. Connections are
always named. A standalone instantiation emits only explicit parameter
overrides; all other target declaration defaults remain effective.

A generated testbench declares local parameters/constants with their original
types, dimensions, defaults, and explicit overrides, then passes those named
locals to the DUT. This keeps a dependent default such as `COPY = WIDTH` in
scope and lets port declarations retain references such as
`logic [WIDTH-1:0]`.

The generator preserves Verilog unpacked port dimensions separately from
`typeText`, escapes keywords and special identifiers for each language, and
keeps the source casing of VHDL basic and extended identifiers.

## Conservative failures

- Macro-derived or non-ANSI Verible interfaces are rejected because hidden
  parameters or ports cannot be recovered without preprocessing.
- Generate branches are never expanded or represented as inferred instances.
- SV interface/modport ports require more semantic information than the source
  model supplies, so testbench generation rejects them.
- Known unconstrained VHDL vector/string ports are rejected for testbench
  signal declarations. A constrained subtype is required.
- Verible `v0.0-4298-g085eef05` cannot parse named associations whose formal
  parameter is an escaped identifier. Such overrides are rejected; leaving the
  declaration default in effect is supported.

## Migration and tasks

`createMigrationPreview` accepts explicit `MigrationRule` entries and an
already-read source settings object. It reports unsupported keys and target
conflicts, withholds conflicting values, and never writes settings. There is no
built-in guesswork for legacy setting names.

`generateSimulationTask` emits editable VS Code `tasks.json` text. Defaults use
Icarus Verilog (`iverilog` + `vvp`) or GHDL (`ghdl -a` + `ghdl -e` + `ghdl -r`);
a caller can provide its own command and argv. No task has an automatic-run
setting.
