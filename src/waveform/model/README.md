# JWave model

This is the pure, non-UI WaveJSON core used by both rendering and SVA
integration. It imports no VS Code APIs, executes no source, and performs no
filesystem writes.

## Document contract

- The only host suffix handled by this module is `.jwave`
  (`isJwaveFileName`).
- Input is standard JSON parsed by `JSON.parse`. Comments, unquoted keys, single
  quotes, JavaScript expressions, and JSON5 are rejected.
- `parseJwave(text, options?)` returns a discriminated typed result:
  `{ ok: true, document, diagnostics }` or
  `{ ok: false, diagnostics }`.
- `WaveDocument` is `timing | assign | reg`. WaveDrom's renderable `assign` and
  `reg` roots receive the same top-level treatment as `signal`; they are not
  rejected by a signal-only schema.
- Timing data keeps its nested group tree. `flattenWaveSignals(document)`
  returns lane, anchor, and blank/gap rows with depth, group labels, and JSON
  Pointer locations.
- Edge parsing retains every segment, including the upstream SVA extension form
  `a~>b~>c`.
- Unknown properties are preserved where modeled (`extra`, config/text/frame
  index signatures). The schema leaves root, lane, group, assign, register, and
  SVA extension objects open so an unknown backend field is not silently
  erased.

All diagnostics have an RFC 6901 `pointer`; syntax and correction diagnostics
also carry a UTF-16 source span. Default limits bound bytes, JSON depth/nodes,
group depth, signal/edge/data counts, patterns, period/phase magnitude, and
diagnostic output.

## Safe corrections and formatting

`suggestJwaveCorrections(text)` is not a formatter. It only proposes:

- removal of a leading UTF-8 BOM;
- removal of a redundant trailing comma;
- appending closing braces/brackets when strict JSON otherwise ends at EOF.

It refuses to repair comments, unquoted keys, quotes, missing commas, unfinished
strings, or ambiguous values. `parseJwaveWithCorrections` returns the edit list
and parses the corrected text. Host integration must call VS Code's built-in
JSON formatter provider for formatting.

## SVA handoff

`toSvaWaveInput(document)` accepts only `kind: "timing"`. Render-only `assign`
and `reg` roots return explicit `unsupported-sva-root`.

Node sampling is independently represented:

```text
time = zeroBasedNodeIndex * period - phase
```

The SVA handoff includes source/target samples and
`sampleDelta = targetTime - sourceTime`. It returns `supported: false` instead
of rounding if either time is fractional, if the delta is negative, if a lane
uses sub-cycle or analog timing, or if a node lane has no string signal name.
It does not infer a clock/reset signal, and it does not interpret
`|->`/`|=>` sample semantics. Explicit `clock`, `reset`, `condition(s)`,
`properties`, `custom_properties`, and `extended_config` values are passed
through for the SVA backend to validate.
