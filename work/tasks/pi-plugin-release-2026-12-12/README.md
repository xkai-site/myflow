# 五插件升级至 Pi 1.10.0 并发布（2026-12-12）

本批发布的 MyFlow 源提交均为 [`e77412067d603ba22cad8dd53f0eac246dbf9938`](https://github.com/xkai-site/myflow/commit/e77412067d603ba22cad8dd53f0eac246dbf9938)。推送前确认 `main` 未受保护、无适用的分支规则、账号有写权限；从 `4aa2f02` 正常快进推送，未创建 PR。[主分支 Plugin CI](https://github.com/xkai-site/myflow/actions/runs/48921159839) 的共享检查和 15 个插件平台作业全部通过，随后分别运行 `release-plugin.yml`。

| 插件 | 上次 → 本次 | MyFlow 插件提交 | 发布运行 | 已核对的分发 SHA |
| --- | --- | --- | --- | --- |
| pi-edit-fallback | 0.1.1 → [v0.1.2](https://github.com/xkai-site/pi-edit-fallback/tree/v0.1.2) | `164858a` | [48921838855](https://github.com/xkai-site/myflow/actions/runs/48921838855) | `d31714c3d9113c8289a5e184ba36cc82e59cd447` |
| pi-image-generation | 0.2.0 → [v0.2.1](https://github.com/xkai-site/pi-image-generation/tree/v0.2.1) | `00cedbc` | [48921847714](https://github.com/xkai-site/myflow/actions/runs/48921847714) | `e0868e2caeb9c129b76279454757bcd127a7efe4` |
| pi-notification | 0.2.7 → [v0.2.8](https://github.com/xkai-site/pi-notification/tree/v0.2.8) | `ca454d8` | [48921860012](https://github.com/xkai-site/myflow/actions/runs/48921860012) | `19b3381a22f0192eabdcfc8d2ebe3d688ee2e525` |
| pi-usage-openai | 0.4.1 → [v0.4.2](https://github.com/xkai-site/pi-usage-openai/tree/v0.4.2) | `d7fe53f` | [48921872745](https://github.com/xkai-site/myflow/actions/runs/48921872745) | `d2eb802162c2f0d1cd8b67650d8e534be1ab5889` |
| pi-video-generation | 0.2.0 → [v0.2.1](https://github.com/xkai-site/pi-video-generation/tree/v0.2.1) | `17eb5a6` | [48921882435](https://github.com/xkai-site/myflow/actions/runs/48921882435) | `dbde3d2e5ea1974f29a8104c74564c2794f1418a` |

每次发布均核对了目标插件和源 SHA。Windows 2025、Ubuntu 24.04、macOS 15 重新通过严格 Changelog 门禁和插件测试，`publish` 成功。发布作业记录的 `SPLIT`、分发仓库远端 `main` 与本版标签一致，分发提交的根树与上述源提交对应的插件目录树一致。按仓库规范发布 Git 包，未另发 npm 包。

## 升级与变更核对

- 对照 [Pi 1.9.1 和 1.10.0 更新说明](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/CHANGELOG.md)。五个插件均不通过 `tool_call` 解析 Codemode 的 `reachesTools` 来延迟注册工具，无须迁移至 `registerPendingNamespace()`。
- 共享 `.github/scripts/pi-host` 的 SDK 和锁内 8 个 Pi 包均为 1.10.0；通知开发依赖 `pi-tui` 同步精确锁定。依照[插件约定](../../../wiki/tech/pi-extension-development.md)，宿主 peer 仍为 `*`，仅有 peer 的编辑插件不加锁文件。其余四包的清单版本及依赖与锁一致。
- 上次发布源：用量 `4aa2f02`，其余 `43a5ca4`，已核对当时的分发树。按各自完整差异归档 CHANGELOG，保留空的 `[Unreleased]`，未更改旧版条目。Pi 1.10.0 的 `parseChangelog` 与 `getNewEntries` 从上次版本各识别出且仅识别出本次版本。

| 插件 | 兼容性及实际交付 | Linux 本地回归 |
| --- | --- | --- |
| 编辑 | 精确校验 1.10.0 SDK；核对模型提示、原生 edit 结果及渲染，重复显示时不重复追加恢复提示 | `npm run test:offline`：41 单测、宿主和类型检查通过 |
| 图片 | 含上次发布后恢复的 TUI 等待、取消和历史预览。复用排版缓存，检查同宽链接样式切换不会改写旧帧；文本终端栅格链接仅读签名，预览及 RPC 仍读完整文件 | `npm test`、`npm run test:host`：114 单测、54 宿主、17 后台通过 |
| 通知 | 核对界面宽度、生命周期和代理；修复永久 HTTP 错误重试、回执不明重复投递风险、熔断和尝试次数统计 | `npm test`：28 个单测结果及 3 个 CLI、宿主、UI 文件通过 |
| 用量 | Astra 新增不改变 Luna 预热。保留宿主和 Worker 认证存储核对，不设精确生产版本门禁。相同会话、账号和令牌的手工查询共享在途 GET，预热独立采样 | `npm test`、`npm run test:host`、`npm run typecheck`：61 单测、16 宿主及类型检查通过；Node 24.5.0 再验单测通过 |
| 视频 | 核对窄屏、中文和任务链接显示。本地任务 ID 优先直查；等待任务取消落盘后释放容量，限制配置和旧记录读取 | Node 22.19.0 独立包 `npm test`：20 单测、14 宿主及预览检查通过 |

本地为 Linux x64，默认 Node 24.22.2、TypeScript 5.9.3，按各包目录执行；Actions 默认 Node 24.22.1，视频测试使用 22.19.0。视频、通知、用量在本地并行验证期间曾出现超时，未放宽断言或时限，整套重跑通过，主分支和发布 CI 均通过。共享校验器 33 项、[五插件同会话探针](../pi-performance-audit/host-probe.mjs)及[故障回归](../pi-performance-audit/failure-probe.mjs) `--verify` 通过。

使用隔离 Profile、模拟凭据和回环服务，未使用真实服务商生成、预热或外发通知。未另做五包在真实消费端的安装升级或更新弹窗验收。图片和视频用户升级前应先确认没有在途任务。
