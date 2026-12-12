# CI 验证记录

## 当前工作流

以 [verify 工作流](../.github/workflows/verify.yml)和[对应提交的运行结果](https://github.com/Chaleyu/vscode-one-verilog/actions/workflows/verify.yml)为准。对照提交 SHA、事件和平台查看结果。普通分支回归不包含 VSIX 安装验收。

| 检查范围 | 执行方式 |
| --- | --- |
| 本地源码检查 | `pnpm run check:source` 执行两套 TypeScript 检查、清单、编译及单元测试 |
| 三平台回归 | Windows x64、Linux x64 glibc、macOS arm64 各自下载并校验固定工具，运行真实 Slang 编译、Verible、工程、波形和生成测试 |
| 平台专用检查 | Linux 运行 VHDL-LS 工具回退测试，Windows 运行工具缓存宿主测试 |
| 版本标签推送 | 三个平台安装验收全部通过后，复核 VSIX 摘要，创建 GitHub 预发布并校验六个附件 |
| 标签和手动构建 | 校验平台包、安装到隔离宿主，测试内置工具、路径覆盖、受限模式与 LSP。Windows 额外执行已安装包集成测试 |

VS Code 和 VHDL-LS 测试归档的版本与 SHA-256 见工作流。Slang CLI、slang-server 与 Verible 的版本、平台和摘要以[工具清单](../resources/tools/manifest.json)为准。VHDL-LS 只用于工具分发测试，扩展使用内置 VHDL 静态导航。实际产物及触发方式见[平台构建说明](ci-release.md)。

代码生成测试使用 `iverilog` 编译、`vvp` 运行生成的任务。Linux 通过 apt 安装，macOS 使用 [Homebrew](https://formulae.brew.sh/formula/icarus-verilog)，Windows 使用 [MSYS2 UCRT64](https://packages.msys2.org/packages/mingw-w64-ucrt-x86_64-iverilog) 原生工具。这些测试依赖不随 VSIX 分发。Windows 本地已有 WSL 的测试环境继续默认使用 WSL，原生环境可设置 `HDL_GENERATION_NATIVE_ICARUS=1`。

## 0.5.9 本地补充验证

在 macOS arm64、VS Code 1.150.0 中使用本地 Slang CLI 验证以下工程。外部源码和工具不随测试记录提交。

- [Accellera UVM 2020.3.1](https://github.com/accellera-official/uvm-core/tree/78c06547a2a0a29b3dc9dcafae62b75b2ff61544) 使用 `-I src`、`-DUVM_NO_DPI`、`src/uvm_pkg.sv` 和包含 transaction、test 的小型测试平台。核对 `uvm_sequence_item` 与 `uvm_test` 基类、两个 Factory 注册位置、`type_id::create` 和 `run_test`。约 198 MiB 的 Slang AST 由工作线程读取，符号索引未触发截断。验收范围为编译和导航，未运行 UVM 仿真。
- [taxi](https://github.com/fpganinja/taxi/tree/cc70b270b910d369ab1ad7b3855e76399fd461f1) 使用 `--timescale 1ns/1ps`、`-F rtl/taxi_axis_fifo_adapter.f` 和 `test_taxi_axis_fifo_adapter.sv`，核对顶层、三个直接子实例和 180 个信号。另取 `src` 下 531 个 SV 文件，跳过符号链接，执行 30 轮依赖收集。每轮新建缓存、首次收集、使一个文件失效、再次收集。首次中位数 119.9 ms，复用缓存中位数 2.5 ms。仅测文件依赖收集，不代表完整编译或语言服务延迟。
- Icarus/vvp 生成 VCD 并触发 `$error`，进程返回 0 时依然定位到测试文件第 3 行。另用 965 路 FST 样本验证预览截断和非空图形输出。
