# CI 验证记录

## 当前工作流

以 [verify 工作流](../.github/workflows/verify.yml)和[对应提交的运行结果](https://github.com/Chaleyu/one-verilog/actions/workflows/verify.yml)为准。对照提交 SHA、事件和平台查看结果。普通分支回归不包含 VSIX 安装验收。

| 检查范围 | 执行方式 |
| --- | --- |
| 本地源码检查 | `pnpm run check:source` 执行两套 TypeScript 检查、清单、编译及单元测试 |
| 三平台回归 | Windows x64、Linux x64 glibc、macOS arm64 各自下载并校验固定工具，运行真实 Slang 编译、Verible、工程、波形和生成测试 |
| 平台专用检查 | Linux 运行 VHDL-LS 工具回退测试，Windows 运行工具缓存宿主测试 |
| 标签和手动构建 | 校验平台包、安装到隔离宿主，测试内置工具、路径覆盖、受限模式与 LSP。Windows 额外执行已安装包集成测试 |

VS Code 和 VHDL-LS 测试归档的版本与 SHA-256 见工作流。Slang CLI、slang-server 与 Verible 的版本、平台和摘要以[工具清单](../resources/tools/manifest.json)为准。VHDL-LS 只用于工具分发测试，扩展使用内置 VHDL 静态导航。实际产物及触发方式见[平台构建说明](ci-release.md)。

代码生成测试使用 `iverilog` 编译、`vvp` 运行生成的任务。Linux 通过 apt 安装，macOS 使用 [Homebrew](https://formulae.brew.sh/formula/icarus-verilog)，Windows 使用 [MSYS2 UCRT64](https://packages.msys2.org/packages/mingw-w64-ucrt-x86_64-iverilog) 原生工具。这些测试依赖不随 VSIX 分发。Windows 本地已有 WSL 的测试环境继续默认使用 WSL，原生环境可设置 `HDL_GENERATION_NATIVE_ICARUS=1`。
