# Native rollback fixture

`vhdl_ls-v0.87.0-x86_64-pc-windows-msvc.zip` is the unmodified official
VHDL-LS Windows x64 v0.87.0 release archive for offline upgrade and rollback tests. CI verifies the download against the tool manifest. For local runs place the file in `.research/tools/`. It is excluded from Git and the VSIX.

- Asset: https://github.com/VHDL-LS/rust_hdl/releases/download/v0.87.0/vhdl_ls-x86_64-pc-windows-msvc.zip
- SHA-256: `f1b9ecb9977289d2823ac4db153440f21b3ce0efd1dcd85d21f9efed4caa9fd6`
- Size: 2,698,468 bytes.
- Source and license: https://github.com/VHDL-LS/rust_hdl/tree/v0.87.0
- License text: https://github.com/VHDL-LS/rust_hdl/blob/v0.87.0/LICENSE
- License: MPL-2.0, as identified by the fixed tool manifest.

The archive is preserved exactly as published, including its standard-library
resources. No standalone LICENSE/NOTICE entry was found inside this upstream
ZIP; the source/license links above therefore remain necessary provenance.
Do not strip or silently replace its contents. `vhdl-ls-v0.87.0-release.json` records
the corresponding release asset metadata. No automatic installation occurs
when the extension activates.
