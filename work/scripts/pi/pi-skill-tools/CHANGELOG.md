# Changelog

## [Unreleased]

### Added

- 使用 `skill-visibility --help` 查看命令语法和生效范围。

## [0.3.0]

### Added

- 用 `/skill-visibility` 在双栏界面中隐藏或恢复 Skill。两栏分别记住浏览位置，按 `C` 可核对本次变更，按 `A` 可关闭自动保存，改为批量确认。
- 支持通过命令行查询名单和批量调整可见性，返回 JSON，按需附带 Skill 描述。

### Changed

- 用户级 Skill 的黑名单在所有项目间共享，项目级 Skill 可按工作树单独管理。已打开的会话在下一轮读取最新设置，无需 `/reload`。黑名单不影响检索和手动调用。

## [0.2.0]

### Added

- 新增默认启用的 Feedback 扩展，在本地 Pi Session 中记录成功的 Skill 检索和入口文件读取，包括 CodeMode 嵌套调用。可用 `pi config` 单独关闭。
- `skill_select` 的 `details` 新增有序候选名称、实际返回上限和算法版本，检索排序与返回文本不变。

### Fixed

- `skill_select` 不再检索声明 `disable-model-invocation: true` 的 Skill，`total` 只统计可检索项。Visibility 黑名单本身不影响检索，原生手动调用和入口读取记录不变。

## [0.1.1]

### Changed

- 技能检索现在能在连续中文描述中匹配短关键词，并支持中文与英文关键词混合查询。
- 改进 `skill_select` 的调用提示，使现有技能不完全适用时也能检索其他注册技能。

## [0.1.0]

### Added

- 按名称隐藏全局 Skill 的系统提示词条目，保留原生手动调用，不修改上游文件。
- 可独立启用 `skill_select`，从 Pi 注册表检索用户、项目和包提供的 Skill。
- 英文检索支持常见词形变化，优先返回覆盖更多不同关键词的结果；仅匹配名称片段不会单独命中。
