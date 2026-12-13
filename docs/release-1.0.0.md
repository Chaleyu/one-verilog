# One HDL 1.0.0 预发布版

本次通过 GitHub Releases 分发。**Remote SSH 和 WSL 均未完成真实远端验收**，正式版仍需分别通过两套测试。VS Code Marketplace 与 Zed 扩展市场不在本次发布范围。

## 从旧版本迁移

1. 备份用户与工作区设置、快捷键、任务和工程清单。记录顶层、宏、include 路径和外部工具位置。保留旧版本及匹配的服务，先禁用 `chale.one-verilog`。
2. 从[预发布页](https://github.com/Chaleyu/vscode-one-hdl/releases/tag/v1.0.0)取扩展宿主对应的 VSIX 和同名 `.sha256`。macOS 用 `shasum -a 256`，Linux 用 `sha256sum`，Windows 用 `Get-FileHash -Algorithm SHA256` 核对文件。通过 **Extensions: Install from VSIX** 安装并重新加载。
3. 新扩展 ID 为 `chale.one-hdl`。在设置、任务与快捷键中逐项核对 `OneVerilog.` 到 `OneHDL.` 的迁移，例如 `OneHDL.verible.path` 和 `OneHDL.doctor`。用作默认格式化器的值也改为 `chale.one-hdl`。不要批量改写 HDL 源码。已使用 0.7 至 0.9 版本的用户沿用原 ID 和配置。
4. 新旧 ID 的缓存和工作区状态独立。重新打开 XPR 或文件清单，确认设计与仿真顶层。运行 `OneHDL.doctor` 和 `OneHDL.core.report`，再用 `OneHDL.slang.evidence` 核对本轮输入。
5. Zed 用户先禁用 `zen-verilog`。按 [Zed 指南](https://github.com/Chaleyu/zed-one-hdl/tree/v1.0.0)递归检出标签，使用开发扩展 `one-hdl`，同时切换 PATH 中的 `one-hdl-lsp` 与 `bsv-lsp`。在检出目录执行 `node scripts/check-servers.mjs`，两个版本均应为 1.0.0。

## 兼容承诺

1.x 保持 VS Code 的 ID、`OneHDL.` 前缀、已有命令名、配置键及类型。`test/contract-1.json` 记录初始 93 条命令与 57 项配置，`node scripts/test-manifest.mjs` 允许新增，拒绝删除或改变类型。

两端固定同一 [Core](https://github.com/Chaleyu/one-hdl-core/tree/v1.0.0) 提交。`OneHDL/structure` 和 `OneHDL/project` 分别协商 schema 1。新增可选字段保持兼容，删除必需字段、改变类型或语义须升级协议和主版本。位置为从零开始的 UTF-16 坐标。丢弃过期文档、根与工程修订结果。静态树和依赖路径只用于查询，跨文件写入另需 Slang 严格编译、来源与文档复核、用户确认。

## 支持矩阵与证据

| 环境 | 预发布范围 | 复核入口 |
| --- | --- | --- |
| VS Code ≥ 1.147，macOS arm64、Linux x64 glibc、Windows x64 | 三个独立 VSIX，宿主基准 1.150.0。最低版本来自引擎声明，未逐版本测试 | [标签构建](https://github.com/Chaleyu/vscode-one-hdl/actions/workflows/verify.yml)中的真实安装、内置服务、本地覆盖、实例与受限模式测试，下载同次运行的 `.vsix.platform.json` |
| 受限或虚拟工作区 | 保留允许的编辑和静态能力，限制进程及写入。能力以工作区信任与文件系统为准 | `node scripts/run-lsp-tests.mjs --restricted` |
| Zed | macOS 有桌面验证基线。三平台验证 WASM 构建、配套服务和版本，未承诺 Windows、Linux 桌面交互或跨文件写入 | [Zed CI](https://github.com/Chaleyu/zed-one-hdl/actions/workflows/check.yml) 与 `servers.json` |
| Remote SSH、WSL | 待验证。测试须使用远端架构匹配的包 | `pnpm run test:remote-contracts` 只检查契约，实际宿主另跑 `scripts/run-wsl-host-tests.mjs` 的 `wsl` 和 `ssh-remote` 两种模式 |
| 其他平台与工程 | macOS Intel、Linux arm64、生产厂商库、动态 UVM 全量覆盖及任意仿真器兼容性均未承诺 | 依赖不完整时扩大回归，保留编译和仿真日志 |

本机 VS Code 1.150.0 覆盖 XPR、实例、受限模式、语言服务、国际化与集成。Slang 12.2 实编译 Accellera UVM 示例得到 166 个输入、20,243 个语义符号，taxi 示例得到 21 个实例。双端采用相同的嵌套清单和重复定义用例，可用 `python3 scripts/check-core-parity.py` 复核。更多输入条件见 [0.9.3 记录](validation-0.9.3.md)。

## 故障排查

| 现象 | 检查与恢复 |
| --- | --- |
| 命令重复或设置无效 | 查扩展 ID、旧扩展启用状态、工作区覆盖和快捷键对应的命令。重新加载窗口 |
| 只看到保存时的层次 | 检查信任状态、平台与服务版本，修复未闭合语法。通过 `OneHDL.core.restart` 重启，再检查报告。宏和条件编译可能回退到保存索引 |
| 格式化或语义服务缺失 | 检查 Doctor 中实际解析的工具路径，清除失效的外部覆盖。Verible 负责格式化，Slang 负责语义和展开 |
| 编辑或撤销被拒绝 | 检查未保存修改、跨根引用、只读文件及编译错误，核对文件清单后重新生成预览。保留用户的新修改 |
| 选测结果为空或波形陈旧 | 检查仿真顶层和本轮日志。动态依赖需扩大测试集合。只打开本轮新增或更新的波形 |

## 回滚与转正

本机在隔离配置中完成 `0.9.3 → 1.0.0 → 0.9.3`。三次均确认实际扩展版本、服务就绪及源文件未变化。CI 从 [0.9.3 源码](https://github.com/Chaleyu/vscode-one-hdl/tree/3555a4a803f225759b40c6505e753c30ad5e0966) 和其原始子模块重新构建，执行 `node scripts/rehearse-core-upgrade.mjs .research/previous .`。这是开发构建演练，0.9.3 没有公开的 VSIX。最终 VSIX 另做独立安装验收。

已安装用户可先禁用新扩展，恢复保存的设置并重启旧扩展。若从公开的 [0.6.3](https://github.com/Chaleyu/vscode-one-hdl/releases/tag/v0.6.3) 回退，使用原 `chale.one-verilog` 与 `OneVerilog.` 设置。Zed 使用配套的旧检出目录与 PATH，重启并复查两项服务。

正式版前分别记录真实 SSH 和 WSL 的宿主平台、安装包摘要、远端路径归属、服务启动、导航与退出清理结果。若需要修复已发布代码，发布新版本并重新验收，保留原标签和附件。
