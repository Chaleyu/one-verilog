# One HDL

[1.0.0 migration, support and rollback / 迁移、支持范围与回滚](https://github.com/Chaleyu/vscode-one-hdl/blob/v1.0.0/docs/release-1.0.0.md) · Remote SSH / WSL validation pending

Explore Verilog and SystemVerilog designs with Slang, trace signal connections, find UVM factory registrations and format code with Verible. Preview WaveDrom timing diagrams in the editor.

Requires VS Code 1.147.0 or later. The Windows x64, Linux x64 (glibc) and macOS Apple Silicon packages include the shared One HDL server, Slang CLI, slang-server and Verible. For remote workspaces, choose the package for the extension host.

用于 VS Code 的 Verilog 和 SystemVerilog 扩展。用 Slang 解析工程语义、按参数展开实例并追溯连接，用 Verible 格式化代码。语言服务不可用时，仍可使用内置导航。

[中文指南][user-guide-zh] · [English guide][user-guide-en] · [管脚检查][pincheck-zh] · [Pin checks][pincheck-en] · [更新日志][changelog]

[源码仓库](https://github.com/Chaleyu/vscode-one-hdl) · [版本下载](https://github.com/Chaleyu/vscode-one-hdl/releases) · [反馈问题](https://github.com/Chaleyu/vscode-one-hdl/issues)

## 混合 HDL 层次（开发版）

在可信工作区运行 **One HDL · 浏览混合 HDL 设计层次**。选择设计或 Vivado 仿真目标，逐层浏览实例，选择 Open 跳转声明。候选项标明语言、库和源码位置。歧义项标为 Candidate，未解析引用标为 Unresolved，循环不会无限展开。

优先使用工作区已绑定的 XPR，也可直接打开只有一个根目录 XPR 的工程。没有 XPR 时，Core 合并 `files.f`、`vhdl.f`、`bsv.f` 或各语言的扫描结果。XPR 未列出 Bluespec 源文件时，可另用 `bsv.f` 指定原始包。先保存清单，源码可使用已同步的未保存内容。层次查询默认不启动编译器。Vivado IP、Block Design、生成结果与端口兼容性需要另行核验。

层次列表上方显示跨语言接口问题。选择问题可跳到连接或声明，展开实例可查看检查状态。检查覆盖端口名、方向、位宽和参数与 VHDL Generic 映射。`partial` 表示仍有无法验证的连接。BSC 生成文件和 BSV 源包都在工程内且端口表匹配时，可在对应节点间跳转。编辑后重新打开层次，若工程使用 `bsv-rtl.lock.json` 基线，请先保存该文件。

## 工程诊断（开发版）

在运行扩展的主机上安装编译器，在用户设置中启用所需的工具。默认列表为空。

```json
{ "OneHDL.core.projectDiagnostics": ["slang", "iverilog", "ghdl", "bsc"] }
```

在可信工程中保存 Verilog、SystemVerilog、VHDL 或 Bluespec 文件，或执行 **One HDL: Check Project with One HDL Core**。结果显示在“问题”面板。按活动文件语言选择编译器，还支持 `verilator`。Core 复用当前设计的工程输入和已同步缓冲区。修改源码会清除该根对应语言的上次结果，保存后重新检查。

GHDL 和 BSC 需自行安装。没有 XPR 时，GHDL 按根目录 `vhdl.f` 中的顺序分析 VHDL-2008，使用独立行 `-work util`、`-work work` 切换后续源码的库。BSC 按 `bsv.f` 中源码父目录的首次出现顺序查找包，支持独立行 `-D WIDTH=8`。每行填写一个相对路径，导入的包也要列出。修改清单后先保存。未提供清单时按路径排序扫描。编译检查与 Vivado 构建任务分开配置。

Core 从主机 PATH 或绝对路径环境变量 `ONE_HDL_SLANG`、`ONE_HDL_IVERILOG`、`ONE_HDL_VERILATOR`、`ONE_HDL_GHDL`、`ONE_HDL_BSC` 查找命令。启用某个编译器后，原有 validation 入口停止直接调用同一工具，其自定义参数和路径不传给 Core。独立语言服务器仍由用户单独配置。多逻辑库 SV 工程请使用 Slang 并指定唯一顶层。仅为可信源码开启，编译器具备本机文件访问权限。

## Chisel 与 SpinalHDL（开发版）

在受信任的工作区打开 Scala 文件，通过大纲、定义、模块引用、调用层次、悬停和 `child.io.` 补全浏览硬件结构。命令面板中的 **One HDL · 浏览 Chisel 和 SpinalHDL 结构** 支持按名称筛选并定位成员。Scala 语法、编译诊断与重构继续由 Scala 扩展和 Metals 提供。

把光标放在模块名或实例的模块类型上，运行 **One HDL · 浏览 Chisel 和 SpinalHDL 硬件调用层次**。可直接跳到父模块、子模块定义或具体实例所在行。同一模块被实例化两次时会显示两个位置。启用 Metals 后，VS Code 内置调用层次由 Metals 提供。未启用 Metals 时也可直接使用内置调用层次查看硬件。

**在 Scala 和生成的 RTL 之间跳转** 与编辑器的 **转到实现** 使用同一份构建记录。Chisel 需要 CIRCT 位置注释，SpinalHDL 需要启用 `withLineComment`。成功生成 RTL 后，在工作区根目录用配套的 Core 记录输入和输出。例如在 macOS 或 Linux 执行以下命令。

```sh
one-hdl-lsp --source-map rtl/Top.v Counter.scala Top.scala > .onehdl-map.json.tmp &&
  mv .onehdl-map.json.tmp .onehdl-map.json
```

同一个 sbt 工程的不同子项目可能都有 `Counter.scala`。按每个 RTL 输出分别登记完整的 Scala 输入，保留生成器原始注释。`// @ Counter.scala l13` 在该输出的输入中只匹配一个文件时即可跳转。重复登记同一输出会合并输入。若仍有两个同名候选，只有带足够路径信息的注释才能消歧。

每组参数先列出一个 `.v` 或 `.sv`，再列出生成它的 Scala 文件。可在同一次调用中追加多组。源码、输出或缓冲区与记录的 SHA-256 不符时停止跳转。重新生成后同步更新记录。

开发构建使用固定的 Core 子模块。在打包前运行 `python3 core/scripts/build.py resources/one-hdl`，确认随包服务提供 `OneHDLEditorMap`。扩展会校验服务摘要。

## 工程导航、重构与仿真

1.0.0 预发布版支持检查 Slang 编译证据、在临时副本中验证重构、查看改动到测试平台的依赖路径。详见[验证记录](docs/release-1.0.0.md)。

- 基于 Slang 的编译结果浏览包成员、接口、modport、类继承和引用，查看只读宏展开结果。
- 查找 UVM Factory 注册、创建及覆盖位置，结合已展开的类声明进行跨文件导航。
- 预览跨文件重命名，检查名称冲突和缓冲区变化，按工程撤销上一次重命名。
- 根据本次会话保存的文件筛选测试平台，逐个确认编译与仿真。编译失败时停止后续步骤。
- 使用 **查看仿真结果** 检查步骤耗时、返回码和输出，跳转到错误行，打开本次新增或变化的 VCD / FST 波形。

## 安装 1.0.0 预发布版

需要 VS Code 1.147.0 或更新版本。平台包支持 Windows x64、Linux x64（glibc）和 macOS Apple Silicon。

1. 从 [GitHub 预发布页](https://github.com/Chaleyu/vscode-one-hdl/releases/tag/v1.0.0) 下载与扩展宿主匹配的 VSIX 和同名 `.sha256` 文件。
2. 核对 VSIX 的 SHA-256。在 VS Code 的扩展菜单选择 **从 VSIX 安装**。
3. 打开可信工程中的 `.sv` 或 `.v` 文件。运行 **One HDL: 运行诊断**（Doctor） 检查语言服务和工具路径。

平台包内置 Slang CLI、slang-server 和 Verible，首次使用时按需解压。本地工具路径可分别覆盖。Vivado 需另行安装。

升级后如扩展列表仍显示旧名称或图标，请在当前窗口执行 `Developer: Reload Window`（开发人员: 重新加载窗口），再在扩展列表中搜索 `@id:chale.one-hdl`，核对显示名 **One HDL** 和已安装版本。

## 升级说明

自 0.7.0 起，扩展 ID 从 `chale.one-verilog` 改为 `chale.one-hdl`。VS Code 会将它识别为新扩展。请先禁用旧版，再安装 **One HDL**。将用户设置、工作区设置、快捷键和任务中的 `OneVerilog.` 前缀改为 `OneHDL.`，保留后面的键名，例如 `OneHDL.verible.path` 和 `OneHDL.doctor`。扩展不会自动修改这些文件。

新扩展使用独立的工作区状态和工具缓存。请按需重新打开 Vivado 工程、选择顶层并重建诊断基线。

在可信工程中，One HDL 与 Zed 共用的 [Rust 后端](https://github.com/Chaleyu/one-hdl-core) 使用 Tree-sitter 增量解析已打开的 Verilog 和 SystemVerilog 文件。层次视图可预览未保存的模块和实例。遇到语法错误、条件编译、包含指令或后端不可用时，视图沿用已保存的索引。编译和重构仍使用工程数据，Slang 负责语义分析和实例展开，Verible 负责格式化。

## 常用工作流

| 任务 | 入口 |
| --- | --- |
| 浏览设计 | 打开 XPR 或源文件，在资源管理器的 **One HDL** 中展开设计源，点击文件夹图标切换到目录树 |
| 核对参数和连接 | 在 **One HDL** 中预览编译输入，再展开实例 |
| 整理源文件 | 使用 VS Code 的格式化文档或格式化选区命令 |
| 绘制时序图 | 打开 `.jwave` 文件，在底部面板预览波形并导出 SVG 或 PNG |

[user-guide-zh]: https://github.com/Chaleyu/vscode-one-hdl/blob/main/docs/user-guide.zh-CN.md
[user-guide-en]: https://github.com/Chaleyu/vscode-one-hdl/blob/main/docs/user-guide.en.md
[pincheck-zh]: https://github.com/Chaleyu/vscode-one-hdl/blob/main/docs/pincheck.zh-CN.md
[pincheck-en]: https://github.com/Chaleyu/vscode-one-hdl/blob/main/docs/pincheck.en.md
[changelog]: https://github.com/Chaleyu/vscode-one-hdl/blob/main/CHANGELOG.md

## 支持范围

- Verilog：`.v`、`.vh`、`.vl`
- SystemVerilog：`.sv`、`.svh`
- VHDL：`.vhd`、`.vhdl`，语法高亮、配置/片段、静态索引/大纲/定义/悬停/补全、工程层次；不提供 VHDL-LS、格式化、生成或校验
- JWave：仅 `.jwave`，以标准 JSON 编辑并复用 VS Code 内置 JSON 格式化与 schema
- Verilog/SystemVerilog：通过 Verible 格式化全文或完整行选区
- 内置定义跳转与声明悬停：无需工具路径或手写清单，扫描普通工程中未打开的
  模块/entity，支持端口、参数与局部声明、未保存修改和多根隔离；原生语义结果优先。
- Verilog/SystemVerilog：通过真实 `verible-verilog-syntax` CST 提取模块、
  端口、参数、显式实例和精确源位置
- Vivado `.xpr`：打开/保存时自动解析工程源文件、include/define 与顶层，加入所在文件夹并显示完整模块树；不启动 Vivado、不修改工程
- 信号追溯：Verilog/SystemVerilog 例化端口显示输入 `←`、输出 `→`、inout `↔`，参数覆盖显示 `●`；点击/命令打开跨层追溯面板，构建在静态连接上
- 关键字配对：17 组 Verilog/SystemVerilog 块关键字高亮，双击跳到配对端。
- 跨文件层次：从当前 module/entity 跳到父级、子级或循环层次。
- 7 段式格式化：端口 6 列、信号 5 列、参数 4 列、例化映射 7 列对齐，always/generate 缩进，顶层关键字顶格。
- XDC/Tcl/SDC 格式化：`#` 注释、块缩进、续行和 `-dict` 对齐。
- 五厂商约束：Xilinx XDC、Altera QSF/SDC、Anlogic ADC/SDC、Pango PDC/SDC、Microchip PDC/SDC 保守子集。
- 内置静态规则：23 条 Verilog/SystemVerilog 检查，10k 行语料中位 <10ms（开发机）。
- macOS arm64、Windows x64 和 Linux x64（glibc）平台包在首次使用时将对应工具解压到扩展缓存。SystemVerilog interface、package、长文件和多顶层模块树可开箱索引
- 资源管理器只保留一棵 **One HDL** 工程树。设计源、约束和仿真源按 XPR 分组。右键已解析的实例可设为顶层，按 F7 可跳到例化行。
- `Initialize Project Configuration` 只在未命名文档中预览原生
  `verible.filelist`，不写入或覆盖工作区文件
- `Generate Instantiation`：按声明顺序生成 Verilog/SystemVerilog 的具名参数和端口关联
- `Copy Instantiation`：生成同样的具名例化并通过 `vscode.env.clipboard`
  写入 VSCode 客户端剪贴板；不创建文件，也不编辑源码
- `Insert Instantiation Preview`：只在用户显式选择后，把已打开的 untitled
  例化预览插入生成时捕获的目标编辑器选区和版本
- `Generate Testbench`：生成可继续编辑的 testbench 骨架，保留参数类型和位宽，
  不推断时钟、复位或协议 stimulus
- `Generate Simulation Task`：按当前根的索引源顺序、语言族和原生 include、
  define 信息生成未命名 `tasks.json` 预览，不启动编译或仿真任务
- `Migrate Configuration Preview`：仅在该命令执行时读取已登记的上游旧配置键，
  输出建议值与冲突预览，不修改全局、工作区或工作区根设置
- `Open Waveform Preview`：默认在底部 Panel 的 Waveform WebviewView 中打开
  当前 `.jwave`，源码编辑器保留在上方，并支持手动刷新和按文档开启的 live preview
- 波形 Webview 支持 VS Code native color theme、WaveDrom 版式皮肤、过滤后 SVG、真实 canvas PNG、
  SVG 文件导出和显式点击复制图像
- 命令 `One HDL: Doctor`：显示宿主、信任状态、Verible 路径与版本
- 命令 `One HDL: Show Log`：打开扩展输出日志
- Verilog/SV 选区格式化和 BOM、行尾、末尾换行保护
- 同一文档的新请求取消旧请求；文档版本变化、取消、超时或失败时不产生编辑
- 受限工作区禁止执行外部 Verible；VHDL 使用内置静态解析提供基础编辑/大纲/导航/补全
- Verible 外部工具只处理 `file`、`untitled`、`vscode-remote` 文档；
  `git`、`vscode-vfs` 等虚拟文档不启动原生进程

本版本的层次仍是**静态源代码关系**，不是仿真或综合 elaboration。它不展开
generate 分支、不预处理宏、不选择 VHDL configuration，也不做 SV/VHDL 跨语言
精确绑定。生成结果用于人工审阅，不承诺构造协议 stimulus 或正确时钟复位约束。

## 生成与工作流

生成命令先确定资源所属的工作区根，再只列出该根内的 module 或 entity 声明。
当前编辑器属于某个根时直接使用该根；多根工作区没有可归属资源时会显示根选择器，
不会默认取列表第一项。同一根内同名声明可从 picker 按源码位置区分；API 调用在
重名时应传稳定声明 ID。Verilog 与 VHDL 的同名声明仍各自使用本语言模型。

若所选声明来自仍在编辑器中的 dirty 源文件，命令会拒绝使用旧的静态索引，并提示
显式保存后重试。扩展不会为生成命令保存源文件、插入代码或编辑当前文件。恢复
索引后重新执行命令即可。

所有生成结果先打开为 `untitled` 文档。选择 `Save Generated File` 或调用 API 的
显式保存动作后，扩展才创建文件；文件以 exclusive-create 方式打开，已存在目标
不会被替换。取消根/声明选择、取消保存对话框、生成诊断失败或关闭预览都不会写
源码或生成文件。仿真任务只包含用户可审阅的标准 VS Code `tasks.json` 模板，
扩展不会调用 `Run Task`。任务源列表复用工程控制器已索引的
`orderedSources` 和 `compilationContext`，不执行第二套目录扫描，也不会把
VHDL 交给 Icarus 或把 SV 交给 GHDL。Verilog/SV 任务保留 native filelist 顺序并
传入 `+incdir+`、`-I`、`+define+`、`-D` 对应的 argv；VHDL 任务按已索引
`libraryNames` 生成 GHDL 的 `--work` 分析、elaborate 和运行计划。索引截断、
来源归属多个 VHDL library、无法安全解释的 filelist 选项或缺失编译输入会明确
拒绝生成。Icarus 默认输出按顶层名生成，例如
`${workspaceFolder}/simulation-same_name.vvp`，因此干净工作区无需预先创建
`build` 目录，也降低不同 top 共用固定目录时的碰撞。任务仍只在用户显式运行时
产生或覆盖该顶层专属输出。

例化生成的 HDL 上下文菜单位于文件右键菜单，可使用 Generate Instantiation 或
Copy Instantiation。插入动作不会跟随后来切换的活动编辑器：预览生成时会固定
目标 URI、工作区根、选区、document version，以及声明源文件的版本和内容哈希。
插入前任一侧发生变化、目标编辑器关闭或选区改变都会拒绝写入。成功插入是单次
可 Undo 的编辑，只使目标文档变为 dirty，不自动保存。多个工作区根不会共用插入
目标。

SV interface/modport、宏派生端口、无法确定的 VHDL unconstrained 类型、未知
关联项等结构会在生成前返回诊断，不通过猜测宽度或隐藏成员补齐。迁移预览只包含
上游 `package.json` 或随源码提供的 schema 能证明的关系；旧字符串参数与新的 argv
数组、单一语言开关与统一语言服务开关等语义差异不会被自动改写。`rust_hdl`
源码归档没有 VS Code `package.json`，因此不从 README 文本推断扩展设置键。

## 波形预览

只有 `.jwave` 文档进入波形流程。扩展复用 VS Code 的 JSON language、内置 JSON
formatter 和本地 `resources/schemas/jwave.schema.json`，不会为普通 `.json`、
`.json5` 或其他后缀增加预览入口，也不重复注册 JSON formatter。

默认入口使用底部 Panel 的 `WebviewView`，编辑器标签页继续显示源码。活动编辑器
切换到另一个 `.jwave` 时，已打开的底部预览重新绑定该文档；切换到普通
`.json`、`.json5` 或其他文件时保留当前绑定。关闭 Panel 只隐藏预览并保留会话，
再次执行命令即可恢复并重绘。显式的 `Open Waveform in Editor Tab` 命令仍可创建
独立编辑器 Webview。编辑器变化先经过轻量延迟，宿主在回调时再次核对 URI、
document version 与索引 generation；过期结果不会覆盖新文档。编辑器 Webview
serializer 只保存 URI，不会把源文本写入 HTML 或脚本。

渲染使用固定 npm 包 WaveDrom `3.7.0`，由 `scripts/bundle-waveform.mjs` 离线打包
到 `dist/waveform/webview.js`；运行时不访问 CDN。Webview 使用 nonce CSP、本地
resource roots、结构化消息校验和宿主 `JSON.parse`。SVG 在注入 DOM 和导出前均经
标签、属性、样式与外部引用白名单过滤。PNG 由 Webview 的真实 canvas 生成，宿主
验证 PNG 签名和 IHDR 尺寸后以 exclusive-create 写入；SVG 使用已过滤结果写入。
复制图像仅由 Webview 中受信任的按钮点击触发，使用客户端
`navigator.clipboard.write` 接收 `ClipboardItem` 的 PNG `Blob` Promise，以保留
用户激活。该路径不会在 WSL、SSH 或 Dev Container 的扩展宿主上写远端系统
剪贴板，也不依赖 `xclip`、`wl-copy` 或 `osascript`。复制失败会显示具体错误，
不以成功 toast 掩盖。

波形面板不提供独立 light/dark 选择，始终跟随 VSCode 当前 color theme；
`light`、`dark` 与 high contrast 主题变化会立即触发已打开面板重绘。Skin 仅控制
窄宽版式，颜色统一映射到当前主题 token。SVG 会移除 WaveDrom 的白色底层背景
矩形并保持透明；PNG 在 Webview canvas 上使用当前 VSCode editor background
合成不透明图片。

预览命令、底部 Panel 容器和编辑器 Webview 入口统一使用 Codicon `pulse`
波形线图标。工具栏使用 Refresh、Pulse、Save、Copy、Checklist 等语义图标；
图标按钮都有 `title` 和 `aria-label`，Live 暴露 `aria-pressed`，busy 与 disabled
状态可见，键盘焦点使用 VS Code focus border，字体仍使用 VSCode 原生 token。

Curie 的 `parseJwave` 是唯一 strict JSON/WaveJSON 解析入口，提供 typed timing、
assign、reg 模型、pointer、UTF-16 span 与安全 correction。宿主把其诊断写入
Diagnostics，并只为 BOM、末尾冗余逗号和 EOF 闭合提供显式 quick fix。SVA 的
typed callback 已保留在 host 边界，但 SVA 生成与逐拍语义验收仍由独立模块完成，
本版本不宣称 SVA 完成。

## 静态工程与层次

每个本地或原生远端工作区根拥有独立 `ProjectManager`、索引缓存、监听器、取消
状态和顶层选择。SV/VHDL 同名声明不会跨根串用；同一根内同一语言和声明类型的
同名声明会显示为歧义，不会静默选择第一个。跨 SV 与 VHDL 的同名声明不互相绑定。

工程发现优先读取根目录原生 `verible.filelist`；没有该文件时扫描 HDL 源文件。
VHDL-LS 原生 `vhdl_ls.toml` 的 `libraries` 文件集合会加入对应根。扫描忽略
`.git`、`.hg`、`.svn`、`node_modules`、`build`、`dist`、`out`、`coverage`
和 `OneHDL.project.exclude`，不跟随符号链接。VHDL library glob 从首个
通配符前的固定目录开始遍历，`rtl/**/*.vhd` 不会被误当成
`rtl/**` 目录；起点或中间路径为 junction/symlink 时不向外根扫描。

普通编译器 `.f` 文件按保守规则读取，支持普通源路径、嵌套 `-f`/`-F`、
`+incdir+`/`-I` 和 `+define+`/`-D`。这些配置只用于索引与诊断；扩展不会执行
compiler 参数、展开宏或猜测条件编译。缺失 include、未知选项、宏定义和嵌套
循环会保留为明确诊断。嵌套 `-f` 按真实累计深度最多跟随 8 层，扫描到的
子 filelist 不会被再次当作独立根来绕过限制。

TreeView 中的声明和实例节点直接打开对应源文件与行列位置。generate 内实例以
conditional 标记展示；未找到类型、同名歧义、循环和宏派生结构均明确标注。
跨文件 VHDL architecture 在同一根内按 entity 名和 library 收集；实例中显式给出
`library.entity(architecture)` 时沿该 source 关系展开。有多个 architecture
但未显式指定时不选择、不展开，并提示候选名称。
`Set Hierarchy Top` 保存到当前根的 `workspaceState`，根内重名时必须从 picker
选择具体声明 ID；直接 API 用名称选择重名顶层会被拒绝并列出候选。
历史选择先匹配完整 ID；仅当旧 ID 失效且同根恰好剩一个同类型声明时才迁移，
零候选或多候选都会清除旧选择并提示重新选择。

SV 索引需要 `verible-verilog-syntax`，解析顺序与其他 Verible 工具一致：
`OneHDL.verible.path` 目录 > 已验证缓存 > `PATH`，不会自动下载。受限工作区
不启动原生索引进程，状态明确显示 SV 索引工具不可用；基础编辑、内置导航以及打包的
VHDL 静态工程分析 保持可用。混合工程中即使 SV 工具缺失，已经解析的
VHDL entity/architecture 声明仍保留在工程模型，不会因 SV 不可用被清空。

## 切换工程树的显示方式

默认展开 **设计源**。实例行显示 `实例名 : 模块名`，右侧是定义文件名。点击工具栏的文件夹图标按目录浏览 HDL 文件，点击树形图标返回层次。多根工作区按工程隔离。

在可信工作区中预览并展开 Slang 实例后，编译结果会取代对应分组的静态层次。展开实例下的 **信号** 可追溯连接。通过更多操作菜单的 **查看静态层次** 和 **显示设计层次** 切换，输入改变后自动回到静态索引。

## 使用 Slang 实例层次和追溯

1. 在可信工程中使用匹配平台的离线包，默认无需配置。要使用本地 CLI，请把 `OneHDL.validation.slang.path` 设为可执行文件或其目录。实例分析按需启动 CLI，独立于常驻的 `slang-server`。本版验证了 CLI 12.2 和服务器 0.3.1。
2. 在资源管理器的 **One HDL** 视图运行 **预览 Slang 编译输入**。可打开 XPR 选择设计或仿真，也可打开单个 .f 或 .fl 清单或选择当前索引。核对源文件顺序、头文件路径、宏、顶层、排除项和现有配置。嵌套 `-F` 内容相对清单目录，`-f` 内容相对工程根。
3. 若要将输入交给语言服务器，在预览页运行 **从预览创建 Slang 配置**。只新建 `.slang/server.json` 和 `.slang/one-hdl/project.f`。已有文件请自行对照预览合并。Doctor 中的构建路径确认只代表服务报告了该路径。
4. 保存源文件，运行 **展开 Slang 实例层次**。可跳过上一步直接使用预览输入。点击节点定位例化，使用节点操作跳转到定义、父实例或追溯信号。展开后也可点击编辑器端口箭头，有多个实例时需选择路径。输入变化后重新预览并展开。
5. 追溯显示结构连接，位宽为端点的声明宽度。静态切片和等宽拼接会过滤无关位段，不推断逻辑值、条件成立或仿真时序。未知模块按黑盒显示。复杂表达式、动态选择和未接端口可能停止追溯。命令限时 60 秒，输出上限 64 MiB，追溯最多 24 跳、500 条边。工具不可用或超限时保留静态层次和原有追溯。

## 语言服务

每个可信的本地或原生远端工程根按需启动一个 Verilog/SystemVerilog 主语言服务器。One HDL 另外使用一个共享进程为层次视图提供结构数据。VHDL 使用内置静态导航。

- `OneHDL.languageServices.backend` 默认值为 `auto`，优先查找 `slang-server`，未找到时使用 Verible LS。选择 `slang` 或 `verible` 可锁定后端。服务不可用时保留内置导航。用 Doctor 查看所选服务、路径和状态。
- `OneHDL.languageServices.slangServerPath` 填写包含 `slang-server` 的目录，留空时优先使用内置或已验证的缓存版本，其次查找 PATH。工程参数由服务器读取 [Slang 配置](https://hudson-trading.github.io/slang-server/start/config/)，本扩展不会自动把 XPR 或 verible.filelist 转成 Slang 配置。
- Slang 服务运行时暂停自动启用的 `slang` 命令行保存检查。显式设置 `OneHDL.validation.slang.enabled` 为 true 可同时运行两者。格式化仍使用 Verible，SV 工程树仍使用现有静态索引。

- Verible：定义、引用、大纲及带 `Verible` 来源的诊断；支持程度以原生后端为准，
  不承诺完整 UVM 语义、hover 或 SV rename。
- 项目库可映射到 `../shared` 等外部目录，允许只读导航；rename 的原始结果若包含
  任意外根目标或创建/删除/重命名文件的资源操作，则整次拒绝，不返回部分编辑。
  跨根或共享库重命名需手动处理。
- 工作区文件创建、删除和重命名事件只发给所属根的服务器；跨根移动在旧路径或
  新路径属于该根时保留对应条目，不发送空事件。
- LSP 的全文、选区和输入时格式化 feature 均不注册，标准格式化继续由 M2 协调器负责。
- 禁用服务、移除根目录或退出扩展时清理客户端、诊断和进程；异常退出最多自动重启
  一次，之后使用 `One HDL: Restart Language Services` 显式恢复。
- 该重启命令作用于当前编辑器所属根；没有所属根时重启已打开文档对应的全部根。
  Doctor 日志及返回报告包含每根状态、工具路径、PID、重启次数、后端能力、标准库
  配置路径及实际注册的格式化 feature 列表。

Verible 模式下，修改本根的 `verible.filelist` 或 `.rules.verible_lint` 会重启该根的 Verible LS。
初始化最多等待 15 秒；`tools.timeoutMs` 仅用于格式化，不用于长期运行的服务器。

虚拟工作区仍可使用三语言编辑和内置 VHDL 导航。Verible 只注册
到本地文件、未保存缓冲区和原生远端 host；仓库差异视图或虚拟文件系统不会因
标准格式化命令启动外部工具。WSL、SSH 和 Dev Container 中使用
`vscode-remote`/`file` 的扩展宿主不受此限制。

## Verible

使用平台包时可以留空。若要覆盖内置 Verible，可将 `OneHDL.verible.path` 设为本地可执行文件所在的目录。

```json
{
  "OneHDL.verible.path": "C:\\Tools\\verible\\bin"
}
```

该目录必须包含 `verible-verilog-format.exe`（Windows）或
`verible-verilog-format`（Linux/macOS）。留空时优先使用内置或已验证的工具，再搜索 `PATH`。配置的目录
无效时 Doctor 会直接报告，不会静默改用其他版本，也不会联网下载。

当前开发验收使用固定 release `v0.0-4298-g085eef05`。扩展从 stdin 读取
编辑器当前缓冲区，以原文件名作为诊断提示，并将文档目录设为工作目录。它会
向上查找 `.rules.verible_format`，也可通过 `OneHDL.verible.formatArgs`
传入独立 argv 参数。调用使用 `shell: false` 和
`--failsafe_success=false`；Verible 非零退出不会改写文档。

`verible.formatArgs` 只接受登记过的格式化 style flags。flag 值可写成
`--column_limit=120`，也允许已识别取值 flag 的两个数组项
`["--column_limit", "120"]`；flagfile 同样支持
`["--flagfile", "path/to/file"]` 或 `["--flagfile=path/to/file"]`。
裸文件路径、`-`、`--`、`--inplace`、`--lines`、诊断 dump、stdin 文件名、
failsafe 和编辑器控制的换行/缩进 flag 会被拒绝。规则文件由扩展读取并展开，
文件路径不会交给 Verible 解析。每行仅支持一个 `--flag=value` 或布尔 `--flag`，
以及空行和整行 `#` 注释；不解析 shell 引号、行尾注释或独立值。
嵌套 flagfile、未知 flag、`--version`/`--help` 和写盘参数会使整个请求失败，
所有规则文件合计最多 64 KiB。相对路径以文档工作目录为基准，路径可包含空格。
规则内容与直接参数使用相同的样式允许列表；argv 尾部仍追加 `--inplace=false`。

格式化超时由 `OneHDL.tools.timeoutMs` 控制，默认 10000 ms。一次请求的
时限包含等待格式化 slot 和执行时间；同一时间最多运行两个格式化任务。

## 格式化行为

- `Format Document` 用于三语言全文格式化。
- `Format Selection` 只用于 Verilog/SystemVerilog，选择按完整行转换为
  inclusive 1-based Verible 行范围；结束位置位于下一行第 0 列时不包含该行。
- 选区范围外内容若被改变，扩展拒绝应用结果并提示改用全文格式化。
- 空文档不启动进程；非空输入返回空输出时拒绝编辑。
- 保留文件 BOM、原行尾风格和末尾换行。VS Code 将 BOM 作为文档编码元数据
  存取，格式化只产生最小文本编辑。
- `FormattingOptions.tabSize` 映射为 Verible `indentation_spaces`。Verible
  只生成空格缩进，因此 `insertSpaces=false` 也保守输出空格，避免改写字符串
  续行或注释内部的前导空白。
- 工具缺失、语法错误、超时、取消、崩溃、输出超过 32 MiB、选区越界或文档
  版本变化时保留原文。

## 设置

| 设置 | 默认值 | 用途 |
|---|---:|---|
| `OneHDL.verible.path` | 空 | `verible-verilog-format` 所在目录 |
| `OneHDL.verible.formatArgs` | `[]` | 独立传入的 Verible 格式化参数 |
| `OneHDL.verible.serverArgs` | `[]` | Verible LS 的独立 argv 参数 |
| `OneHDL.languageServices.backend` | `auto` | 按根选择 auto、slang 或 verible |
| `OneHDL.languageServices.slangServerPath` | 空 | 包含 slang-server 的目录 |
| `OneHDL.languageServices.enabled` | `true` | 按根懒启动语言服务 |
| `OneHDL.tools.timeoutMs` | `10000` | 排队与执行的总超时 |
| `OneHDL.project.exclude` | `[]` | 工程发现额外排除的相对路径或 glob |
| `OneHDL.waveform.livePreviewDelayMs` | `180` | JWave live preview 更新延迟 |
| `OneHDL.waveform.skin` | `auto` | WaveDrom 版式宽度；颜色始终跟随 VSCode 主题 |

## 开发与检查

开发使用 Node.js 24、pnpm 11.25.0、Rust、C 编译器、Python 3 和 VS Code。克隆仓库后先进行源码检查。

```sh
git submodule update --init core
pnpm install --frozen-lockfile
pnpm run build:core
pnpm run check:source
```

`check:source` 执行类型、扩展清单和单元测试。完整回归需要原生工具和 VS Code 宿主。推送 `main` 或提交 PR 会触发回归。推送 `main`、手动运行 verify 或推送与清单匹配的版本标签（如 `v1.0.0`）会额外生成平台包。标签推送在三平台通过验收后自动发布 GitHub 预发布版。

[开发与贡献](https://github.com/Chaleyu/vscode-one-hdl/blob/main/CONTRIBUTING.md) · [构建说明](https://github.com/Chaleyu/vscode-one-hdl/blob/main/docs/ci-release.md)

开发目录中的真实 Verible 测试和集成宿主默认查找固定研究工具目录。也可用
`VERIBLE_FORMAT_EXECUTABLE` 或 `HDL_INTEGRATION_VERIBLE_DIR` 指定等价工具。
`test` 包含类型检查、清单/grammar/snippets、ToolRunner 真实子进程树、文本
编辑、并发 gate、真实 Verible/VHDL 工程解析、多层次/歧义/取消测试、真实
VHDL worker 和 TextMate 回归。
`test:integration` 使用本机 VS Code 扩展宿主。
`test:generation` 运行真实 Verible/VHDL-LS 生成语料和纯迁移预览断言；
`test:generation-host` 在独立的多根 VS Code 宿主中检查按根声明隔离、dirty 源拒绝、
untitled 预览、客户端剪贴板复制、目标编辑器捕获与单步 Undo、源/目标变化拒绝、
显式 exclusive 保存、取消、已有文件不变与任务不执行。
`test:waveform` 校验 typed Webview 消息边界；`test:waveform-host` 在真实扩展宿主和
Webview 中检查底部 WebviewView、非空 SVG、活动文档绑定、双文档 live 隔离、
内置 JSON formatter、安全 quick fix、恶意标签过滤、真实 canvas PNG 签名与尺寸、
SVG 文件、exclusive 覆盖保护、skin、light/dark/high-contrast 自动重绘、开关
Panel 后会话保留与恢复，以及复制操作的焦点和结果处理。
工程回归专门覆盖真实 Verible SV CST、UTF-8 源位置、VHDL 跨文件 architecture、
显式 library/architecture、glob/junction 边界、深层与循环 filelist、重名 top、
Manager 取消、完成通知以及“初次 3 文件、增量 1 文件”的实际索引调用计数。
`test:lsp` 在多根和受限宿主里检查语言服务、导航、诊断、清理和崩溃恢复。CI 从固定清单准备当前平台的原生工具，安装后再分别测试内置工具和外部路径覆盖。
将 `HDL_LSP_VSIX` 设为最终包绝对路径后运行 `node scripts/run-lsp-tests.mjs`，
会先安装至隔离目录，再从已安装扩展执行同一组用例，避免开发目录依赖掩盖漏包。
客户端固定 `vscode-languageclient 9.0.1`，通过 esbuild 打入独立 LSP 模块；
构建拒绝任何未打包的第三方 runtime import，完整依赖许可证随 VSIX 分发。

## 第三方资源

内置工具的版本、来源和 SHA-256 见包内 `resources/embedded-tools/provenance.json`，许可证随附在同一目录。

文本 grammar、snippets、行配置和 VHDL formatter 的来源 commit、归档
SHA-256、文件 SHA-256、修改说明和许可证记录在
`third_party/PROVENANCE.json` 与 `THIRD_PARTY_NOTICES.md`。VHDL 固定使用
g2384/VHDLFormatter `v2.8` commit
`f199f14308f7c0270f06087177417b6c3c2be4ef`；worker 与未经修改的 vendor
JavaScript 均进入 VSIX。
