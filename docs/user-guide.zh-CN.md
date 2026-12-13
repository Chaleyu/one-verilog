# One HDL 用户指南

[1.0.0 migration, support and rollback / 迁移、支持范围与回滚](https://github.com/Chaleyu/vscode-one-hdl/blob/v1.0.0/docs/release-1.0.0.md) · Remote SSH / WSL validation pending

> 0.3.0 起：VHDL 支持语法高亮、语言配置/片段、静态大纲/定义/悬停/补全和工程层次；VHDL-LS、VHDL 格式化、生成和校验仍未恢复。

自 0.7.0 起，扩展 ID 从 `chale.one-verilog` 改为 `chale.one-hdl`。VS Code 会将它识别为新扩展。请先禁用旧版，再安装 **One HDL**。将用户设置、工作区设置、快捷键和任务中的 `OneVerilog.` 前缀改为 `OneHDL.`，保留后面的键名，例如 `OneHDL.verible.path` 和 `OneHDL.doctor`。扩展不会自动修改这些文件。

新扩展使用独立的工作区状态和工具缓存。请按需重新打开 Vivado 工程、选择顶层并重建诊断基线。

在可信工程中，One HDL 与 Zed 共用的 [Rust 后端](https://github.com/Chaleyu/one-hdl-core) 使用 Tree-sitter 增量解析已打开的 Verilog 和 SystemVerilog 文件。层次视图可预览未保存的模块和实例。遇到语法错误、条件编译、包含指令或后端不可用时，视图沿用已保存的索引。编译和重构仍使用工程数据，Slang 负责语义分析和实例展开，Verible 负责格式化。

新增管脚表工作流见 [管脚检查](pincheck.zh-CN.md)。

## 共享工程与结构导航

- 在已信任工作区打开源文件，执行 **One HDL · 查看共享工程与依赖关系**（`OneHDL.core.report`），选择 `design` 或 `simulation`。XPR 按文件集区分顶层、仿真文件、宏和包含目录。旧绑定请先重新打开 XPR。
- JSON 报告展示输入摘要、文档版本、依赖边、歧义候选和受影响文件。`partial` 表示存在缺失、歧义、超限或语法等问题，请查阅 `issues`。`comparison` 仅对照已保存模块的名称和位置，忽略打开的文档。报告不会改写源文件。
- 把光标放到例化的模块类型上，用 **跳转到结构定义**（`OneHDL.core.definition`）定位声明，或用 **查找结构引用**（`OneHDL.core.references`）查看例化处。两条命令使用设计输入，仿真专用源码可通过仿真报告查看。宏展开和参数化实例以 Slang 编译结果为准。
- `OneHDL.doctor` 记录 Core 状态、进程号、待处理请求与回退原因。连接中断时依次等待 1、2、4 秒，重连后仅同步当前打开文档。单次结构请求超时只撤回相应文档的实时预览。修复安装或路径后执行 **重启共享后端**（`OneHDL.core.restart`）。受限工作区不会启动 Core。

## 1.0.0 编译证据与编辑保护

1. 在可信工程中预览 Slang 输入，再运行实例展开。执行 **One HDL · 查看 Slang 编译证据**（`OneHDL.slang.evidence`），查看该次编译的工具版本、参数、有序源文件、实际依赖摘要、诊断、实例路径和参数值。`comparison` 对照当前 Core 目标，单列散列不一致和只出现在一端的文件。自选清单与工程输入可能不同。报告是打开时的快照，编辑后需重新获取。分享前检查参数和本地路径。
2. 使用安全重命名或新增端口前，先保存源文件，确保 Slang CLI 可用。扩展在临时目录中严格编译当前输入和拟议结果。重命名模块或接口时，例化位置还必须和 Core 候选一致。检查预览后再确认。文件变更、条件宏、截断或歧义都可能阻止操作。独立的编辑检查使用工程仿真输入，不沿用浏览时选过的任意清单。
3. 编辑应用于 VS Code 缓冲区，扩展复核实际文本并重编译。保存或再次编辑前可使用 **撤销上一次 HDL 重命名**。若应用后复核失败，请先检查缓冲区，必要时使用编辑器撤销。新增端口仅修改声明，实例如何连线需人工复核。
4. 运行受影响测试时，选择列表会显示依赖路径。遇到动态 UVM、宏或图不完整时，候选范围扩大到已识别的测试平台，保留待测记录。手动补充运行动态测试。确认任务后先编译再仿真，结果入口仅展示本轮新建或更新的 VCD/FST。

## 环境要求与验证范围

1.0.0 要求 VS Code 1.147.0 或更新版本。支持的平台包见[构建说明](https://github.com/Chaleyu/vscode-one-hdl/blob/main/docs/ci-release.md)。远端、商业工具和原生对话框的行为需要在目标环境中单独验证。

原生工具只在可信的本地工作区或原生远程工作区中运行。受限工作区仍可编辑语法、使用片段、内置源码导航、VHDL 工程分析，但不会运行原生格式化器、语言服务器、SV 原生工程索引或校验后端。固定工具安装是一个独立的显式全局操作；安装过程会执行版本探测，因此执行前应检查列出的来源和哈希。虚拟工作区保留基础编辑和内置 VHDL 导航，不启动原生语言服务器。

固定工具清单包含多个平台资产，但资产存在不等于平台已被验收。只有对应宿主和完整工作流都经过测试，才能把该平台写成已验证。

## 0.3.0 新增操作

- **跳到配对关键字**：Verilog/SV 光标在 `begin/end` 等 17 组块关键字时高亮配对；双击跳到另一端。命令面板 `One HDL: 跳到配对关键字`。
- **层次导航**：`跳到父模块/实体`、`跳到子模块/实体`、`循环层次导航`，结果来自静态索引，跨文件打开。
- **七段式格式化**：`One HDL: 七段式格式化 HDL`；端口 6 列、信号 5 列、参数 4 列、例化映射 7 列，always/generate 缩进，顶层关键字顶格。
- **XDC/Tcl/SDC 格式化**：`One HDL: 格式化 XDC/Tcl 块`，或直接使用文档格式化；保留 `#` 注释，按块缩进并对齐续行/`-dict`。
- **厂商约束生成**：`One HDL: 生成厂商约束`，从当前顶层端口和工程 XDC 生成 Xilinx/Altera/Anlogic/Pango/Microchip 预览。
- **内置静态规则**：`One HDL: 运行内置静态规则` 检查当前 Verilog/SV 文件，问题写入 Problems；可清除。

## 安装扩展

1. 从 [GitHub 预发布页](https://github.com/Chaleyu/vscode-one-hdl/releases/tag/v1.0.0) 下载 VSIX 和同名 `.sha256` 文件，核对摘要。按扩展宿主选择 `darwin-arm64`、`win32-x64` 或 `linux-x64`（glibc）。远程工作区按远端平台选择。
2. 在 VS Code 打开**扩展**视图，打开更多操作菜单，选择**从 VSIX 安装**，然后选中文件。
3. 如果 VS Code 提示重新加载或列表仍显示旧名称，运行 **开发人员: 重新加载窗口**（Developer: Reload Window）。在扩展列表搜索 `@id:chale.one-hdl`，核对 **One HDL** 名称和版本。
4. 打开本地或远程 HDL 工作区，并在使用原生工具前信任该工作区。
5. 运行 **One HDL: Doctor** 和 **One HDL: Show Log**。Doctor 会显示宿主、工作区信任状态、Verible 状态、语言服务报告、工程报告和工具缓存预览。

也可以在终端执行：

```powershell
code --install-extension .\one-hdl-1.0.0-win32-x64.vsix
```

请把路径换成实际构建并安装的 VSIX。扩展不需要账号、API key 或后台云服务。

离线安装时，将 VSIX 复制到测试机后执行上述步骤即可。插件内含界面资源、WaveDrom、Verible 语言客户端和 XLSX 解析依赖，无需另外安装 Node.js、pnpm 或 Python。

平台包内置 Verible、Slang CLI 和 slang-server。Vivado 与其他外部编译器需自行安装。只有显式执行工具安装命令才会下载工具；激活插件不会自动下载。管脚检查的 Check／Prepare 不运行 Vivado，Query／Run 需要已安装的 Vivado 和可信工作区。

## 文件类型与基础编辑

| 文件 | VS Code 语言 ID | 主要行为 |
|---|---|---|
| `.v`、`.vh`、`.vl` | `verilog` | 语法高亮、注释与括号编辑、折叠、片段 |
| `.sv`、`.svh` | `systemverilog` | 语法高亮、注释与括号编辑、折叠、片段 |
| `.vhd`、`.vhdl` | `vhdl` | 语法高亮、配置/片段、静态大纲/导航/补全 |
| `.jwave` | `json` | 严格 WaveJSON 风格 JSON 编辑、schema 帮助、诊断、内置 JSON 格式化、波形预览 |
| `.tcl`、`.xdc`、`.sdc` | `tcl`、`xdc`、`sdc` | Vivado 功能启用时提供命令、选项补全与悬停 |
| `.ucf` | `ucf` | UCF 转 XDC 预览和显式保存流程；不提供专用 UCF grammar |

Verilog 和 SystemVerilog 使用 `//` 与 `/* ... */` 注释，VHDL 使用 `--`。语言配置包含常用括号对、自动闭合、选区包裹和 region 折叠。

片段通过普通 IntelliSense 出现。常用前缀包括 `module`、`paramod`、`interface`、`package`、`class`、`always_ff`、`always_comb`、`assert`、`entity`、`architecture`、`vhdl-design`、`process`、`generate` 和 `port map`。

普通 `.json` 和 `.json5` 文件不会进入波形流程，请把波形源文件改为 `.jwave`。**Create SPI Wave Template** 会创建一个可编辑的未命名 JSON 示例。使用波形预览或生成 SVA 前，先把它保存为 `.jwave` 文件。

## 配置外部工具

首次使用时，扩展按需解压 Slang CLI 12.2.0、slang-server 0.3.1 和 Verible v0.0-4298-g085eef05，检查 SHA-256、可执行架构和版本。缓存属于当前扩展宿主。激活时不会联网下载。

如果需要手动安装固定工具，可按以下步骤操作。

1. 运行 **One HDL: Install Fixed Tools**。
2. 在可多选列表中选择需要的工具。
3. 检查显示的平台、来源 URL 和 SHA-256，然后确认安装。
4. 等待下载、压缩包校验、解压和版本探测完成。
5. 运行 **One HDL: Show Tool Cache Status** 和 **One HDL: Doctor**。

也可以自行安装兼容工具：

```json
{
  "OneHDL.verible.path": "C:\\Tools\\verible\\bin",
  "OneHDL.languageServices.slangServerPath": "C:\\Tools\\slang-server",
  "OneHDL.validation.slang.path": "C:\\Tools\\slang\\slang.exe"
}
```

配置路径优先。服务器和 Verible 使用可执行文件所在的目录，Slang CLI 使用可执行文件或目录。留空时先用已验证的缓存或内置工具，再搜索 PATH。显式路径无效时不会改用同一工具的其他版本。选择 auto 时，Slang 服务不可用可改用 Verible LS。

## 格式化 HDL 文档

使用 VS Code 标准的 **Format Document**。三种 HDL 语言由本扩展提供唯一的格式化器，因此不需要额外的快捷键。

- Verilog 与 SystemVerilog 使用 `verible-verilog-format`。
- VHDL 使用打包在扩展内的 g2384 VHDLFormatter worker，不需要网络。
- **Format Selection** 只适用于 Verilog 和 SystemVerilog。请选择完整行；如果选区结束在下一行第 0 列，不会包含下一行。
- 如果 Verible 改动了选区之外的内容，扩展会拒绝这次编辑，此时改用 **Format Document**。

格式化器读取当前编辑器缓冲区，包括未保存内容，不会把源文件写回磁盘。它保留文档编码中的 BOM 元数据和原行尾风格。空输入、工具输出为空、工具失败、语法失败、超时、取消或文档版本变化时，都不会产生编辑。

Verible 根据 VS Code 的格式化选项得到缩进宽度，但即使 `insertSpaces` 为 false 仍会输出空格。这样可避免误改字符串或注释内部的空白。

`OneHDL.verible.formatArgs` 接受字符串数组和安全展开的 Verible 样式 flagfile。它会拒绝 shell 文本、源文件注入、原地编辑、行选择、诊断 dump、元参数、嵌套 flagfile、未知参数和超限文件。源文件和行范围始终由扩展控制。

可以启用 VS Code 常规的 **Editor: Format On Save**。扩展没有另一套保存时格式化设置。

## 0.5.9 语义导航、重命名与选测

在受信任的本地工程里，从命令面板搜索 `One HDL`。同名模块或类可以先通过文件路径和包名区分。

### 查看宏、类与 UVM Factory

1. 保存工程文件，运行 **预览 Slang 编译输入**。选择工程、XPR 或 filelist，核对源文件顺序、宏和 include 目录。配置文件无需落盘。
2. 运行 **预览 Slang 宏展开结果**。Slang CLI 使用同一份输入执行预处理，输出带源文件标记的只读 SV 文档。可检查嵌套宏、默认参数、标识符拼接及条件分支。输入改动后需要重新生成预览。
3. 执行 Slang 实例展开，再运行 **浏览 SV 符号、类层次与引用**。先选符号，再选一行跳到声明、包成员、modport 方向、基类、派生类、基类成员或编译器记录的引用。类关系按一次编译中的符号身份关联。未实例化的模板可能缺少成员，找不到的动态调用不做推断。结果超过 5 万个符号或 10 万条引用时会提示截断。
4. 用 **查找 UVM Factory 注册与创建位置** 搜索类名。可查看 `uvm_component_utils`、`uvm_object_param_utils`、registry 类型、`type_id::create`、常见 override 和 `run_test("名称")` 的源码位置。扫描范围包括根内的编译输入、工程索引中的 SV 头文件和已展开符号的源文件。尚未编译时可查看源码候选，编译后还会列出匹配的类声明。未激活分支也可能出现在源码候选中，实际 Factory 选择取决于仿真运行时的配置和上下文。

### 安全重命名与撤销

将光标置于 Verilog 或 SystemVerilog 声明或可唯一解析的引用上，执行 **预览安全 HDL 重命名**。检查各文件的行号及引用，再确认应用。编辑合并为一个 VS Code 工作区编辑，由你决定何时保存。名称冲突、宏生成、歧义、隐式端口绑定、索引截断或跨根输入会阻止操作。范围限于当前工程索引可见的文件。

**撤销上一次 HDL 重命名** 会检查目标文件是否仍与应用后的内容一致。每个工程根在本次会话中保留最近一次操作。修改过文件时，命令会停止，避免覆盖后续工作。也可以直接使用 VS Code 的撤销操作。

### 根据保存的修改运行测试

保存文件后，执行 **运行受保存修改影响的测试**。扩展按工程根累计本次会话内保存过的 HDL 文件，结合静态实例关系、直接写出文件名的 include 和 `包名::成员` 引用筛选候选。一个测试受多个文件影响时只列一次。文件级依赖会包含保守候选，动态生成的依赖可能遗漏。

勾选一个或多个 Verilog/SystemVerilog 测试平台。逐个查看任务预览并确认执行。编译、展开或仿真失败、取消或缺少退出码时，后续步骤停止。零退出码只说明工具正常退出，仍需核对仿真断言与日志。保存本身不会启动任务。使用 **清空已保存的 HDL 修改列表** 开始下一轮，文件内容不受影响。只检查当前文件时可继续使用 **运行受影响测试平台**。

### 查看仿真结果

**查看仿真结果** 保留每个工程根最近一次执行的测试批次。选中编译或仿真步骤可查看输出，选中错误可跳到根内源文件。Icarus 的 `ERROR:` 和 `FATAL:` 即使返回码为 0 也会阻止后续执行。源码编辑后，旧诊断会清除。每个步骤的时间上限为 10 分钟，输出上限为 8 MiB。工具会在工程目录下创建仿真产物，请先核对任务预览。

在测试平台里启用波形导出，例如 `$dumpfile("trace.vcd"); $dumpvars(0, tb);`。测试结果会列出执行前后新增或变更的 VCD 和 FST 文件。点击波形条目打开预览。预览最多显示前 64 路、1,000 个时间点，总计最多 8,192 个采样格。数据较大时会减少时间点并提示截断，原文件不变。如果文件已被下一轮覆盖，扩展会拒绝打开旧链接。扫描限当前工程根内的 1,000 个波形文件，其他程序同一时间改动的文件也可能列入。

已保存文件的所有关联测试均已执行并通过时，扩展会移除这条待测记录。取消、失败或只运行部分关联测试会保留待测记录。依赖缓存按工程根隔离，未变化的文件复用已解析的依赖关系。

## 使用 Slang 实例层次和追溯

1. 在可信工程中使用匹配平台的离线包，默认无需配置。要使用本地 CLI，请把 `OneHDL.validation.slang.path` 设为可执行文件或其目录。实例分析按需启动 CLI，独立于常驻的 `slang-server`。本版验证了 CLI 12.2 和服务器 0.3.1。
2. 在资源管理器的 **One HDL** 视图运行 **预览 Slang 编译输入**。可打开 XPR 选择设计或仿真，也可打开单个 .f 或 .fl 清单或选择当前索引。核对源文件顺序、头文件路径、宏、顶层、排除项和现有配置。嵌套 `-F` 内容相对清单目录，`-f` 内容相对工程根。
3. 若要将输入交给语言服务器，在预览页运行 **从预览创建 Slang 配置**。只新建 `.slang/server.json` 和 `.slang/one-hdl/project.f`。已有文件请自行对照预览合并。Doctor 中的构建路径确认只代表服务报告了该路径。
4. 保存源文件，运行 **展开 Slang 实例层次**。可跳过上一步直接使用预览输入。点击节点定位例化，使用节点操作跳转到定义、父实例或追溯信号。展开后也可点击编辑器端口箭头，有多个实例时需选择路径。输入变化后重新预览并展开。
5. 追溯显示结构连接，位宽为端点的声明宽度。静态切片和等宽拼接会过滤无关位段，不推断逻辑值、条件成立或仿真时序。未知模块按黑盒显示。复杂表达式、动态选择和未接端口可能停止追溯。命令限时 60 秒，输出上限 64 MiB，追溯最多 24 跳、500 条边。工具不可用或超限时保留静态层次和原有追溯。

## 语言服务与导航

每个可信的本地或原生远端工程根按需启动一个 Verilog/SystemVerilog 主语言服务器。One HDL 另用独立进程为层次视图提供结构数据。VHDL 使用内置静态导航。

- `OneHDL.languageServices.backend` 默认值为 `auto`，优先查找 `slang-server`，未找到时使用 Verible LS。选择 `slang` 或 `verible` 可锁定后端。服务不可用时保留内置导航。用 Doctor 查看所选服务、路径和状态。
- `OneHDL.languageServices.slangServerPath` 填写包含 `slang-server` 的目录，留空时优先使用内置或已验证的缓存版本，其次查找 PATH。工程参数由服务器读取 [Slang 配置](https://hudson-trading.github.io/slang-server/start/config/)，本扩展不会自动把 XPR 或 verible.filelist 转成 Slang 配置。
- Slang 服务运行时暂停自动启用的 `slang` 命令行保存检查。显式设置 `OneHDL.validation.slang.enabled` 为 true 可同时运行两者。格式化仍使用 Verible，SV 工程树仍使用现有静态索引。

在目标根中打开 HDL 文档后，使用 VS Code 常规的转到定义和悬停。内置源码导航无需外部工具或手写工程清单，支持普通文件夹内未打开的模块/entity、端口、参数和局部声明，并显示声明及相邻注释。未保存的修改也会更新结果；不同工作区根的同名模块不会混用。受限工作区中也可使用这项只读功能。

内置导航保留同名候选，不对歧义任意选择目标；它不执行预处理、宏展开或完整语义 elaboration。单文件只解析该文档，工程索引每个文件最多 2 MiB、每根最多 5,000 个文件及 32 MiB 源码，超限信息写入日志。原生语言服务的有效结果优先；引用、大纲、语义补全与重命名仍以服务器公布的能力为准。

本地补全现在覆盖 Verilog/SystemVerilog 的 module/interface/program、当前作用域的端口、信号、参数、实例、类型、函数和任务；在 `.` 后补全 interface/modport/实例成员，在 `::` 后补全 package 成员（含 export 别名）。hover 会额外显示声明维度、实例参数覆盖；绑定 `.xpr` 后，顶层端口的 Ctrl+click 可跳到 XDC，hover 显示 `PACKAGE_PIN`、`IOSTANDARD` 和 `create_clock`。建议展示实际声明，不自动生成例化或执行 elaboration；同名来源分别保留。注释、字符串、宏指令、数字/时间字面量和未解析的限定符处不提供猜测。`.` 和 `:` 是额外触发字符。补全列表出现后，Tab 接受行为由 VS Code 的 `editor.tabCompletion` 与 suggest 设置控制，扩展不覆盖编辑器 Tab。服务器未提供补全时使用内置补全。

- Verible 按其自身能力提供定义、引用、文档符号和诊断。高级 UVM 语义、hover 和 SystemVerilog rename 不做保证。
- 如果服务器返回所属工作区根之外的编辑，或者包含文件资源操作，整个重命名会被拒绝。外部共享库仍可只读导航，修改时请手工处理。

修改工具路径、服务器参数，或语言服务器无法恢复时，运行 **One HDL: Restart Language Services**。存在活动编辑器时只重启该编辑器所属根；没有根绑定时重启已打开文档对应的服务。

在资源级设置中关闭 `OneHDL.languageServices.enabled` 会停止该根的语言客户端。只要各自的限制允许，工程编辑和内置 VHDL 导航仍然可用。

## Copilot Chat 工程上下文

安装并启用 GitHub Copilot Chat 后，扩展注册只读 Language Model Tool `one_hdl_project_context`，工具引用名为 `projectContext`。在 Copilot Chat 的 Agent/工具模式中可输入 `#projectContext` 让模型读取当前 HDL 根、top、声明端口/参数/实例、静态层级和编译上下文；也可让 Agent 按任务自行调用。工具只读、有限额，不启动外部进程；没有可用工程根或存在多根歧义时返回说明文本，而不是猜测。

这不是 Copilot 的 inline Tab 补全，也不会接管或修改 Copilot 的 ghost text。扩展不实现 `vscode.lm` 生成的 inline completion；Copilot 自身的 Tab 建议仍由 Copilot 控制。详见 [Copilot Chat 工程上下文](copilot-chat.md)。

## 工程树与 XPR 层级

资源管理器中的 **One HDL** 是统一的工程树。单根工作区直接显示分组，多根工作区先显示工程名。绑定 Vivado `.xpr` 后按文件集组织。

- **设计源** 包含顶层、子实例、头文件和其他设计文件。实例行显示 `实例名 : 模块名` 与定义文件名。右键已解析的模块或实例可设置顶层。
- **约束** 列出工程中的 `.xdc`、`.sdc` 和 `.ucf` 文件。
- **仿真源** 按 `sim_1` 等仿真文件集分组。

没有 XPR 时，**设计源** 来自源码索引。可信工作区中先预览编译输入，再展开 Slang 实例。对应分组标记为 **Slang**，在原处展示真实实例。展开 **信号** 并选择追溯，连接结果显示在同一分组。通过更多操作菜单中的 **查看静态层次** 和 **显示设计层次** 对照两种结果。编辑 HDL 输入后，编译结果失效，重新预览和展开才能再次使用。

在树中选中节点按 **F7** 跳到对应源文件/实例行；切换编辑器时树会自动定位到对应文件节点，且不改变编辑器的横向滚动。实例 tooltip 显示参数覆盖和连接；IP、netlist、Block Design 为 opaque 节点，conditional/generate 候选使用灰色图标。 未激活的 `ifdef` 分支会以灰色 `[inactive ifdef]` 幽灵节点保留在层级中，active 分支仍来自源码/CST；宏值来自 `.xpr`、filelist 或工程配置。幽灵节点只用于阅读，不参与 elaboration。

## 信号追溯与端口箭头

Verilog/SystemVerilog 例化的 `.port(signal)` 旁显示方向 inlay hint：输入 `←`、输出 `→`、inout `↔`；参数覆盖旁显示 `●`。提示可点击，打开跨层信号追溯面板；也可以通过 **One HDL: Show Signal Trace** 命令运行。设置 `OneHDL.signalTrace.inlayHints` 可关闭提示。详细边界见 [信号追溯](signal-trace.md)。

## 配置与浏览工程

点击 **One HDL** 工具栏的文件夹图标，按目录查看工程 HDL 文件及来源。点击树形图标返回设计层次。刷新图标重建当前工程索引。

工程发现优先使用原生配置：

- `verible.filelist` 选择 Verilog 和 SystemVerilog 源文件。
- `.f` 编译器 filelist 最多跟随 8 层嵌套 `-f` 或 `-F`，读取 `+incdir+` 或 `-I` 及 `+define+` 或 `-D`。
- `vhdl_ls.toml` 提供 VHDL library 文件集、依赖和 library 设置。
- 没有显式 filelist 或 library 选择时，扩展扫描根目录中的受支持 HDL 文件。

扫描会跳过 `.git`、`.hg`、`.svn`、`node_modules`、`build`、`dist`、`out`、`coverage`、`.cache`、配置的排除项和符号链接。发现 10,000 个源文件后停止，并明确标记结果已截断。

### 打开 Vivado `.xpr` 工程

打开（或保存）Vivado `.xpr` 时，扩展会在本地解析工程 XML，不会启动 Vivado：

- 如果 `.xpr` 所在目录还不是工作区根，扩展会把它加入当前多根工作区，并聚焦 **One HDL** 工程树。
- 工程 `DesignSrcs` 和 `SimulationSrcs` 中的 HDL 文件成为该根的显式源文件，优先级高于目录扫描；`Constrs` 中的 XDC 只记录，不参与 HDL 语法索引。
- 工程的 `TopModule` 用于确定设计顶层，仿真文件集中的测试平台归入仿真源。
- `$PPRDIR`、`$PSRCDIR`、`$PGENDIR` 会被解析为实际路径；未知变量会保留诊断并跳过对应条目。
- `TopModule` 在索引完成后写为静态层次顶层；`IncludePath` 和 `VerilogDefines` 进入编译上下文。
- 同一工程内的重复文件会去重；工程目录之外的 HDL 引用仍会索引，但会提示来源在根外。

设置 `OneHDL.vivado.autoOpenProject` 为 `false` 可关闭自动解析。仍可用 **Open Vivado Project** 手动执行，或用 **Clear Vivado Project Binding** 回到原生 filelist 和目录扫描。工程文件本身不会被修改，也不会生成 `verible.filelist` 或 `vhdl_ls.toml`。

运行 **One HDL: Initialize Project Configuration** 可以预览 `verible.filelist` 和 `vhdl_ls.toml` 的内容。预览打开为未命名文档，扩展不会覆盖已有文件，也不会主动保存。确认后使用 VS Code 常规保存操作创建文件。

**Set Hierarchy Top** 为当前根选择和保存首选顶层声明，并把它排在模块树第一个根；其它未被例化的顶层模块仍会列出。**Clear Hierarchy Top** 清除选择。只有名称在根内唯一时才能安全复用；有重名时请通过 Quick Pick 选择具体声明，API 调用应使用声明 ID。

层次树是静态源码模型。它不预处理宏，不展开 generate 分支，不选择 VHDL configuration，不执行 elaboration，也不承诺跨语言绑定。无法确定的关系会显示为 unresolved、ambiguous、conditional 或 cycle，扩展不会猜测。

### 审计、编译数据库与测试影响

绑定 `.xpr` 后，命令面板提供以下只读命令：

- **Show Vivado Project Summary**：以 JSON 显示已绑定工程的源文件、约束、IP、Block Design、include/define 和诊断；生成目录中的源会标记为 generated。
- **Audit Vivado Project Drift**：对比 `.xpr` 记录与磁盘，列出缺失文件、根外文件、未加入工程的 HDL、重复/大小写冲突；只读，不启动 Vivado，不修改 `.xpr`。
- **Show Vivado Compile Database**：生成只读的编译数据库、filelist 和 Slang argv 片段，保留工程文件顺序、fileset、library、include、define、top 和 part；`.xdc`、`.xci`、`.bd` 不会冒充 HDL。
- **Show HDL Test Impact**：对当前源文件反向查找依赖它的 testbench，并显示最短依赖链；只使用静态实例关系，不把 unresolved/ambiguous 当作已解析。

### 安全重命名预览

**Preview Safe HDL Rename** 先要求目标声明能被导航解析器唯一确认，再生成跨文件预览。模块、interface、package、type、port、parameter、variable 等受支持；宏生成内容、同名歧义、function/task/struct field 等无法保守证明的目标会被拒绝。确认预览后才应用 `WorkspaceEdit`，不会自动保存；预览期间文件内容变化会中止应用。VHDL 重命名当前拒绝，不猜测。

## 生成 HDL 文本

在目标根中打开源文件，编辑器右键菜单提供 **Generate Instantiation** 和 **Copy Instantiation**。根内存在多个 module 或 entity 时，在 Quick Pick 中选择声明。

命令随后让你选择是否附带连接信号声明。附带时会生成信号类型需要的参数声明，采用显式连接的实际名称；切片、拼接等表达式不会被猜成变量。Verilog 实例输出使用可驱动的父级 net；VHDL 使用带声明区和 `begin` 的局部 block，便于整体插入并发语句区。Generate、Copy 和 Insert 使用相同的生成结果；API 未指定 `includeCompanionSignals` 时仍只生成例化。

**Generate Instantiation** 在源文件旁打开未命名预览，同时记录原编辑器、选区、文档版本和声明源文件哈希。修改源文件时按下面操作：

1. 审阅未命名预览。
2. 如果插入位置发生变化，回到原编辑器重新选择。
3. 在捕获的选区、目标文档或声明源文件变化之前，运行 **One HDL: Insert Instantiation Preview**，或点击提示中的 **Insert Preview**。
4. 插入后按一次 Undo 即可撤销。

插入只修改编辑器缓冲区，不会自动保存。目标编辑器关闭、版本变化、选区变化、声明源变化、预览关闭或所属根变化时都会拒绝插入。

**Copy Instantiation** 把生成文本写入 VS Code 客户端剪贴板，不编辑文件。**Generate Testbench** 打开可继续编辑的未命名骨架。**Generate Simulation Task** 打开未命名的 `.vscode/tasks.json` 预览：Verilog 和 SystemVerilog 使用 Icarus 编译并通过 `vvp` 运行，VHDL 使用 GHDL 分析、elaborate 和运行。

仿真任务复用工程的源文件顺序、原生 include、define 和 VHDL library 信息。工程上下文被截断或库归属不明确时会拒绝生成，避免漏掉必要输入。生成结果只是模板，扩展不会启动编译、仿真或任务运行器。

Windows GHDL 6.0.0 的命名库分析、elaborate 和运行已用含空格的源文件路径实测。中文源文件路径存在工具限制：分析成功后，GHDL 在后续阶段拒绝自身库索引中的 UTF-8 路径。此情形尚不能完成仿真。GHDL 校验器另已在 Windows x64、GHDL 6.0.0 的命名库场景下通过开发版与隔离安装版 VS Code 宿主验收，固定输入为 `8ed` 候选包的 `a3e491…69589`。其它平台仍未验收，该证据也不代表后续包自动通过。

生成预览在选择 **Save Generated File** 并完成保存对话框之前一直保持未命名。保存采用排他创建，已有目标不会被替换。生成使用静态索引；如果所选声明对应的源编辑器有未保存修改，命令会拒绝生成。

所有生成结果都依赖已解析的声明信息。缺少位宽、不支持的 SystemVerilog interface 或 modport 关系、宏派生端口、不受约束的 VHDL 类型和未知关联会显示诊断，扩展不会补齐猜测值。

可选的 **Migrate Configuration Preview** 只在执行时读取明确设置过的旧配置键，生成未命名 JSON 报告，不修改全局、工作区或工作区文件夹设置。

## 编辑与预览 JWave

波形功能只处理以 `.jwave` 结尾的文件。内容必须是严格 JSON，根对象包含 WaveJSON 风格的 `signal`、`assign` 或 `reg`。打包 schema 提供编辑器帮助，本扩展提供模型诊断。格式化复用 VS Code 内置 JSON formatter，不重复注册 JSON formatter。

诊断快速修复只处理可确定的语法问题：

- 删除开头的 BOM；
- 删除多余的末尾逗号；
- 在文件末尾补上可唯一确定的缺失闭合符。

不支持的 WaveJSON 成员和语义错误仍会保留为诊断。快速修复不会凭空补信号、数值或时序关系。

普通预览的操作步骤：

1. 打开 `.jwave` 文档，最好先保存。
2. 运行 **One HDL: Open Waveform Panel**，点击编辑器标题栏的 `pulse` 图标，或打开底部 **Waveform** Panel 视图。
3. 源码保持在上方编辑器，预览默认停靠底部 Panel。
4. 手动修改后使用刷新按钮，或开启 **Live** 自动重绘。延迟由 `OneHDL.waveform.livePreviewDelayMs` 控制。

预览跟随活动 `.jwave` 编辑器。切换到另一个 `.jwave` 时，Panel 重新绑定该文档；切换到非 JWave 文件时，保留上一次绑定。关闭 Panel 只隐藏预览并保留会话，再次执行命令可恢复。

命令、Panel 容器和入口统一使用 `pulse` 波形线图标。常用控件使用 VS Code 图标；PNG、SVG 和 SVA 等需要区分的操作保留短标签。控件具备悬停说明、无障碍名称、键盘焦点、busy 状态、Live 的按下状态和主题化禁用状态。

### 外观与导出

颜色跟随 VS Code 当前浅色、深色或高对比主题，主题变化时自动更新。没有单独的颜色主题选择器。`OneHDL.waveform.skin` 只改变 WaveDrom 版式宽度，不会覆盖主题配色。

渲染和导出的 SVG 会移除 WaveDrom 的白色底层矩形，因此 SVG 默认透明。Panel 预览以透明方式叠在 VS Code 表面上，线条和文字颜色来自当前主题。PNG 由 Webview 的真实 canvas 生成，会合成当前编辑器背景，因此是背景不透明的栅格图。

需要透明矢量文件时使用 **Export Waveform as SVG**，需要栅格图时使用 **Export Waveform as PNG**。复制图像按钮在真实用户点击后调用 Webview 剪贴板接口。导出必须经过保存对话框，并且不会覆盖已有文件。

需要独立编辑器标签页时，可以显式运行 **Open Waveform in Editor Tab**。普通入口仍保持底部 Panel。

## 从 JWave 生成 SVA

波形渲染和 SVA 生成是两个独立步骤。波形能渲染不代表协议关系正确，SystemVerilog 编译通过也不代表 property 表达了预期协议。

生成可审阅片段的步骤：

1. 保存并打开具有 `signal` 根节点的 `.jwave` 文档。
2. 运行 **One HDL: Generate SVA from Waveform**，或点击 Waveform Panel 中的 SVA 控件。
3. 在提示中填写时钟信号、边沿、正的整数 visual-tick 周期和整数相位。完整波形元数据或设置可以提供时钟与边沿，但命令不会猜测。
4. 波形使用 flexible timing operator 时，输入明确的有限 min..max 周期范围。界面可以显示视觉范围作为建议，但仍需确认。
5. 只有明确 reset 信号和高有效或低有效极性时，才启用并填写 reset。
6. 审阅未命名的 SystemVerilog 预览、诊断、来源映射和协议建议。
7. 如需落盘，运行 **Export SVA from Waveform** 并选择新的 `.sv` 路径。

只有完整的 `clock: {signal, edge}` 和 `reset: {signal, active}` 元数据会被采用，缺少的值不会推断。条件、properties、custom properties 和 extended configuration 等 WaveRenderSVA 可执行元数据会被保留用于诊断或直接拒绝，不会转换成永真断言。

默认输出是可嵌入的 properties 片段。模块包装和未知信号位宽属于 API 行为，需要显式声明；交互命令不会猜测模块接口。源版本检查、取消和排他创建可防止过期或已取消的生成写出文件。

## 同时运行多个校验后端

每个后端都有独立的启用开关、可执行路径和 argv 数组。启用一个后端不会关闭另一个。外部后端默认关闭；只要 `OneHDL.validation.verible.enabled` 不为 false，Verible 语言服务默认发布诊断。

在当前工作区根中启用工具，例如：

```json
{
  "OneHDL.validation.verible-syntax.enabled": true,
  "OneHDL.validation.xvlog.enabled": true,
  "OneHDL.validation.xvlog.path": "D:\\Xilinx\\Vivado\\bin",
  "OneHDL.validation.iverilog.enabled": true,
  "OneHDL.validation.iverilog.path": "C:\\Tools\\iverilog\\bin",
  "OneHDL.validation.slang.enabled": true,
  "OneHDL.validation.slang.path": "/opt/homebrew/bin/slang"
}
```

平台包内置 Slang。显式启用 `OneHDL.validation.slang.enabled` 即可与 Slang 服务并行校验。它使用与 Verible 相同的共享 filelist/include/define/top 编译计划。Slang 适合发现类型、参数、package/interface 和缺失模块等编译问题，不适合在工程上下文不完整时作为唯一诊断来源。

每个后端还接受字符串数组形式的 `.args`。参数以 argv 传递，不经过 shell。源文件、filelist、include、define 和 work library 来自共享工程编译计划。会重复选择这些输入的参数会被后端拒绝。

在 Windows 上，如果较长的 `xvlog` 命令会超过启动器预算，且源路径全部是 ASCII，校验会在一次编译单元中使用属于当前任务工作目录的 response file，并保持源文件顺序、include 路径和 define。真实的 500 文件 `xvlog` 运行验证了这条路径。如果超预算的源列表含非 ASCII 路径，后端会在启动前报告 `invalid-arguments`；它不会把列表拆成多个编译单元，也不会静默丢弃文件。Linux 校验保留一个完整 argv，不受 Windows response-file 限制；当前 Linux 合同测试覆盖 500 个 Unicode 参数，但不据此宣称已运行 Linux `xvlog`。这些限制属于具体后端和平台，不等于所有校验工具都不支持中文路径。

可用适配器如下：

| 后端 ID | 显示名称 | 语言 | 用途 | 当前证据 |
|---|---|---|---|---|
| `verible-syntax` | Verible Syntax | Verilog、SystemVerilog | 语法检查 | Windows x64 真实并发证据 |
| `verible-lint` | Verible Lint | Verilog、SystemVerilog | Lint | Windows x64 真实诊断证据 |
| `xvlog` | Vivado xvlog | Verilog、SystemVerilog | 仅编译 | Windows x64 Vivado 2026.1 与 2021.2 证据 |
| `vlog` | Questa/ModelSim vlog | Verilog、SystemVerilog | 仅编译 | 运行验收待完成 |
| `iverilog` | Icarus Verilog | Verilog、SystemVerilog | 仅编译 | Fedora Linux WSL 证据 |
| `verilator` | Verilator | Verilog、SystemVerilog | Lint | Fedora Linux 44 WSL，Verilator 5.052 真实核心 3/3；不宣称 VS Code 宿主或其它平台 |
| `slang` | Slang | Verilog、SystemVerilog | 仅编译 | macOS arm64 Slang 12.6.0 真实核心 2/2；Fedora Linux 44 WSL 12.6.0 旧核心/Remote-WSL 证据保留。CLI 12.2.0 已在 macOS arm64 的 VS Code 1.150.0 通过宿主验证 |
| `xvhdl` | Vivado xvhdl | VHDL | 仅编译 | Windows x64 Vivado 2026.1 证据 |
| `vcom` | Questa/ModelSim vcom | VHDL | 仅编译 | 运行验收待完成 |
| `ghdl` | GHDL | VHDL | 仅编译 | Windows x64 GHDL 6.0.0：命名库核心，以及固定 `8ed/a3e491…69589` 的开发版与隔离安装版 VS Code 宿主已验；中文路径仍为预期失败；其它平台及后续包未验 |

相关命令：

- **Run Validation for Active Document** 按所属根的完整编译顺序校验已保存的活动 HDL 文件。
- **Run Validation for Workspace Roots** 为所有原生根运行已启用且语言匹配的后端。
- **Stop Validation** 取消活动根的任务并清除校验结果。
- **Show Validation Backend Availability** 打开只读纯文本报告，按工程根列出各工具的开关、可用状态、路径或缺失原因、最近运行与实测范围；命令仍返回结构化数组，传入 `rootKey` 可只看一个根。API 查询本身不打开报告，也不会启用、安装或执行工具。

校验前请保存 HDL。后端读取已保存快照，并跳过 dirty 文档。校验需要可信原生根和完整工程上下文。索引缺失、被截断、包含阻断性 filelist 或 library 诊断，或者目标不在编译顺序中时，会阻止运行，不使用猜测的源顺序。

关闭或重新配置一个后端，只清除受影响根中该后端的结果。新的工程 generation 或请求会取消旧任务，并清除过期诊断。仅编译和 lint 结果不是综合结果；当前版本没有综合后端。

## 将 UCF 转换为 XDC

原生工作区中的 `.ucf` 文档可以使用 UCF 转换。打开源文件并等待静态工程索引完成，先通过 **Set Hierarchy Top** 选择目标顶层。端口级转换使用这个静态顶层及其带方向的端口信息。没有选择顶层时，端口语句保留为 manual。

1. 从命令面板、`.ucf` 编辑器右键菜单或编辑器标题栏运行 **One HDL: Convert UCF to XDC Preview**。
2. 审阅生成的未命名 XDC 和独立的 Markdown 转换报告。
3. 保持 XDC 预览为活动文档，从它的编辑器右键菜单或标题栏运行 **One HDL: Save Converted XDC**。
4. 选择新的 `.xdc` 路径。保存采用排他创建，不会替换已有文件。

保存入口只在当前活动的 XDC 是由本转换流程跟踪的预览时显示。没有跟踪预览时调用保存不会写文件。保存时还会确认 UCF 源文件、生成的 XDC 预览和转换报告仍与审阅过的转换一致。任一跟踪输入发生变化时，保存会拒绝结果并要求重新转换。取消保存对话框或选择已有目标不会写入文件，可以换一个目标路径重试。

确定性转换包括精确顶层端口上的 `LOC`、`IOSTANDARD`、`DRIVE`、`SLEW`、`PULLUP`、`PULLDOWN`，以及唯一可解析的 primary `PERIOD` 和部分 `OFFSET` 形式。VHDL `input`、`output` 和 `inout` 方向会保留。`buffer`、`linkage`、`ref` 和方向缺失或无法取得的端口按 unknown 处理：`LOC` 等方向无关属性仍可转换，但 primary `PERIOD` 要求 input 端口，`OFFSET IN` 要求 input 端口，`OFFSET OUT` 要求 output 端口。

对于唯一且完整的 primary `PERIOD`，时钟源使用所选顶层标量 input 端口，生成的 `create_clock` 使用 `get_ports`。当前支持的简单时序形式是 `OFFSET IN ... BEFORE` 和 `OFFSET OUT ... AFTER`，对应的周期相对 XDC 延迟为 `周期 - offset`。例如 10 ns 周期下的 `IN 8 ns BEFORE` 会生成 `set_input_delay -max 2`，20 ns 周期下的 `OUT 12 ns AFTER` 会生成 `set_output_delay -max 8`。负数结果会保留，不会自行取绝对值。

该子集只生成 `-max`，不会追加 `-min` 或凭空生成 hold 约束；因此没有 `VALID` 的简单输入时序仍保持 max-only。以 `HIGH` 起始的波形使用默认 rising 参考边沿；以 `LOW` 起始的波形保留真实波形，使用默认 falling 参考边沿并添加 `-clock_fall`。`VALID`、显式 `FALLING` 或 `RISING`、DDR 形式，以及时钟或边沿关系不明确的情况都留在报告中作为 manual，因为当前版本没有完整建模这些语义。

重复 property、复用 pin、以及同时有效的 `PULLUP` 和 `PULLDOWN` 会连同较早来源位置和原始语句写入报告。冲突的后续值不会被静默输出。

每条 UCF 语句都会在报告中标为 converted、partial 或 manual。不支持或部分转换的语句保留来源范围和原因，不会被静默删除。转换过程不会执行 Vivado、运行任务、修改 UCF 源文件，也不会在显式执行保存命令前写入 XDC。

## Vivado Tcl、XDC 与 SDC 辅助

文档语言 ID 为 `tcl`、`xdc` 或 `sdc` 时，**One HDL** 提供离线命令与选项补全、悬停和底部 **Vivado Help** Panel。打包数据标识 Vivado 2024.2，包含 730 条命令和 3,886 条选项记录。它不宣称覆盖本地安装的每个 Vivado 版本。

使用方式：

1. 确认文件被识别为 Tcl、XDC 或 SDC。
2. 输入命令名，或在已识别命令后输入选项，然后使用 VS Code 常规补全。
3. 悬停已识别的命令或选项查看简述，需要完整离线条目时点击帮助链接。
4. 把光标放在命令上，运行 **One HDL: Show Vivado Help**，打开或聚焦底部帮助 Panel。
5. 使用帮助视图中的返回、前进和语言切换图标。

`OneHDL.vivado.help.autoOpen` 默认是 `onCompletion`，选择补全后打开帮助。`always` 在光标进入已识别命令时跟随更新；`never` 只在显式执行帮助命令或点击链接时打开。

`OneHDL.vivado.language` 可以选择 `auto`、英文或简体中文。Auto 跟随 VS Code 显示语言。只有经过校验的上游中文文本才会显示，缺失时使用英文源。

字符串、braced literal 和注释上下文不会出现补全或悬停。该功能只读取静态参考数据，不解析完整 Tcl 语义，不执行命令，不访问 AMD，不调用 MCP 服务，也不会悄悄创建源文件。

`.tcl`、`.xdc`、`.sdc`、`.ucf` 现在带内置 TextMate 语法高亮：Tcl 命令/变量/字符串/注释，以及 XDC 的 `set_property`、`PACKAGE_PIN`、`IOSTANDARD`、`create_clock` 等。它们不再是全灰普通文本；XDC 仍由静态子集解析，不执行 Tcl。

## 保存时 Slang 语法检查

`OneHDL.validation.slang.autoEnable` 默认为 true。可用的 Slang CLI 会在保存时运行检查。同根 slang-server 运行时暂停自动检查。显式设置 `OneHDL.validation.slang.enabled` 为 true 可同时运行两者，设为 false 可关闭 CLI 校验，不影响按需展开实例。

## 安装、验证、缓存与回退工具

固定安装器管理 Slang CLI `12.2.0`、slang-server `0.3.1`、Verible `v0.0-4298-g085eef05`、VHDL-LS `0.88.0`，以及可回退的 VHDL-LS `0.87.0` 记录。安装位置属于当前 VS Code 扩展宿主的 global storage，因此 Remote SSH 或 Dev Container 宿主各有自己的缓存。

安装器会：

1. 确定当前平台和固定资产；
2. 检查可用的已验证缓存；
3. 只在用户明确选择并确认后下载；
4. 校验预期 SHA-256 和有界压缩包内容；
5. 解压到临时目录；
6. 检查必需可执行文件和版本字符串；
7. 所有检查通过后才切换活动版本。

取消、网络失败、哈希不符、不安全压缩包或版本探测失败都会保留原来的活动版本。安装或回退成功后，扩展会刷新工程索引并重启受影响的语言服务。

相关命令：

- **Install Fixed Tools** 选择并安装固定原生工具。
- **Show Tool Cache Status** 在输出通道中写入每个托管工具的最新版、活动版、验证状态和平台。
- **Verify Cached Tool** 重新检查缓存文件、可执行 payload 和版本。
- **Roll Back Cached Tool** 提供可用的较早已验证兼容版本，并在切换前确认。
- **Cancel Tool Operation** 请求取消当前安装、验证或回退。

普通界面没有任意离线压缩包安装入口。可以无网络复用有效的托管缓存，或者通过路径设置使用已有本地可执行文件。显式路径失败时不会回退。

## 命令参考

在命令面板中搜索 `One HDL`。编辑器菜单或视图工具栏已经提供的命令可以直接从对应位置执行。

| 命令 ID | 标题 |
|---|---|
| `OneHDL.restartLanguageServices` | Restart Language Services |
| `OneHDL.showLog` | Show Log |
| `OneHDL.doctor` | Doctor |
| `OneHDL.refreshHierarchy` | Refresh Project Sources and Hierarchy |
| `OneHDL.setTop` | Set Hierarchy Top |
| `OneHDL.clearTop` | Clear Hierarchy Top |
| `OneHDL.initializeProject` | Initialize Project Configuration |
| `OneHDL.vivado.openProject` | Open Vivado Project |
| `OneHDL.vivado.clearProject` | Clear Vivado Project Binding |
| `OneHDL.vivado.openProjectFolder` | Open Project Folder |
| `OneHDL.generateInstantiation` | Generate Instantiation |
| `OneHDL.copyInstantiation` | Copy Instantiation |
| `OneHDL.insertInstantiationPreview` | Insert Instantiation Preview |
| `OneHDL.convertUcfToXdc` | Convert UCF to XDC Preview |
| `OneHDL.saveConvertedXdc` | Save Converted XDC |
| `OneHDL.generateTestbench` | Generate Testbench |
| `OneHDL.generateSimulationTask` | Generate Simulation Task |
| `OneHDL.previewConfigurationMigration` | Migrate Configuration Preview |
| `OneHDL.openWaveformPreview` | Open Waveform Panel |
| `OneHDL.openWaveformPreviewInEditor` | Open Waveform in Editor Tab |
| `OneHDL.toggleWaveformLivePreview` | Toggle Waveform Live Preview |
| `OneHDL.generateSvaFromWaveform` | Generate SVA from Waveform |
| `OneHDL.exportSvaFromWaveform` | Export SVA from Waveform |
| `OneHDL.createSpiWaveTemplate` | Create SPI Wave Template |
| `OneHDL.validation.runDocument` | Run Validation for Active Document |
| `OneHDL.validation.runAll` | Run Validation for Workspace Roots |
| `OneHDL.validation.stop` | Stop Validation |
| `OneHDL.validation.availability` | Show Validation Backend Availability |
| `OneHDL.installTools` | Install Fixed Tools |
| `OneHDL.toolStatus` | Show Tool Cache Status |
| `OneHDL.verifyTools` | Verify Cached Tool |
| `OneHDL.rollbackTool` | Roll Back Cached Tool |
| `OneHDL.cancelToolOperation` | Cancel Tool Operation |
| `OneHDL.showVivadoHelp` | Show Vivado Help |
| `OneHDL.vivadoHelp.goBack` | Vivado Help: Back |
| `OneHDL.vivadoHelp.goForward` | Vivado Help: Forward |
| `OneHDL.vivadoHelp.toggleLanguage` | Vivado Help: Toggle English / Chinese Source |

## 设置参考

通用工具、格式化、服务和工程设置：

| 设置 | 默认值 | 范围或含义 |
|---|---:|---|
| `OneHDL.verible.path` | 空 | Verible 可执行目录；空时使用验证缓存和 `PATH` |
| `OneHDL.verible.formatArgs` | `[]` | 额外允许的 Verible 样式参数 |
| `OneHDL.verible.serverArgs` | `[]` | Verible LS 参数；变化后重启受影响根 |
| `OneHDL.languageServices.backend` | `auto` | 按根选择 auto、slang 或 verible |
| `OneHDL.languageServices.slangServerPath` | 空 | 包含 slang-server 的目录 |
| `OneHDL.languageServices.enabled` | `true` | 资源级语言服务懒启动开关 |
| `OneHDL.tools.timeoutMs` | `10000` | 短生命周期格式化和工具进程超时 |
| `OneHDL.project.exclude` | `[]` | 工程发现额外排除的根相对路径或 glob |
| `OneHDL.vivado.autoOpenProject` | `true` | 打开/保存 `.xpr` 时自动解析工程、加入文件夹并绑定源文件 |
| `OneHDL.waveform.livePreviewDelayMs` | `180` | `.jwave` 变化后等待多久重绘 |
| `OneHDL.waveform.skin` | `"auto"` | 版式：`auto`、`narrow`、`narrower` 或 `narrowerer` |

SVA 设置：

| 设置 | 默认值 | 含义 |
|---|---:|---|
| `OneHDL.sva.sampling.clock` | 空 | 显式时钟信号 |
| `OneHDL.sva.sampling.edge` | 空 | 空、`posedge` 或 `negedge` |
| `OneHDL.sva.sampling.period` | 未设置 | 正 visual-tick 周期 |
| `OneHDL.sva.sampling.phase` | 未设置 | 整数 visual-tick 相位 |
| `OneHDL.sva.reset.enabled` | `false` | 添加 reset guard |
| `OneHDL.sva.reset.signal` | 空 | 显式 reset 信号 |
| `OneHDL.sva.reset.active` | 空 | 空、`high` 或 `low` |
| `OneHDL.sva.moduleName` | 空 | API 模块包装时使用的显式模块名 |
| `OneHDL.sva.flexibleBounds.minCycles` | 未设置 | 最小周期边界 |
| `OneHDL.sva.flexibleBounds.maxCycles` | 未设置 | 最大周期边界 |

Vivado 设置：

| 设置 | 默认值 | 含义 |
|---|---:|---|
| `OneHDL.vivado.enabled` | `true` | 启用离线补全、悬停和帮助 |
| `OneHDL.vivado.language` | `"auto"` | `auto`、`en` 或 `zh-cn` 帮助源 |
| `OneHDL.vivado.version` | `"2024.2"` | 打包数据基线 |
| `OneHDL.vivado.help.autoOpen` | `"onCompletion"` | `onCompletion`、`always` 或 `never` |

校验设置：

`OneHDL.validation.verible.enabled` 默认是 `true`，只控制现有 Verible 语言服务的诊断是否发布。

校验表中的每个后端都有一组资源级设置：

```text
OneHDL.validation.<backend>.enabled   默认：false
OneHDL.validation.<backend>.path      默认：空
OneHDL.validation.<backend>.args      默认：[]
```

后端 ID 是 `verible-syntax`、`verible-lint`、`xvlog`、`vlog`、`iverilog`、`verilator`、`slang`、`xvhdl`、`vcom` 和 `ghdl`。

## 已知限制

- 静态层次是源码分析，不是编译 elaboration。
- Verilog 和 SystemVerilog 的格式化、语言服务、语法索引及相应校验路径依赖兼容的外部 Verible。
- 不提供 VHDL 选区格式化。不提供 VHDL rename。
- 生成的 testbench 是骨架，不会推断时钟、复位、协议 stimulus 或时序意图。
- 波形只接受 `.jwave`。它不是 VCD 查看器、通用 JSON 渲染器或完整协议解释器。
- SVA 生成需要显式采样信息，并在需要时提供有限边界。它不会用永真断言填补未知 property，也不证明协议正确。
- 多工具校验报告语法、lint 或编译检查，不报告综合或实现成功。
- Questa/ModelSim `vlog` 和 `vcom` 的运行验收待完成。适配器存在，但以后安装 Questa 本身不会产生测试证据。
- Verilator 5.052 已在 Fedora Linux WSL 完成三项真实核心检查；不宣称 VS Code 宿主或其它平台的运行时验收。
- Slang 12.6.0+545f88b2e 已在 Fedora Linux 44 WSL 完成真实核心检查，并通过 Remote-WSL 的 98/98 项 Icarus/Slang 双后端宿主检查；其它宿主和平台仍未验证。
- Windows x64 GHDL 6.0.0 已有真实命名库核心，以及固定 `8ed/a3e491…69589` 候选包的开发版与隔离安装版 VS Code 宿主证据。中文源路径仍是上文所述工具自身库索引的预期失败边界；其它平台及后续包未验。
- UCF 转换仅覆盖上文列出的确定性范围。partial 和 manual 项仍要人工审阅；端口级映射需要先选择带方向信息的静态顶层。
- 远端环境和本机环境的工具版本、权限可能不同。

遇到难排查的环境问题时，先运行 **Doctor**、查看 **Show Log**、核对工程 filelist 或 `vhdl_ls.toml`，并在启用更多后端前检查显式工具路径。安全检查失败时，扩展会保留上一活动工具版本，不改动源文件。
