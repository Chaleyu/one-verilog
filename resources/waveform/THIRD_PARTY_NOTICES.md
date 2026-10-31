# Waveform third-party notices

The waveform preview bundles the official npm package `wavedrom` version
`3.7.0`. Registry metadata verified for this build:

- Version: `3.7.0`
- License: MIT
- Tarball: `https://registry.npmjs.org/wavedrom/-/wavedrom-3.7.0.tgz`
- Integrity:
  `sha512-2dd4xLooh+bvkJ4iAudM3lkvHF11MLznAdLgR7QYX2Mfvtu7Jf2yVZsr29l6Z74n8ONso30UKPgRnr3gTFnf3Q==`

The Webview build records every package actually included by
`scripts/bundle-waveform.mjs` in `dist/waveform/bundle-provenance.json` and emits
the complete license texts to `dist/waveform/THIRD_PARTY_LICENSES.txt`. The
current bundle includes `wavedrom`, `onml`, `tspan`, `logidrom`, `bit-field`, and
`@vscode/codicons`. Although WaveDrom's fixed lockfile also lists dependencies
such as `json5`, those dependencies are not shipped unless they appear in the
actual bundle provenance. No JavaScript is loaded from a CDN at runtime.

The toolbar icons use `@vscode/codicons` version `0.0.46-24`, the icon font
published by Microsoft for Visual Studio Code. The icon artwork is distributed
under CC-BY-4.0 and the code portions under MIT. Both `LICENSE` and
`LICENSE-CODE` are included by the generated notice bundle. No upstream
extension logo or trademark artwork is copied.

The Panel container icon at `resources/waveform/pulse.svg` is the `pulse.svg`
artwork from the same fixed `@vscode/codicons` package. It is copied without
visual modification and remains covered by the package's recorded icon and
code licenses.

The product behavior was studied from:

- `bmpenuelas/waveform-render-vscode`, commit
  `dcab69921d6e9f1fcfe071675f6d2e591194c31a`, MIT.
- `MameMame777/WaveRenderSVA`, commit
  `c24221d07313011cd758cc32250561304da18810`, MIT, including its stated
  original and enhancement authors.

Their large extension entry points were not copied. The renderer, panel
lifecycle, messages, and export boundary are implemented separately for
`one-verilog`.
