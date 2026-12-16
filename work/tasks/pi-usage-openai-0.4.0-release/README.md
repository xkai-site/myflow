# pi-usage-openai v0.4.0 发布记录

2026-12-10，仅发布 `pi-usage-openai`。后台预热管理和独立 Worker 的精确 npm 宿主版本改为 Pi 1.9.0，不再支持 1.8.0；只读的 `/usage-openai` 不受这个门禁影响。升级前，在旧版 Pi 中关闭后台并等待退出，再升级 Pi 和插件。

- MyFlow 源提交：[`37bf82fa29743335da5f58c75eba5e0a58f07e41`](https://github.com/xkai-site/myflow/commit/37bf82fa29743335da5f58c75eba5e0a58f07e41)，来自 [PR #10](https://github.com/xkai-site/myflow/pull/10)。合并前[五插件三平台 CI](https://github.com/xkai-site/myflow/actions/runs/48488377882) 全部通过。
- [发布工作流 #48488744532](https://github.com/xkai-site/myflow/actions/runs/48488744532) 从上述 `main` 提交触发；Manifest / Lockfile、严格 Changelog、Windows 2025 / Ubuntu 24.04 / macOS 15 测试和发布作业均成功。
- 分发提交：[`1a15aad60b802e6caf4bbc2d744aa5dc013022e0`](https://github.com/xkai-site/pi-usage-openai/commit/1a15aad60b802e6caf4bbc2d744aa5dc013022e0)。发布时，GitHub API 与 `git ls-remote` 均确认分发仓库的 `main` 和 [`v0.4.0`](https://github.com/xkai-site/pi-usage-openai/tree/v0.4.0) 指向该提交。其文件树与上述 MyFlow 源提交的 `work/scripts/pi/pi-usage-openai/` 目录完全一致。
- 消费端验收：Linux x86_64、Node 24.22.2、Pi 1.9.0。在隔离 Profile 安装旧分发 `v0.3.1` 并用 TUI 建立基线，再执行 `pi update git:github.com/xkai-site/pi-usage-openai` 更新至 `v0.4.0`。核对安装 HEAD、RPC 的 `/usage-openai` 和 `/usage-openai-warmup` 命令来源，确认全新 TUI 启动展示 **Extension Updates**。未登录真实 OAuth 或发起付费请求。

Edit、Image、Video 和 Notification 不为本次 Pi 1.9.0 兼容性升级重新发版。Image 当时尚未分发的原生 TUI 修复不包含在本次发布中。兼容性回归的完整范围见 [Pi 1.9.0 验收](../pi-1.9.0-compatibility/README.md)。
