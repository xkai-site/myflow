---
name: release-changelog
description: Use this before releasing plugins under work/scripts/pi/, or when the user explicitly requests that the project Changelog be organized.
---

## Writing Principles

1. 用户视角：记录用户能够感知的变化，而不是代码修改。
2. 变化导向：以独立、有意义的行为变化为记录单位，而不是以 Commit 或文件为单位。
3. 价值优先：只记录值得用户和维护者了解的变化，避免内部实现细节堆积。
4. 准确完整：基于实际代码变化，不夸大功能；Breaking Changes 必须说明影响和迁移方式。

## Changelog Structure

Changelog.md结构示意：
```markdown
# Changelog

All notable changes to this project
are documented in this file.

## [Unreleased]

### New Features

### Breaking Changes

### Added

### Changed

### Fixed

### Security

### Deprecated

### Removed

## [x.y.z] - YYYY-MM-DD

...
```
Attention:
- Changelog分类并非完全互斥关系，仅保留有实际内容的分类
- New Features:本版本最值得用户关注的新功能和能力，作为版本亮点
