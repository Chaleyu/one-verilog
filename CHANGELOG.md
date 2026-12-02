# Changelog

## 2.6.0 - 2026-12-02

- Added a conservative preprocessor model for `ifdef`/`ifndef`/`elsif`/`else`/`endif`. Inactive instance branches are kept as gray `[inactive ifdef]` ghost nodes in the project hierarchy, while active branches continue to come from Verible CST; ghosts are never resolved or elaborated. Defines come from the bound XPR/filelist/project configuration.
- Added Tcl, XDC, SDC, and UCF TextMate grammars and language configurations. `.tcl` and `.xdc` now receive command/property/string/comment/variable highlighting instead of plain gray text.
## 2.5.0 - 2026-12-01

- Added F7 navigation from the selected project-tree node to its source/instantiation line, automatic tree reveal when switching editors without changing the editor's horizontal scroll, and tree tooltips with instance parameter overrides and connection values.
- Added XDC top-port navigation and hover for `PACKAGE_PIN`, `IOSTANDARD`, and `create_clock`; constraints are parsed statically from the bound `.xpr` files, never executed as Tcl.
- Added netlist artifacts and purple IP/netlist labels, gray conditional/generate candidates, and optional automatic Slang validation-on-save when a configured/PATH Slang executable is available.
- Project tree remains Vivado-style and falls back to instance hierarchy without an `.xpr`; empty projects remain empty.
## 2.4.0 - 2026-11-30

- The project hierarchy view now mirrors a Vivado project tree when an `.xpr` is bound: Design Sources (header group, top file, instance tree), Constraints, and Simulation Sources grouped by file set. IP and block-design nodes are opaque `(IP)` / `(Block Design)` leaves; their internals are never invented.
- Without an `.xpr`, the same view falls back to the static instance hierarchy. Empty projects remain empty instead of receiving placeholder rows.
- Vivado file-set records and the static HDL index are merged in a pure tree model; physical files remain in the separate Project Files view.
## 2.3.0 - 2026-11-22

- Expanded local Verilog/SystemVerilog completion from module names to ports, signals, parameters, instances, types, functions, tasks, `.` member chains (interface/modport/instance), and `pkg::` package members. Added `.`/`:` triggers and deterministic kind/sort metadata; still source-level and conservative.
- Added the read-only `one_verilog_project_context` Copilot Chat Language Model Tool (`#projectContext`) with bounded project/declaration/hierarchy/compilation context. It never runs external processes or modifies files, and is not an inline Tab/ghost-text provider.
- Documented that Tab acceptance remains VS Code's `editor.tabCompletion` behavior and that Copilot's own inline completion is not modified.
## 2.2.0 - 2026-11-20

- Added a native, bounded FST reader and FST-to-WaveDrom conversion. Header, GZip wrapper, geometry, zlib/LZ4/LZ4Duo hierarchy, aliases and standard/dynamic-alias value blocks are supported; unsupported compression or malformed blocks produce structured diagnostics.
- `Open FST` now uses the native reader first and only falls back to external `fst2vcd` for explicitly unsupported formats. The real Icarus fixture (965 signals, 162 timestamps) decodes without external tools.
- Added package/interface navigation semantics: import/export aliases, package member scopes/completion, interface ports, modport member chains and virtual interfaces, while preserving ambiguous imports and static (non-elaborated) behavior.
- Stabilized the VS Code 1.147 ordinary/generation host suites with shared focus helpers; ordinary 39/39 and generation 25/25 pass against the 2.1.0 candidate.
- Single-VSIX policy remains: only `artifacts/offline/one-verilog-2.2.0.vsix` is retained.

## 2.1.0 - 2026-11-20

- Added VHDL xsim task generation: `xvhdl -> xelab -> xsim`, alongside the existing Verilog `xvlog` chain.
- Added `xvlogPath`, `xvhdlPath`, `xelabPath`, and `xsimPath` settings for **Run Affected Testbench** and generated tasks, complementing the Icarus/GHDL paths.
- Single-VSIX policy remains: only `artifacts/offline/one-verilog-2.1.0.vsix` is retained.

