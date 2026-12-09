---
name: myflow-plugin-release
description: Use this to verify or prepare an independent release of plugins under work/scripts/pi/, integrate new plugins into the distribution, perform a release, or validate Git Package installation and upgrades. Do not use it when only writing commit messages, committing or pushing code, or organizing the Changelog.
---

# MyFlow 插件发布

`work/scripts/pi/<插件名>/` 是源码；同名公开仓库只接收发布，其 `main` 代表最近发布版，不代表 MyFlow 的开发进度。按用户请求选择以下目标，不把它们当作连续步骤。审核不改文件，准备版本不等于授权推送或发布。

## 判断能否发布，或准备版本

- 核对候选提交实际交付的插件内容；已有发布版时，从上次发布记录的 MyFlow 源提交起比较目标插件目录。区分已进入远端 `main` 的内容和仍在本地的改动；工作树干净不代表没有待发布变化。
- 核实分发仓库的版本标签。首发可沿用清单的稳定 `X.Y.Z`，后续版本须递增；查询失败不能当作首发。清单版本、已有锁文件和[本版更新说明](../../../wiki/tech/pi-extension-development.md#维护-changelog)须与实际交付一致。按[分发指南](../../../wiki/tech/pi-plugin-release.md#测试与发布)核对锁文件和发布模式的 Changelog 检查。
- 只问「能否发布」：报告目标插件、候选版本和阻碍，到此为止。要求准备版本时才调整发布文件；已有合适版本就复用，不再加一。

## 发布指定插件

目标插件、版本和交付范围明确且已获发布授权后，确认远端 MyFlow `main` 仍是预期源 SHA，按[分发指南](../../../wiki/tech/pi-plugin-release.md#测试与发布)触发[发布工作流](../../../.github/workflows/release-plugin.yml)。普通 CI 只测受影响的插件；按规则跳过不算失败，也不能作为该插件通过发布测试的证据。发布工作流必须对本次源 SHA 的目标插件重新测试，成功后才能分发。

**完成证据：** 核对本次运行的插件和源 SHA，确认测试、发布均成功；用运行摘要中的分发 SHA 核实分发仓库的 `main` 与 `vX.Y.Z` 在发布时指向同一提交。在 `work/tasks/` 记录插件、版本、源 SHA、分发 SHA 和运行链接。失败或与预期不符时报告实际结果，不手推子树或标签补救。

## 仅在请求涉及以下目标时

- **首次接入分发：** 按[插件开发约定](../../../wiki/tech/pi-extension-development.md#目录与职责)准备独立包，在发布工作流登记插件选项。分发会保留子目录历史，先确认历史可公开；创建公开仓库或扩大 Token 授权范围须单独获准，见[一次性授权](../../../wiki/tech/pi-plugin-release.md#一次性授权)。接入不等于首发。
- **验收安装或升级：** 按[消费端指南](../../../wiki/tech/pi-plugin-release.md#远程机器安装与更新)使用干净的 Pi Profile。安装以目标提交实际加载为准，不以 `pi list` 为准；升级需有旧版基线，分别报告实际更新和通知展示结果。缺少基线就标为待验，不为验收制造新版本，也不因此把已成功的发布记为未完成。
