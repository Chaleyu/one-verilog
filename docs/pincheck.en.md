# Pin checks

Pin checks report table validation, exact device information and real Vivado implementation as separate stages. They do not download Vivado, generate a bitstream, program a board or provide board, timing or protocol sign-off. The source repository records the tested scope in `docs/pincheck-acceptance.md`.

## Workflow

1. Prepare a JSON configuration and a CSV, TSV or XLSX pin table. Relative paths resolve from the configuration directory.
2. Run **Check Pin Table**. This reads inputs and static rules. An `incomplete` report is expected when device or implementation evidence is missing.
3. Run **Query Vivado Device Snapshot** when device information is needed. Select the configuration, an output parent directory and Vivado. A successful query creates its own result directory; it does not establish implementation success.
4. Run **Preview Pin Implementation Bundle** and review the XDC, Tcl and input list in one read-only preview. Use **Save Generated Pin Check Bundle** to save explicitly. Cancelling writes nothing; changed inputs require a fresh preview.
5. Run **Run Pin Implementation Check** for real validation. It checks the actual Vivado version and device, then synthesizes, routes and audits ports, resources, endpoints and DRC. Local HDL, XDC and adapter Tcl from the configuration execute only during this explicit Run operation.
6. Use **Stop Pin Check** to cancel the selected workspace root. Operations in other roots continue.

Check and Prepare are available in restricted workspaces. Query and Run require a trusted local or native remote workspace. Each root has at most one active pin operation. Saving a source file never starts these operations automatically.

## Minimal inputs

These device and pin values were used in tool tests; they are not a verified board wiring guide. Supply your own part, bank voltages and clock requirements.

`pins.csv`:

```csv
port,package_pin,direction,kind,iostandard,bank,period_ns
clk,W5,input,io,LVCMOS33,34,20
switch_in,V17,input,io,LVCMOS33,14,
led,U16,output,io,LVCMOS33,14,
```

`pincheck.json`:

```json
{
  "schema_version": 1,
  "part": "xc7a35tcpg236-1",
  "vivado_version": "2026.1",
  "pins": "pins.csv",
  "banks": {"34": 3.3, "14": 3.3},
  "implementation": {
    "top": "gpio_probe",
    "sources": ["gpio_probe.v"],
    "constraints": ["gpio_timing.xdc"],
    "jobs": 4
  }
}
```

Check does not require `implementation`. Prepare and Run require a real top and source files. `period_ns` is supported only on explicitly identified input clocks. The generator places a port's package pin and I/O standard in one `set_property -dict` command.

For XLSX, select a worksheet with `"sheet": "Pins"` and map headers through `columns`, for example `"columns": {"package_pin": "Ball"}`. Without a sheet name, the active worksheet is used. Formula cells are rejected even when they contain cached results; supply explicit values instead. Error cells, macros, external workbook links and files exceeding read budgets produce errors rather than selecting another sheet or reusing old content.

## Tools and reports

- Set `OneVerilog.pinCheck.vivadoPath` to an executable, `vivado.bat` or a bin directory. An empty value searches PATH. An invalid explicit path does not fall back to another installation.
- `OneVerilog.pinCheck.timeoutSeconds` bounds implementation-stage waits. Version and device probes are capped at 300 seconds.
- The actual tool must exactly match `vivado_version`. The completion dictionary version does not select the execution tool.
- Each save or execution creates a new directory with JSON, HTML, Markdown, CSV and JUnit reports and relevant logs. Existing files are not replaced.
- `passed` covers only the implementation checks listed in the report. `failed` records the failure source; `incomplete` means necessary evidence is missing. Ordinary DRC warnings remain visible.
- Static JESD, Aurora, CPRI, PCIe and DDR configuration checks do not prove protocol correctness. Real interfaces require explicit IP/adapter, hierarchy resources and endpoint bindings. Unknown conditions remain incomplete.

Python, Excel and a separate Tcl interpreter are unnecessary. Vivado stages use bundled Tcl; XLSX parsing runs in a separate worker.