## 2.0.0 - 2026-11-19

- Marked the ten-item development backlog as feature-complete at the core/command level, with explicit external-tool boundaries: native FST parsing and automatic simulator installation are not included; FST uses GTKWave `fst2vcd`, and simulators must be installed or configured.
- Added `hdlToolkit.simulation.iverilogPath`, `vvpPath`, and `ghdlPath` so **Run Affected Testbench** works with explicit tool locations instead of PATH alone.
- Retained the `chale` publisher, `^1.147.0` engine, persistent declaration cache, xsim task chain and reference-reuse matrix.
- Single-VSIX policy: only `artifacts/offline/one-verilog-2.0.0.vsix` is retained.

## 1.9.0 - 2026-11-19

- Extended `Generate Vivado IP Instantiation` parsing: balanced parameter blocks, separate Verilog parameters from ports, VHDL generic-map/port-map extraction, and inline-comment stripping. Added four focused tests including the VHDL default instance name.
- Added a configurable simulation toolchain. `auto` keeps Icarus/GHDL; `iverilog`, `ghdl`, and `vivado` are explicit choices. `vivado` emits an xvlog/xelab/xsim task chain for Verilog/SystemVerilog and refuses VHDL rather than pretending xsim support.
- Single-VSIX policy remains: only `artifacts/offline/one-verilog-1.9.0.vsix` is retained.

## 1.8.0 - 2026-11-19

- Added **Generate Vivado IP Instantiation**: reads `.veo`/`.vho` templates, strips comments, extracts `.port(...)` or `port => ...` connections, prompts for the instance name, and opens a preview. This is a rewritten, preview-first adaptation of the MIT `1391074994/Verilog-Hdl-Format` workflow; missing ports are never invented.
- Added `docs/reference-reuse.md` with pinned reference revisions, licenses, reuse rules and the next upstream targets. Local pinned checkouts are kept in an ignored workspace directory and are never committed or packaged.
- Single-VSIX policy remains: only `artifacts/offline/one-verilog-1.8.0.vsix` is retained.

## 1.7.0 - 2026-11-19

- Added **Run Affected Testbench**, which builds the existing simulation tasks.json preview and executes its process tasks through the VS Code Task API (Icarus/GHDL commands must be on PATH).
- Added **Open FST via fst2vcd**, using GTKWave's external `fst2vcd` converter and the existing schematic VCD waveform path. FST parsing is not reimplemented in the extension; the command reports a clear message when fst2vcd is unavailable.
- Persisted the declaration cache under extension global storage with a 30-second write, tool-version invalidation and a safe cold-start fallback. This is a session-to-session incremental cache, not a guarantee of a specific speedup.
- Single-VSIX policy remains: only `artifacts/offline/one-verilog-1.7.0.vsix` is retained.

## 1.6.0 - 2026-11-19

- Changed the extension publisher/author identity to `chale`; the installed extension ID is now **chale.one-verilog**. Existing `local.one-verilog` installations must be uninstalled or will coexist as a separate extension.
- Added **Open VCD as Waveform**: a bounded VCD-to-WaveDrom conversion opens the existing waveform panel with a schematic one-column-per-timestamp view. This is not an analog timing reconstruction; FST and automatic simulation runs remain open.
- Kept the single-VSIX policy: only `artifacts/offline/one-verilog-1.6.0.vsix` is retained.

## 1.5.0 - 2026-11-19

- Added bounded VCD-to-WaveDrom conversion and **Open VCD as Waveform**, which opens the existing waveform panel from a `.vcd` file. It is a schematic one-column-per-timestamp view, not an analog timing reconstruction.
- Added **Show VCD Summary** for signal/timescale/diagnostic inspection without opening the panel.
- The VCD parser and conversion cores are covered by 23 focused tests; FST parsing, automatic simulation execution and full native waveform-probe linkage remain future work.

