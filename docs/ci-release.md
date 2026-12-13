# 在 GitHub Actions 构建平台 VSIX

1.0.0 的打包任务为每个 VSIX 生成 `.vsix.platform.json`，随 Actions 产物保存。报告包含 VSIX、Core、原生工具及许可证摘要、工具版本、协议探测和子模块修订。脚本仅从已暂存且校验通过的归档离线解包。GitHub 预发布附件维持 VSIX 与 SHA-256 文件。

远端宿主验收使用 `artifacts/one-hdl-1.0.0-linux-x64.vsix`。运行前核对扩展 ID、Linux x64 原生服务、许可证摘要和协议版本。真实 WSL 和 Remote SSH 仍需要各自的运行环境，见[验证记录](release-1.0.0.md)。

仓库的 [verify 工作流](../.github/workflows/verify.yml) 在各平台原生运行器上构建和验收。维护者提交源码、工具清单、校验值和许可文件。工具归档及生成的 provenance.json 不入库。

## 共享后端

CI 检出固定的 `core` 子模块，运行 `python core/scripts/build.py resources/one-hdl`。各平台的 VSIX 包含 `one-hdl-lsp`、依赖许可及 SHA-256 清单。验收脚本核对目标架构、版本、摘要和许可，随后在安装包宿主内测试未保存的实例编辑及还原。更新后端时应同步 Zed 插件的子模块和 BSV 语法提交。

## 触发方式

| 事件 | 行为 |
| --- | --- |
| 推送到 main | 构建三平台 VSIX，安装验证并演练升级与回滚，不发布 |
| Pull request 或推送到 master | 编译、准备工具、执行回归，不生成 VSIX |
| 在 Actions → verify → Run workflow 选择分支 | 用该分支的版本生成候选包，适合首次接入或发布前试跑 |
| 推送匹配 `v*.*.*` 的版本标签 | 校验标签与 package.json 的版本严格一致，通过后执行构建与安装验收 |

发布 1.0.0 时，在已通过回归的提交上创建标签 `v1.0.0` 并推送该标签。仅推送分支不会发布。三个验收任务仅有仓库读取权限。仅推送版本标签时，全部验收成功后才启动独立发布任务。该任务拥有读取本次 Actions 产物和写入 GitHub Release 的权限，不发布到 Marketplace。

发布任务按本次运行 ID 和平台名下载三个产物，逐项核对文件名与 SHA-256，确认标签仍指向本次构建提交，取对应版本的更新日志作为说明。发布后核对六个附件的摘要。重试时只核对已有发布，不覆盖附件或修改正式发布。

## 下载与验收

标签构建完成后，可直接从 [GitHub Releases](https://github.com/Chaleyu/vscode-one-hdl/releases) 下载 VSIX 和同名 `.sha256` 文件。手动构建仍从同一次运行的 Artifacts 区域选择与 **扩展宿主** 匹配的文件。解压后核对 VSIX 的 SHA-256 与同名 .sha256 文件，再从 VS Code 的扩展菜单安装。Remote SSH 和 WSL 应以远端操作系统和架构为准，远端运行仍待独立验证。

| 扩展宿主 | 1.0.0 输出 |
| --- | --- |
| macOS Apple Silicon | `one-hdl-1.0.0-darwin-arm64.vsix` |
| Windows x64 | `one-hdl-1.0.0-win32-x64.vsix` |
| Linux x64 glibc | `one-hdl-1.0.0-linux-x64.vsix` |

每个任务仅上传本平台通过验收的包。某一平台失败时，其余平台继续执行。确认三个任务都成功后再将该次构建视为完整交付。当前矩阵未覆盖 macOS Intel、Linux musl 或其他架构。

## 工具与检查

1. [准备脚本](../scripts/stage-ci-tools.mjs) 从[工具清单](../resources/tools/manifest.json)选择官方归档，在运行器校验 SHA-256，再用扩展的离线安装逻辑核对架构、可执行文件和版本。其他平台归档测试使用的样本留在测试目录。
2. VSCE 按平台打包。[校验脚本](../scripts/verify-vsix.mjs) 检查平台、扩展版本、完整工具清单、归档集合、逐个摘要、许可证和来源记录。额外平台归档或旧清单均会导致失败。
3. 用隔离的 VS Code 安装同一 SHA-256 的包，检查零配置、显式路径覆盖、受限模式、多根导航及文件操作。Windows 另跑集成测试。
4. 可信工作区首次使用时在扩展缓存中按需解压工具。Slang CLI、slang-server 和 Verible 的本地路径可独立覆盖，参见[用户指南](./user-guide.zh-CN.md)。无需全局安装，也无需首次联网下载。

升级工具时同步更新清单、[下载白名单](../src/tools/manifest.ts)、[来源证据](./tool-release-evidence.json)、许可证及受影响的版本断言，再在 Actions 手动运行完整矩阵。不要在校验失败时跳过摘要或版本检查。

## VS Code Marketplace 上架准备

GitHub 的预发布标记只影响 GitHub。当前工作流生成普通渠道的 VSIX，推送标签不会触发市场上传。若要发布到市场预览渠道，需先用 `vsce package --pre-release` 构建并重新验收，已用过的市场版本号不能在另一渠道复用。参见[微软扩展发布指南](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)。

1. 在[发布者中心](https://marketplace.visualstudio.com/manage)确认团队拥有发布者 ID `chale`，且有权发布 `chale.one-hdl`。首次上架时先核对名称可用性。如果 ID 不可用，暂停上架，避免更改现有用户的扩展标识。
2. 在受信任的发布环境完成认证，运行 `pnpm exec vsce verify-pat chale` 核验权限。凭据由本机安全存储或受保护的环境变量提供，不写入仓库、命令参数或日志。
3. 核对 GitHub 标签、通过安装验收的 Actions 提交和发布说明。将同一版本的六个附件放入空目录 `release/`，逐一核对上表三个文件名和 SHA-256。Linux 可在该目录运行 `sha256sum -c *.vsix.sha256`，macOS 可运行 `shasum -a 256 -c *.vsix.sha256`。
4. 仅在获准正式上架后，从仓库根目录向普通渠道提交这三个已验收的文件。以下命令会公开发布，不能用于试跑。

```sh
pnpm exec vsce publish --packagePath \
  release/one-hdl-1.0.0-darwin-arm64.vsix \
  release/one-hdl-1.0.0-win32-x64.vsix \
  release/one-hdl-1.0.0-linux-x64.vsix
```

发布后检查市场页面的名称、图标、指南和更新日志，逐平台核实已发布版本及安装结果。若上传中断，先核对已生效的平台，只补传缺少的文件。
