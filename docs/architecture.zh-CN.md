# One HDL 架构与数据流

**1.0.0 契约**　配置与命令基线见 `test/contract-1.json`。两个插件固定同一 Core，结构与工程报告分别协商 schema 1。受保护的写操作与撤销共用 `projectEdits` 的 UTF-16 范围校验。[迁移与支持范围](release-1.0.0.md)

**0.9.3 增量**　Core 为工程报告增加源码摘要、只读例化候选和到测试平台的依赖路径。VS Code 中 `SlangEvidence` 记录实际编译输入和批次，`VerifiedEdit` 负责临时副本编译、文档一致性检查及撤销保护。`AffectedTestRunner` 合并两条选测路径。Zed 在同一原生程序中通过 `--project` 预览磁盘状态。详见[验证记录](validation-0.9.3.md)。

**0.8.2 增量**　VS Code 的 `CoreProject` 从已保存索引、编译上下文及 XPR 文件集生成只读输入。`LiveHierarchyController` 负责受信任宿主上的进程、协议校验、退避重连和编辑器缓冲区同步。Zed 通过标准 LSP 使用同一版本的原生程序，按根读取清单。Core 为各根维护作用域索引，`OneHDL/project` 返回输入摘要、版本、候选依赖及反向影响。结构查询与 Slang 的编译结果分开。详见[验证记录](validation-0.8.2.md)。

基线为 2026-12-13 的 0.7.0 本地候选代码。对应 [迭代计划](development-plan.md)。图 1 至 6 描述现状，图 7 描述建议目标。箭头按标注表示调用、数据流或构建产物。

