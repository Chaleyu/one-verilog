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

## VHDL: `vhdl/`

Start VHDL-LS with `vhdl/` as the workspace/project root. `vhdl_ls.toml` maps
the three source files into `defaultlib`; `work` is intentionally absent
because VHDL-LS 0.88 rejects it as a configured library name. File paths in
the TOML file are relative to the directory containing that file.

| Query | Request | Expected semantic result | Boundary |
|---|---|---|---|
| Package reference | Definition on `bus_types` at `top.vhd:3:18` | `types.vhd:4:9`, the package declaration | The use clause must resolve through `defaultlib`, not a hard-coded `work` fallback. |
| Subtype use | Definition on `bus_data_t` at `top.vhd:7:19` | `types.vhd:5:11`, the subtype declaration | This is a library type, not a project-wide text alias. |
| Entity type use | Definition on `child` in `entity defaultlib.child` at `top.vhd:14:31` | `child.vhd:6:8`, the entity declaration | The instance label `u_child` and architecture name `rtl` are different symbols. |
| Input port mapping | Definition on `input_i` in the port map at `top.vhd:16:7` | `child.vhd:8:5`, the input port declaration | The mapped signal `source_i` is a different symbol. |
| Output port mapping | Definition on `output_o` in the port map at `top.vhd:17:7` | `child.vhd:9:5`, the output port declaration | The mapped signal `sink_o` is a different symbol. |
| Entity references | References on `child` at `child.vhd:6:8` | The entity type use at `top.vhd:14:31`; the declaration is present only when `includeDeclaration` is true | Do not include the architecture declarations as entity references merely because they repeat the entity name. |
| Rename input port | Prepare rename on `input_i` at `child.vhd:8:5`, then rename to `data_i` | A valid edit changes `child.vhd:8:5` and the named port mapping at `top.vhd:16:7`; repeated references belong to the same semantic port | `source_i`, unrelated VHDL identifiers, and any textual occurrence not returned by the server must remain unchanged. |

The VHDL fixture does not include a literal `work` reference or a lowercase
alias of `defaultlib`. A server failure caused by an unsupported capability is
a real backend result and must be reported as such; the test may not hide it
by scanning for matching words in the files.
