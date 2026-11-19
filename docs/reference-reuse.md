# 开源参考仓库复用策略

日期：2026-11-19。目的：把项目开始时用户指定的参考仓库作为后续迭代的**首选机制来源**，避免重复发明已经过验证的实现。

## 参考仓库

| 项目 | 固定版本 | 许可证 | 复用方式 |
|---|---|---|---|
| [chipsalliance/verible](https://github.com/chipsalliance/verible) | `085eef056c31aacd7e16545051f8047b69c2d45b` / v0.0-4298 | Apache-2.0 | 直接使用固定二进制：CST、格式化、lint、LS；不复制源码 |
| [hankhsu1996/vscode-better-systemverilog-syntax](https://github.com/hankhsu1996/vscode-better-systemverilog-syntax) | `451db4b2968ed8ac80ad83b6d869b7734897f479` | MIT | 复用 SystemVerilog TextMate grammar 源及构建机制；保留第三方清单 |
| [mshr-h/vscode-verilog-hdl-support](https://github.com/mshr-h/vscode-verilog-hdl-support) | `4c656acdcf2d7e05842bff2bc63ca69c0630fe37` | MIT | 参考 provider 分层、ToolRunner、取消/清理、LSP 能力所有权；按当前数据模型重写 |
| [VHDL-LS/rust_hdl](https://github.com/VHDL-LS/rust_hdl) | `dc8c090f7aeb9a95149eadc5e8b48f170382a8d4` | MPL-2.0 | 外部 `vhdl_ls` 进程级集成；标准库资源随二进制匹配 |
| [1391074994/Verilog-Hdl-Format](https://github.com/1391074994/Verilog-Hdl-Format) | `8ff3fc50fbaaa57e2ac5977ee695a54a342670ba` | MIT | 参考 FPGA 工作流：例化、testbench、模块树、IP `.veo/.vho`、UCF→XDC、仿真入口；交互重写，不整包并入 |
| [bmpenuelas/systemverilog-formatter-vscode](https://github.com/bmpenuelas/systemverilog-formatter-vscode) | 未固定 | MIT | 参考格式化交互；调用层已重写为安全 argv |
| [bmpenuelas/waveform-render-vscode](https://github.com/bmpenuelas/waveform-render-vscode) | `dcab69921d6e9f1fcfe071675f6d2e591194c31a` | 按上游 | 参考波形渲染/交互机制 |
| [MameMame777/WaveRenderSVA](https://github.com/MameMame777/WaveRenderSVA) | `c24221d07313011cd758cc32250561304da18810` | 按上游 | 参考 SVA 映射；不复制断言语义 |
| [Xilinx/ross-ai-assistant](https://github.com/Xilinx/ross-ai-assistant) | 按需固定 | MIT | 参考 Vivado lint/时序/仿真报告结构；不引入 AI 依赖 |
| [g2384/VHDLFormatter](https://github.com/g2384/VHDLFormatter) | 按需固定 | MIT | 参考 VHDL 格式化；worker 隔离与安全选项 |
| [jeremiah-c-leary/vhdl-style-guide](https://github.com/jeremiah-c-leary/vhdl-style-guide) | 不采用 | GPL-3.0 | 不默认内置，避免分发与规则耦合 |

## 复用规则

1. **先查参考实现，再决定自研**：导航、生成、波形、Vivado 工作流优先在参考仓库找已验证机制。
2. **优先复制机制，不复制整包**：不把上游扩展入口、全局单例、WebView 或命令体系整体并入。
3. **许可证与署名**：MIT/Apache-2.0/MPL-2.0 代码在 `THIRD_PARTY_NOTICES.md` 记录来源、版本、文件和许可证；GPL 工具只做外部可选进程，不静态链接或复制。
4. **固定版本**：复用前记录 commit/tag/资产 SHA；不跟随 HEAD 漂移。
5. **不把参考当验收**：上游 README 或测试不能替代本机真实工具、VS Code 宿主和失败样本验收。
6. **不覆盖用户工程**：任何生成先预览；`.xpr`、已有文件、未保存文档默认不改写。

## 当前已复用

- Verible：内置 macOS arm64 二进制；CST/格式化/lint/LS。
- Better SystemVerilog Syntax：grammar 源与构建机制。
- VHDLFormatter：内置 VHDL 格式化 worker 基础。
- Verilog-Hdl-Format：模块树/例化/testbench 交互灵感；新增 `IpTemplate` 重写了 `.veo/.vho` 读取，并改为预览优先。
- mshr-h：provider/工具生命周期与 LSP 能力所有权参考。
- rust_hdl：外部 VHDL-LS 集成与库映射。

## 下一批复用目标

- `.veo/.vho` IP 模板：继续补齐参数、端口方向和 VHDL 模板。
- Verilog-Hdl-Format 的 `.do`/仿真快速启动、UCF 排序、寄存器/参数文档导出。
- waveform-render-vscode / WaveRenderSVA 的缩放、错误保留和 SVA 映射机制。
- AMD Ross 的 Vivado RTL lint / 时序报告结构。
