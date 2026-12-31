# Changelog

## [Unreleased]

### Added

- `/skill-manager` 统一管理全局和项目 Skill 的 Resident、On Demand、Manual Only（仅手动调用）状态，可恢复上游默认值。原生仅手动调用的 Skill 可明确授权检索，但不能常驻。
- 新增 `skill-manager list/apply/accept` 和 Pi print 参数 `--skill-manager`，可按状态查询、批量设置偏好或接受剩余冲突。和 TUI 共用管理器。Manual Only 对应 `--manual-only` 和 JSON 值 `manual-only`，配置仍用 `manual`。JSON 结果区分已保存、未变化和失败的项。
- 启用 Visibility 后，Agent 可从 Pi 的 Bash 提示发现并直接运行 `skill-manager --help`。帮助包含状态对照、批量迁移示例、JSON 契约与退出码，无需另查文档。外部终端的 PATH 不变。
- 已选 On Demand 的普通 Skill 更新为仅手动时，先按上游转为 Manual Only，保留原偏好。每轮冲突只提醒一次。在 `/skill-manager` 按 `Enter` 逐项接受、`Y` 逐项恢复检索，或按 `B` 接受所有剩余项。

### Changed

- 管理器以所在栏表示当前状态，`*` 只标记与原栏不同的项，移回即清除。配置是否保存以审核页为准。
- `skill_select` 在匹配前应用发现偏好。旧版隐藏名单继续生效，不授予原生仅手动 Skill 检索权限。

### Removed

- **破坏性变更**：删除 `/skill-visibility`、`skill-visibility list/apply`、`--skill-visibility` 和 `visibilityApi().list/apply`。请改用 `/skill-manager` 或新 CLI。普通 Skill 的 `--hide` 对应 `--on-demand`，`--restore` 对应 `--default`。JSON 输出不兼容旧版，不提供公共管理 API。

### Fixed

- 保存全局或项目 Skill 可见性清单时按文件加锁，避免并发保存覆盖其他会话的改动。清单正忙时保存失败，可在另一保存结束后重试；批量保存中已成功的清单无需重试。

## [0.4.1]

### Changed

- `/skill-visibility` 两栏都先列出项目 Skill，再列出全局 Skill。同一来源按名称排序，来源标签用不同颜色区分。
- `*` 统一标记有变更的 Skill。底部显示变更总数和待保存数量，全部保存后持续显示 `All changes saved`。
- 审核页用 `Hide` 和 `Show` 表示隐藏和显示，`Pending` 和 `Saved` 仍表示保存状态。

## [0.4.0]

### Added

- `skill-visibility list` 新增 `visibility` 字段，支持用 `--visible`、`--hidden` 或 `--read-only` 按界面分组筛选。
- 使用 `skill-visibility --help` 查看命令语法和生效范围。

### Changed

- `/skill-visibility` 的 `Visible` 和 `Hidden` 双栏只显示可调整的 Skill。按 `R` 查看只读项及其原有隐藏记录。上游解除仅手动限制后，Skill 会按原有选择回到对应栏。
- `list` 的 `editable` 现在表示能否调整提示词可见性。只读项即使保留了隐藏记录，也会返回 `editable: false`。要判断是否在黑名单中，请查看 `denied`。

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
