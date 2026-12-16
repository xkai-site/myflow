# pi-usage-openai v0.4.1 发布记录

2026-12-10，仅发布 `pi-usage-openai`。后台预热由 Pi 1.9.0 精确版本门禁改为宿主与 Worker SDK 版本一致性、实际原生认证存储和账号的运行时验证；无法确认则不启动，不回退认证。只读 `/usage-openai` 不变。

- MyFlow 源提交：[`4aa2f029420ec4bbb4fdf675b95b437e709f0d70`](https://github.com/xkai-site/myflow/commit/4aa2f029420ec4bbb4fdf675b95b437e709f0d70)，由 [PR #11](https://github.com/xkai-site/myflow/pull/11) 合并。合并前 [Plugin CI](https://github.com/xkai-site/myflow/actions/runs/48518719668)、合并后 [main CI](https://github.com/xkai-site/myflow/actions/runs/48520886736) 均通过五插件三平台回归。
- [最新稳定版兼容性检查](https://github.com/xkai-site/myflow/actions/runs/48520953313) 从同一源提交手动触发，npm `latest` 实际为 Pi 1.9.0；Ubuntu 上单测、宿主测试和类型检查均通过。正式 Pi 1.8.0 另在 Linux x86_64 / Node 24.22.2 对 v0.4.1 通过 56 个单测、16 个宿主测试和类型检查，含两个真实子进程竞争 OAuth 锁且只轮换一次、撤权后仍完成写回。未对 Pi 1.8.0 复跑 Windows、macOS，也未实测其他版本。
- [发布工作流 #48521230634](https://github.com/xkai-site/myflow/actions/runs/48521230634) 在同一源提交重新通过 Windows 2025、Ubuntu 24.04 和 macOS 15 的 Usage 发布门禁后完成分发。测试使用合成凭据和模拟响应，未使用真实账号或发起付费请求。
- 分发提交：[`e7b16ebfd9863b4d8a29394b62394f0c82681432`](https://github.com/xkai-site/pi-usage-openai/commit/e7b16ebfd9863b4d8a29394b62394f0c82681432)。发布时，分发仓库的 `main` 和 [`v0.4.1`](https://github.com/xkai-site/pi-usage-openai/tree/v0.4.1) 均指向发布作业日志中的该提交。其文件树与上述 MyFlow 源提交的 `work/scripts/pi/pi-usage-openai/` 目录完全一致。