## 1.4.0 - 2026-11-19

Minimum supported VS Code is now **1.147.0**. This batch completes the ten-item planning backlog at the core/command level; the remaining product-level limits are listed per item in the development plan.

- P1: added review-only Vivado repair Tcl generation with opt-in add/remove/top/compile-order commands; default plan is inert. `Preview Vivado Repair Tcl` can suggest adding untracked HDL after explicit confirmation.
- P2: added `Run Vivado Project Lint`, which runs the existing validation backends against the bound xpr root; added the compile database/filelist/Slang argv preview.
- P3: modport/indexing already added in 1.3.0; package/macro navigation and interface-instance regressions remain covered.
- P4: added `Show HDL Test Impact` and `Generate Affected Test Task`; the latter creates the existing simulation-task preview for a selected affected testbench.
- P5: added a bounded VCD parser and `Show VCD Summary` (signals, widths, timescale, diagnostics, change counts). FST parsing, VCD waveform-panel rendering and automatic simulation execution are still not claimed.
- P6: added `Preview Safe HDL Rename` and `Preview Add HDL Port`; rename is identity-checked and preview-first, add-port edits the ANSI declaration only and never guesses instance connections. VHDL and complex interface/package cases remain refused.
- P7: added `.bd`/`.xci`/generated recognition, project summary, and `Show Block Design Summary` (static JSON summary, no connectivity claim).
- P8: added diagnostic dedupe/sort, workspace report, baseline create/new-only views, Markdown/SARIF/JUnit renderers.
- P9: added `Export HDL Hierarchy Documentation` with Mermaid, DOT, port table and unresolved/ambiguous/cycle annotations.
- P10: added a bounded file-level declaration cache and wired it into the Verible indexer; unchanged files reuse parsed declarations for the current session. Persistent cross-session caching and 30-sample performance evidence remain open.

## 1.3.0 - 2026-11-19

Local candidate for the first six priority planning items. All new Vivado and impact commands are read-only previews unless the user explicitly confirms a rename.

- Added a read-only Vivado project drift audit: recorded HDL/constraint/IP/block-design entries, missing and outside-root files, untracked HDL, duplicate/case-conflict groups, and parser diagnostics. It never starts Vivado or modifies the `.xpr`.
- Added a deterministic Vivado compile database: ordered HDL sources, filesets/libraries, include directories, defines, top/part, plain filelist, and Slang argv fragments. Constraints, IP and block designs are never presented as HDL.
- Extended the `.xpr` parser and project tree to record `.xci` IP, `.bd` block designs and generated-product sources; the project summary shows those counts and marks generated sources.
- Added reverse dependency and test-impact analysis over the static module graph. `Show HDL Test Impact` reports the testbench chains that depend on the active file, while preserving unresolved/ambiguous edges as uncertainty.
- Added a preview-first safe rename planner and `Preview Safe HDL Rename`: module/interface/package/type/port/parameter/variable edits are proposed only when the navigation resolver proves identity; ambiguous, macro-generated and unsupported targets are refused. The user must confirm before a `WorkspaceEdit` is applied; stale previews abort.
- Extended SystemVerilog navigation to index interface modports (including multi-item clauses) without inventing member ports; package/macro navigation and interface instances remain covered.
- Added the remaining ten-item backlog to the development plan, with P1/P2/P3/P4/P6/P7 prioritized.
- The embedded Verible path, optional Slang backend and no-ctags decision are unchanged.

## 1.2.0 - 2026-11-16

Local candidate focused on SystemVerilog projects; Windows/Linux re-verification and full M5/M6 sign-off remain open.

