---
name: myflow-plugin-release
description: 在 MyFlow 中接入 work/scripts/pi/ 下的新 Pi 插件，或为已接入插件发布独立版本、验证 Git Package 安装与更新时使用。
---

# MyFlow 插件接入与发布

只处理 `work/scripts/pi/<插件名>/` 直接子目录中的插件。MyFlow 是源码维护仓库，同名公开仓库是分发目标。先核对适用的 AGENTS.md 和目标插件 README；从 MyFlow 根目录操作。新插件从接入开始；已接入插件直接进入版本发布。

## 接入新插件（一次）

1. **建立独立包。** 目录名、`package.json.name` 和分发仓库名用同一个 `pi-…` 名称（小写字母、数字，以单个连字符分段）。按[插件开发约定](../../../wiki/tech/pi-extension-development.md)准备 `pi.extensions`、依赖、测试、README 与 LICENSE；在[根 README 的插件索引](../../../README.md#插件)登记。保留本地加载方式，确保插件目录单独取出后也能使用。
2. **接入测试。** [变更选择工作流](../../../.github/workflows/plugin-ci.yml)自动扫描 `work/scripts/pi/*/package.json`，无需登记 CI 矩阵。让包的 `npm test` 运行实际回归；需要安装依赖时提交 lockfile，共用作业才会运行 `npm ci`。先在插件目录复跑。只有默认步骤不能覆盖所需的宿主或专项测试时，才调整[共用测试作业](../../../.github/workflows/test-plugin.yml)，让 CI 与发布共用同一门禁。
3. **登记手动发布。** 将目录名加入[发布工作流](../../../.github/workflows/release-plugin.yml)的 `on.workflow_dispatch.inputs.plugin.options`。不要为新插件复制一份工作流。注册会改到工作流，因此首次接入 CI 跑全部插件是预期行为。
4. **准备目标和权限。** 经用户授权后，用 `gh repo view xkai-site/<插件名>` 核对目标。确认不存在时，用 `gh repo create xkai-site/<插件名> --public` 创建空仓库；若同名仓库已有不明历史，停下确认用途。首发前检查待分发子目录的 Git 历史也可公开。按[分发指南的授权说明](../../../wiki/tech/pi-plugin-release.md#一次性授权)，让维护者将新仓库加入现有 PAT 的选定仓库范围，复用 Repository Secret `MYFLOW_RELEASE_TOKEN` 和仅允许 `main` 部署的 `plugin-release` 环境。无需索取 Token 值。

## 发布一个版本

1. 从目标仓库的 `v*` 标签确认上次版本；在插件清单确定本次稳定版 `X.Y.Z`，已有版本须递增，有 lockfile 则同步。将待发布变更和发布选项合入 MyFlow `main`，核对目标提交及 CI 结果。
2. 获得本次发布授权后，按[手动发布步骤](../../../wiki/tech/pi-plugin-release.md#测试与发布)在 `main` 选择**该插件**。等待本次运行的测试、发布两个作业成功。由工作流完成子树拆分并原子推送分支和标签；失败时检查该运行的日志，不改走手动推送或 npm 发布。

## 验收与交付

- **发布：** 核对 Actions 摘要中的 MyFlow 源提交、分发提交和版本；远端 `main` 与新 `vX.Y.Z` 在本次发布时都应指向该分发提交。
- **安装与加载：** 按[消费端步骤](../../../wiki/tech/pi-plugin-release.md#远程机器安装与更新)在干净 Profile 安装未固定 ref 的 Git 包，核对安装 HEAD 与标签一致。重启或 `/reload` 后验证命令、事件处理器或渲染器来自这个 Git 包，而非本地副本。`pi list` 只能证明安装声明存在。
- **更新：** 保留旧版 Profile，下一版发布后对同一来源执行 `pi update`，确认 HEAD 从旧提交变为新标签对应的提交，并复验加载。只有一个版本时记录“首发安装与加载已验，跨版本更新待验”，不要为了验收制造空版本。
- **交付：** 在 `work/tasks/` 记录本次版本、Actions 链接、源与分发提交、消费端环境及实测范围。证据示例见[首次试点记录](../../../work/tasks/pi-git-distribution/README.md)；不覆盖历史记录。
