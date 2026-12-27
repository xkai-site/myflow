---
name: myflow-plugin-release
description: Use to verify, prepare, or publish a standalone MyFlow Pi plugin release from work/scripts/pi/, set up distribution for a new plugin, or validate Git Package installation and upgrades. Skip for commit messages, commits, pushes, or changelog edits alone.
---

# MyFlow 插件发布

源码在 MyFlow 的 `work/scripts/pi/<插件名>/`。同名公开仓库只接收发布，其 `main` 指向最近发布版，不代表开发进度。

只执行用户请求的任务，不自动进入下一阶段。

## 评估发布条件与准备版本

- **评估**：只核对以下事项，报告目标插件、候选版本和阻碍，不改文件。
- **准备**：按需调整发布文件，已有合适版本就复用。准备版本不代表获准推送或发布。

1. **交付范围**：核对候选提交中的目标插件目录。若已有发布版，以上次发布记录的 MyFlow 源提交为基准，比较该目录的变化。区分已进入远端 `main` 的变更和本地改动。工作树干净不代表没有待发布的变更。
2. **版本号**：查询分发仓库的版本标签。确认是首发后，可沿用 `package.json` 中的稳定版本 `X.Y.Z`；后续版本须递增。查询失败不能视为首发。
3. **发布文件**：确认清单、已有锁文件和[本版更新说明](../../../wiki/tech/pi-extension-development.md#维护-changelog)与交付内容一致。按[分发指南](../../../wiki/tech/pi-plugin-release.md#测试与发布)检查锁文件，并用 `--release` 检查 Changelog。

## 发布指定插件

先明确目标插件、版本和交付范围。获准发布后，确认远端 MyFlow `main` 仍指向预期源 SHA，再按[分发指南](../../../wiki/tech/pi-plugin-release.md#测试与发布)触发[发布工作流](../../../.github/workflows/release-plugin.yml)。

发布工作流须在 Windows、Ubuntu 和 macOS 上重新测试该源 SHA 的目标插件，全部通过后才能分发。普通 CI 只测试受影响的插件，按规则跳过不算失败。普通 CI 和独立的 macOS 检查都不能替代发布测试。

### 处理发布失败

按[插件 CI 诊断流程](../myflow-plugin-ci/SKILL.md#诊断失败)区分调度失败和测试错误。不要手动推送子树或标签补救。

核对原运行的源 SHA、`publish` 作业状态、分发仓库的 `main` 和目标标签。重试时不要求 MyFlow `main` 停在原提交。人工重试前，在仓库根目录运行 `node .github/scripts/check-release-inputs.mjs <插件名> <原发布完整SHA>`，检查原提交仍在远端 `main` 历史上，且插件和发布依赖未变。检查失败或已有该插件的新发布请求时停止。重试始终针对原运行，不用新提交替换已测试的提交。

- **确认尚未分发**：托管运行器分配失败时，跟踪[自动重试](../../../wiki/tech/pi-plugin-release.md#发布调度失败时的自动重试)及原运行的新尝试。只有确认没有待执行的自动重试、原授权仍有效且满足 [CI 重试条件](../myflow-plugin-ci/SKILL.md#重试条件)时，才可人工重试原运行。
- **已分发**：核验发布结果，不再重试。
- **状态不明或不一致**：停止并报告实际情况。

### 核验发布结果

1. 核对运行中的插件和源 SHA，确认测试和发布作业均成功。
2. 用运行摘要中的分发 SHA 核实分发仓库的 `main` 和 `vX.Y.Z` 在发布时都指向该提交。
3. 在 `work/tasks/` 记录插件、版本、源 SHA、分发 SHA 和运行链接。若发布失败或结果与预期不符，如实报告。

## 首次接入分发

按[插件开发约定](../../../wiki/tech/pi-extension-development.md#目录与职责)准备独立包，在发布和 macOS 兼容性工作流中登记插件选项。分发会保留插件子目录的提交历史，先确认这些历史可以公开。创建公开仓库或扩大 Token 授权范围须[单独获准](../../../wiki/tech/pi-plugin-release.md#一次性授权)。接入不代表获准首发。

## 验收安装或升级

按[消费端指南](../../../wiki/tech/pi-plugin-release.md#远程机器安装与更新)使用干净的 Pi Profile。

- **安装**：确认 Pi 实际加载了目标提交的插件，不能只看 `pi list`。
- **升级**：以旧版为基线，分别报告插件是否更新、通知是否显示。缺少基线时，只将升级标为待验证，不另发版本，也不改变发布成功的结论。