- Added SystemVerilog interface declarations to the CST index. Interface instances are no longer reported as unresolved module instances or shown as module-tree children; interface declarations remain available to the index without becoming top-level roots.
- Reduced the Verible CST batch size from 24 to 8 files so interface-heavy projects stay below the 64 MiB per-batch output cap; the 531-file taxi project now indexes completely instead of truncating.
- Automatic compiler-filelist discovery is limited to the workspace root and its immediate subdirectories. Nested per-component `.f` fragments are still followed when a discovered root references them, but no longer replace the project-wide scan on their own.
- Embedded Verible `v0.0-4298-g085eef05` for macOS arm64. The first formatting, language-service, or project-index request extracts the bundled archive into the extension tool cache, so a clean Mac needs no external Verible installation; explicit paths and installed caches still take precedence.
- Verified the real taxi SystemVerilog library (531 files) on macOS 1.146.0 with the embedded tool: all 531 sources indexed, 531 declarations (including 7 interfaces), 216 top-level module roots, and no interface-instance noise.
- Pin-check output directory names now use an independent random UUID so separate service instances reusing deterministic ownership tokens cannot collide.
- Clarified that ctags is not used. Slang remains an optional compile-validation backend using the existing shared compilation plan; its real core tests now run on macOS arm64 12.1.0 as well as Linux.

## 1.1.0 - 2026-11-16

Local candidate for the Vivado project workflow; Windows/Linux re-verification and full M5/M6 sign-off remain open.

- Added automatic parsing of Vivado `.xpr` projects when they are opened or saved. The containing folder is added to the workspace when needed, the project's HDL sources and include/define options are bound to that root, and the module tree is revealed with the project `TopModule` first.
- The static hierarchy now shows every uninstantiated top module/entity, with the selected top first, and every node includes its source file name. This matches the project-wide module tree used for navigation instead of filtering the tree to one selected root.
- Added explicit Open Vivado Project, Clear Vivado Project Binding, and Open Project Folder commands plus the `hdlToolkit.vivado.autoOpenProject` setting.
- The parser resolves `$PPRDIR`, `$PSRCDIR`, and `$PGENDIR`, deduplicates files, preserves project order, records XDC files without indexing them as HDL, and reports malformed XML, unknown variables, and sources outside the project directory. It never starts Vivado or writes project files.
- Verified the workflow on macOS arm64 / VS Code 1.146.0 in both trusted (real Verible hierarchy) and restricted (source binding only) hosts, including folder addition, top selection, include/define propagation, initialization previews, clearing the binding, and folder removal.

## 1.0.4 - 2026-11-16

Local repair candidate; Windows/Linux re-verification and full M5/M6 sign-off remain open.

- Name pin-check output directories with the full run token so two workspace roots starting concurrently cannot collide on the same timestamp.
- Added macOS arm64 installed-host verification on VS Code 1.145.2 and 1.146.0 for ordinary install, generation, waveform, constraints, real LSP, integration, locale manifests, and installation of the real Verible and VHDL-LS macOS archives. Native macOS save/clipboard, Vivado, SVA host, and pin-check host ranges remain unverified.
- Updated the user guides, platform statements, and artifact names for the 1.0.4 candidate.

## 1.0.3 - 2026-11-07

Local repair candidate; installed acceptance remains in progress.

- On Windows, cancelled tool runs now return even when a descendant keeps the launcher's output pipes open. Normal runs still collect trailing output.
- Skip PID-based termination when the Windows launcher is known to have exited.

## 1.0.2 - 2026-11-04

Local repair candidate; ordinary-user acceptance and M5/M6 sign-off remain open.

- Added source-labelled Verilog/SystemVerilog module, interface and program name suggestions at the start of a line, without external tools or filelists. Native completion providers take precedence; this is not semantic completion.
- Retry one invalidated source-index read so a concurrent file watcher notification does not immediately discard an otherwise current navigation request. Cancellation and document-version checks remain enforced.
- Verified installed navigation after file renames and moves between workspace roots.

## 1.0.1 - 2026-11-04

