# LSP regression fixtures

These fixtures are intentionally small, valid HDL projects for M3 language
service tests. Each project directory is its own language-server workspace
root. Paths are relative to that project root so the native configuration does
not depend on the machine or checkout location.

Unless marked otherwise, positions below are 1-based line and column values for
people reading this file. The LSP protocol uses 0-based line and character
offsets, so tests must subtract 1 from both values when building requests.

Tests must use the configured language server's semantic response. Searching a
source file for the queried token, comparing raw response text, or inventing a
fallback result does not satisfy these cases.

## SystemVerilog: `sv/`

Start the Verible language server with `sv/` as the workspace/project root.
`verible.filelist` is parsed from that directory and names `child.sv` and
`top.sv` with relative paths.

| Query | Request | Expected semantic result | Boundary |
|---|---|---|---|
| Module type use | Definition on `child` at `top.sv:6:3` | `child.sv:1:8`, the `child` module name | The instance name `u_child` is not the queried symbol. |
| Module references | References on `child` at `child.sv:1:8` | The reference at `top.sv:6:3`; the declaration is present only when the request's `includeDeclaration` flag is true | Do not pad the result with other files or ordinary identifiers. |
| Input port | Definition on `ingress` in `.ingress(source)` at `top.sv:7:8` | `child.sv:2:18`, the input port declaration | The connecting expression `source` is a different symbol. |
| Output port | Definition on `egress` in `.egress(sink)` at `top.sv:8:8` | `child.sv:3:18`, the output port declaration | The connecting expression `sink` is a different symbol. |

SystemVerilog rename is outside this fixture's contract because Verible does
not currently provide a guaranteed rename capability. A test may verify the
reported capability, but it must not pass a rename assertion through textual
replacement.
