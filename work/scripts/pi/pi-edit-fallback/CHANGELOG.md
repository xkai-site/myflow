# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.1.4]

### Changed

- 维护单文件扩展时，`npm run typecheck` 现在会报告引用包外 TypeScript 源码和未使用的局部变量，便于在分发前发现遗漏。编辑恢复提示和安装方式保持不变。

## [0.1.3]

### Changed

- 歧义编辑的恢复提示现在仅在 bash 工具和 Git 均可用且获准时建议使用补丁；否则要求停止并说明原因。旧会话重放的原版提示也会从终端渲染中隐藏，避免重复显示。

## [0.1.2]

### Changed

- 兼容性验证基线更新到 Pi 1.10.0。扩展仍不修改系统提示，成功编辑继续显示原生 diff。
- 减少识别和重复显示 `edit` 错误时不必要的文本拼接与复制。跨文本块的多处匹配诊断仍可识别，恢复提示只追加一次，终端保留原生错误显示。

## [0.1.1]

### Changed

- 兼容性验证基线更新到 Pi 1.8.0；多处匹配时的重试提示及原生 diff 显示保持不变。

## [0.1.0]

### Added

- 首次作为独立 Pi Git Package 分发。原生 `edit` 因匹配到多处文本而失败时，为 Agent 补充重新定位和重试的步骤，不自动修改文件，也不改变成功编辑的原生 diff 显示。
