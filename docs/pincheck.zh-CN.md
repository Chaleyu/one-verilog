# 管脚检查

管脚检查将管脚表、精确器件信息与真实 Vivado 实现结果分开报告。它不会下载 Vivado、生成 bitstream 或操作开发板，也不代替板级、时序或协议签核。源码仓库的 `docs/pincheck-acceptance.md` 保存独立验收范围。

## 使用流程

1. 准备 JSON 配置和 CSV、TSV 或 XLSX 管脚表。相对路径以配置文件所在目录为准。
2. 在命令面板运行 **检查管脚表**。这一步只检查输入与静态规则；没有器件快照或实现证据时，报告为 `incomplete` 是正常结果。
3. 需要器件信息时，运行 **查询 Vivado 器件快照**。选择配置、输出父目录和 Vivado。查询会创建独立结果目录；运行成功不代表实现通过。
4. 运行 **预览管脚实现文件**，在一个只读预览中检查生成的 XDC、Tcl 和输入清单。确认后使用 **保存生成的管脚检查包**；取消选择不保存。保存前输入发生变化时，需要重新预览。
5. 需要真实验证时，运行 **运行管脚实现检查**。它先核对实际 Vivado 版本和器件，再综合、布线并审计管脚、资源、端点与 DRC。配置中的本地 HDL、XDC 和 adapter Tcl 只在显式 Run 时执行。
6. 使用 **停止管脚检查**取消对应工作区根的操作。其它根的检查继续运行。

Check 和 Prepare 在受限工作区可用；Query 和 Run 需要已信任的本地或原生远端工作区。同一根同时只运行一个管脚操作。预览、保存和执行均不由文件保存事件自动触发。

## 最小输入

以下是已用于工具测试的器件与管脚示例，不是已核实的开发板接线。请填写自己工程的器件、Bank 电压和时钟要求。

`pins.csv`：

```csv
port,package_pin,direction,kind,iostandard,bank,period_ns
clk,W5,input,io,LVCMOS33,34,20
switch_in,V17,input,io,LVCMOS33,14,
led,U16,output,io,LVCMOS33,14,
```

`pincheck.json`：

```json
{
  "schema_version": 1,
  "part": "xc7a35tcpg236-1",
  "vivado_version": "2026.1",
  "pins": "pins.csv",
  "banks": {"34": 3.3, "14": 3.3},
  "implementation": {
    "top": "gpio_probe",
    "sources": ["gpio_probe.v"],
    "constraints": ["gpio_timing.xdc"],
    "jobs": 4
  }
}
```

Check 不要求 `implementation`；Prepare/Run 需要真实顶层和源文件。`period_ns` 只接受显式输入时钟。生成器将同一端口的管脚和电平属性放在一条 `set_property -dict` 命令中。

XLSX 可使用 `"sheet": "Pins"` 指定工作表，通过 `columns` 映射表头，例如 `"columns": {"package_pin": "Ball"}`。未指定 sheet 时使用活动工作表。公式即使有缓存结果也拒绝；请将其转成明确的值。错误单元格、宏、外部工作簿链接和超出读取预算的文件也会得到明确错误，不会偷偷采用其它 sheet 或旧内容。

## 工具与结果

- `hdlToolkit.pinCheck.vivadoPath` 可指定可执行文件、`vivado.bat` 或 bin 目录；留空搜索 PATH。无效显式路径不会回退到另一安装。
- `hdlToolkit.pinCheck.timeoutSeconds` 限制实现阶段等待时间；版本探测和器件查询最多 300 秒。
- 执行版本与 `vivado_version` 必须完全匹配；补全字典版本不决定执行工具版本。
- 每次保存或执行使用新目录，保留 JSON、HTML、Markdown、CSV、JUnit 报告及相应日志。已有文件不覆盖。
- `passed` 只代表报告所列实现检查通过；`failed` 有明确失败来源；`incomplete` 表示缺少必要证据。DRC 普通警告保留在报告中。
- JESD、Aurora、CPRI、PCIe、DDR 等静态配置检查不能证明协议正确。实际接口需要明确的 IP/adapter、层次资源与端点绑定；未知条件保持未完成。

无需安装 Python、Excel 或独立 Tcl 解释器。Vivado 阶段使用随插件提供的 Tcl；XLSX 读取在独立 worker 中完成。
