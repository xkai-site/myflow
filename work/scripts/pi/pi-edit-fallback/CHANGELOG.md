# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.1.1]

### Changed

- 兼容性验证基线更新到 Pi 1.8.0；多处匹配时的重试提示及原生 diff 显示保持不变。

## [0.1.0]

### Added

- 首次作为独立 Pi Git Package 分发。原生 `edit` 因匹配到多处文本而失败时，为 Agent 补充重新定位和重试的步骤，不自动修改文件，也不改变成功编辑的原生 diff 显示。
