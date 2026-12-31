# Changelog

## [Unreleased]

## [0.6.0]

### Fixed

- 全局或项目配置读取失败时，提示词和检索各自沿用该清单的上一次有效快照；没有快照时暂停该作用域的自主发现，仍可手动调用。修复后下一轮对话或查询自动恢复。
- 配置文件的符号链接失效时，不再误用上游默认值或在保存时覆盖链接。

### Breaking Changes

- `/skill-manager`、冲突提醒和 CLI 从 Visibility 移至独立的 Management 扩展。默认安装无需更改；若在 `packages[].extensions` 中列出旧入口，请添加 `extensions/management.ts` 并执行 `/reload`。关闭 Management 不影响已保存偏好的执行。
- TUI 不再接受带名称的冲突处理参数。请打开 `/skill-manager` 后按 `Y` 恢复检索、`N` 或 `Enter` 接受上游、`B` 接受剩余项。独立 CLI 的 `list`、`apply`、`accept` 不变。

## [0.5.0]

### Added

- `/skill-manager` 统一管理全局和项目 Skill 的 Resident、On Demand、Manual Only（仅手动调用）状态，可恢复上游默认值。原生仅手动调用的 Skill 可明确授权检索，但不能常驻。
- 可通过 `skill-manager list/apply/accept` 或 `pi -p --skill-manager` 查询状态、批量修改偏好或处理冲突。JSON 结果区分已保存、未变化和失败的项。
- 已选 On Demand 的普通 Skill 更新为仅手动时，先按上游转为 Manual Only，保留原偏好。每轮冲突只提醒一次。在 `/skill-manager` 按 `Enter` 逐项接受、`Y` 逐项恢复检索，或按 `B` 接受所有剩余项。

### Changed

- 管理器以所在栏表示当前状态，`*` 只标记与原栏不同的项，移回即清除。配置是否保存以审核页为准。
- `skill_select` 在匹配前应用发现偏好。旧版隐藏名单继续生效，不授予原生仅手动 Skill 检索权限。

### Breaking Changes

- `/skill-visibility` 改为 `/skill-manager`。旧配置无需迁移。
- `skill-visibility` 和 `--skill-visibility` 已移除。改用 `skill-manager` 和 `--skill-manager`。插件不再修改 PATH，请自行添加插件的 `bin` 目录或使用 Pi 参数。
- 普通 Skill 的 `--hide` 改为 `--on-demand`，`--restore` 改为 `--default`。脚本需按新版 JSON 读取结果。Manual Only 对应 `--manual-only` 和 JSON 值 `manual-only`，配置仍用 `manual`。
- 已移除 `visibilityApi().list/apply`。依赖该接口的自动化请改用 CLI。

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
