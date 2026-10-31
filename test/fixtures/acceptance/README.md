# Acceptance syntax fixtures

这三个小样用于 M1 的基础编辑验收，并作为后续 snippet、formatter 与语法回归的稳定输入。文件采用真实 HDL 文件后缀，内容保持短小，全部覆盖完整声明或设计单元。

| 文件 | 预期语言 | 覆盖的关键语法 | 预期关键 TextMate scope |
| --- | --- | --- | --- |
| `sample.v` | Verilog | `module`、parameter port list、ANSI port 方向/位宽、`localparam`、`always`/`initial`、复制与拼接、行注释、块注释、字符串 | `storage.type.module.verilog`、`entity.name.type.module.verilog`、`keyword.other.verilog`、`constant.numeric.sized_integer.verilog`、`comment.line.double-slash.verilog`、`comment.block.c-style.verilog`、`string.quoted.double.verilog`、`meta.block.parenthetical_list.verilog` |
| `sample.sv` | SystemVerilog | `package`、`interface`/`modport`、`class`、typedef、enum/struct、virtual interface、labeled immediate/property `assert` | `keyword.control.systemverilog`、`entity.name.type.module.systemverilog`、`storage.type.class.systemverilog`、`entity.name.type.class.systemverilog`、`keyword.sva.systemverilog`、`comment.line.double-slash.systemverilog`、`comment.block.systemverilog`、`string.quoted.double.systemverilog`、`meta.brackets.select.systemverilog` |
| `sample.vhd` | VHDL | `entity`、`architecture`、`generic`、port list、`process`、信号赋值、`report` 字符串、行注释 | `keyword.language.vhdl`、`entity.name.type.entity.begin.vhdl`、`entity.name.type.architecture.begin.vhdl`、`meta.block.generic_list.vhdl`、`meta.block.port_list.vhdl`、`entity.name.section.process.begin.vhdl`、`meta.block.process.vhdl`、`comment.line.double-dash.vhdl`、`string.quoted.double.vhdl`、`punctuation.vhdl` |

验收重点：

- `.v`、`.sv`、`.vhd` 分别关联到 `verilog`、`systemverilog`、`vhdl`。
- 行注释使用 `//`（Verilog/SV）和 `--`（VHDL）；块注释使用 `/* ... */`（Verilog/SV）。
- `sample.vhd` 中的 `"--"` 必须保持为 `string.quoted.double.vhdl`，不能从其中开启 VHDL 行注释。Verilog/SV 字符串中的注释标记同样必须视为字符串内容。
- `()`、`[]`、`{}` 在这些上下文中可配对；VHDL 的单引号字符字面量应与双引号字符串区分。
- snippet 插入后应能沿用这些文件中的声明结构；formatter 回归应保留注释、字符串内容、标识符拼写及 HDL 固有标点。
- 这些样例只验收词法/高亮、括号/注释配置和文本保真，不宣称通过编译、仿真、综合、lint 或完整语言语义支持。
