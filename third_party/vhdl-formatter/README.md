# g2384/VHDLFormatter fixed source

This directory contains the unmodified TypeScript source and generated
JavaScript for `g2384/VHDLFormatter` 2.8:

- Repository: <https://github.com/g2384/VHDLFormatter>
- Tag: `v2.8`
- Commit: `f199f14308f7c0270f06087177417b6c3c2be4ef`
- License: MIT, copied verbatim to `upstream/LICENSE`
- Source archive SHA-256:
  `5b4c7152cdb0cc07fc1960270baae4a7a6ad0480a664b8c94cefe8b043da9b48`

The copied upstream files are not modified. The extension invokes them only
from a dedicated worker. The worker surrounds the formatter with a conservative
VHDL token shelter and rejects output that loses or changes strings, comments,
character literals, extended identifiers, assertions, other tokens, or
identifier casing.

Run `sha256sum -c SHA256SUMS` from this directory (or compare `Get-FileHash`
results on Windows) to verify the fixed source files.
