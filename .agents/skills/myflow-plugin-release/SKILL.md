---
name: myflow-plugin-release
description: 在 MyFlow 接入 Pi 插件，或为 work/scripts/pi/ 的插件变更整理提交、编写 Commit Message、核对版本与锁文件、推送并检查 CI、发布独立版本及验收 Git Package 安装与更新时使用。
---

# MyFlow 插件交付

从 MyFlow 根目录操作；`work/scripts/pi/<插件名>/` 是源码，同名公开仓库只接收分发。**以本次请求为授权边界**：只要求审核就不提交，授权提交不等于授权推送或发布。

## 从当前仓库确定交付范围

1. 读适用的 `AGENTS.md`、插件 README 和 `work/tasks/` 中与本次目标相关的记录。用 `git status --short --branch`、`git diff`、`git diff --cached` 分别核对分支、未暂存和已暂存内容；打开相关未跟踪文件。用 `git log @{u}..HEAD --oneline` 和对应的 `git show` 核对待推送提交（无上游时先确认目标分支）。任务记录解释意图，实际行为以 diff 为准。
2. 逐插件说清「改前 → 改后」、测试证据、要交付和要保留的路径。若目标已提交但未发布，从上次发布记录的 MyFlow 源提交起比较插件子目录，不因工作树干净就认定无变更。范围不明或暂存区混有他人工作时停下确认，不一键 `git add .`、不擅自撤销暂存。
3. 日常开发每次改变消费者可感知的安装、配置或运行行为，就把结果写进对应插件根目录 `CHANGELOG.md` 的 `[Unreleased]`，不等到发布前补写。纯测试、内部整理或仓库交付工具变更不凑条目，通常只需提交和 CI。新增插件先完成下节接入；有待分发的对外变化时，再为该插件定版。

## 接入新插件（一次）