Local repair candidate. Ordinary-user acceptance is in progress; this is not
M5/M6 sign-off or a public release.

- Added built-in source definitions and declaration hovers for ordinary HDL projects without external tools or filelists, including unopened targets and workspace-root isolation.
- Enforced cancellation before and after pin-check preflight loading; bounded XLSX initial and freshness reads; returned stale input status instead of throwing during prepared-bundle save.
- Added isolated installed-VSIX provider checks; broader ordinary-user acceptance remains in progress.
- Fixed missing schema references in saved SPI templates and quoted VHDL paths in initialization previews.
- Added file metadata and mutation protection for read-only pin-check report previews.
- Kept nested workspace roots separate during automatic project discovery and refreshed ownership when roots change.
- Added explicit generation-unavailable feedback and fallback for empty native hover results.

## 1.0.0 - 2026-11-03

Local acceptance candidate. This entry does not by itself constitute M5 or M6
sign-off or a public release.

Known pin-check issues remain in pre-cancelled CSV/TSV requests, XLSX read-size
enforcement before allocation, and unreadable-input handling during bundle save.
See the user guide before testing this candidate.

- Delivered a unified Verilog, SystemVerilog, and VHDL editing workflow with
  formatting, language services, multi-root static project navigation, and
  conservative generation previews.
- Added `.jwave` preview and export, explicit SVA generation, independent
  multi-backend validation, UCF-to-XDC migration preview, and offline Vivado
  Tcl/XDC completion and help.
- Added fixed-tool resolution, verified installation and rollback, managed
  offline caches, and English and Simplified Chinese manifest strings.
- Added pin checks for CSV/TSV and XLSX tables, device queries, reviewable Tcl/XDC
  bundles, explicit Vivado runs, and JSON/HTML/Markdown/CSV/JUnit reports without
  requiring Python.
- Grouped UCF pin and I/O-standard properties into one Vivado `set_property -dict`
  command while retaining source diagnostics and conversion previews.
- Verified the fixed candidate in Remote-WSL and Remote-SSH, with separate
  Windows real-tool, installed-host, minimum-VS-Code, and performance evidence.
- Retained pending native interaction and trusted pin-check command-chain
  acceptance for later testing; Dev Container, macOS arm64 and Questa/ModelSim
  remain deferred, and remote CI remains configured but unexecuted.

## 0.6.0 - 2026-10-31

- Added offline WaveDrom `3.7.0` preview for `.jwave` documents only, reusing the
  built-in JSON language, formatter, and local schema without adding a JSON
  formatter or menu.
- Added a default bottom-panel Waveform WebviewView with the source editor above,
  active `.jwave` rebinding, debounced URI/version freshness checks, independent
  editor sessions when explicitly requested, and hide/reveal state preservation.
- Added native-theme UI without a theme selector, layout-only WaveDrom skins,
  filtered transparent SVG display, real-canvas PNG export, SVG export,
  exclusive file creation, and client-side image clipboard handling that reports
  failures instead of claiming success.
- Added nonce CSP, local Webview assets, typed message validation, strict SVG
  element/attribute/style filtering, external-reference rejection, and host
  JSON parsing without evaluating or embedding user source in HTML.
- Added hosted diagnostics and safe code actions for JWave parse/model findings,
  keyed by document URI and version so stale analysis cannot overwrite newer
  state.
- Bundled official WaveDrom and every actual runtime package with generated
  licenses and provenance. The Webview performs no CDN or network requests.
- Added a typed SVA callback boundary. SVA generation and cycle semantics remain
  a separate, unfinished acceptance item.
- Added protocol tests and a real multi-document VS Code Webview suite covering
  the bottom WebviewView, non-empty SVG, active-document rebinding, live
  isolation, built-in JSON formatting, safe fixes, malicious markup, PNG
  signature and dimensions, SVG files, automatic light/dark/high-contrast
  updates, and hide/reveal state preservation.
