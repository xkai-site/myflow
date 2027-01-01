# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.3.0]

### New Features

- Add, connect and test multiple mailboxes in `/notify`. Route each rule to the accounts you choose by channel ID. Alongside QQ Mail, you can now use 163 Mail or a custom SMTP server with TLS or mandatory STARTTLS.

### Breaking Changes

- **Check your QQ sender before upgrading.** The existing authorization code stays in place and binds to one QQ sender. The built-in `email` address takes priority, even when disabled, then the first configured QQ address. If neither exists, the first account to use or save the legacy code claims it. Authorize other accounts separately.
- Only the built-in `email` channel defaults to QQ. For other mail channels, select a provider in `/notify` or set `options.transport` explicitly, then enable the channel. Remove unsupported options and use one plain address per recipient entry; all mail channels now validate these settings before sending.
- Older sessions that explicitly enabled email without recording the account keep that mailbox off until you verify and re-enable it in `/notify`. Explicitly disabled channels stay off. Sessions that inherited the default still follow it for the same account.

### Security

- System credentials, Linux credential files and environment overrides are scoped to the SMTP account. Changing the sender, server, connection security or login does not transfer credentials or permission to send. Re-enable the mailbox after verifying the new account.
- Resuming a session or reloading settings no longer reopens disabled channels when IDs contain `secret`, channel types conflict or snapshots are damaged. Unsafe channels stay off. If the session cannot be recovered safely, notifications stop for that session. Check `/notify` → `Ctrl+O` for details.
- Disabling or replacing a channel or revoking full-content access cancels affected deliveries. Restoring the settings does not replay those messages.
- Updated Nodemailer to 11.4.1 to fix SMTP reply handling and address parsing vulnerabilities. Cancelling a send now closes the active SMTP connection without retrying a message whose delivery is uncertain.

### Fixed

- Concurrent saves and resets of notification defaults now report a conflict instead of silently overwriting another Pi instance's changes.
- Saving one mailbox no longer adds other unsaved accounts to the shared routing list.
- You can still turn off notifications when a session rule is invalid. Diagnostics identify the affected rule.
- Notification severity, cost sampling and the settings display now agree when a run is aborted after hitting the output limit.
- Reloading settings restores Webhook delivery once the required environment variable is available in the running process. Editing another channel or switching between brief and full content no longer resets failure protection for unchanged channels.

## [0.2.10]

### Fixed

- 修复在带代理环境或子进程启动较慢的机器上，离线 Webhook 和邮件测试可能误报失败的问题。实际通知的代理、超时与重试策略保持不变。

## [0.2.9]

### Changed

- 已排队通知会绑定提交时的接收方式；设置重载后不会把旧通知发往已更改的渠道或使用过时的邮件内容。
- 邮件凭据在投递时不可用会明确记为未投递，而不是当作投递故障继续重试。

### Fixed

- HTTP 错误响应已收到状态码后，即使响应正文挂起也按该状态分类；中断正文不会留下部分诊断内容。
- 邮件投递 worker 可在不安装 Pi 宿主依赖的独立生产依赖布局中运行。

## [0.2.8]

### Changed

- 插件兼容基线更新至 Pi 1.10.0，无需迁移通知配置或更改接收端协议。

### Fixed

- 人员 Webhook 不再重试被拒绝的重定向或 401 等永久性错误。网络错误、HTTP 408、429 和 5xx 仍可在投递预算内重试。
- 人员 Webhook 或邮件投递超时、子进程中断未返回结果时，不再自动重发，以免重复送达。若 SMTP 回执不明确，仍会尝试其余收件人，但不再重试整批邮件。
- 通知渠道从投递失败触发熔断时开始冷却，不再把投递耗时计入冷却期。冷却期满只允许一次探测，探测失败则重新冷却；并发投递的迟到结果不会再打乱恢复状态。
- 投递日志和测试回执按渠道记录实际尝试次数，熔断拦截记为 0 次。只有真正发起重试时才记录 `delivery_retry`。

## [0.2.7]

### Changed

- SMTP 和人员 Webhook 由插件自带的短时子进程发送，Pi 钩子不等待传输。重载、切换会话或超出退出收尾时限会取消旧投递；不补发、不写投递队列到磁盘。机器消息 API 不受影响。
- 人员 Webhook 不再使用自定义的进程内 `fetch` 或 dispatcher。依赖 `--require`、`--import` 或自定义 loader 的启动环境需按 README 改用支持的代理和 TLS 设置，否则不会投递。

### Fixed

- 被冷却拦下或队列拒收的通知不再占用后续通知的合并窗口。
- 运行中启用人类通知或热重读启用 API 时，仍按首次 `agent_start` 的费用基线计算本次运行成本；没有费用消费者时跳过结算采样。
- 人类 Webhook 沿用 Pi 已生效的代理地址、投递时的 `NO_PROXY` 和受支持的 Node TLS 设置，兼容 Node.js 22.19.0。无法继承策略时拒绝发送；代理连接失败不会回退直连。
- 内置与自定义邮箱在受理及投递时都校验原始配置，无效的收件人列表不会投递，完整回复模式也不例外。
- Windows toast 超时会取消 PowerShell；显示结果无法确认时不重试，以免重复弹出。

## [0.2.6] - 2026-12-03

### Fixed

- 通知与消息 API 的运行成本改按运行开始到最终结算期间 Pi 已入账的增量计算，包含该区间内的重试与压缩恢复。结算后才入账的费用不回填已发出的通知；未知运行成本不会被显示成零。
- 消息 API 的会话成本使用与 Pi `/session` 相同的统计口径，包含已记账的历史和独立用量，重载插件或恢复会话不会再从零开始统计。