| 仓库 | 基线 | 交付物与职责 |
|---|---|---|
| [one-hdl-core](https://github.com/Chaleyu/one-hdl-core/tree/4f3ded3b25ddf4f4da056eb714fce8d562fddd98) | `4f3ded3`，已公开 | Rust 工作区，原生 `one-hdl-lsp`、`bsv-lsp`、BSV 语法 |
| [vscode-one-hdl](https://github.com/Chaleyu/vscode-one-hdl) | `5f3d96b`，本地 | `chale.one-hdl`，TypeScript 工作区宿主，命令与设置前缀 `OneHDL.` |
| [zed-one-hdl](https://github.com/Chaleyu/zed-one-hdl) | `eee9e91`，本地 | `one-hdl`，Rust 编译为 WASM，负责语言注册、查询、片段与服务启动 |

两个插件都通过 Git 子模块 `core/` 固定同一修订，各自启动原生进程。两个编辑器之间没有共享内存、全局守护进程或共同的实时文档缓存。VS Code 的 `src/core/` 是 TypeScript 进程与工具适配层，和仓库根目录的 Rust 子模块职责不同。

## 1. 运行时全景

```mermaid
flowchart TB
  subgraph VC["VS Code · 工作区扩展宿主"]
    Entry["extension.ts · 生命周期与信任检查"]
    Live["LiveHierarchyController"]
    PM["ProjectWorkspaceController / ProjectManager"]
    LCM["LanguageClientManager · 按根选择主服务"]
    Biz["生成 / 校验 / 追溯 / 仿真 / 约束 / 波形"]
    Tree["One HDL 统一工程树"]
    Entry --> Live
    Entry --> PM
    Entry --> LCM
    Entry --> Biz
    PM -->|静态索引与文件| Tree
  end
  subgraph ZE["Zed · 编辑器与扩展 WASM"]
    ZConfig["extension.toml / languages / snippets"]
    ZW["src/lib.rs · 服务分派"]
    ZUI["编辑器原生导航 / 补全 / 诊断"]
    ZConfig --> ZW
  end
  subgraph Rust["同一修订 · 独立进程"]
    VR["one-hdl-lsp · VS Code 实例"]
    ZR["one-hdl-lsp · Zed 实例"]
    BR["bsv-lsp · Zed 实例"]
  end
  Live -->|stdio · 打开文档| VR
  VR -->|OneHDL/structure v1| Overlay["LiveHierarchy · 临时投影"]
  Overlay --> Tree
  ZW -->|PATH| ZR
  ZW -->|PATH| BR
  ZR -->|标准 LSP| ZUI
  BR -->|BSV LSP| ZUI
  ZW -->|按语言配置| ZTools["Slang / Verible / 可选 Veridian 或 svls"]
  ZTools --> ZUI
  LCM -->|默认自动选择| Main["slang-server 或 verible-verilog-ls"]
  PM --> Index["Verible CST / 内置 VHDL 静态分析"]
  Biz --> Cmd["Slang CLI / Verible / 编译器与仿真器"]
  Cmd -->|Slang 编译成功| Tree
```

**最重要的边界**是同一段 RTL 可以有三种视图。编辑中的源码结构由 Tree-sitter 提供，已保存的文件关系由工程管理器维护，带参数、宏和 generate 条件的展开结果由 Slang 编译产生。切换目录视图只改变展示。

## 2. Rust 后端与 Zed

```mermaid
flowchart TD
  I["stdio · JSON-RPC"] --> U["one-hdl-lsp · Unified"]
  I --> B["bsv-lsp · BSV 专用"]
  U --> L["tower-lsp Backend"]
  B --> L
  L -->|初始化与文件事件| Scan["project.rs · 后台发现与扫描"]
  Scan -->|磁盘快照| W["hdl-core · Workspace / 名称索引"]
  L -->|open / change / close| D["hdl-core · Document / Source"]
  D -->|字节与 UTF-16 换算| TS["Tree-sitter · 复用旧语法树"]
  TS --> SV["hdl-verilog · 模块、参数、端口、例化"]
  TS --> BS["bsv-grammar + bsv.rs · BSV 语法与符号"]
  SV --> W
  BS --> BW["BSV 文档分析"]
  W --> Query["sv.rs · 定义、引用、调用层次、补全"]
  W --> Struct["lib.rs · OneHDL/structure"]
  Query --> Out["LSP 响应与诊断"]
  BW --> Out
  Struct --> Out
```

- `crates/hdl-core/src/lib.rs` 处理位置换算、文本编辑、增量解析和索引。更新旧树后仍遍历更新后的整棵树提取结构。跨文件定义先看最近工作区根，在同文件唯一匹配时优先选用，剩余歧义不跳转。
- `crates/one-hdl-lsp/src/project.rs` 接受显式 `fileLists`，空数组仅用打开的文档。未指定时优先根目录 `files.f`，否则遍历目录。嵌套 `-f/-F` 相对所在清单解析，排除越界路径与符号链接。扫描上限为单文件 2 MiB、合计 16 MiB、4,096 个源文件、128 个清单。客户端支持动态注册时监听文件变化。打开的缓冲区优先于同一文件的磁盘快照。
- Zed 的高亮、缩进、折叠和大纲按各语言的查询文件提供。Zed 语法解析与原生 LSP 是两条执行路径。BSV 语法仓库固定到同一 Core 提交。Zed 通过 `worktree.which` 查找两个原生程序，PATH 中的可执行文件仍可能偏离编译时修订。
- Zed 的 Verilog/SV 默认声明 One HDL、Slang、Verible，最终服务集合受用户语言设置影响。BSV 走独立入口。VHDL、Tcl、XDC 现阶段主要使用语法能力。Zed 沿用标准 LSP 交互，不依赖 VS Code 的树、面板或命令系统。

## 3. 从未保存编辑到统一工程树

```mermaid
sequenceDiagram
  participant E as VS Code 编辑器
  participant C as LiveHierarchyController
  participant S as one-hdl-lsp
  participant P as ProjectTreeProvider
  participant M as ProjectManager
  E->>C: 打开可信根内的 Verilog / SV 文档
  opt 首次启动
    C->>C: 校验版本、文件名、SHA-256
    C->>S: initialize，fileLists 为空数组
    S-->>C: experimental.OneHDLStructure = 1
  end
  C->>S: didOpen，全文与版本
  E->>C: 编辑缓冲区
  C->>S: didChange，连续单次修改传增量，否则全文
  C->>C: 每 URI 防抖 75 ms
  C->>S: OneHDL/structure，传 URI
  S-->>C: schema、URI、version、hasErrors、modules
  alt 会话失效、文档已关闭或版本过期
    C->>C: 丢弃响应
  else 语法错误、受保护的预处理指令或空结果
    C->>P: 清除该文档的临时结构
  else 新结构有效
    C->>P: UTF-16 范围转源码位置，刷新对应根
  end
  P->>M: 读取已保存快照与选定顶层
  M-->>P: sources、declarations、top
  P->>P: 按根与文件成员过滤，合并临时模块并重建视图
  E->>C: 保存、还原或关闭
  C->>P: 重同步或撤掉覆盖，显示已保存索引
```

[控制器](../src/features/LiveHierarchyController.ts) 只接收可信工作区内的 `file`、`vscode-remote` 文档。超过 100,000 行或 2,097,152 个 UTF-16 代码单元就关闭同步。此处的大小单位与 Rust 磁盘扫描的字节不同。请求超时为 5 秒。异常会关闭当前连接、撤销临时结构并记日志，当前恢复依赖控制器重置或窗口重载。

[投影器](../src/project/LiveHierarchy.ts) 只覆盖快照中同根、同文件的模块，唯一同名模块保留原 ID。干净文件已有模块时优先保留磁盘索引。返回 `modules: []` 是有效结果，可表达删空文档。`null` 表示没有该文档。对行首 `ifdef/ifndef/elsif/include/define` 做保守过滤，无法覆盖任意宏用法。当前临时模型没有完整的端口、参数和连接数据，不能据此推断重构、仿真或精确追溯结果。

## 4. VS Code 的工程与语义

```mermaid
flowchart TD
  X["XPR 与文件集"] --> V["VivadoProject · 只读解析"]
  N["原生配置 / 文件清单 / 目录"] --> F["FileDiscovery"]
  V --> P["ProjectManager · 按根形成快照"]
  F --> P
  P --> A["VeribleStaticIndexer / DeclarationCache"]
  P --> H["VhdlSource / VhdlProjectModel"]
  A --> S["StaticProjectIndex · 声明与层次"]
  H --> S
  S --> VT["VivadoProjectTree · 设计 / 约束 / 仿真"]
  O["LiveHierarchy · 临时模块"] --> VT
  P --> FT["ProjectFileTreeModel · 目录"]
  P -->|编译上下文| Q["SlangPlan · 输入来源、目标与顶层"]
  Q --> C["SlangCompiler / SlangWorker · CLI"]
  C --> D["SlangDesign / SlangSemantics"]
  D -->|编译目标对应的分组| VT
  VT --> T["ProjectTreeProvider · 同一个视图"]
  FT --> T
  D --> R["展开实例 / 信号追溯 / SV 与 UVM 语义"]
  P -->|完整索引与源文件范围| RN["读取缓冲区 / parseNavigationSource"]
  RN --> RP["RenamePlanner · 冲突检查与预览"]
  Ed["当前编辑器源码与光标"] --> AP["AddPortPlanner · 端口预览"]
  S --> ST["静态导航 / 影响分析 / 工程上下文"]
  V --> VA["审计 / 编译数据库 / BD 摘要 / Tcl 预览"]
```

| 用户动作 | 主要证据 | 缺失或冲突时的行为边界 |
|---|---|---|
| 在树里看刚改过的例化 | 打开文档的结构投影 | 解析失败保留静态树。已选 Slang 目标分组显示编译视图 |
| 查看参数化实例与 generate 分支 | Slang CLI 在指定输入、目标与顶层下的结果 | 静态树只表示源码关系。变更后需重新核实编译结果 |
| 跳转、悬停与补全 | VS Code 每根主 LSP 与内置导航。Zed 用所选 LSP | VS Code 自动模式优先解析 slang-server 路径，不可用时可选 Verible。显式指定服务失败时保留内置能力 |
| 预览重命名或端口修改 | 内置源码模型、标识符范围和编辑计划。跨文件重命名另需完整工程快照 | 遇到宏、歧义或文件变化，按各规划器拒绝条件处理。临时模块不能授权写入 |
| 选择受影响测试 | 已保存变更、例化关系、包导入和包含关系 | 静态推断有边界，不能承诺覆盖动态 factory 和所有宏分支 |

## 5. VS Code 工具与编辑工作流

```mermaid
flowchart LR
  Src["源码与工程上下文"] --> Nav["navigation / lsp · 导航"]
  Src --> Fmt["format · 格式化与文本编辑"]
  Fmt --> FTool["Verible / 七段式 / 约束格式化"]
  Src --> Gen["generation · 例化、测试平台、任务模板"]
  Src --> Val["validation · 校验调度与并发控制"]
  Val --> Comp["Verible 语法与 lint / Slang / Icarus / Verilator / xvlog / vlog"]
  Comp --> Diag["按根与后端发布诊断"]
  Src --> Ch["ChangedTests / ImpactAnalysis"]
  Ch -->|用户确认| Run["AffectedTestRunner"]
  Run -->|编译成功| Sim["仿真、日志、错误位置"]
  Sim --> VCD["VCD / FST · SimulationPreview"]
  JW[".jwave · JSON 与 schema"] --> Wave["WaveDrom Webview 与导出"]
  VCD --> Wave
  JW -->|显式时钟与复位映射| SVA["sva · 断言预览"]
  X["XDC / UCF / Tcl / 器件与管脚表"] --> Vendor["constraints / vivado / pincheck"]
  Vendor --> Preview["约束转换、检查与报告预览"]
  Src --> Chat["ProjectContextTool · 工程上下文"]
```

宿主负责确认、信任、路径、进程、任务、诊断集合和面板生命周期。`src/tools` 负责归档、安装和来源校验，`src/core` 提供工具解析、进程执行及 Windows 批处理适配。校验可独立启用多个后端，主语言服务的选择不等同于校验开关。波形展示、SVA 生成和实际编译有独立验收标准。VHDL 目前保留静态分析与编辑支持。

## 6. 源码依赖、CI 与交付

```mermaid
flowchart TD
  Rev["one-hdl-core · 固定 Git SHA"] --> CC["Core CI · Rust 测试、四组 LSP 冒烟"]
  CC --> Bundle["原生程序、SHA-256 清单与许可"]
  Rev -->|core 子模块| VC["VS Code CI · 按目标主机重新编译"]
  Rev -->|core 子模块及 BSV grammar pin| ZC["Zed CI · WASM、查询与原生测试"]
  B["Slang CLI / slang-server / Verible"] --> VC
  VC -->|手动或标签构建| VSIX["macOS arm64 / Windows x64 / Linux x64"]
  VSIX --> Test["校验 VSIX、隔离安装、真实宿主"]
  Test -->|仅匹配版本标签且三平台通过| Release["GitHub pre-release"]
  ZC --> Artifact["各平台的 one-hdl-lsp 与 bsv-lsp 构建产物"]
  Artifact -->|需配置 PATH| ZHost["Zed 原生服务"]
  ZC --> WASM["扩展 WASM 构建检查"]
```

Core 的 CI 产物可独立核验。两个插件当前从固定源码自行构建。插件仓库中的新工作流仅为本地代码，Core 三平台绿灯不能证明两个插件已经通过安装验收。VS Code Marketplace 与 Zed 扩展目录发布另行决策。

## 7. 建议目标架构

虚线为后续新增或迁移的接口。沿用宿主现有能力，先统一工程输入，再逐步替换重复分析。

```mermaid
flowchart TB
  V["VS Code · XPR / 配置 / 信任 / 树与面板"] -.->|显式工程快照| Model["Core · 版本化工程模型"]
  Z["Zed · 文件清单 / 配置 / 原生 LSP UI"] -.->|规范化清单| Model
  Edit["打开文档与磁盘事件"] --> Doc["文档版本与 Tree-sitter"]
  Model -.-> Graph["按根、目标、编译单元隔离的依赖图"]
  Doc -.-> Graph
  Graph -.-> Query["定义 / 引用 / 层次 / 影响分析"]
  Query -.->|标准 LSP 优先| Z
  Query -.->|只读扩展请求| V
  Model -.-> Spec["共享编译输入与结果指纹"]
  Spec -.-> Adapter["授权宿主执行 Slang CLI"]
  Adapter -.-> Proof["展开实例、语义引用与来源位置"]
  Graph -.-> Plan["重构与选测的只读候选"]
  Proof -.-> Plan
  Plan -.->|版本复核与用户确认| Apply["宿主应用编辑或启动任务"]
```

**迁移顺序**为输入一致、索引一致、查询一致、语义可追溯、最后放开修改。先把新旧结果在同一批工程中并行比较，确认来源、位置和歧义处理一致后再替换读路径。Slang 继续承担编译语义，Verible 保留格式化与静态回退能力。宿主保留信任策略、进程执行和实际写入权。
