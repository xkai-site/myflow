# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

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
