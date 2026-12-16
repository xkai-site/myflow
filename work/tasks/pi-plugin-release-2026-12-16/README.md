# pi-prompt-optimizer 与 pi-skill-tools 首发（2026-12-16）

两款插件均从 MyFlow `main` 的 [`8c6b580911b35ec109c8d31921130e2348164844`](https://github.com/xkai-site/myflow/commit/8c6b580911b35ec109c8d31921130e2348164844) 发布。发布前确认两个同名公开分发仓库尚无分支和标签，两个清单均沿用 `0.1.0`。发布说明已归档，`[Unreleased]` 为空；优化器的锁文件与清单一致，技能工具仅声明宿主 peer 依赖，不需要锁文件。

| 插件 | 首发版本 | 发布运行 | 分发 SHA |
| --- | --- | --- | --- |
| pi-prompt-optimizer | [v0.1.0](https://github.com/xkai-site/pi-prompt-optimizer/tree/v0.1.0) | [49741261153](https://github.com/xkai-site/myflow/actions/runs/49741261153) | `abda8bc2d28cc7bc53dc7f0966eba4bd78db20d8` |
| pi-skill-tools | [v0.1.0](https://github.com/xkai-site/pi-skill-tools/tree/v0.1.0) | [49741270994](https://github.com/xkai-site/myflow/actions/runs/49741270994) | `151829a0249e535d98eeb36568b68bc80953c8d8` |

- 在仓库根目录对两个插件分别运行 `check-plugin-lock.mjs` 和 `check-plugin-changelog.mjs --release`，均通过。在 Linux、Node.js 24.22.2、Pi 1.10.0 下分别运行 `npm test`，通过 38 项和 22 项测试，无跳过。优化器增加了无效设置不触发默认指令初始化的回归断言，修复了[此前 Ubuntu CI 的清理竞态](https://github.com/xkai-site/myflow/actions/runs/49737836420/job/153219181565)。
- [主分支 CI](https://github.com/xkai-site/myflow/actions/runs/49740877319) 通过；两次发布工作流分别在 Ubuntu 24.04、Windows 2025 和 macOS 15 上，用 Node.js 24.22.1 与锁定的 Pi 1.10.0 对本次源提交重新通过严格更新说明检查和插件测试，随后 `publish` 成功。
- 用 `git ls-remote` 确认两个分发仓库的 `main` 和 `v0.1.0` 各自与发布作业的 `SPLIT` 一致；分发提交的根目录树也分别与 MyFlow 源提交中的对应插件目录一致。

按 [Git 分发流程](../../../wiki/tech/pi-plugin-release.md)发布，未另发 npm 包，未做独立消费端安装或升级验收。
