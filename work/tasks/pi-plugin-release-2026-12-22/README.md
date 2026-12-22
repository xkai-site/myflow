# 五款 Pi 插件维护发布（2026-12-22）

本次发布使用 MyFlow `main` 的 [`5032226f0e568ff065bc214cd5e753845c9ab211`](https://github.com/xkai-site/myflow/commit/5032226f0e568ff065bc214cd5e753845c9ab211)。与[上次发布](../pi-plugin-release-2026-12-20/README.md)相比，五款插件的包内容有变化。`pi-skill-tools` 保持 v0.1.1。[插件索引](../../../README.md#插件)与[发布选项](../../../.github/workflows/release-plugin.yml)均为六款，已下架的 `pi-video-generation` 未参与发布。

| 插件 | 上次 → 本次 | 发布运行 | 结果 | 分发 SHA |
| --- | --- | --- | --- | --- |
| pi-edit-fallback | 0.1.3 → [v0.1.4](https://github.com/xkai-site/pi-edit-fallback/tree/v0.1.4) | [51027952312](https://github.com/xkai-site/myflow/actions/runs/51027952312) | 重试后发布 | `f0c16d63441cdf2954cbbde01e2429cfe928c3bd` |
| pi-image-generation | 0.2.2 → [v0.2.3](https://github.com/xkai-site/pi-image-generation/tree/v0.2.3) | [51027971777](https://github.com/xkai-site/myflow/actions/runs/51027971777) | 首轮通过 | `f0b7f6eef93d06595420ad01ccda7af21a5c62e5` |
| pi-notification | 0.2.9 → [v0.2.10](https://github.com/xkai-site/pi-notification/tree/v0.2.10) | [51027988930](https://github.com/xkai-site/myflow/actions/runs/51027988930) | 重试后发布 | `f727f69df3502089a28e7c9f6c8adc9d0a6a3c7d` |
| pi-prompt-optimizer | 0.1.2 → [v0.1.3](https://github.com/xkai-site/pi-prompt-optimizer/tree/v0.1.3) | [51028001234](https://github.com/xkai-site/myflow/actions/runs/51028001234) | 重试后发布 | `58088c414c239d1937cfebfba26fa22c79c2c6c0` |
| pi-usage-openai | 0.4.3 → [v0.4.4](https://github.com/xkai-site/pi-usage-openai/tree/v0.4.4) | [51028012398](https://github.com/xkai-site/myflow/actions/runs/51028012398) | 首轮通过 | `162f6f0f888bdb5c25dbb94399676d410c7f42b9` |

## 调度异常与恢复

首轮有四个 macOS 15 作业在测试前被取消。GitHub 标注 macOS arm64 托管运行器容量受限，多次调度均未分配到运行器。

- [编辑恢复](https://github.com/xkai-site/myflow/actions/runs/51027952312/job/157544347592)、[通知](https://github.com/xkai-site/myflow/actions/runs/51027988930/job/157544471425)和[提示词优化](https://github.com/xkai-site/myflow/actions/runs/51028001234/job/157544514578)的发布运行跳过了 `publish`。重试前确认三个分发仓库的 `main` 仍指向上版，均无本次版本标签。
- [主分支 CI 的通知任务](https://github.com/xkai-site/myflow/actions/runs/51027820425/job/157544017575)也被取消。主分支 CI 与各插件的[发布工作流](../../../wiki/tech/pi-plugin-release.md#测试与发布)分别执行，各插件由自己的三平台测试决定能否发布。

在原运行中重试失败的任务，保留已通过的检查，沿用原提交和版本号。编辑恢复和提示词优化在第二次运行中发布。通知插件的[发布测试](https://github.com/xkai-site/myflow/actions/runs/51027988930/job/157600201610)和[主分支测试](https://github.com/xkai-site/myflow/actions/runs/51027820425/job/157599951605)第二次仍未分配到运行器，确认 v0.2.10 尚未发布后分别重试，第三次均通过。图片生成和 OpenAI 用量的首轮发布已成功，未重复触发。

## 最终核验

- 发布源的[主分支 CI](https://github.com/xkai-site/myflow/actions/runs/51027820425) 共 16 个作业通过，包括变更选择和五款插件各自的三平台测试。五次发布运行另有 15 个测试作业及 5 个 `publish` 作业通过。
- 在 Windows 2025、Ubuntu 24.04 和 macOS 15 上，逐项核对了插件索引、清单与锁文件、严格发布说明、类型检查、独立包加载和各插件适用的测试。本地 72 项共享检查通过，其中符号链接用例需要在 Windows 沙箱外运行。
- 对每个分发仓库，核实 `main` 和版本标签均指向表中发布作业输出的 `SPLIT`，标签下的包名和版本与清单一致。各分发提交的根目录树与源提交中的 `work/scripts/pi/<插件名>` 目录树一致。

本次仅发布 Git 包，未另发 npm 包，未做消费端实际升级验收。