- Updated waveform task and editor entry icons to the Codicon `pulse` waveform
  line and added a licensed local Panel icon asset.
- Changed simulation-task generation to consume the indexed compilation context
  and native filelist order, filter Verilog-family and VHDL sources separately,
  preserve include/define and GHDL library metadata, and avoid requiring a
  pre-created `build` directory.
- Added explicit Copy Instantiation and Insert Instantiation Preview commands.
  Copy uses the VSCode client clipboard. Insert is gated to a reviewed preview,
  captures the destination editor root, URI, selection, and version, rejects
  source or destination changes, leaves the target dirty, and supports Undo.
- Finalized the user-visible display name, internal slug, development extension
  ID, and artifact name as `one-verilog`, `one-verilog`, `local.one-verilog`, and
  `one-verilog-0.6.0.vsix`.

## 0.5.0 - 2026-10-31

- Changed the user-visible brand to the exact name `one-verilog`. VS Code
  requires the manifest name to match `/^[a-z0-9][a-z0-9\-]*$/i`, so the legal
  internal slug is `one-verilog`, the development extension ID is
  `local.one-verilog`, and the artifact is `one-verilog-0.5.0.vsix`.
  Existing `hdlToolkit.*` command and setting IDs remain unchanged.
- Added `Generate Instantiation`, `Generate Testbench`,
  `Generate Simulation Task`, and `Migrate Configuration Preview` commands and
  exposed their preview/save operations through the extension API.
- Added declaration-order named parameter, generic, and port associations for
  Verilog, SystemVerilog, and VHDL, with explicit diagnostics for incomplete
  interfaces instead of inferred hidden members or widths.
- Added editable testbench skeletons that preserve declared parameter types and
  dimensions without claiming protocol stimulus, clock, or reset correctness.
- Added standard VS Code task templates that are never started by generation and
  are written only through an explicit save action.
- Selected declarations strictly from the resource's workspace root. Multi-root
  generation uses an explicit root picker when no resource identifies the owner
  and never falls back to the first root.
- Rejected dirty declaration sources and required an explicit user save before
  retrying; generation never saves or edits source files.
- Opened every result as an untitled preview and used exclusive file creation so
  cancellation and existing destinations leave files unchanged.
- Added an explicit configuration migration preview backed by keys verified in
  the fixed Verible, mshr-h, Better SystemVerilog Syntax, and rust_hdl upstream
  source archives. Unsupported semantic conversions and target conflicts remain
  visible and are never written to settings.
- Added `test:generation` and an isolated real VS Code multi-root
  `test:generation-host` suite; included the VHDL source model in `test:project`
  and required generation runtime files in VSIX verification.

## 0.4.0 - 2026-10-31

- Renamed the published extension identity and user-facing brand to
  `one-verilog-toolkit` (`local.one-verilog-toolkit` in development builds),
  while preserving every `hdlToolkit.*` command and configuration ID.
- Added one independent project manager, file watcher set, index generation,
  cancellation state, and workspace-scoped top selection per workspace root.
- Added restricted project discovery for native `verible.filelist`,
  `vhdl_ls.toml` VHDL libraries, and conservative compiler `.f` parsing with
  nested filelists, include directories, defines, and explicit diagnostics.
- Added real Verible CST indexing for modules, ports, parameters, and explicit
  instances, plus typed VHDL sidecar integration for entities, architectures,
  generics, ports, and explicit entity instances.
- Added a native TreeView static hierarchy with source navigation, top selection,
  cycle detection, duplicate-name ambiguity, unresolved instances, and
  source-level generate candidates.
- Added atomic incremental handling for saved changes, create/delete/rename,
  configuration refresh, and cancellation of superseded project runs.
- Preserved already parsed VHDL declarations when mixed-project SV indexing is
  unavailable, and made completed automatic refreshes notify the TreeView.
