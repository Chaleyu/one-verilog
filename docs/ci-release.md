# 在 GitHub Actions 构建平台 VSIX

仓库的 [verify 工作流](../.github/workflows/verify.yml) 在各平台原生运行器上构建和验收。维护者提交源码、工具清单、校验值和许可文件。工具归档及生成的 provenance.json 不入库。

## 触发方式

| 事件 | 行为 |
| --- | --- |
| Pull request 或推送到 main、master | 编译、准备工具、执行回归，不生成 VSIX |
| 在 Actions → verify → Run workflow 选择分支 | 用该分支的版本生成候选包，适合首次接入或发布前试跑 |
| 推送匹配 `v*.*.*` 的版本标签 | 校验标签与 package.json 的版本严格一致，通过后执行构建与安装验收 |

发布 0.6.2 时，在已通过回归的提交上创建标签 `v0.6.2` 并推送该标签。仅修改版本字段并推送分支不会生成包。三个验收任务仅有仓库读取权限。仅推送版本标签时，全部验收成功后才启动独立发布任务。该任务拥有读取本次 Actions 产物和写入 GitHub Release 的权限，不发布到 Marketplace。

发布任务按本次运行 ID 和平台名下载三个产物，逐项核对文件名与 SHA-256，确认标签仍指向本次构建提交，取对应版本的更新日志作为说明。发布后核对六个附件的摘要。重试时只核对已有发布，不覆盖附件或修改正式发布。

## 下载与验收

标签构建完成后，可直接从 [GitHub Releases](https://github.com/Chaleyu/vscode-one-verilog/releases) 下载 VSIX 和同名 `.sha256` 文件。手动构建仍从同一次运行的 Artifacts 区域选择与 **扩展宿主** 匹配的文件。解压后核对 VSIX 的 SHA-256 与同名 .sha256 文件，再从 VS Code 的扩展菜单安装。Remote SSH 和 WSL 应以远端操作系统和架构为准，远端运行仍待独立验证。

| 扩展宿主 | 0.6.2 输出 |
| --- | --- |
| macOS Apple Silicon | `one-verilog-0.6.2-darwin-arm64.vsix` |
| Windows x64 | `one-verilog-0.6.2-win32-x64.vsix` |
| Linux x64 glibc | `one-verilog-0.6.2-linux-x64.vsix` |

每个任务仅上传本平台通过验收的包。某一平台失败时，其余平台继续执行。确认三个任务都成功后再将该次构建视为完整交付。当前矩阵未覆盖 macOS Intel、Linux musl 或其他架构。

## 工具与检查

1. [准备脚本](../scripts/stage-ci-tools.mjs) 从[工具清单](../resources/tools/manifest.json)选择官方归档，在运行器校验 SHA-256，再用扩展的离线安装逻辑核对架构、可执行文件和版本。其他平台归档测试使用的样本留在测试目录。
2. VSCE 按平台打包。[校验脚本](../scripts/verify-vsix.mjs) 检查平台、扩展版本、完整工具清单、归档集合、逐个摘要、许可证和来源记录。额外平台归档或旧清单均会导致失败。
3. 用隔离的 VS Code 安装同一 SHA-256 的包，检查零配置、显式路径覆盖、受限模式、多根导航及文件操作。Windows 另跑集成测试。
4. 可信工作区首次使用时在扩展缓存中按需解压工具。Slang CLI、slang-server 和 Verible 的本地路径可独立覆盖，参见[用户指南](./user-guide.zh-CN.md)。无需全局安装，也无需首次联网下载。

升级工具时同步更新清单、[下载白名单](../src/tools/manifest.ts)、[来源证据](./tool-release-evidence.json)、许可证及受影响的版本断言，再在 Actions 手动运行完整矩阵。不要在校验失败时跳过摘要或版本检查。
