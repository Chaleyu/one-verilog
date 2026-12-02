# 信号追溯与端口方向箭头

`one-verilog` 0.2.0 为 Verilog/SystemVerilog 提供两类静态信号提示：

1. 例化端口上的方向 inlay hint
2. 跨层信号追溯面板

它们都只使用已经索引的 Verible CST 和静态声明，不执行 elaboration、宏展开或仿真。

## 端口方向箭头

在模块例化中，`.port(signal)`（或位置端口）旁显示：

| 方向 | 标记 |
|---|---|
| input | `←` |
| output | `→` |
| inout | `↔` |
| 无法确定 | `?` |

参数覆盖（`#(.WIDTH(8))`）旁显示紫色圆点 `●`。箭头/圆点带有 tooltip；点击箭头打开该信号或参数的跨层追溯面板。

设置 `hdlToolkit.signalTrace.inlayHints` 可以关闭/开启这些提示（默认开启）。

## 跨层追溯

命令：

```text
one-verilog: Show Signal Trace
```

或点击端口箭头。面板按层次展示：

```text
clk [input]
└─ ← u_child.clk (direct)
   └─ ← u_grand.clk (direct)
```

- renamed 连接会标注 `(renamed)` 并使用不同颜色
- 参数覆盖以 `● WIDTH = 8` 显示
- inout 使用双向箭头
- 复杂表达式、未索引子模块和无法解析的连接不会猜测，显示为 unresolved
- 有深度/节点上限，超出时显示 truncated

命令可从命令面板或编辑器右键菜单执行；优先使用光标所在模块和信号名，也支持从 inlay hint 带入模块/端口上下文。

## 边界

- 只追随显式端口连接；内部 `assign`、函数调用、generate 条件和宏不展开。
- 不进行位宽推断或 VHDL 绑定；VHDL 只保留 TextMate 语法高亮。
- 结果用于阅读和导航，不保证与综合/仿真后的网表一致。
