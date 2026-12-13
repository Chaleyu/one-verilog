# One HDL 0.8.2 双端验证记录

2026-12-13 · macOS arm64 · Apple M5 Pro · 64 GiB · VS Code 1.150.0 · Zed 1.32.0

两个插件的 0.7.x 与 0.8.x 改动合并为一个本地候选版本。下表对应[迭代计划](development-plan.md)。宿主测试使用隔离配置。未推送插件，未创建版本标签，未发布安装包。

| 仓库 | 验证修订 | 结果 |
|---|---|---|
| One HDL Core | [de606dc](https://github.com/Chaleyu/one-hdl-core/commit/de606dc0c600430c6ba7ed308cae7773d4863640) | [GitHub Actions](https://github.com/Chaleyu/one-hdl-core/actions/runs/49075102999) 的 Linux、macOS 和 Windows 任务通过 |
| VS Code | `231eb6e` | 本地源码宿主、XPR、语言服务、受限模式、本地化与集成验证通过 |
| Zed | `4f4bfb3`，文档 `917b1b2` | WASM 构建、14 项语法查询、5 组 LSP 冒烟、隔离宿主验证 |

两个子模块和 BSV grammar 使用同一 Core 修订。两个本机构建的 `one-hdl-lsp` 逐字节一致，SHA-256 为 `6bf00d9bb07f02dddeed4c0c82f76d395a547be2a6fe088e1086c2d9084f0ce7`。VS Code 打包清单包含原生服务、摘要清单、许可证及编译后的 `CoreProject.js`，排除了 Core 源码。

## 分项证据

| 计划 | 本轮结果 | 验证范围 |
|---|---|---|
| 70-01 至 70-05 | 两端版本和本机二进制一致。新 Zed ID 的隔离配置可从 `top.sv` 跳到 `blink.v`，BSV 独立启动。VS Code 核验新 ID、双语命令、统一工程树。Windows 和 Linux 的 Verible 归档校验与本地解包测试通过 | 隔离源码宿主。旧用户配置未改动，未演练完整旧版迁移或三平台安装 |
| 71-01 至 71-05 | 受限模式下重启无进程。资源缺失、损坏和清单错误会停止重试。模拟进程挂起，5 秒后只撤回对应预览，待处理数归零，恢复后可继续同步。终止进程、手动重启、移除根后均能恢复最新未保存内容。Zed 路径检查识别缺失和旧版本 | 真实本地子进程及受限宿主。Zed 的版本预检通过开发任务运行。未实测远端宿主 |
| 72-01 至 72-03 | Core 生成端和 VS Code 消费端共用 `fixtures/structure/responses.json`。全文及增量回放覆盖 CRLF、中文、表情、generate、多实例、空结果和错误。校验坐标、代理对、文档身份及版本。Zed 导航使用标准 LSP | 对未知可选字段保持兼容。未穷举所有历史客户端与服务组合 |
| 73-01 至 73-03 | 冷启动、结构往返、工程报告、树模型延迟分开测量。按文件与 ID 缓存，合并同一轮根刷新 | 未拆分 Rust 内部每个阶段或测量屏幕绘制。保留增量语法解析和完整符号遍历 |
| 80-01 至 80-04 | 按根、修订、目标归一化有序源文件、库、宏、包含目录和顶层。区分磁盘摘要与打开版本。覆盖目录、嵌套清单、双根、XPR 设计与仿真隔离、清单与 XPR 等价输入 | XPR 使用生成夹具。清单记录宏参数，完整预处理由 Slang 负责 |
| 81-01 至 81-03 | 模块、接口例化、包导入、头文件边保留候选，检测循环，查询反向影响。100 轮变更与冷索引逐项对照。VS Code 的 `comparison` 比较已关闭文件的模块声明位置 | 复用未变化的分析和绑定，生成报告时仍遍历边。关系不完整时报告 `partial`。依赖图只供查询 |
| 82-01 至 82-03 | 参数化例化、双根同名、重复声明分别对照原生清单与 XPR 入口的摘要、依赖边、定义和引用。验证调用层次、端口补全与填充空端口。VS Code 的结构定义命令选中准确声明，工程树可跳到例化行 | 对照脚本使用两种输入驱动独立 LSP 进程。宿主界面分别实测，未自动比较两端界面内所有候选 |

Zed 中同时启用 Core、Slang 和 Verible 时，一处不完整的模块声明会触发三份语法提示。恢复原文后三份语法错误消失。示例文件原有的末尾换行提示及赋值冲突独立存在。保留现有默认组合。宿主记录含补全请求，未逐项核对补全菜单和悬停内容。

## 测量

| 场景 | 实测 |
|---|---|
| 500 文件、约 8 MiB，10 次独立原生进程至首次可查询索引 | 纳入 500，跳过 0。中位数 84.19 ms，最慢 96.79 ms。未清空操作系统文件缓存 |
| 最后一轮原生请求 | 定义与引用 p95 均为 0.042 ms，编辑与结构请求 p95 为 0.355 ms，工程报告 5.42 ms |
| VS Code 500 文件，约 2,000 行缓冲区，10 次预热再编辑 100 次 | 提交编辑到树模型中看到新实例名，包含 75 ms 防抖，最终一轮 p95 为 82.91 ms，最慢 84.66 ms |
| 生命周期 | 20 轮终止服务、添加根、打开与关闭编辑器、移除根。前一进程均已退出，重放后实例名正确。扩展宿主 RSS 在 314 至 438 MiB 之间波动。另有 20 次启动中释放，无延迟发布 |
| 容量 | 5,000 文件纳入 4,096，跳过 904，明确报告部分索引。另测单文件 2 MiB、总量 16 MiB 及缩小范围后的恢复。中文编辑按 UTF-8 字节数验证回退与恢复 |
| taxi `cc70b27` | 531 文件，2,684 条关系中 2,150 已解析，455 未解析，79 有歧义。常见未解析项包含 BUFG 和 MMCME4_BASE 等器件原语。输入摘要 `161976d46ca7cc41a690987cf604f0bed9d205b62af0624b8b8165c37d31f55b` |

## 复测入口

先按[构建说明](ci-release.md)初始化子模块和本平台工具。以下命令分别在对应仓库执行。宿主压力用例仅使用临时工作区和本次测试启动的服务。

- Core 运行 `cargo test --locked --workspace`、`cargo build --locked --bins` 和 `python3 crates/one-hdl-lsp/tests/graph_smoke.py`。性能脚本为 `crates/one-hdl-lsp/tests/performance.py`，将 `ONE_HDL_LSP` 指向 release 可执行文件。
- VS Code 运行 `pnpm run build:core`、`pnpm run compile`、`python3 scripts/check-core-parity.py`。`pnpm test` 中 Node 测试合计 697 通过、33 跳过、0 失败，另有 5 份语法夹具通过。`test:navigation` 为 85 通过，`test:remote-contracts` 为 25 通过、4 跳过。真实 Slang 编译与诊断两项通过。不同入口可能包含相同用例，分开报告。
- 在有真实工具的隔离扩展宿主运行 `ONE_HDL_STRESS=1 node scripts/run-vivado-project-host-tests.mjs`。结果写入 `.research/m5-vivado-project-host-result.json`。另运行 `scripts/run-lsp-tests.mjs` 的普通、`--restricted` 和 `--instances` 模式，及 locale-host、integration 套件。
- Zed 运行 `cargo xtask check`、`cargo xtask queries` 和 `./scripts/build.sh`。把 `core/target/release` 放在 PATH 最前，再运行 `node scripts/check-servers.mjs`。

## 发布前仍需验证

1. 三平台最终 VSIX 的隔离安装、断网启动和回滚，以及 VS Code 最低支持版本。两个插件保持本地提交期间，远程工作流只验证已公开的 Core。
2. 真实 Remote SSH、WSL、生产 XPR、旧用户配置迁移。远端路径契约测试单独记录。
3. 本机缺少 Vivado xvlog。三个生成子测试明确跳过，其他生成测试实际运行 Verible 和 Icarus。设置 `XVLOG_EXECUTABLE` 或 `ONE_HDL_REQUIRE_XVLOG=1` 可强制要求 xvlog。主测试集还含平台、工具及显式联网前提不满足的跳过项。
4. 每种故障均重复 20 轮的完整矩阵、跨历史版本互操作及逐帧 UI 计时尚未完成。若出现不一致，先使用静态索引，保留 Slang 编译结果。版本回退需一起恢复插件、Core 指针和 Zed BSV grammar pin。
