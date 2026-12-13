# 参与 One HDL 开发

默认分支为 `main`。请在独立分支中完成一组相关改动，提交 Pull Request 时说明用户能观察到的变化、验证步骤和未覆盖的平台。项目结构和使用说明见[文档索引](docs/README.md)。原生工具、工作区和异步任务应按根隔离，禁止在受限工作区启动外部进程。

## 获取源码

```sh
git clone --recurse-submodules https://github.com/Chaleyu/vscode-one-hdl.git
cd vscode-one-hdl
```

已有克隆可以在仓库根目录运行 `git remote set-url origin https://github.com/Chaleyu/vscode-one-hdl.git`。仓库名为 `vscode-one-hdl`，扩展包名为 `one-hdl`，安装 ID 为 `chale.one-hdl`。

已有克隆请运行 `git submodule update --init core`。准备好 Rust、C 编译器和 Python 3 后，运行 `pnpm run build:core` 构建共享后端。Windows 可使用 `python core/scripts/build.py resources/one-hdl`。

## 本地检查

使用 Node.js 24 和 `package.json` 指定的 pnpm 版本。首次运行时安装锁定的依赖。

```sh
pnpm install --frozen-lockfile
pnpm run check:source
```

源码检查会执行类型检查、清单检查、编译和单元测试，无需安装原生 HDL 工具。也可从 VS Code 的“运行生成任务”启动 `One HDL: Check source`。需要验证真实后端和扩展宿主时，按改动范围运行对应测试，参见 [CI 验证范围](docs/ci-validation.md)。

| 改动 | 额外验证 |
| --- | --- |
| Slang 工程输入和实例层次 | `pnpm run test:project`、`pnpm run test:validation-slang` |
| 语言服务、文件操作和受限模式 | `pnpm run test:lsp` |
| 格式化 | `pnpm run test:format`、`pnpm run test:verible` |
| 原生工具分发 | `pnpm run test:tools` 和 Actions 手动构建的安装检查 |

## 提交前

- 为修复补充可复现的回归用例。涉及多根工作区或异步任务时，验证取消、重启和过期结果。
- 同步更新受影响的中英文指南和设置文案。不要将本机绝对路径、开发凭据、下载目录、生成的 VSIX 或用户工程提交到仓库。
- 保留固定测试样本的原始字节。新增第三方资源时，记录上游版本、校验值、许可与用途。
- 使用 `git diff --cached --check` 和 `git diff --cached --stat` 核对暂存内容。

## 构建与分发

推送主分支和提交 PR 会运行 [verify](https://github.com/Chaleyu/vscode-one-hdl/actions/workflows/verify.yml)。手动构建用于检查候选包。版本标签必须与扩展清单一致，详细步骤见[平台构建说明](docs/ci-release.md)。
