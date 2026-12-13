# Changelog

All notable changes to One HDL are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/lang/zh-CN/).

Version numbering was reset to 0.1.0 on 2026-12-02. Earlier local candidate numbers
(through 2.6.0) are superseded; their per-release details are summarized by the 0.1.0
baseline below instead of being kept as separate entries.

## 1.0.0 - 2026-12-13

- GitHub pre-release for the new `chale.one-hdl` extension. Disable `chale.one-verilog` and migrate settings and keybindings to `OneHDL.` before enabling the new ID.
- Use the shared Rust server with schema 1 for project and document queries. Inspect Slang compilation evidence, preview guarded edits and trace affected tests.
- Select the VSIX for the extension host and verify its SHA-256. Remote SSH and WSL still require real host validation before stable release.
- [Migration, supported environments, troubleshooting and rollback](https://github.com/Chaleyu/vscode-one-hdl/blob/v1.0.0/docs/release-1.0.0.md).

## 0.9.3 - 2026-12-13

- Inspect Slang compilation evidence with a batch ID, tool version, input hashes, diagnostics and parameterized instance locations.
- Verify rename and add-port previews with strict compilation in temporary copies. Reject stale or ambiguous edits and verify the resulting buffers.
- Combine Core dependency paths with existing affected-test analysis. Broaden the proposed regression when structural evidence is incomplete or UVM dispatch is dynamic.
- Check packaged server capabilities and record per-platform offline tool and license evidence.

## 0.8.2 - 2026-12-13

- Inspect the shared Core project graph, compilation inputs and discrepancies with the saved index. Use structural definition and reference commands without replacing Slang or Verible.
- Recover from transient native server exits with bounded retries. Inspect Core in Doctor or restart it manually. Invalid structure replies fall back per document.
- Both editors pin One HDL Core 0.8.2. The shared server indexes module calls, package imports and include relationships.

## 0.7.0 - 2026-12-13

One HDL 与 Zed 共享 Rust 和 Tree-sitter 后端。统一工程树支持未保存的模块实例更新、目录切换和 Slang 实例追溯。

- The VS Code extension ID changes from `chale.one-verilog` to `chale.one-hdl`. Disable the old extension before enabling this one. Move settings, command IDs, shortcuts and tasks from `OneVerilog.` to `OneHDL.` and reselect the project top.
- Project sources, constraints and simulation files now share one Explorer view. Edit a module to preview its instance hierarchy. The saved project index remains the fallback.
- The shared server runs only in trusted native workspaces. Slang retains semantic analysis and Verible retains formatting.

## 0.6.3 - 2026-12-13

加粗并居中了透明方波 V 图标，沿用 One Markdown 的蓝青渐变与折角。更新扩展简介、搜索关键词和双语指南链接。扩展 ID 仍为 `chale.one-verilog`，从 0.6.x 升级无需更改设置。

- Center the waveform V and give it a bolder silhouette for small extension icons.
- Refresh the extension description and keywords. Link directly to the bilingual guides and changelog from the extension details page.

Download the VSIX for your extension host and check its SHA-256 before installation.

## 0.6.2 - 2026-12-13

扩展图标改用透明背景，保留数字方波和字母 V。青绿色到蓝色的渐变在深浅主题上都清晰可见。升级无需修改配置。

- Use a transparent, shadow-free waveform V with a continuous teal-to-blue gradient.
- Size the mark to 87.5% of the canvas width and align the pulse to a 24 px grid for small extension lists.

Install the VSIX for your extension host after checking its SHA-256. If the old icon remains visible, run **Developer: Reload Window**.

## 0.6.1 - 2026-12-13

One Verilog 在 VS Code 扩展列表和详情页启用方波 V 图标。扩展 ID 仍为 `chale.one-verilog`，从 0.6.0 升级无需修改配置。

- Add the waveform V icon to the Extensions view and details page. Verify the packaged PNG against the source file on all three platforms.
- Update repository, documentation and issue links to [Chaleyu/vscode-one-hdl](https://github.com/Chaleyu/vscode-one-hdl).

Download the VSIX for your extension host and check its SHA-256 file before installing. If the old icon remains visible, run **Developer: Reload Window**.

## 0.6.0 - 2026-12-12

**升级提示**  扩展显示名和命令分类改为 **One Verilog**。将设置、快捷键及任务引用中的旧前缀替换为 `OneVerilog.`，例如 `OneVerilog.verible.path` 和 `OneVerilog.doctor`。按需重新选择工程顶层、打开 Vivado 工程并重建诊断基线。旧版工具缓存仍可用。

**Installation**  Download the VSIX matching your extension host and verify it against the accompanying SHA-256 file. Choose **Extensions → Install from VSIX** in VS Code.

- Use One Verilog in the Extensions view, Command Palette and Settings. The extension ID remains `chale.one-verilog`.
- Change the command and setting prefix to `OneVerilog.`. Update custom settings, keybindings and task references when upgrading.
- Reopen Vivado projects, select the top module and recreate diagnostic baselines as needed. Existing verified tool caches remain usable.
- Publish the three tested VSIX packages and their checksums as a GitHub pre-release on version tag pushes.

## 0.5.9 - 2026-12-12

### Added

- Inspect per-step simulation results and source diagnostics, then open VCD or FST files created or changed during that test.
- Track saved changes until all their affected tests have passed. Reuse per-folder dependency data across runs.
- Pass explicit filelist timescales to Slang. Read large compiler dumps in a worker and deduplicate semantic references.

### Fixed

- Bound waveform preview size for large VCD/FST captures and indicate truncation.
- Stop a simulation that reports a runtime error even when its process exits successfully.
- Preserve workspace ownership for result navigation and invalidate stale simulation diagnostics.
- Reload the affected Slang server when its managed build file changes, even if the file watcher misses the edit.
- Wait for queued index changes before validating saved files and honor cancellation while waiting.

## 0.5.0 - 2026-12-12

### Added

- Browse Slang package members, interface modports, class hierarchies and references. Preview preprocessed SystemVerilog and locate UVM factory registrations and creation calls.
- Review tests affected by saved HDL changes, including literal includes and package dependencies. Select multiple testbenches and confirm each simulation after reviewing its generated tasks.
- Undo the last HDL rename in each workspace folder after checking the affected buffers.

### Fixed

- Reject incomplete rename inputs and name collisions. Check open buffers and project state before applying cross-file edits.
- Stop the simulation sequence on a failed or cancelled compiler task.

## 0.4.0 - 2026-12-12

### Added

- Build offline VSIX packages for macOS arm64, Windows x64 and Linux x64 (glibc) in GitHub Actions. Each package includes Slang CLI, slang-server and Verible with independent local path overrides.

- Preview ordered Slang inputs from Vivado design or simulation sources, a selected filelist or the indexed project. Create new configuration files explicitly from a reviewed preview.
- Compile an instance hierarchy on demand with the Slang CLI. Inspect parameters, generate blocks and instance arrays, open source locations and trace structural drivers and loads in the Explorer.
- Report the Slang build path and definition source in Doctor. Keep automatic CLI validation separate from explicitly enabled checks.
- Prefer an installed slang-server for SystemVerilog and Verilog navigation and diagnostics. Select a server per workspace folder, retain Verible formatting and fall back to built-in navigation when unavailable.

### Fixed

- Keep built-in VHDL navigation active when Verible serves Verilog or SystemVerilog files in the same workspace folder.

## 0.3.0 - 2026-12-02

### Added

- VHDL basic support (P0): restored language configuration/snippets, static entity/architecture/package/component indexing, project discovery, outline, definition/hover and basic completion without VHDL-LS, formatting, validation or generation.
- Verilog/SystemVerilog keyword-pair highlighting and double-click jump for 17 block pairs.
- Cross-file parent/child/cycle hierarchy navigation from the static instance graph.
- Seven-stage HDL formatter with port/signal/parameter/instance column alignment, always/generate indentation and top-level block separation.
- XDC/Tcl/SDC document formatter for `#` comments, block indentation, continuations and `-dict` alignment; xdc/tcl/sdc format providers.
- Vendor constraint generation for Xilinx XDC, Altera QSF/SDC, Anlogic ADC/SDC, Pango PDC/SDC and Microchip PDC/SDC.
- Built-in 23-rule static Verilog/SystemVerilog checker with explicit skip diagnostics and a 10k-line performance test.

## 0.2.0 - 2026-12-02

- Kept VHDL only as a TextMate syntax-highlighted language. Removed VHDL formatting, VHDL-LS, VHDL project parsing, VHDL generation, VHDL validation settings/backends, VHDL snippets/language configuration and VHDL tool installation paths.
- Added Signal Trace for Verilog/SystemVerilog: instantiation port hints with input ←, output →, inout ↔, parameter ●, renamed-connection detection, and a cross-hierarchy trace panel. The hints and trace are static source-index results; no elaboration or simulation.

## 0.1.0 - 2026-12-02

### Added

- Offline Verilog, SystemVerilog and VHDL editing: TextMate grammars, language configurations, curated snippets, comments/brackets/folding, and `.jwave` JSON schema support.
- Formatting: Verible full-document and inclusive line-range formatting for Verilog/SystemVerilog, plus a bundled VHDLFormatter v2.8 worker for VHDL.
- Language services: Verible CST indexing, VHDL-LS integration, definitions, references, completion, guarded rename and diagnostics, with an embedded Verible build for macOS arm64 and managed offline caches.
- Static project navigation: Vivado `.xpr` projects, Verible filelists, compiler `.f` filelists, `vhdl_ls.toml` libraries, a Vivado-style project tree, multi-root isolation, XDC top-port navigation, and source-level module/interface/package completion.
- Generation and workflow previews: module instantiation, testbench skeletons, simulation tasks (Icarus, GHDL, Vivado `xvlog`/`xvhdl`/`xelab`/`xsim`), configuration migration, safe rename, add-port, hierarchy documentation, and affected-testbench tasks.
- Waveforms: `.jwave` WaveDrom preview in the bottom Panel, VCD and native FST conversion to WaveDrom, SVG/PNG export, and VS Code theme-following colors and icons.
- Validation and tools: independently configurable validation backends, optional Slang compile checks, a deterministic compile database, CSV/TSV/XLSX pin checks, UCF-to-XDC preview, Vivado Tcl/XDC completion and offline help, and an explicit SVA generation boundary.
- Read-only `one_verilog_project_context` Copilot Chat language model tool (`#projectContext`) with bounded project, declaration, hierarchy and compilation context.
- English and Simplified Chinese UI and documentation, including file-level third-party provenance and notices.

### Changed

- Version numbers were reset to 0.1.0 for the 0.y.z initial-development series; patch releases will carry fixes, minor releases backwards-compatible features, and major releases breaking changes. 1.0.0 will mark the first stable release.
- The extension identity is `chale.one-verilog` with minimum VS Code `^1.147.0`, and packaging retains only the current VSIX artifact.

### Security

- External tools run through argv-only processes with `shell: false`, timeouts, cancellation and output limits; formatter rule files are parsed against an allowlist instead of being passed to Verible.
- Webviews use nonce-based CSP, local assets only, typed message validation and strict SVG filtering; no CDN, telemetry or runtime network access is used.
- Vivado, Tcl and UCF inputs are parsed statically or previewed for review; unreviewed Tcl is never executed and constraints are never silently dropped.