1. **建立独立包。** 目录名、`package.json.name` 和分发仓库名用同一个 `pi-…` 名称（小写字母、数字，以单个连字符分段）。按[插件开发约定](../../../wiki/tech/pi-extension-development.md)准备 `pi.extensions`、依赖、测试、README、CHANGELOG 与 LICENSE；在[根 README 的插件索引](../../../README.md#插件)登记。保留本地加载方式，确保插件目录单独取出后也能使用。
2. **接入测试。** [变更选择工作流](../../../.github/workflows/plugin-ci.yml)自动扫描 `work/scripts/pi/*/package.json`，无需登记 CI 矩阵。让包的 `npm test` 运行实际回归；需要安装依赖时提交 lockfile，共用作业才会运行 `npm ci`。先在插件目录复跑。只有默认步骤不能覆盖所需的宿主或专项测试时，才调整[共用测试作业](../../../.github/workflows/test-plugin.yml)，让 CI 与发布共用同一门禁。
3. **登记手动发布。** 将目录名加入[发布工作流](../../../.github/workflows/release-plugin.yml)的 `on.workflow_dispatch.inputs.plugin.options`。不要为新插件复制一份工作流。注册会改到工作流，因此首次接入 CI 跑全部插件是预期行为。
4. **准备目标和权限。** 经用户授权后，用 `gh repo view xkai-site/<插件名>` 核对目标。确认不存在时，用 `gh repo create xkai-site/<插件名> --public` 创建空仓库；若同名仓库已有不明历史，停下确认用途。首发前检查待分发子目录的 Git 历史也可公开。按[分发指南的授权说明](../../../wiki/tech/pi-plugin-release.md#一次性授权)，让维护者将新仓库加入现有 PAT 的选定仓库范围，复用 Repository Secret `MYFLOW_RELEASE_TOKEN` 和仅允许 `main` 部署的 `plugin-release` 环境。无需索取 Token 值。

## 准备版本与提交

1. **只为待发布插件定版。** 用 `git ls-remote --tags --refs --sort=-v:refname https://github.com/xkai-site/<插件名>.git 'v*'` 核对分发标签；查询失败不是首发。首发可沿用清单的稳定 `X.Y.Z`。后续相对最近发布版按兼容修复 / 向后兼容的新功能 / 破坏性变更选 patch / minor / major；`0.x` 的不兼容调整结合已有约定说明。清单已是合适的待发布版本就复用，不再加一。
2. **归档与同步版本。** 对照上次发布子树与本次交付 diff，把实际交付的 `[Unreleased]` 条目归入 `## [X.Y.Z]`，留下空的 `## [Unreleased]`；破坏性变更写明影响和迁移方式，不预填发布日期。未交付的改动不要记入该版。然后在插件目录执行 `npm version X.Y.Z --no-git-tag-version --ignore-scripts` 同步版本，不生成 Git 提交或标签。若清单已正确、仅锁版本滞后，加 `--allow-same-version` 使用同一目标版本；两者都正确则不运行。核对 diff 不含无关依赖升级。不要删必要的锁或为仅用宿主 peer 的插件造锁。
3. **提交门禁。** 从仓库根目录对涉及的插件运行 `node .github/scripts/check-plugin-lock.mjs work/scripts/pi/<插件名>` 和 `node .github/scripts/check-plugin-changelog.mjs work/scripts/pi/<插件名>`；准备发布时另跑后者的 `--release` 模式，并人工确认记录准确覆盖本次交付。按[共用测试作业](../../../.github/workflows/test-plugin.yml)准备宿主、有锁时执行其中的 `npm ci`，在插件目录跑适用的测试。按目标路径或 hunk 暂存，复核 `git diff --cached --check` 和完整暂存 diff：版本、锁、更新说明、提交消息及通过测试的内容必须对应本次提交，不能依赖未暂存文件才能通过。
4. **根据暂存 diff 写 Conventional Commit。** `type(scope): 具体目标或行为变化`。例如 `fix(pi-notification): derive run cost from Pi session usage`，而不是 `fix(pi-notification): fix issues`。多项实质变化用正文解释关键行为、设计取舍及兼容性影响；单一明确改动不必凑正文。不用笼统的 update / improve，不罗列文件名，不写 diff 无法支持的效果。确认授权后执行 `git commit -m "标题"`（有正文时加第二个 `-m`）。提交后用 `git show --stat HEAD` 和 `git status --short --branch` 确认 SHA、范围及余留修改。

## 推送与发布

1. **推送。** 核对远端、分支、待推送提交及授权后执行普通 `git push`。用 `git ls-remote origin refs/heads/<分支>` 对照预期 SHA。按仓库流程进入 MyFlow `main`（经 PR 时取合并后的 SHA）；用 `gh run list -R xkai-site/myflow -w plugin-ci.yml --event push --commit <main-SHA>` 找到对应运行，再用 `gh run watch <run-id> -R xkai-site/myflow --exit-status` 确认成功及预期插件确实受测。只推了主题分支时报告 PR 检查或待合入状态，不当作 `main` 已通过。
2. **发布。** 仅在用户已授权、目标插件已在预期 `main` 提交通过 CI 后，复核远端 `main` 仍指向该 SHA，再按[手动发布步骤](../../../wiki/tech/pi-plugin-release.md#测试与发布)从 `main` 调用 `release-plugin.yml` 选择该插件。核对本次运行的插件及 `headSha`，等待 `test`（含严格 Changelog 检查）、`publish` 均成功。失败时用 `gh run view <run-id> -R xkai-site/myflow --log-failed` 报告实际失败步骤和原因；不跳测试、不强推、不手推子树或标签、不改业务逻辑迁就发布。

## 验收与交付

- **发布：** 对照 Actions 摘要核实预期 MyFlow 源 SHA、分发 SHA 和版本；用 `git ls-remote https://github.com/xkai-site/<插件名>.git refs/heads/main refs/tags/vX.Y.Z` 确认两者在发布时均指向该分发 SHA，并核对该提交根目录的 `CHANGELOG.md` 和 `package.json.version` 与该标签一致。
- **安装与加载：** 按[消费端步骤](../../../wiki/tech/pi-plugin-release.md#远程机器安装与更新)在干净 Profile 安装未固定 ref 的 Git 包，核对安装 HEAD 与标签一致。重启或 `/reload` 后验证命令、事件处理器或渲染器来自这个 Git 包，而非本地副本。`pi list` 只能证明安装声明存在。
- **更新：** 在同一干净 Profile 以未固定 ref 的来源保留旧版，先全新启动 Pi 建立版本基线。下一版发布后，启动 Pi 等待 **Package Updates Available**，确认提示未自动更改安装 HEAD，并执行 `pi update --extensions`。核对新标签和安装 HEAD，退出后全新启动（不是 `/reload` 或恢复有消息的会话），确认加载情况及 **Extension Updates** 中的新版本内容。旧版没有 `CHANGELOG.md` 时，第一次升级只建立日志基线；记录 Git 更新与通知验收各自的结果，等下一个真实版本验证日志展示，不制造空版本。
- **交付：** 分列提交（SHA）、推送（远端 SHA / CI 链接）、发布（版本 / 运行链接 / 分发 SHA）、消费端验证（环境 / 实测结果）；未授权、无需、失败或待验的阶段如实标明。发版证据在 `work/tasks/` 留档。证据示例见[首次试点记录](../../../work/tasks/pi-git-distribution/README.md)；不覆盖历史记录。
