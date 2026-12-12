# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.2.1]

### Changed

- 兼容基线更新至 Pi 1.10.0，最低 Node.js 版本仍为 22.19.0。
- `/video status <task-id>` 命中当前项目的本地任务时直接读取该条记录，不再因其他任务记录或旧项目历史损坏而查询失败。
- RPC 示例补充了如何保存请求、区分命令 ID 与任务 ID，以及回执丢失后如何查询和重传同一请求。

### Fixed

- 本地任务 ID 与另一条任务的供应商 ID 相同时，`status` 与 `cancel`、`resume` 一样优先匹配本地任务。要查看另一条任务，请使用它自己的本地 ID。
- 新生成任务还在等待队列时，`/video cancel` 保存取消结果后立即释放队列位置，避免其他任务完成时抢先启动正在取消的任务。
- 活动配置和旧项目任务文件在读取前检查 1 MiB 上限，拒绝非常规文件及读取期间大小变化的文件，避免超量读取或解析不完整的数据。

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
