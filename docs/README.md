# One HDL 文档

- [1.0.0 迁移、支持矩阵、排障与回滚](release-1.0.0.md)
- [0.9.3 编译、编辑保护、选测与交付验收](validation-0.9.3.md)
- [0.8.2 双端验证与复测步骤](validation-0.8.2.md)
- [双端架构与数据流](architecture.zh-CN.md) · [0.7.0 至 1.0 迭代计划与验收标准](development-plan.md)
- [中文使用指南](user-guide.zh-CN.md) · [English user guide](user-guide.en.md)
- [管脚检查](pincheck.zh-CN.md) · [Pin checks](pincheck.en.md)
- [信号追溯](signal-trace.md) · [Copilot Chat 工程上下文](copilot-chat.md)
- [参与开发](../CONTRIBUTING.md) · [CI 验证](ci-validation.md) · [平台构建](ci-release.md)
- [第三方声明](../THIRD_PARTY_NOTICES.md) · [上游参考](reference-reuse.md) · [工具来源](tool-release-evidence.json)

核心代码位于 `src/`，扩展入口为 `src/extension.ts`。工程模型和语言服务分别位于 `src/project/` 和 `src/lsp/`。工具清单位于 `resources/tools/`，自动化入口和测试位于 `scripts/`、`test/`。
