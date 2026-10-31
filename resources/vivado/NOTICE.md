# Vivado completion data provenance

The files `catalog-2024.2.json`, `help-en-2024.2.json`, and
`help-zh-cn-2024.2.json` are distilled from the fixed
[`Gladtbam/vivado-completion`](https://github.com/Gladtbam/vivado-completion)
snapshot whose package-internal metadata is recorded in `provenance.json`:

- commit: `1224c83da6ad637d162188741cea26070bab4581`
- archive SHA-256:
  `386a2247d499fb2029e82565aaadd256a1814493cd4ce1b38b3979554ff762d9`
- upstream package version: `0.2.0`
- data baseline: `data/vivado_api_2024.2.txt`

The fixed snapshot's root `LICENSE` is MIT and is reproduced as
`LICENSE.Gladtbam-MIT`. The command-help bodies originate from that project's
Vivado API extraction. No separate AMD documentation redistribution grant
has been independently verified. The bundled data identifies its source
baseline as Vivado 2024.2 and makes no claim that it describes every locally
installed Vivado release.

Chinese text is included only when the upstream `zh-cn.md` frontmatter
`_source_hash` matches the corresponding `en.md` and the translated body is
nonempty. Missing or bodyless translations fall back to the English source.
No translation is synthesized by this extension.

The extension performs static completion, hover, and offline help lookup. It
does not execute Tcl, invoke MCP, or contact Ross/AMD services.

The Panel container icon at `resources/vivado/book.svg` is the `book.svg`
artwork from the fixed `@vscode/codicons` package. The icon artwork and code
licenses are recorded by the generated Waveform notice bundle, which shares
the same pinned Codicons dependency.
