/**
 * SPDX-License-Identifier: MIT
 *
 * The supported WaveDrom-to-SVA workflow and its source-syntax research are
 * informed by WaveRenderSVA. This implementation is newly written and does
 * not execute or import the upstream extension.
 */

export const WAVERENDERSVA_PROVENANCE = {
  project: "WaveRenderSVA",
  repository: "https://github.com/MameMame777/WaveRenderSVA",
  commit: "c24221d07313011cd758cc32250561304da18810",
  license: "MIT",
  copyright: [
    "Copyright (c) 2020 Borja Penuelas (Original waveform-render)",
    "Copyright (c) 2025 MameMame777 (SVA enhancements and modifications)",
  ],
} as const;

export const SVA_ATTRIBUTION =
  "WaveDrom-to-SVA workflow informed by WaveRenderSVA (MIT); "
  + "Copyright (c) 2020 Borja Penuelas; "
  + "Copyright (c) 2025 MameMame777.";

export const WAVERENDERSVA_MIT_LICENSE = `MIT License

Copyright (c) 2020 Borja Penuelas (Original waveform-render)
Copyright (c) 2025 MameMame777 (SVA enhancements and modifications)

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
`;

export function provenanceHeader(sourceLabel = "WaveDrom nodes and edges"): string {
  return [
    `// ${sourceLabel} -> SystemVerilog assertions by one-verilog`,
    `// ${SVA_ATTRIBUTION}`,
    `// Upstream: ${WAVERENDERSVA_PROVENANCE.repository}@${WAVERENDERSVA_PROVENANCE.commit}`,
  ].join("\n");
}
