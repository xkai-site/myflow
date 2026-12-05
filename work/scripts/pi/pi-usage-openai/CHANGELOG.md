# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.3.0]

### Added

- 新增 `/usage-openai-warmup`，可设置每日检查时间、查看独立后台状态和检查记录。预热默认关闭，不影响只读的 `/usage-openai`。明确授权后，仅在符合额度条件的 Plus 账号上尝试启动尚未开始的五小时窗口，每日最多发出一次模型请求；不会提前重置活动窗口，提交结果不明时也不重发。
- 自动预热不随 Pi 会话退出而停止，但系统重启后不会自动恢复。请先关闭 Codex 自动充值再启用；插件无法检测自动充值是否开启，预热不保证零费用。旧版后台检查授权不会自动转为发送授权；如界面提示旧检查仍在运行，先关闭它，再重新授权。

### Fixed

- `/usage-openai` 能显示具有主、次窗口的附加额度，并以对应功能名称区分这些窗口，避免与订阅窗口混淆。

### Breaking Changes

- 插件现在要求 Node.js 24.5.0 或更高版本，以 Pi 1.8.0 为兼容基线。更新前请升级过旧的 Node.js 和 Pi；后台预热管理需要通过 npm 安装的 Pi。通过本地源码路径加载时，请先在插件目录运行 `npm ci --legacy-peer-deps --ignore-scripts`；Git Package 的运行依赖由 Pi 安装。
