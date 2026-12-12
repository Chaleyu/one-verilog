# SVA host

`SvaController` is the VS Code-facing owner for JWave-to-SVA previews and
exclusive exports. It does not register commands or alter the manifest;
Peirce wires the exposed handlers.

## Entry points

- `generateSvaPreview(invocation)`: explicit, non-interactive API.
- `exportSva(invocation)`: explicit API with an optional save destination.
- `generateSvaInteractive(resource?)`: selects only missing mandatory values.
- `exportSvaInteractive(resource?)`: interactive generation plus save dialog.
- `createWaveformSvaHandler()`: returns the exact
  `WaveformPanel.WaveformSvaHandler` callback shape.
- `createSpiWaveformPreview()`: opens an unsaved, editable strict-JSON SPI
  example. It is not a protocol checker.
- `commandHandlers()`: callback map for Peirce's command registration.

The source is always selected by an explicit URI or by the `.jwave` active
document. A resource request never falls back to a different active editor.
Normal `.json` and `.json5` files are rejected before parsing.

## Sampling and metadata

Explicit options have highest priority. Complete settings may then supply:

- `OneVerilog.sva.sampling.clock`
- `OneVerilog.sva.sampling.edge` (`posedge` or `negedge`)
- `OneVerilog.sva.sampling.period`
- `OneVerilog.sva.sampling.phase`
- `OneVerilog.sva.reset.enabled`
- `OneVerilog.sva.reset.signal`
- `OneVerilog.sva.reset.active` (`high` or `low`)
- `OneVerilog.sva.moduleName`
- `OneVerilog.sva.flexibleBounds.minCycles`
- `OneVerilog.sva.flexibleBounds.maxCycles`

The manifest contribution belongs to Peirce.

Only complete `clock: {signal, edge}` and
`reset: {signal, active}` metadata are adopted and shown in the preview.
Missing sampling values are asked once each; no edge, polarity, period, or
phase is inferred. Flexible WaveDrom operators require explicit `min..max`
cycles. The host's proposed `0..visualDelta` is displayed only as a suggestion
inside the confirmation input.

Executable WaveRenderSVA metadata (`condition`, `properties`,
`custom_properties`, `extended_config`) remains visible to the core, which
rejects it rather than converting it to a tautology.

## Preview and export

Generated content opens as an editable untitled SystemVerilog document. Its
appended comments contain statistics, every source mapping/JSON pointer, and
protocol heuristics marked as unverified suggestions.

By default the result is an embeddable properties/SVA fragment, not a guessed
module interface. `wrapInModule: true` is explicit. In that mode all referenced
clock/reset/event signals need explicit `signalDeclarations`; lanes with
`data`/`=` values additionally require a positive width. The core rejects an
incomplete wrapper, and the host reports the lane JSON pointer instead of
defaulting an unknown bus to one scalar bit.

`exportSva` and `exportPreview` use the shared
`features/ExclusiveFileWriter.writeExclusiveFile` implementation. Existing
files are never replaced. Export checks the source document version and abort
signal immediately before writing; a stale, cancelled, or failed generation
does not create a file.

Core SVA tests remain authoritative for 0/1/N timing semantics. The real host
suite is an orchestration test:

```text
node scripts/run-sva-host-tests.mjs
```

It generates from a real JWave fixture, explicitly invokes Vivado
`xvlog -sv`, checks metadata and flexible bounds, source-version races,
cancellation, existing-file refusal, dirty-source disk preservation, source
URI binding across roots, normal JSON rejection, and the SPI preview.
