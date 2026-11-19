# FST waveform test fixtures

These files exercise the native FST parser in `src/waveform/fst/`.

The fixtures are copied unmodified from the public `ekiwi/wellen` test input
set. Wellen is distributed under the BSD 3-Clause License
(Copyright 2023-2024 The Regents of the University of California,
Copyright 2024-2025 Cornell University); see
<https://github.com/ekiwi/wellen/blob/main/LICENSE>. Keeping the files here
only for parser regression tests is compatible with that license; the SHA-256
pins below are asserted by `test/waveform/fst-parser-extra.test.mjs` so an
accidental substitution is caught.

| File | Source | SHA-256 |
| --- | --- | --- |
| `test1.vcd.fst` | <https://raw.githubusercontent.com/ekiwi/wellen/main/wellen/inputs/icarus/test1.vcd.fst> | `bcc90fc95a366a4b4f16afa2d5fac350f7594dec06418df44b4699e759fd5b2a` |
| `test1.vcd` | <https://raw.githubusercontent.com/ekiwi/wellen/main/wellen/inputs/icarus/test1.vcd> | `26f63a758c1afefd2f644806d1570d4b836be5c4b00f9b0a6a3bb4363e7f3174` |
| `nvc-shortstring.fst` | <https://raw.githubusercontent.com/ekiwi/wellen/main/wellen/inputs/nvc/shortstring.fst> | `a1ed37cd2f7baee59e5f9fb7d4f08189eaf670f0b019ee8ddb7b346fa7a6778d` |

Provenance:

- `test1.vcd` / `test1.vcd.fst`: dumped by Icarus Verilog (header version
  `Icarus Verilog`, date `Thu Jul 22 22:29:56 2021`, timescale 1 ps). The FST
  file uses a dynamic-alias-2 value-change block, LZ4-compressed hierarchy and
  LZ4-packed value-change records. The matching VCD is used as an independent
  oracle: the test suite compares 965 signals × 162 timestamps (156,330
  value-at-time lookups) with zero mismatches.
- `nvc-shortstring.fst`: dumped by NVC 1.13-devel; it is a whole-file
  gzip-wrapped FST with a zlib hierarchy, zlib-packed value changes and
  VHDL variable-length string values (timescale 1 fs).

The FST block format was implemented from GTKWave's public block format
documentation and the BSD-3-Clause `fst-reader` 0.17.1 crate
(<https://github.com/ekiwi/fst-reader>, Copyright 2023 The Regents of the
University of California, Copyright 2024 Cornell University). No GPL GTKWave
code is used or copied by this parser.

Regenerate the pins with:

```sh
shasum -a 256 test/fixtures/waveform/*
```
