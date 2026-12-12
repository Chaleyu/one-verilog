# Copilot Chat 工程上下文

`One Verilog` 注册一个只读的 VS Code Language Model Tool：

- 工具名：`one_verilog_project_context`
- Copilot Chat 引用名：`projectContext`
- 激活事件：`onLanguageModelTool:one_verilog_project_context`
- 输入：`resource?`、`maxDeclarations?`（1–200，默认 60）、`includeDiagnostics?`
- 输出：当前 HDL 工程根的紧凑 Markdown 摘要

## 使用方式

1. 安装并启用 GitHub Copilot Chat。
2. 在 VS Code 中打开一个位于工作区根内的 Verilog/SystemVerilog/VHDL 文件。
3. 在 Copilot Chat 的 Agent/工具模式中输入：

```text
#projectContext 这个工程的顶层模块有哪些端口和参数？
```

也可以让 Agent 在处理 HDL 工程问题、层级或编译配置问题时自行调用该工具。

工具返回：

- 工程根、名称、索引状态
- top 声明
- 有界声明列表：kind、文件、端口、参数、实例
- 静态层级名称
- 编译上下文：filelist、defines、include 目录、诊断（按请求包含 warning/info）

## 边界

- 只读；不写文件、不执行外部进程、不访问网络。
- 只描述静态 source index；不做 elaboration、宏展开或完整类型推断。
- 工具需要工程索引。尚未完成索引时会等待当前根刷新。
- 多根工作区无法从 `resource` 或活动编辑器确定根时，返回可用根列表，不任意选择。
- 结果是 bounded Markdown；超出上限会截断并标注。
- 诊断详情来自编译上下文；快照级诊断只显示计数。

## 不是 inline Tab 补全

本工具只服务 Copilot Chat/Agent 的上下文查询，**不是** Copilot 的 ghost text provider，也不会修改 Copilot 的 Tab 行为。扩展没有实现 `InlineCompletionItemProvider`，也没有用 `vscode.lm` 生成 inline completion。

本地 Tab 可用的补全仍来自扩展自己的 source-index completion provider；Tab 是否接受建议由 VS Code 的 `editor.tabCompletion` 和 suggest 设置控制。

## 兼容性

- 工具使用稳定的 `vscode.lm.registerTool`；VS Code 缺少该 API 时扩展仍可正常激活，只是不注册工具。
- 未安装 Copilot 时，工具不会出现在 Copilot Chat；扩展其他功能不受影响。
- 工具的描述字符串目前使用英文 manifest 文本，命令与界面仍按现有 NLS 本地化。
