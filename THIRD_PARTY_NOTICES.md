# Third-Party Notices

## Pincheck integration and spreadsheet reader

The pincheck feature derives from the user's explicitly authorized local
`pin_check` 0.2.0 source. That source did not declare a license; no MIT grant
for that source is inferred. Its provenance is recorded in
`dist/pincheck/provenance.js` and `docs/pincheck-acceptance.md`. The original
source is not modified and this integration is for the authorized local build.

The XLSX worker uses pinned ExcelJS and yauzl packages. Complete notices,
actual bundled package versions, integrity values and portable input paths
are generated into `dist/pincheck/xlsx/THIRD_PARTY_LICENSES.txt` and
`dist/pincheck/xlsx/bundle-provenance.json`. The extension does not require
Python or a separate spreadsheet application to read XLSX files.

## FST reader reference and fixtures

The native FST reader under `src/waveform/fst/` is an original TypeScript
implementation. Its format behavior was cross-checked against the
BSD-3-Clause [`fst-reader`](https://crates.io/crates/fst-reader/0.17.1) crate
and [wellen](https://github.com/ekiwi/wellen) inputs; no GPL GTKWave code was
copied. Test fixtures `test1.vcd.fst`, `test1.vcd`, and
`nvc-shortstring.fst` are from wellen's BSD-3-Clause test inputs. Exact URLs
and SHA-256 values are in `test/fixtures/waveform/PROVENANCE.md`.

## Verilog-Hdl-Format workflow reference

The Vivado IP `.veo`/`.vho` template reader (`src/generation/IpTemplate.ts`) is a
rewritten, preview-first adaptation of the template-reading workflow in
[1391074994/Verilog-Hdl-Format](https://github.com/1391074994/Verilog-Hdl-Format)
(MIT, version `3.6.20250620`, inspected at commit
`8ff3fc50fbaaa57e2ac5977ee695a54a342670ba`). No upstream extension entry point,
clipboard side effect, or webview is copied. The original project and its MIT
license remain with its authors; see `docs/reference-reuse.md`.

## Embedded Verible (macOS arm64)

`resources/embedded-tools/darwin-arm64/verible.tar.gz` contains the official
Verible `v0.0-4298-g085eef05` macOS release used by the built-in Verilog and
SystemVerilog syntax index, formatter, linter, and language server on macOS
arm64. The archive is extracted into the extension-managed tool cache on first
use; it is not loaded from the network.

- Source: https://github.com/chipsalliance/verible
- Release: https://github.com/chipsalliance/verible/releases/tag/v0.0-4298-g085eef05
- License: Apache-2.0, complete text in `resources/embedded-tools/LICENSE.verible.txt`
- SHA-256 and version: `resources/embedded-tools/provenance.json`

## Bundled language client runtime

`dist/lsp/LanguageClientManager.js` includes vscode-languageclient 9.0.1 and its
fixed lockfile dependencies: vscode-languageserver-protocol 3.17.5,
vscode-languageserver-types 3.17.5, vscode-jsonrpc 8.2.0, semver 7.8.5,
minimatch 5.1.9, brace-expansion 2.1.7, and balanced-match 1.0.2.
Their complete MIT/ISC license texts and copyright notices are included in
`dist/lsp/THIRD_PARTY_LICENSES.txt`, generated from the actual bundled packages.
The bundle input list and external import list are shipped alongside it.
Source: https://github.com/microsoft/vscode-languageserver-node

Verilog Toolkit M2 includes the following third-party resources. Exact source
commits, archive hashes, file hashes, and upstream paths are recorded in
`third_party/PROVENANCE.json`.

## Better SystemVerilog Syntax

Component: Better SystemVerilog Syntax

Files used:

- `syntaxes/systemverilog.tmLanguage.yaml`
- generated `syntaxes/systemverilog.tmLanguage.json`

Source:

- https://github.com/hankhsu1996/vscode-better-systemverilog-syntax
- Upstream file: `syntaxes/systemverilog.tmLanguage.yaml`
- Fixed commit: `451db4b2968ed8ac80ad83b6d869b7734897f479`

License: MIT

MIT License

Copyright (c) 2024 Shou-Li Hsu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## mshr-h/vscode-verilog-hdl-support snippets and language configurations

Component: vscode-verilog-hdl-support

Files adapted:

- `snippets/verilog.json`
- `snippets/systemverilog.json`
- `language-configurations/verilog.json`
- `language-configurations/systemverilog.json`
- `language-configurations/vhdl.json`

Source:

- https://github.com/mshr-h/vscode-verilog-hdl-support
- Fixed commit: `4c656acdcf2d7e05842bff2bc63ca69c0630fe37`
- Upstream files: `snippets/verilog.json`,
  `snippets/systemverilog.json`, `configs/verilog.configuration.json`,
  `configs/systemverilog.configuration.json`, and
  `configs/vhdl.configuration.json`

License: MIT

The MIT License (MIT)

Copyright (c) 2016-2022 Masahiro H

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## TextMate Verilog Bundle

Component: TextMate Verilog Bundle

Files used:

- `syntaxes/verilog.tmLanguage.json`

Source:

- https://github.com/textmate/verilog.tmbundle
- Upstream file: `Syntaxes/Verilog.tmLanguage`
- Distributed through:
  https://github.com/mshr-h/vscode-verilog-hdl-support/blob/4c656acdcf2d7e05842bff2bc63ca69c0630fe37/syntaxes/verilog.tmLanguage.json

License: TextMate bundle permissive license

Upstream license text:

Permission to copy, use, modify, sell and distribute this
software is granted. This software is provided "as is" without
express or implied warranty, and with no claim as to its
suitability for any purpose.

## g2384/VHDLFormatter

Component: g2384/VHDLFormatter 2.8

Files used:

- `third_party/vhdl-formatter/upstream/VHDLFormatter.ts`
- `third_party/vhdl-formatter/upstream/VHDLFormatter.js`
- `third_party/vhdl-formatter/upstream/LICENSE`

Source:

- https://github.com/g2384/VHDLFormatter
- Fixed tag: `v2.8`
- Fixed commit: `f199f14308f7c0270f06087177417b6c3c2be4ef`
- Archive SHA-256:
  `5b4c7152cdb0cc07fc1960270baae4a7a6ad0480a664b8c94cefe8b043da9b48`

The copied upstream TypeScript and JavaScript files are unmodified. The
extension runs the generated JavaScript in a dedicated worker and validates
protected VHDL text before returning output. Exact file hashes and local
adapter paths are recorded in `third_party/vhdl-formatter/PROVENANCE.json` and
the top-level `third_party/PROVENANCE.json`.

License: MIT

MIT License

Copyright (c) 2018

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Vivado completion data

Component: Gladtbam/vivado-completion 0.2.0

Files shipped:

- `resources/vivado/catalog-2024.2.json`
- `resources/vivado/help-en-2024.2.json`
- `resources/vivado/help-zh-cn-2024.2.json`
- `resources/vivado/LICENSE.Gladtbam-MIT`
- `resources/vivado/NOTICE.md`
- `resources/vivado/provenance.json`

Source:

- https://github.com/Gladtbam/vivado-completion
- Fixed commit: `1224c83da6ad637d162188741cea26070bab4581`
- Archive SHA-256:
  `386a2247d499fb2029e82565aaadd256a1814493cd4ce1b38b3979554ff762d9`
- Data baseline: Vivado API export `2024.2`

The bundled files are offline command/help data. Chinese help is included only
when the fixed upstream source hash and nonempty translated body validate;
otherwise the UI uses the English source. The extension does not execute Tcl
or contact AMD services. License: MIT, reproduced in
`resources/vivado/LICENSE.Gladtbam-MIT`.

## VHDL-LS rollback test archive

The repository retains the unmodified VHDL-LS v0.87.0 Windows x64 archive in
`test/tools/fixtures/` solely for actual offline upgrade/rollback tests. It is
excluded from the VSIX. The fixed archive hash and official source/license
links are recorded in `test/tools/fixtures/README.md`; the corresponding
source is https://github.com/VHDL-LS/rust_hdl/tree/v0.87.0 (MPL-2.0).

Native tools installed through `resources/tools/manifest.json` retain their
own licenses and sources; the extension's MIT license does not replace them.

## VHDL grammar

Component: VHDL grammar

Files used:

- `syntaxes/vhdl.tmLanguage.json`

Source:

- https://github.com/yangsu/sublime-vhdl
- https://github.com/textmate/vhdl.tmbundle
- Upstream file: `Syntaxes/VHDL.tmLanguage`
- Distributed through:
  https://github.com/mshr-h/vscode-verilog-hdl-support/blob/4c656acdcf2d7e05842bff2bc63ca69c0630fe37/syntaxes/vhdl.tmLanguage.json

Upstream notice:

- VHDL Bundle by Brian Padalino (ocnqnyvab@tznvy.pbz)
- The yangsu/sublime-vhdl README states that it is based on VHDL.tmbundle for
  TextMate.

License: TextMate bundle permissive license

Upstream license text:

Permission to copy, use, modify, sell and distribute this
software is granted. This software is provided "as is" without
express or implied warranty, and with no claim as to its
suitability for any purpose.