- Enforced real cumulative nested-filelist depth, recursive VHDL glob fixed
  prefixes, and junction/symlink boundaries.
- Kept only one-file reindexing for ready-state edits; ambiguous historical tops
  are no longer silently migrated to the first matching declaration.
- Added non-overwriting, unsaved configuration preview generation for
  `verible.filelist` and `vhdl_ls.toml`.
- Kept editing and bundled VHDL features available when Verible syntax indexing
  is missing; restricted hosts report the SV indexing capability as unavailable.
- Added real CLI source-position tests, project-engine unit tests, multi-root
  VS Code-host acceptance, restricted-host acceptance, and VSIX runtime checks.
- Verification status: M4 self-tests are complete, but the milestone remains
  unaccepted until the main agent completes independent acceptance.

## 0.3.0 - 2026-10-31

- Filtered workspace file events by owning root, preserving entering/leaving
  renames and dropping empty notifications to unrelated servers.
- Normalized VHDL-LS 0.88.0 null file-operation schemes so languageclient 9
  delivers matching real file events before the root boundary is applied.
- Rejected complete native rename results containing external-root edits or
  file resource operations; shared-library navigation remains available.

- Added one lazy Verible or VHDL-LS client per workspace root and language family,
  with resource configuration, native project configuration watchers, and remote workspace-host execution.
- Added native definition/references, VHDL completion and guarded semantic rename,
  diagnostics, restart command, and per-root Doctor reports.
- Removed all LSP formatting features so the M2 formatter remains the sole provider.
- Added restricted/virtual workspace blocking, bounded initialization, one crash restart,
  and awaited cleanup on disable, root removal, and deactivation.
- Bundled fixed vscode-languageclient 9.0.1 and its runtime dependencies with license texts;
  added real multi-root, restricted-host, crash, cleanup, and isolated VSIX tests.
- Located VHDL-LS 0.88.0 standard libraries using the directory form actually accepted
  by its implementation, avoiding a missing-standard-library server panic.

## 0.2.0 - 2026-10-31

- 安全修复：规则文件在扩展内按样式允许列表解析后展开，不再交给 Verible；拒绝 meta flags、嵌套文件及超限内容，防止成功退出的版本/帮助文本替换源码。
- 修复：VHDL 排队超时按 VHDL formatter 报错，不再误报 Verible 故障。

- Added asynchronous argv-only tool execution with `shell: false`, timeout,
  cancellation, process-tree termination, and a 32 MiB output limit.
- Added Verible formatter resolution from a configured directory or `PATH`,
  without automatic downloads, and a Doctor command for host/tool diagnostics.
- Added Verilog and SystemVerilog full-document and inclusive line-range
  formatting with `--failsafe_success=false`.
- Added document-version rejection, per-document request cancellation, and a
  two-task limit whose timeout includes queue time.
- Added minimal text edits that preserve BOM metadata, line endings, and final
  newline behavior.
- Restricted Verible format arguments to formatter flags and flag files, with
  forced `--inplace=false`; Verible output uses spaces even when the editor
  prefers tab indentation so protected text is not rewritten after parsing.
- Added full-document VHDL formatting through an isolated worker and the fixed
  g2384/VHDLFormatter v2.8 vendor source.
- Added restricted-workspace blocking for external Verible execution.
- Limited Verible providers and direct formatting calls to file, untitled,
  and native remote-host schemes; virtual document schemes stay process-free.
- Added real Node process, real Verible, real worker, VS Code host, and VSIX
  packaging regressions.

## 0.1.0 - 2026-10-31

- Added offline Verilog, SystemVerilog, and VHDL language recognition.
- Added TextMate grammars and curated snippets.
- Added comments, brackets, folding markers, and word patterns.
- Added extension activation logging and the `Show Log` command.
- Added reproducible grammar generation, unit, grammar, integration, packaging,
  and VSIX content checks.
- Added file-level third-party provenance and notices.
