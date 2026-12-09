# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.2.0]

### Breaking Changes

- RPC 生成命令由等待成品改为返回本地任务 ID。TUI/RPC 调用方通过 `/video status <task-id>` 获取成品，通过 `/video cancel <task-id>` 请求取消。不再使用 Escape 或 RPC `abort` 停止任务。

### Added

- 随包执行端按需启动，同一 Profile 支持多个视频任务在途。Pi 退出、重载或切换会话不会取消已受理任务；更新或回退前用 `/video drain` 排空并等待执行端退出。
- RPC 可用 `--request-id` 重传同一次生成意图而不重复提交。继续支持手动查询和下载旧项目任务；提交结果未知时不会自动重新生成。

### Fixed

- 下载按实际字节限额，处理磁盘短写并在完整校验后原子发布 MP4；相同远端状态不再反复写盘。

## [0.1.0]

### Added

- 首次作为独立 Pi Git Package 分发，提供 `/video` 生成向导及文生视频、首帧图生视频和参考图生视频的参数式命令。可在原项目恢复已记录任务的查询与下载，无需重复提交。
