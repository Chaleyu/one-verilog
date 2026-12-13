# One HDL User Guide

[1.0.0 migration, support and rollback / 迁移、支持范围与回滚](https://github.com/Chaleyu/vscode-one-hdl/blob/v1.0.0/docs/release-1.0.0.md) · Remote SSH / WSL validation pending

> Since 0.3.0, VHDL includes highlighting, language configuration/snippets, static outline/definition/hover/completion and project hierarchy; VHDL-LS, VHDL formatting, generation and validation remain removed.



One HDL 0.7.0 changes the extension ID from `chale.one-verilog` to
`chale.one-hdl`. VS Code treats it as a separate extension. Disable the old
extension first. In user and workspace settings, keybindings and tasks,
replace `OneVerilog.` with `OneHDL.`, keeping each suffix. Examples include
`OneHDL.verible.path` and `OneHDL.doctor`. The new ID has separate storage
and tool caches. Reopen the Vivado project and reselect its top as needed.

In trusted workspaces the [shared Rust backend](https://github.com/Chaleyu/one-hdl-core)
uses Tree-sitter to parse open Verilog and SystemVerilog buffers incrementally.
The hierarchy view previews unsaved module and instance changes. It falls back
to the saved index for syntax errors, conditional compilation, includes or an
unavailable backend. This preview does not change compilation or refactoring
inputs. Slang handles semantic analysis and elaboration. Verible handles formatting.

For the added pin-table workflow, see [Pin checks](pincheck.en.md).

## Shared project and structural navigation

In a trusted project, run **Inspect Core Project and Dependencies**
(`OneHDL.core.report`). Choose `design` or `simulation`. Reopen older XPR bindings
to pick up target-specific options. Check `issues` when completeness is `partial`.
The JSON report includes an input digest, open versions, candidate definitions,
affected files and a location comparison for saved modules in closed files.

Run **Go to Structural Definition** (`OneHDL.core.definition`) on an instance
type or **Find Structural References** (`OneHDL.core.references`) to inspect
call sites. These commands use design inputs. Use the simulation report for
simulation-only files and Slang for elaboration. Reports do not edit sources.

Inspect `OneHDL.doctor` for pending requests and fallback reasons. After a
connection loss Core retries after 1, 2 and 4 seconds and replays current open
documents. An individual request timeout clears that document's preview.
Use **Restart One HDL Core** (`OneHDL.core.restart`) after fixing the installation.
Restricted workspaces never start Core.

## Compilation evidence and protected edits in 1.0.0

After previewing inputs and elaborating instances, run **Inspect Slang Compilation
Evidence** (`OneHDL.slang.evidence`). Inspect the batch, effective arguments,
file hashes, diagnostics, parameters and source locations. The comparison uses
the current Core target. Explicit file lists can differ. Reopen the report after
edits. Check paths and macro values before sharing.

Save sources before using Rename or Add Port. These actions require Slang CLI,
a complete project and a successful strict build of both the original and the
proposed buffers in temporary directories. The check uses project simulation
inputs, independent of the last browsing preview. Review the preview and
confirm the change. The extension recompiles the edited buffers without saving
them. Use **Undo Last HDL Rename** before further editing or saving. If post-edit
verification fails, inspect the buffers and use editor undo as needed. Add Port
leaves instance wiring for manual review.

Review dependency paths before selecting tests. Dynamic UVM, preprocessing
or incomplete graphs broaden the list and keep changes pending. Include
dynamic tests manually. Compilation must succeed before simulation runs.
Waveform links are scoped to new or changed VCD/FST files for that run.

## Requirements and tested environments

Version 1.0.0 requires VS Code 1.147.0 or newer. See the [build guide](https://github.com/Chaleyu/vscode-one-hdl/blob/main/docs/ci-release.md) for platform packages. Remote hosts, vendor tools and native dialogs need separate testing in the target environment.

Native tools run only in a trusted local workspace or native remote workspace.
In a restricted workspace, syntax editing, snippets, built-in source navigation,
VHDL project analysis and built-in VHDL navigation remain available. Native
formatters, language servers, native SV project indexing and validation are
blocked. Fixed-tool installation is a separate
explicit global operation; review the listed source and hash before invoking
it because installation runs version probes. Virtual workspaces keep basic
editing and built-in VHDL navigation; native language servers are not started.

The bundled fixed-tool manifest has assets for several platforms. The presence
of an asset is not a support promise. Treat a platform as verified only when
that host and the relevant workflow have been tested.

## Install the extension

1. Download the VSIX for your extension host and its SHA-256 file from the [GitHub pre-release](https://github.com/Chaleyu/vscode-one-hdl/releases/tag/v1.0.0). Verify the checksum before installing.
2. In VS Code, open **Extensions**, open the `...` menu, choose **Install from
   VSIX...**, and select the file.
3. If VS Code prompts you or the list still shows the old name, run **Developer: Reload Window**. Search Extensions for `@id:chale.one-hdl` and confirm the **One HDL** name and version.
4. Open a local or remote HDL workspace and trust it before using native tools.
5. Run **One HDL: Doctor** and **One HDL: Show Log**. The Doctor report
   shows the host, workspace trust, Verible status, language-service reports,
   project reports, and tool-cache preview.

From a terminal, the equivalent installation form is:

```powershell
code --install-extension .\one-hdl-1.0.0-win32-x64.vsix
```

Replace the path with the VSIX actually built for the installed release. The
extension does not require an account, API key, or background cloud service.

For an offline installation, copy the VSIX to the test machine and follow the steps above. The package includes its UI resources, WaveDrom, language clients and XLSX parsing dependencies. Installing the extension does not require Node.js, pnpm or Python.

Choose the Actions artifact for the extension host, including the remote host for remote workspaces. Extract the artifact and install the VSIX for darwin-arm64, win32-x64 or linux-x64 (glibc). Vivado requires a separate installation. Tools are downloaded only through an explicit installation command, never during extension activation. Pin Check Check/Prepare do not execute Vivado; Query/Run require installed Vivado and a trusted workspace.

## File types and basic editing

| Files | VS Code language ID | Main behavior |
|---|---|---|
| `.v`, `.vh`, `.vl` | `verilog` | Syntax highlighting, comment and bracket editing, folding, snippets |
| `.sv`, `.svh` | `systemverilog` | Syntax highlighting, comment and bracket editing, folding, snippets |
| `.vhd`, `.vhdl` | `vhdl` | Syntax highlighting, `--` comments, brackets, folding, snippets |
| `.jwave` | `json` | Strict WaveJSON-style JSON editing, schema help, diagnostics, built-in JSON formatting, waveform preview |
| `.tcl`, `.xdc`, `.sdc` | `tcl`, `xdc`, `sdc` | Vivado command and option completion plus hover when the Vivado feature is enabled |
| `.ucf` | `ucf` | UCF-to-XDC preview and explicit converted-XDC save workflow; no dedicated UCF grammar is contributed |

Verilog and SystemVerilog use `//` and `/* ... */` comments. VHDL uses `--`.
The language configurations include common bracket pairs, auto-closing pairs,
surrounding pairs, and region folding.

Snippets appear through normal IntelliSense. Useful prefixes include `module`,
`paramod`, `interface`, `package`, `class`, `always_ff`, `always_comb`,
`assert`, `entity`, `architecture`, `vhdl-design`, `process`, `generate`, and
`port map`.

Ordinary `.json` and `.json5` documents are not treated as waveform files.
Rename a waveform source to `.jwave`. The
**Create SPI Wave Template** command creates an editable untitled JSON example;
save it with a `.jwave` suffix before using waveform preview or SVA generation.

## Configure external tools

No tool is downloaded over the network when the extension activates.
Platform packages include Slang CLI 12.2.0, slang-server 0.3.1 and Verible v0.0-4298-g085eef05. The extension verifies each archive, architecture and version on first use and stores tools in the extension host cache. Manual installation is optional.

1. Install the fixed tools with **One HDL: Install Fixed Tools**.
2. Select the tools you want in the multi-select list.
3. Review the displayed platform, source URL, and SHA-256 digest, then confirm.
4. Wait for the explicit installation, archive validation, extraction, and
   version probe to finish.
5. Run **One HDL: Show Tool Cache Status** and **One HDL: Doctor**.

Alternatively, install compatible tools yourself:

```json
{
  "OneHDL.verible.path": "C:\\Tools\\verible\\bin",
  "OneHDL.languageServices.slangServerPath": "C:\\Tools\\slang-server",
  "OneHDL.validation.slang.path": "C:\\Tools\\slang\\slang.exe"
}
```

Explicit paths take priority. Verible and slang-server use directories. Slang CLI accepts a file or directory. Empty settings use the verified cache or bundled tool before PATH. An invalid explicit path prevents fallback to another copy of the same tool. In auto mode, Verible LS can take over if slang-server is missing.

## Format HDL documents

Use the standard **Format Document** command. The three HDL languages have one
formatter provider owned by this extension, so the command does not need a
custom shortcut.

- Verilog and SystemVerilog use `verible-verilog-format`.
- VHDL uses the bundled g2384 VHDLFormatter worker and does not need a network
  connection.
- **Format Selection** is available for Verilog and SystemVerilog. Select
  whole lines. A selection ending at column 0 of the next line does not include
  that line.
- If Verible changes text outside the selected lines, the edit is rejected.
  Use **Format Document** instead.

The formatter reads the current editor buffer, including unsaved content, and
does not write the source file to disk. It preserves the document encoding's
BOM metadata and its line-ending style. Empty input, empty tool output, a tool
failure, a syntax failure, timeout, cancellation, or a newer document version
causes no edit.

Verible uses an indentation width derived from VS Code's formatting options.
It still emits spaces even when `insertSpaces` is false. This conservative
behavior avoids rewriting whitespace inside strings or comments.

`OneHDL.verible.formatArgs` accepts string-array arguments and safely
expanded Verible style flagfiles. It rejects shell text, source-file injection,
in-place editing, line selection, diagnostic dump flags, meta flags, nested
flagfiles, unknown flags, and oversized files. The source and line range stay
under the extension's control.

You can enable the normal VS Code **Editor: Format On Save** setting. The
extension does not have a separate format-on-save setting.

## 0.5.9 semantic navigation, rename and test selection

### Explore compiled symbols and UVM source sites

1. Save your project files and run **Preview Slang Inputs** in a trusted native workspace. Verify the source order, defines and include paths. You can use the preview without writing a configuration file.
2. Run **Preview Slang Macro Expansion** to open read-only SystemVerilog output with source markers. The CLI processes the reviewed input, including nested macros, defaults, token concatenation and conditional branches. Regenerate the preview after editing inputs.
3. Elaborate the design, then run **Browse SV Symbols, Class Hierarchy and References**. Choose a qualified name and a location to visit package members, modport directions, base or derived classes, base members and compiler-recorded uses. Relationships use identities from a single Slang compilation. Unspecialized templates may lack members. The browser warns at 50,000 symbols or 100,000 references.
4. Run **Find UVM Factory Sites** and filter by class name. Search registration macros, registry types, `type_id::create`, common overrides and literal `run_test` calls. Candidates come from in-root compilation inputs, indexed SV headers and files containing elaborated symbols. Source candidates may include inactive branches. Elaboration adds matching class declarations. Simulation determines the actual runtime factory selection.

### Review a cross-file rename

Place the cursor on a Verilog or SystemVerilog declaration or uniquely resolved reference. Run **Preview Safe HDL Rename**, review each file and confirm the workspace edit. Save changes when ready. The command checks the indexed project for name collisions, ambiguity, macro-generated identifiers, implicit port bindings, incomplete inputs and cross-root sources.

Use **Undo Last HDL Rename** to revert the latest operation in that folder during this session. The command checks each affected buffer against its post-rename contents before editing. VS Code undo is also available.

### Run affected tests

After saving HDL files, run **Run Tests Affected by Saved Changes**. The extension keeps a per-folder list for the current session. Static instances, literal includes and package-qualified uses select candidate testbenches. File-level dependencies may include extra tests or miss dynamic dependencies.

Select one or more Verilog/SystemVerilog testbenches. Review and confirm each generated task sequence. Failure, cancellation or a missing exit code stops the sequence. Check assertions and simulation output even when the process exits successfully. Saving alone never starts a task. Use **Clear Saved HDL Change List** to start a fresh selection without editing files.

### Inspect simulation results

**Show Simulation Results** reopens the latest batch per workspace folder. Select a step for its output or a diagnostic to open the source. Icarus `ERROR:` and `FATAL:` messages stop the run even if the tool returns zero. Editing HDL clears stale diagnostics. Each step has a ten-minute timeout and an 8 MiB output limit. Review the proposed tasks before writing simulation outputs into the project directory.

Enable waveform dumping in the testbench, for example `$dumpfile("trace.vcd"); $dumpvars(0, tb);`. Select a new or modified VCD or FST file in the result list to open a waveform preview. The preview shows up to the first 64 signals and 1,000 timestamps within an 8,192-cell budget. Large labels can reduce the timestamp count further. The preview reports truncation and leaves the source untouched. Overwritten files invalidate older links. Detection compares up to 1,000 files per folder and may include files changed by other processes during the run.

Saved changes stay pending until every dependent test for that input passes. Cancellation, failures or partial selection preserve pending work. The extension caches parsed file dependencies separately per folder.

## Slang instances and signal tracing

1. Use the platform package in a trusted workspace. To override the bundled CLI, point `OneHDL.validation.slang.path` at the Slang executable or its directory. Instance analysis runs the CLI on demand, independently of slang-server. Tested with CLI 12.2 and server 0.3.1.
2. In **One HDL** in Explorer, run **Preview Slang Inputs**. Choose design or simulation sources in an XPR, a specific filelist, or the indexed project. Review order, includes, macros, top, exclusions and existing configuration. Nested `-F` inputs resolve relative to their list and `-f` inputs relative to the workspace root.
3. Optionally run **Create Slang Config from Preview** in the preview tab. It only creates new `.slang/server.json` and `.slang/one-hdl/project.f` files. Review and merge existing files manually. Doctor reports the build path acknowledged by the server.
4. Save your HDL files and run **Elaborate Slang Instances** using the reviewed inputs. Click a node to open its source. Use the node actions for its definition, parent or signal trace. Port arrows offer instance selection when needed. Preview and elaborate again after changing inputs.
5. Trace shows structural connections and declared endpoint widths. Static slices and equal-width concatenations filter unrelated bits. Trace does not simulate logic, conditions or timing. Unknown modules are black boxes. Opaque expressions, dynamic selects and disconnected ports can stop tracing. Limits are 60 seconds of compiler time, 64 MiB of output, 24 hops and 500 edges. The static hierarchy and trace remain available independently.

## Language services and navigation

Each trusted, native workspace folder runs at most one primary Verilog/SystemVerilog language server. A separate One HDL process supplies structural data for the hierarchy view. VHDL uses built-in static navigation.

- `OneHDL.languageServices.backend` defaults to `auto`, which looks for `slang-server` first and uses Verible LS if missing. Select `slang` or `verible` to pin a backend. Built-in navigation remains available without a server. Doctor reports the selected server, path and state.
- To override [slang-server](https://github.com/hudson-trading/slang-server), set `OneHDL.languageServices.slangServerPath` to its containing directory. The server reads its [native configuration](https://hudson-trading.github.io/slang-server/start/config/). To supply reviewed project inputs, use the preview and create commands above.
- Automatic on-save `slang` CLI checks pause while slang-server is running. Explicitly set `OneHDL.validation.slang.enabled` to true to run both. Formatting still uses Verible and the SV project tree retains its static index.

Open an HDL document and use VS Code's Go to Definition and hover actions.
Built-in source navigation needs no external tool or handwritten filelist. It
finds unopened modules/entities in ordinary folders, ports, parameters and
local declarations, and shows declarations with adjacent comments. Unsaved
edits update results, workspace roots stay separate, and this read-only feature
also works in Restricted Mode.

Ambiguous names retain their candidates rather than selecting an arbitrary
definition. The built-in index does not run preprocessing, macro expansion or
full semantic elaboration. Standalone files resolve within their own document.
Index limits are 2 MiB per source and 5,000 files / 32 MiB per root; exceeded
limits are logged. Valid native language-service results take precedence.
References, Outline, semantic completion and Rename still depend on advertised
backend capabilities.

Local completion now covers Verilog/SystemVerilog module/interface/program names,
ports, signals, parameters, instances, types, functions, and tasks in the current
scope; interface/modport/instance members after `.`, and package members after
`::` (including exported aliases). Suggestions show the actual declaration and
never generate instances or perform elaboration. Comments, strings, macro
directives, numeric/time literals, and unresolved qualifiers are not guessed.
`.` and `:` are additional trigger characters. Once the suggest list is open, Tab
acceptance is controlled by VS Code's `editor.tabCompletion` and suggest
settings; the extension does not override the editor Tab key. Built-in completion is used when the server does not advertise completion.

Hover adds declaration dimensions and instance parameter overrides. With an `.xpr`, Ctrl+click on a top-level port navigates to its XDC constraints and hover shows `PACKAGE_PIN`, `IOSTANDARD`, and `create_clock`.

- Verible supplies definitions, references, Document Symbols, and diagnostics
  according to its own support. Advanced UVM semantics, hover, and
  SystemVerilog rename are not guaranteed.
- A rename is refused as a whole if the server returns edits outside the owning
  workspace root or includes file resource operations. Navigation into an
  external shared library remains available; rename that shared source
  manually.

Run **One HDL: Restart Language Services** after changing a tool path,
server arguments, or an unrecovered server failure. With an active editor, the
command restarts that editor's root. Without a root binding it restarts the
open-document services.

Disable `OneHDL.languageServices.enabled` for a workspace root to stop its
language clients. Project editing and built-in VHDL navigation remain
available where their own restrictions allow them.

## Copilot Chat project context

With GitHub Copilot Chat installed and enabled, the extension registers a
read-only Language Model Tool named `one_hdl_project_context`, with the
prompt reference `projectContext`. In Copilot Chat Agent/tool mode, type
`#projectContext` to let the model read the current HDL root, top, declaration
ports/parameters/instances, static hierarchy, and compilation context; an agent
may also invoke it when needed. The tool is read-only and bounded, starts no
external process, and returns an explanatory result instead of guessing when no
root or an ambiguous multi-root selection exists.

This is not Copilot's inline Tab completion and does not take over or modify
Copilot ghost text. The extension does not implement `vscode.lm`-generated inline
completion; Copilot's own Tab suggestions remain under Copilot's control. See
[Copilot Chat project context](copilot-chat.md).

## Project tree and XPR hierarchy

Open **One HDL** in Explorer. A single workspace shows its sources directly. Multi-root workspaces list each project separately. A Vivado `.xpr` supplies three groups when available.

- **Design Sources** shows the top, child instances, headers and other design files. Each instance shows `instance : module` and the definition file. Right-click a resolved module or instance to set the top.
- **Constraints** lists project constraints such as `.xdc`, `.sdc` and `.ucf`.
- **Simulation Sources** groups test files by file set, such as `sim_1`.

Without an XPR, Design Sources uses the source index. In a trusted workspace, preview the inputs and elaborate with Slang. The selected group shows the compiled hierarchy in place and carries a **Slang** label. Expand **Signals** to trace a connection within that group. Use **Show Static Hierarchy** and **Show Design Hierarchy** in the overflow menu to compare results. Editing HDL inputs discards the compiled result. Preview and elaborate again to refresh it.

Select a tree node and press **F7** to jump to its source/instantiation line. Switching editors reveals the matching file node without changing the editor's horizontal scroll. Instance tooltips show parameter overrides and connections; IP, netlist, and block-design nodes are opaque, and conditional/generate candidates use a gray icon. Inactive `ifdef` instances are retained as gray `[inactive ifdef]` ghosts; the active branch still comes from source/CST, with macros from the `.xpr`, filelists, or project configuration. Ghosts are read-only and never elaborated.

## Signal trace and port arrows

Verilog/SystemVerilog instantiations show direction inlay hints: input `←`, output `→`, inout `↔`, with `●` for parameter overrides. Click a hint or run **One HDL: Show Signal Trace** to open the cross-hierarchy panel. Disable hints with `OneHDL.signalTrace.inlayHints`. See [Signal Trace](signal-trace.md) for limits.

## Configure and browse a project

Select the folder icon in **One HDL** to browse indexed HDL files by directory and see their origin. Select the tree icon to return to the design hierarchy. Refresh rebuilds the project index.

Project discovery uses native configuration when it exists:

- `verible.filelist` selects Verilog and SystemVerilog sources.
- `.f` compiler filelists preserve at most eight nested `-f` or `-F` levels and
  read `+incdir+` or `-I` include directories and `+define+` or `-D` defines.
- `vhdl_ls.toml` supplies VHDL library file sets, dependencies, and library
  settings.
- With no explicit filelist or library selection, the extension scans the root
  for supported HDL files.

The scan skips `.git`, `.hg`, `.svn`, `node_modules`, `build`, `dist`, `out`,
`coverage`, `.cache`, configured exclusions, and symbolic links. It stops at
10,000 discovered source files and reports that the result is truncated.

### Open a Vivado `.xpr` project

When a Vivado `.xpr` is opened or saved, the extension parses the project XML
locally and never starts Vivado:

- If the `.xpr` directory is not already a workspace root, the extension adds
  it to the current multi-root workspace and focuses the **One HDL** tree.
- HDL files in `DesignSrcs` and `SimulationSrcs` become explicit sources for
  that root and take precedence over directory scanning. XDC files in
  `Constrs` are recorded but do not participate in HDL syntax indexing.
- The project `TopModule` identifies the design top. Testbenches belonging to simulation file sets appear in Simulation Sources.
- `$PPRDIR`, `$PSRCDIR`, and `$PGENDIR` are resolved to actual paths. Unknown
  variables produce a diagnostic and skip that entry.
- `TopModule` becomes the stored static hierarchy top after indexing.
  `IncludePath` and `VerilogDefines` enter the compilation context.
- Duplicate files are removed. HDL references outside the project directory
  are still indexed, with a warning that they are outside the root.

Set `OneHDL.vivado.autoOpenProject` to `false` to disable automatic
parsing. Use **Open Vivado Project** to run it manually, or **Clear Vivado
Project Binding** to return to native filelists and directory scanning. The
project file is not modified, and no `verible.filelist` or `vhdl_ls.toml` is
written.

Run **One HDL: Initialize Project Configuration** to generate preview
content for `verible.filelist` and `vhdl_ls.toml`. A preview opens as an
untitled document. Existing files are never overwritten, and the command does
not save files. Review the preview and use VS Code's normal save operation if
you want to create it.

Use **Set Hierarchy Top** to choose a stored preferred top declaration for a
root; it becomes the first tree root while other uninstantiated top modules
remain listed. **Clear Hierarchy Top** removes that selection. Reusing a name is safe only
when it identifies one declaration; otherwise choose by the Quick Pick entry
or use the declaration ID through the API.

The hierarchy is a static source model. It does not preprocess macros, expand
generate branches, select a VHDL configuration, run elaboration, or promise
cross-language binding. Those states are labeled as unresolved, ambiguous,
conditional, or cyclic instead of being guessed.

### Audit, compile database, and test impact

After a `.xpr` is bound, the command palette provides these read-only commands:

- **Show Vivado Project Summary** — JSON view of recorded sources, constraints,
  IP, block designs, include/define paths, and diagnostics; generated sources
  are marked.
- **Audit Vivado Project Drift** — compares recorded entries with disk and
  lists missing, outside-root, untracked HDL, duplicate, and case-conflict
  entries. It never starts Vivado or modifies the `.xpr`.
- **Show Vivado Compile Database** — renders a read-only compile database,
  filelist, and Slang argv fragments while preserving project order, fileset,
  library, include, define, top, and part. `.xdc`, `.xci`, and `.bd` are never
  emitted as HDL.
- **Show HDL Test Impact** — reverse-searches the static instance graph for
  testbenches that depend on the active file and displays the shortest chain.
  Unresolved and ambiguous edges remain uncertainty, not resolved children.

### Safe rename preview

**Preview Safe HDL Rename** first requires a uniquely resolved target
declaration, then produces a cross-file preview. Module, interface, package,
type, port, parameter, and variable targets are supported. Macro-generated
content, same-name ambiguity, functions/tasks, and struct fields are refused
rather than guessed. A `WorkspaceEdit` is applied only after explicit
confirmation, is never saved automatically, and aborts if a previewed file
changes. VHDL rename is currently refused.

## Generate HDL text

Generate Instantiation and Copy Instantiation offer an explicit choice to
include companion signal declarations. Required parameter declarations follow
the selected defaults or overrides, and simple connections use their actual
signal names. Slices and concatenations produce a diagnostic instead of an
invented declaration. Verilog instance outputs use driveable parent nets;
VHDL uses a local block with its own declaration section and `begin`. Generate,
Copy and Insert share the generated content. API calls keep instantiation-only
behavior unless `includeCompanionSignals` is explicitly enabled.

Open a source file in the target root. The editor context menu provides
**Generate Instantiation** and **Copy Instantiation**. If the root contains
more than one module or entity, choose the declaration in the Quick Pick.

**Generate Instantiation** opens an untitled preview beside the source and
captures the original editor, selection, document version, and declaration
source hash. To modify the source:

1. Review the untitled preview.
2. Return to the original editor and select the insertion point again if it
   changed.
3. Use **One HDL: Insert Instantiation Preview** or the **Insert Preview**
   notification action before the captured selection or either source changes.
4. Press Undo once to revert the insertion.

The insertion changes only the editor buffer and leaves it unsaved. It is
refused if the target editor closes, the target version changes, the selection
moves, the declaration source changes, the preview closes, or the root changes.

**Copy Instantiation** writes the generated text to the VS Code client
clipboard and does not edit a file. **Generate Testbench** opens an untitled,
editable skeleton. **Generate Simulation Task** opens an untitled
`.vscode/tasks.json` preview that uses Icarus with `vvp` for Verilog or
SystemVerilog, and GHDL analysis, elaboration, and run tasks for VHDL.

Windows GHDL 6.0.0 has been tested through named-library analysis, elaboration,
and execution with spaces in source paths. Chinese source paths expose a tool
limitation: analysis succeeds, but later stages reject the UTF-8 path in GHDL's
own library index. That case cannot yet complete simulation. The separate GHDL
validator was additionally verified on Windows x64 with GHDL 6.0.0 named
libraries in development and isolated-installed VS Code hosts using the fixed
`8ed` candidate (`a3e491…69589`). Other platforms remain unverified, and this
evidence does not establish acceptance of later packages.

Simulation task generation reuses the project's ordered source list and native
include, define, and VHDL library information. It rejects truncated or
ambiguous context rather than omitting required files. The generated task is
only a template: the extension does not start compilation, simulation, or the
task runner.

Generated previews stay untitled until you choose **Save Generated File** and
complete the save dialog. Saving uses exclusive creation, so an existing file
is not replaced. Generation uses the indexed source and refuses a selected
declaration whose source editor is dirty.

All generated declarations depend on parsed source information. Missing widths,
unsupported SystemVerilog interface or modport relationships, macro-derived
ports, unconstrained VHDL types, and unresolved associations are reported
instead of invented.

The optional **Migrate Configuration Preview** command reads explicitly set
legacy keys only when invoked. It creates an untitled JSON report and does not
change global, workspace, or workspace-folder settings.

## Edit and preview JWave

Waveform support is limited to files ending in `.jwave`. The document must be
strict JSON with a WaveJSON-style `signal`, `assign`, or `reg` root. The bundled
schema provides editor help, and this extension supplies model validation and
diagnostics. It reuses VS Code's JSON formatter rather than registering another
JSON formatter.

The diagnostic quick fix handles only deterministic syntax damage:

- remove a leading byte-order mark;
- remove redundant trailing commas; and
- append unambiguous missing closing delimiters at end of file.

Unsupported WaveJSON members and semantic errors remain diagnostics. The quick
fix does not invent missing signals, values, or timing relationships.

To open the normal preview:

1. Open and, preferably, save the `.jwave` document.
2. Run **One HDL: Open Waveform Panel**, use the editor-title `pulse` icon,
   or open the bottom **Waveform** Panel view.
3. Keep the source editor above the Panel. The preview is docked in the bottom
   Panel by default.
4. Use the refresh control after manual edits, or enable **Live** to regenerate
   after changes. `OneHDL.waveform.livePreviewDelayMs` controls the delay.

The preview follows the active `.jwave` editor. Switching to another `.jwave`
rebinds the Panel. Switching to a non-JWave file keeps the last waveform binding.
Closing the Panel hides it and retains the session; open the command again to
restore it.

The `pulse` waveform icon identifies the command, Panel container, and tab
entry. Common controls use VS Code icons and short `PNG`, `SVG`, and `SVA`
labels where the format or action needs distinction. Controls expose tooltips,
accessible names, keyboard focus, busy state, pressed state for Live, and
theme-aware disabled states.

### Appearance and export

Colors follow the active VS Code light, dark, or high-contrast color theme and
update when the theme changes. There is no separate color-theme selector.
`OneHDL.waveform.skin` changes the WaveDrom layout width only; it does not
override theme colors.

Rendered and exported SVG removes the WaveDrom white background rectangle, so
the SVG is transparent. The Panel preview uses transparent composition over the
VS Code surface with theme-derived line and text colors. PNG is produced by the
Webview canvas and uses the current editor background, so the PNG is an opaque
raster image.

Use **Export Waveform as SVG** for a transparent vector artifact or **Export
Waveform as PNG** for a raster image. The image copy button uses the Webview's
clipboard API after a real user click. Export writes only after a save dialog
and refuses to replace an existing target.

**Open Waveform in Editor Tab** is available when an editor tab is needed. It
is an explicit alternative; the normal command stays in the bottom Panel.

## Generate SVA from JWave

Waveform rendering and SVA generation are separate. A successful render does
not prove that a protocol relationship is valid, and successful SystemVerilog
compilation does not prove the property expresses the intended protocol.

To generate a reviewable fragment:

1. Save and open a `.jwave` file with a `signal` root.
2. Run **One HDL: Generate SVA from Waveform** or use the Waveform Panel's
   SVA control.
3. Enter a clock signal, edge, positive integer visual-tick period, and integer
   phase when prompted. Complete waveform metadata or settings can supply the
   clock and edge values, but the command never invents them.
4. If the waveform uses a flexible timing operator, enter an explicit finite
   min..max cycle range. The visual range may be shown as a suggestion, but it
   must be confirmed.
5. Enable and configure reset only when the reset signal and active-high or
   active-low polarity are known.
6. Review the untitled SystemVerilog preview and its diagnostics, source
   mappings, and protocol suggestions.
7. Run **Export SVA from Waveform** and choose a new `.sv` path if desired.

Only complete `clock: {signal, edge}` and `reset: {signal, active}` metadata is
adopted. Missing values are not inferred. WaveRenderSVA executable metadata
such as conditions, properties, custom properties, and extended configuration
is preserved for diagnosis or rejected; it is not silently converted into a
tautology.

The default output is an embeddable properties fragment. Module wrapping and
unknown signal widths are API behaviors and require explicit declarations;
the interactive command does not guess a module interface. Source-version
checks, cancellation, and exclusive-file creation prevent a stale or cancelled
generation from creating output.

## Run multiple validation backends

Every backend has its own enable flag, executable path, and argv array. Enabling
one does not disable another. The default external backends are off. The
Verible language service publishes diagnostics by default unless
`OneHDL.validation.verible.enabled` is false.

Enable the tools for the current workspace root in Settings, for example:

```json
{
  "OneHDL.validation.verible-syntax.enabled": true,
  "OneHDL.validation.xvlog.enabled": true,
  "OneHDL.validation.xvlog.path": "D:\\Xilinx\\Vivado\\bin",
  "OneHDL.validation.iverilog.enabled": true,
  "OneHDL.validation.iverilog.path": "C:\\Tools\\iverilog\\bin",
  "OneHDL.validation.slang.enabled": true,
  "OneHDL.validation.slang.path": "/opt/homebrew/bin/slang"
}
```

Set `OneHDL.validation.slang.enabled` to true to run the bundled CLI alongside the language server. It uses
the same shared filelist/include/define/top compilation plan as Verible and is
useful for type, parameter, package/interface and missing-module errors. Do
not treat it as the only diagnostic source when the project context is
incomplete.

Each backend also accepts a string array in its `.args` setting. Arguments are
passed as an argv array without a shell. Source files, filelists, include
paths, defines, and work libraries come from the shared project compilation
plan. A backend rejects custom arguments that would select those inputs a
second way.

On Windows, when a long `xvlog` command would exceed the launcher budget and
all source paths are ASCII, validation uses an owned response file in one
compile unit while preserving source order, include paths, and defines. A
real 500-file `xvlog` run verifies this path. If the over-budget source list
contains non-ASCII paths, the backend reports `invalid-arguments` before
starting; it does not split the list into separate compilation units or
silently drop files. Linux validation keeps one complete argv and is not
subjected to the Windows response-file limit. The Linux contract test covers
a 500-file Unicode argument list, but a Linux `xvlog` runtime is not claimed.
These are backend and platform boundaries; they do not mean every validation
tool rejects Chinese paths.

The available adapters are:

| Backend id | Display name | Languages | Purpose | Current evidence |
|---|---|---|---|---|
| `verible-syntax` | Verible Syntax | Verilog, SystemVerilog | Syntax check | Windows x64 real concurrency evidence |
| `verible-lint` | Verible Lint | Verilog, SystemVerilog | Lint | Windows x64 real diagnostic evidence |
| `xvlog` | Vivado xvlog | Verilog, SystemVerilog | Compile only | Windows x64 Vivado 2026.1 and 2021.2 evidence |
| `vlog` | Questa/ModelSim vlog | Verilog, SystemVerilog | Compile only | Runtime checks pending |
| `iverilog` | Icarus Verilog | Verilog, SystemVerilog | Compile only | Fedora Linux WSL evidence |
| `verilator` | Verilator | Verilog, SystemVerilog | Lint | Fedora Linux 44 WSL, Verilator 5.052 real core 3/3; no VS Code host or other-platform claim |
| `slang` | Slang | Verilog, SystemVerilog | Compile only | macOS arm64 Slang 12.6.0 real core 2/2; Fedora Linux 44 WSL 12.6.0 core/Remote-WSL evidence retained. CLI 12.2.0 verified on macOS arm64 in VS Code 1.150.0 |
| `xvhdl` | Vivado xvhdl | VHDL | Compile only | Windows x64 Vivado 2026.1 evidence |
| `vcom` | Questa/ModelSim vcom | VHDL | Compile only | Runtime checks pending |
| `ghdl` | GHDL | VHDL | Compile only | Windows x64 GHDL 6.0.0: named-library core plus development and isolated-installed VS Code hosts for fixed `8ed/a3e491…69589`; Unicode remains an expected failure; other platforms and future packages unverified |

Use these commands:

- **Run Validation for Active Document** validates the saved active HDL file
  against its root's complete indexed compilation order.
- **Run Validation for Workspace Roots** runs the enabled language-appropriate
  backends for all native roots.
- **Stop Validation** cancels the active root runs and clears their validation
  results.
- **Show Validation Backend Availability** opens a read-only plain-text report
  grouped by root, showing backend switches, state, tool path or missing-tool
  reason, last run and recorded verification scope. The command still returns
  structured results and accepts a `rootKey` filter. API queries do not open a
  report or enable, install or execute tools.

Save edited HDL before validation. The backend reads the saved snapshot and
skips a dirty document. Validation requires a trusted native root and a
complete project context. If the index is missing, truncated, contains
blocking filelist or library diagnostics, or does not contain the target, the
run is blocked instead of using a guessed source order.

Disabling or reconfiguring one backend clears only that backend's results for
the affected root. A newer project generation or request cancels old work and
clears stale diagnostics. Compile-only and lint results are not synthesis
results; this version has no synthesis backend.

## Convert UCF to XDC

UCF conversion is available for `.ucf` documents in a native workspace. Open
the source file and wait for the static project index before converting.
Select the intended root with **Set Hierarchy Top** first. Port-level
conversion uses that selected static top and its typed port directions.
Without a selected top, port statements remain manual.

1. Run **One HDL: Convert UCF to XDC Preview** from the Command Palette,
   the `.ucf` editor context menu, or the editor-title icon.
2. Review the generated untitled XDC and the separate Markdown conversion
   report.
3. Keep the XDC preview active and run **One HDL: Save Converted XDC** from
   its editor context menu or editor-title icon.
4. Choose a new `.xdc` path. Save uses exclusive creation and never replaces
   an existing file.

The save entry is shown only for an active XDC preview created by this
conversion workflow. Invoking save without that tracked preview does not write
a file. Saving also verifies that the UCF source, generated XDC preview, and
conversion report still match the reviewed conversion. If any tracked input
changed, save rejects the result and requires a new conversion. Cancelling the
dialog or selecting an existing target writes nothing; you can retry with a
new path.

The deterministic subset includes exact top-port `LOC`, `IOSTANDARD`, `DRIVE`,
`SLEW`, `PULLUP`, and `PULLDOWN` properties, a uniquely resolved primary
`PERIOD`, and selected `OFFSET` forms. VHDL `input`, `output`, and `inout`
directions are preserved. `buffer`, `linkage`, `ref`, and ports whose direction
is missing or unavailable are treated as unknown: direction-neutral properties
such as `LOC` can still convert, while primary `PERIOD` requires an input port,
`OFFSET IN` requires an input port, and `OFFSET OUT` requires an output port.

For a unique primary `PERIOD`, the clock source is the selected scalar input
port and the generated `create_clock` uses `get_ports`. The supported simple
timing forms are `OFFSET IN ... BEFORE` and `OFFSET OUT ... AFTER`; their
period-relative XDC delay is `period - offset`. For example, `IN 8 ns BEFORE`
under a 10 ns period becomes `set_input_delay -max 2`, while
`OUT 12 ns AFTER` under a 20 ns period becomes `set_output_delay -max 8`.
Negative results are preserved rather than converted to absolute values.

The converter emits only `-max` for this subset. It does not add `-min` or
invent a hold constraint; simple input timing without `VALID` therefore stays
max-only. A `HIGH`-first waveform uses the default rising reference edge. A
`LOW`-first waveform keeps its real waveform and uses the default falling
reference edge with `-clock_fall`. `VALID`, explicit `FALLING` or `RISING`,
DDR forms, and ambiguous clock or edge relationships remain manual in the
report because this version does not fully model them.

Duplicate property assignments, pin reuse, and conflicting `PULLUP` and
`PULLDOWN` modes are reported with their earlier source location and raw
statement. Conflicting later values are not emitted silently.

Every UCF statement appears in the report as converted, partial, or manual.
Unsupported and partially converted statements remain visible with their
source spans and reasons; they are not silently discarded. Conversion does not
execute Vivado, run a task, modify the UCF source, or write the XDC until you
explicitly use the save command.

## Vivado Tcl, XDC, and SDC assistance

When a document has language ID `tcl`, `xdc`, or `sdc`, **One HDL** provides
offline command and option completion, hover, and a bottom **Vivado Help**
Panel. The bundled catalog identifies Vivado 2024.2 and contains 730 commands
and 3,886 option entries. It does not claim to describe every locally installed
Vivado release.

Use the features as follows:

1. Make sure the file is recognized as Tcl, XDC, or SDC.
2. Type a command name or an option after a recognized command and invoke
   normal VS Code completion.
3. Hover a recognized command or option for a short description, then follow
   the help link if you want the full offline entry.
4. Run **One HDL: Show Vivado Help** with the cursor on a command to open or
   focus the bottom help Panel.
5. Use the Back, Forward, and language-toggle icons in the help view.

The default `OneHDL.vivado.help.autoOpen` mode `onCompletion` opens help
after selecting a completion. `always` follows a recognized command as the
cursor enters it; `never` waits for the explicit help command or link.

`OneHDL.vivado.language` selects `auto`, English, or Simplified Chinese help.
Auto follows the VS Code display language. Chinese text is shown only where a
validated upstream translation exists; otherwise the English source is used.

Completion and hover are suppressed in string, braced-literal, and comment
contexts. The feature is static reference data. It does not parse full Tcl
semantics, execute commands, contact AMD, call an MCP service, or silently
create source files.

`.tcl`, `.xdc`, `.sdc`, and `.ucf` now have built-in TextMate highlighting:
Tcl commands/variables/strings/comments, and XDC `set_property`,
`PACKAGE_PIN`, `IOSTANDARD`, `create_clock`, and related properties. They are
no longer plain gray text. XDC remains a static Tcl-subset reader; Tcl is never
executed.

## Slang syntax check on save

`OneHDL.validation.slang.autoEnable` defaults to true. On-save checks use the available CLI unless slang-server is running for that folder. Set `OneHDL.validation.slang.enabled` to true to run both, or false to disable CLI validation while keeping on-demand instance analysis.

## Install, verify, cache, and roll back tools

The fixed installer manages Slang CLI 12.2.0, slang-server 0.3.1, Verible `v0.0-4298-g085eef05`, VHDL-LS `0.88.0`,
and the rollback-compatible VHDL-LS `0.87.0` entry. Installation is per VS Code
extension host under the extension's global storage. A Remote SSH or Dev
Container host therefore has its own cache.

The installer:

1. resolves the current platform and fixed asset;
2. checks a usable verified cache;
3. downloads only after explicit selection and confirmation;
4. verifies the expected SHA-256 digest and bounded archive contents;
5. extracts into a temporary directory;
6. checks the required executables and version string;
7. switches the active version only after those checks pass.

Cancel, network failure, a bad digest, an unsafe archive, or a failed version
probe leaves the previous active version unchanged. A successful install or
rollback refreshes project indexing and restarts affected language services.

Related commands are:

- **Install Fixed Tools** selects and installs fixed native tools.
- **Show Tool Cache Status** writes the latest, active, verified, and platform
  state for each managed tool to the output channel.
- **Verify Cached Tool** rechecks the cached files, executable payload, and
  version.
- **Roll Back Cached Tool** offers a previous verified compatible version and
  asks for confirmation.
- **Cancel Tool Operation** requests cancellation of the active install,
  verify, or rollback operation.

The normal UI has no arbitrary offline-archive installer. You can reuse a valid
managed cache without network access, or configure an existing local executable
with the path settings. A failed explicit path does not fall back.

## Command reference

Open the Command Palette and search for `One HDL` unless the command is
already exposed by an editor menu or view toolbar.

| Command ID | Title |
|---|---|
| `OneHDL.restartLanguageServices` | Restart Language Services |
| `OneHDL.showLog` | Show Log |
| `OneHDL.doctor` | Doctor |
| `OneHDL.refreshHierarchy` | Refresh Project Sources and Hierarchy |
| `OneHDL.setTop` | Set Hierarchy Top |
| `OneHDL.clearTop` | Clear Hierarchy Top |
| `OneHDL.initializeProject` | Initialize Project Configuration |
| `OneHDL.vivado.openProject` | Open Vivado Project |
| `OneHDL.vivado.clearProject` | Clear Vivado Project Binding |
| `OneHDL.vivado.openProjectFolder` | Open Project Folder |
| `OneHDL.generateInstantiation` | Generate Instantiation |
| `OneHDL.copyInstantiation` | Copy Instantiation |
| `OneHDL.insertInstantiationPreview` | Insert Instantiation Preview |
| `OneHDL.convertUcfToXdc` | Convert UCF to XDC Preview |
| `OneHDL.saveConvertedXdc` | Save Converted XDC |
| `OneHDL.generateTestbench` | Generate Testbench |
| `OneHDL.generateSimulationTask` | Generate Simulation Task |
| `OneHDL.previewConfigurationMigration` | Migrate Configuration Preview |
| `OneHDL.openWaveformPreview` | Open Waveform Panel |
| `OneHDL.openWaveformPreviewInEditor` | Open Waveform in Editor Tab |
| `OneHDL.toggleWaveformLivePreview` | Toggle Waveform Live Preview |
| `OneHDL.generateSvaFromWaveform` | Generate SVA from Waveform |
| `OneHDL.exportSvaFromWaveform` | Export SVA from Waveform |
| `OneHDL.createSpiWaveTemplate` | Create SPI Wave Template |
| `OneHDL.validation.runDocument` | Run Validation for Active Document |
| `OneHDL.validation.runAll` | Run Validation for Workspace Roots |
| `OneHDL.validation.stop` | Stop Validation |
| `OneHDL.validation.availability` | Show Validation Backend Availability |
| `OneHDL.installTools` | Install Fixed Tools |
| `OneHDL.toolStatus` | Show Tool Cache Status |
| `OneHDL.verifyTools` | Verify Cached Tool |
| `OneHDL.rollbackTool` | Roll Back Cached Tool |
| `OneHDL.cancelToolOperation` | Cancel Tool Operation |
| `OneHDL.showVivadoHelp` | Show Vivado Help |
| `OneHDL.vivadoHelp.goBack` | Vivado Help: Back |
| `OneHDL.vivadoHelp.goForward` | Vivado Help: Forward |
| `OneHDL.vivadoHelp.toggleLanguage` | Vivado Help: Toggle English / Chinese Source |

## Settings reference

General tool, formatting, service, and project settings:

| Setting | Default | Scope or meaning |
|---|---:|---|
| `OneHDL.verible.path` | empty | Verible executable directory; empty uses verified cache and `PATH` |
| `OneHDL.verible.formatArgs` | `[]` | Additional accepted Verible style arguments |
| `OneHDL.verible.serverArgs` | `[]` | Verible LS arguments; a change restarts the affected root |
| `OneHDL.languageServices.backend` | `auto` | Per-folder choice of auto, slang or verible |
| `OneHDL.languageServices.slangServerPath` | empty | Directory containing slang-server |
| `OneHDL.languageServices.enabled` | `true` | Resource-scoped lazy language-service switch |
| `OneHDL.tools.timeoutMs` | `10000` | Short formatter and tool-process timeout |
| `OneHDL.project.exclude` | `[]` | Additional root-relative paths or globs excluded from discovery |
| `OneHDL.vivado.autoOpenProject` | `true` | Parse `.xpr` files on open/save, add the folder, and bind project sources |
| `OneHDL.waveform.livePreviewDelayMs` | `180` | Delay before a changed `.jwave` is rendered |
| `OneHDL.waveform.skin` | `"auto"` | Layout skin: `auto`, `narrow`, `narrower`, or `narrowerer` |

SVA settings:

| Setting | Default | Meaning |
|---|---:|---|
| `OneHDL.sva.sampling.clock` | empty | Explicit clock signal |
| `OneHDL.sva.sampling.edge` | empty | Empty, `posedge`, or `negedge` |
| `OneHDL.sva.sampling.period` | unset | Positive visual-tick period |
| `OneHDL.sva.sampling.phase` | unset | Integer visual-tick phase |
| `OneHDL.sva.reset.enabled` | `false` | Add a reset guard |
| `OneHDL.sva.reset.signal` | empty | Explicit reset signal |
| `OneHDL.sva.reset.active` | empty | Empty, `high`, or `low` |
| `OneHDL.sva.moduleName` | empty | Explicit module name for API module wrapping |
| `OneHDL.sva.flexibleBounds.minCycles` | unset | Minimum cycle bound |
| `OneHDL.sva.flexibleBounds.maxCycles` | unset | Maximum cycle bound |

Vivado settings:

| Setting | Default | Meaning |
|---|---:|---|
| `OneHDL.vivado.enabled` | `true` | Enable offline completion, hover, and help |
| `OneHDL.vivado.language` | `"auto"` | `auto`, `en`, or `zh-cn` help source |
| `OneHDL.vivado.version` | `"2024.2"` | Bundled data baseline |
| `OneHDL.vivado.help.autoOpen` | `"onCompletion"` | `onCompletion`, `always`, or `never` |

Validation settings:

`OneHDL.validation.verible.enabled` defaults to `true` and controls only the
presentation of diagnostics from the existing Verible language service.

Each backend listed in the validation table has the following three resource
settings:

```text
OneHDL.validation.<backend>.enabled   default: false
OneHDL.validation.<backend>.path      default: empty
OneHDL.validation.<backend>.args      default: []
```

The backend ids are `verible-syntax`, `verible-lint`, `xvlog`, `vlog`,
`iverilog`, `verilator`, `slang`, `xvhdl`, `vcom`, and `ghdl`.

## Known limitations

- The static hierarchy is source analysis, not compiled elaboration.
- Verilog and SystemVerilog use the bundled or configured Verible tools
  for formatting, syntax indexing, and the related
  validation paths.
- VHDL selection formatting is not provided. VHDL rename is unavailable.
- Generated testbenches are skeletons. Clock, reset, protocol stimulus, and
  timing intent are not inferred.
- Waveform only accepts `.jwave`. It is not a VCD viewer, a general JSON
  renderer, or a complete protocol interpreter.
- SVA generation needs explicit sampling information and finite bounds where
  required. It does not fill unknown properties with tautologies and does not
  certify protocol correctness.
- Multi-tool validation reports syntax, lint, or compile checks. It does not
  report synthesis or implementation success.
- Questa/ModelSim `vlog` and `vcom` runtime checks are pending. The adapters exist, but installing Questa
  later does not create test evidence by itself.
- Verilator 5.052 has three real core checks in Fedora Linux WSL. No VS Code
  host or other-platform runtime verification is claimed.
- Slang 12.6.0+545f88b2e has real core checks in Fedora Linux 44 WSL and a
  Remote-WSL 98/98 Icarus/Slang backend-host run. Other hosts and platforms
  remain unverified.
- Windows x64 GHDL 6.0.0 has real named-library core and development/isolated-installed VS Code host evidence for the fixed `8ed/a3e491…69589` candidate. Chinese source paths remain the upstream expected-failure boundary described above; other platforms and future packages are unverified.
- UCF conversion is limited to the deterministic subset described above.
  Partial and manual items require review, and a selected static top with
  typed directions is required for port-level mappings.
- Remote and desktop hosts may differ in tool availability and permissions.

For a difficult setup, run **Doctor**, inspect **Show Log**, verify the project
filelist or `vhdl_ls.toml`, and check the explicit tool path before enabling
additional backends. The extension preserves the previous active tool and
leaves source files unchanged when its safety checks fail.
