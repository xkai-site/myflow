---
name: myflow-plugin-ci
description: Use for MyFlow Pi plugin pull requests (create, update, merge), Plugin CI monitoring, failure diagnosis, retries, and macOS compatibility checks. Covers work/scripts/pi/ and shared plugin workflows, not the standalone Image project.
---

# MyFlow 插件 PR 与 CI

创建 PR 不代表获准合并；排查失败也不代表获准重试或发布。

## 创建和更新 PR

1. 确认目标分支和受影响的插件。多个 PR 修改同一段代码或同一份更新说明时，先确定合并顺序。仅在解决冲突、依赖主分支的新行为或仓库要求时同步 `main`，避免反复触发检查。
2. 按插件 README 做本地验证。若修改了共享检查或工作流，在仓库根目录运行 `npm ci --prefix .github/scripts --ignore-scripts`，再运行 `node --test .github/scripts/*.test.mjs`。在 PR 中区分本地已验证项和待 CI 验证项。
3. 若只要求创建 PR，返回 PR 链接和当前状态即可。若要求跟进到检查通过或合并，记录 Actions 运行链接并跟踪结果。排队期间可继续处理不依赖检查结果的任务。

## 判断能否合并

1. 用 `gh pr view <PR> --json headRefOid,mergeable` 确认 PR 的最新提交和合并状态，再用 `gh pr checks <PR>` 查看检查结果。
2. 核对 `changes`、受影响插件的 Windows 和 Ubuntu 测试，以及仓库要求的其他检查。若未选中任何插件，按[变更范围](../../../wiki/tech/pi-plugin-release.md#测试与发布)核实跳过原因。
3. 必要检查通过且获准合并后，执行 `gh pr merge <PR> --match-head-commit <SHA>`。将 `<SHA>` 替换为第一步的 `headRefOid`，避免合入未经检查的新提交。

合并后，用合并提交的 SHA 跟踪 `main` 上单独触发的 CI。若检查失败，继续排查，无需暂停无关任务。

## 何时补测 macOS

若变更涉及路径与权限、进程与终端、系统凭据、原生依赖、安装打包或共享宿主，评估是否需要在合并前[单独验证 macOS](../../../wiki/tech/pi-plugin-release.md#macos-兼容性检查)。验证 PR 时，选择本仓库的 PR 源分支并核对运行的 SHA。默认分支的定时检查不能证明 PR 已通过。

macOS 检查默认不阻塞普通 PR。若用户要求验收 macOS，须通过后再合并；若已发现与本次变更相关的回归，须先修复。独立检查不能替代发布测试。

## 诊断失败

先核对触发事件、提交 SHA 和尝试次数，再逐个查看异常作业。用 `gh run view <ID> --attempt <N>` 查看指定尝试。若有失败步骤，加 `--log-failed` 查看日志；若没有执行任何步骤，查看 Actions 页面上的 **Annotations**。仅凭 `cancelled` 无法判断原因。

| 证据 | 处理 |
| --- | --- |
| 同一 PR 的新运行取代了旧运行 | 跟踪最新提交，不重跑旧任务。 |
| 未执行任何步骤，且 GitHub 明确报告未分配到托管运行器 | 记为调度失败，测试未运行。 |
| 类型检查、清单、更新说明或测试断言报错 | 从首个失败步骤入手，在相同宿主和平台上复现。不要归因于其他平台的调度失败。 |
| 文件访问异常、未知退出码或疑似偶发失败 | 保留日志和复现条件，先查明原因。重试成功不代表问题已修复。 |

## 重试条件

若失败的是发布工作流，先按[发布流程](../myflow-plugin-release/SKILL.md#发布指定插件)核对分发状态。托管运行器分配失败由 [Retry plugin release](../../../wiki/tech/pi-plugin-release.md#发布调度失败时的自动重试) 处理。先检查是否正在等待或已开始重试，跟踪原运行的最新尝试，不要并行手动重跑。仅因 `main` 前进不应停止重试，按发布流程用 `check-release-inputs.mjs` 核对发布内容和提交历史。

确认所有失败均由临时基础设施问题引起、提交仍有效且已获重试授权后，才执行 `gh run rerun <ID> --failed`。同一次运行自动、人工合计最多重试两次。若仍未通过，报告运行链接、受影响的平台、已确认的原因和待验证项。
