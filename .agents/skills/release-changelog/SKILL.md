---
name: release-changelog
description: Use before releasing a Pi plugin under work/scripts/pi/ or when the user explicitly asks to organize the project changelog. Group unreleased changes into user-facing release notes and explain breaking changes.
---

# 整理 Changelog

对照实际改动，只记录值得用户或维护者了解的变化。每条聚焦一个行为，说明用户能做什么、哪里变了或需要采取什么操作。不要照抄提交信息、罗列文件或堆砌实现细节。

## 选择分类

只保留有内容的分类。同一变化适合多个分类时，选最能说明其影响的一类，避免重复。

- `New Features` 突出本版最值得关注的新能力，其他新增内容归入 `Added`。
- `Breaking Changes` 写明受影响的用户或用法，并给出迁移步骤。
- 其余变化按需归入 `Changed`、`Fixed`、`Security`、`Deprecated` 或 `Removed`。

## 维护 Pi 插件的版本记录

按[仓库语言约定](../../../README.md#product-conventions)和[插件开发规范](../../../wiki/tech/pi-extension-development.md#维护-changelog)维护插件根目录的 `CHANGELOG.md`：

- 日常变更写在 `[Unreleased]` 下，不补进旧版本。
- 准备发布时，将本次交付的条目归到与 `package.json.version` 一致的版本下，保留空的 `[Unreleased]`。
- 版本从新到旧排列。仅在发布日期已确认时使用 `## [X.Y.Z] - YYYY-MM-DD`，否则省略日期。

归档示例：

```markdown
# Changelog

## [Unreleased]

## [1.2.0]

### Added

- Filter updates by plugin name.

### Fixed

- Switching plugins no longer shows updates for the previous plugin.
```
