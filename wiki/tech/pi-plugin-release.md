# Pi 插件的 CI 与 Git 分发

在 MyFlow 的 `work/scripts/pi/<插件名>/` 开发，保留现有本地路径或单文件加载方式。分发仓库是同一 GitHub 账号下的同名公开仓库，只接收发布，不在其中编辑、合并 PR、移动标签或初始化 README。它的 `main` 是最近一次发布，不是 MyFlow 的开发进度。

## 测试与发布

- PR 测试合并结果，推送到 MyFlow `main` 测试本次推送涉及的插件。插件目录外的普通文档、独立的 [Image 项目](../../work/scripts/image/README.md)及其[专用 CI](../../.github/workflows/image-ci.yml) 不触发插件测试；发布重试工作流、重试与发布输入比较脚本及其测试、`plugin-workflows.test.mjs` 只触发共享检查，不扩大插件矩阵（[精确范围](../../.github/scripts/select-changed-plugins.mjs)）。其他工作流、共用检查脚本（`.github/scripts/`）变动或无法确定比较基线时测试全部。删除整个插件不会执行已不存在的测试，也不会删除分发仓库。
- [共享检查](../../.github/scripts/plugin-index.test.mjs)核对插件目录、包名、[首页索引](../../README.md#插件)、[发布选项](../../.github/workflows/release-plugin.yml)和 [macOS 检查选项](../../.github/workflows/plugin-macos-compatibility.yml)。新增或下架插件时同步更新。仓库根目录下先运行 `npm ci --prefix .github/scripts --ignore-scripts` 安装工作流测试的 YAML 解析器，再运行 `node --test .github/scripts/*.test.mjs`。
- PR 和 `main` 推送测试 Windows 和 Ubuntu；[独立兼容性检查](#macos-兼容性检查)只测 macOS。手动发布重新测试三个平台，全部通过后才能分发。三者复用同一个[测试工作流](../../.github/workflows/test-plugin.yml)，使用 Node 24.22.1、Pi 1.11.0 和 TypeScript 5.9.3。每个插件均做[类型检查](pi-extension-development.md#测试与验证)，并将 Git 子目录单独导出，仅安装生产依赖，由 Pi 按包清单加载全部入口。
- 所有插件执行 `npm test`，自动发现 `test/*.test.{ts,mjs}`。通知插件随后执行 `test/*.integration.{ts,mjs}`；OpenAI 用量插件另跑 `test:host`。共享检查和发布预检会核对完整入口及关键套件，避免通配符零匹配或只跑专项仍然通过。用量插件的宿主检查覆盖独立 Worker、Git 更新和合成 OAuth 并发场景。Linux 额外用 Python 3 分配控制终端以验证终端关闭后 Worker 仍能运行，并在 Node 24.5.0 上复跑单测。测试无需账号、付费模型或发布 Token。
- [Usage 最新稳定版兼容性工作流](../../.github/workflows/usage-pi-compatibility.yml) 独立于普通 PR CI 和发布门禁，每周及手动在 Ubuntu 上安装 npm `@earendil-works/pi-coding-agent@latest`，运行 Usage 的 `npm test`、`npm run test:host` 和 `npm run typecheck`。摘要记录实际 SDK 版本及结果；不更新锁定的 Pi 宿主。Pi 1.11.0 是普通 CI 基线，不是 Usage 后台预热的精确版本门禁。
- 安装依赖前检查 Manifest / Lockfile。本地从 MyFlow 根目录运行 `node .github/scripts/check-plugin-lock.mjs work/scripts/pi/<插件名>`。有运行、开发或可选依赖时必须提交 `package-lock.json`；只有宿主 peer 依赖时可不带锁。有锁时，其顶层及 `packages[""]` 的 `name`、`version` 均须与清单一致；通过后仍由 `npm ci` 校验依赖树。
- 安装依赖前也执行 `node .github/scripts/check-plugin-changelog.mjs work/scripts/pi/<插件名>`。普通 CI 允许 `[Unreleased]` 保留待发布变更，也允许当前版本尚无条目。准备发布时按[开发规范](pi-extension-development.md#维护-changelog)归档，并为同一命令加 `--release`；手动发布作业用严格检查替代普通检查，要求当前版本有实际说明、`[Unreleased]` 为空。
- 在 MyFlow 提交目标插件、版本号和更新说明；版本取插件自身 `package.json` 的稳定 `X.Y.Z`，有 lockfile 时同步版本。首发可用现有版本，后续版本必须递增。无需给 MyFlow 打标签。
- 在 Actions → **Release one plugin** → **Run workflow** 选择 `main` 和一个插件，或执行（以试点为例）：

  ```sh
  gh workflow run release-plugin.yml -R xkai-site/myflow --ref main -f plugin=pi-usage-openai
  ```

- 只有指定提交的该插件重新测试通过，发布作业才会运行。它用 `git subtree split` 保留插件子目录的 Git 历史，把该目录变成包根，确认分发提交根目录含有 `CHANGELOG.md`，再通过一次非强制的 `git push --atomic` 同时更新分发仓库的 `main` 和 `vX.Y.Z` 标签。重复或倒退版本、分支分叉、权限不足都不应强推；检查 Actions 日志，修复后再发布。成功的作业摘要记录源提交与分发提交。
- 发布产物就是 Git 提交和标签，不需要 npm 发布、压缩包或额外的安装程序。依赖安装仍可从 npm 下载。

## 发布调度失败时的自动重试

[Retry plugin release](../../.github/workflows/retry-plugin-release.yml) 只处理 `main` 上手动触发的插件发布，不处理普通 CI。Windows、Ubuntu 和 macOS 仍须全部通过，才会执行原工作流的 `publish`。

- **只重试未分配到运行器的测试**。原运行必须是 `failure`，每次 `publish` 都已跳过。所有未通过的平台都必须没有运行器、没有执行步骤，且 GitHub 的错误注解明确说明托管运行器分配失败。仅有 `cancelled` 或容量不足提示不算。测试报错、人工取消和发布阶段失败均不自动重试。
- **允许无关提交**。等待前后都检查原提交是否仍在 MyFlow `main` 的历史中，并比较目标插件整个目录、`release-plugin.yml`、`test-plugin.yml`、发布用的检查脚本和 `pi-host/`。这些内容有变化就停止。其他插件源码、插件目录外的普通文档、普通 CI 和重试机制自身的变更不影响原发布。
- **最多重试两次**。首次失败等待 5 分钟，第二次失败等待 15 分钟。等待结束时重新获取远端 `main`，核对分发仓库、同一插件的最新发布请求和原运行的尝试次数。仅在版本未分发、请求仍有效时执行 `gh run rerun <ID> --failed`，继续测试原提交，保留成功平台的结果。人工重试也计入上限。
- **查看与停止**。在 Actions 中查看 `Retry plugin release` 的日志；等待期间可取消该检查来阻止下一次重试。重试后查看原 `Release one plugin` 的最新尝试，检查工作流成功本身不代表发布成功。超过上限、证据不足或检查出错时，按原运行的作业和注解人工排查，不要直接重新发起发布。

人工排查时，在 MyFlow 仓库根目录运行 `node .github/scripts/check-release-inputs.mjs <插件名> <原发布完整SHA>`。它会从 `origin` 获取最新 `main`，使用与自动重试相同的[发布输入检查](../../.github/scripts/check-release-inputs.mjs)，不会重跑作业。检查通过只代表原提交仍适用，不代表故障原因和分发状态允许重试。更新发布流程的依赖时同步维护检查范围及测试。

重试检查只使用本仓库的 `GITHUB_TOKEN`（`actions: write`、`checks: read`、`contents: read`），不使用分发 Token。等待期间占用一个 Ubuntu 运行器。

## macOS 兼容性检查

[Plugin macOS compatibility](../../.github/workflows/plugin-macos-compatibility.yml) 由 GitHub Actions 在北京时间每周日 04:17 调度，测试默认分支上的全部 Pi 插件。插件测试在 GitHub 托管的 `macos-15` 上运行，不需要本地定时任务或保持电脑开机。实际开始时间取决于运行器调度。

手动检查时，在 Actions → **Plugin macOS compatibility** → **Run workflow** 选择分支和插件，选 `all` 测试全部。也可以运行：

```sh
gh workflow run plugin-macos-compatibility.yml -R xkai-site/myflow --ref main -f plugin=pi-prompt-optimizer
```

验证本仓库的 PR 时，把 `main` 换成源分支，并核对运行的提交 SHA。手动检查测试的是所选分支，不是 PR 的模拟合并结果。检查沿用普通 Changelog 规则，失败会单独报告，不阻塞普通 CI，也不会触发发布。

## 一次性授权

发布工作流的 `GITHUB_TOKEN` 只读本仓库，不能用于跨仓库推送。复用现有的 **fine-grained personal access token**；首次配置时选择资源所有者 `xkai-site` 并设置有效期：

- Repository access 选 **Only select repositories**。只授权受管理的插件分发仓库，不选 MyFlow。接入时将对应分发仓库加入现有 Token 的授权范围；下架时移除该仓库的授权，避免旧工作流重跑时仍能写入。
- Repository permissions 只需 **Contents: Read and write**；**Metadata: Read-only** 随附。无需 Actions、Workflows、Administration、Packages 或账号级权限。
- 在 **MyFlow → Settings → Secrets and variables → Actions** 设置 Repository secret **`MYFLOW_RELEASE_TOKEN`**。也可在自己的终端运行以下命令，按提示粘贴，不要把 Token 写在命令行或聊天中：

  ```sh
  gh secret set MYFLOW_RELEASE_TOKEN -R xkai-site/myflow
  ```

当前只有发布作业的推送步骤引用此 Secret；测试和远程消费者无需它。发布作业沿用仅允许 `main` 部署的 `plugin-release` Environment。该限制保护部署作业，不把 Repository secret 限定为环境专用；请审查工作流变更。轮换时只需更换仓库中的 Secret。

## 远程机器安装与更新

从[当前插件索引](../../README.md#插件)选择要安装的包。以 `pi-usage-openai` 为例，在远程机器或干净的 Pi 1.11.0 Profile 中执行以下命令。验收时将 `PI_CODING_AGENT_DIR` 指向临时目录，并从不含项目配置的目录启动。不要在已加载同一本地插件的 Profile 中再安装一份。

```sh
pi install git:github.com/xkai-site/pi-usage-openai
pi list
```

1. **安装并建立基线。** 不指定 ref 的 Git Package 跟随分发仓库的默认分支。退出后全新启动 Pi，确认插件已加载（例如 RPC 的 `get_commands` 可单独验证 `/usage-openai` 注册，无需真实账户）。交互模式首次见到带 `CHANGELOG.md` 的包时，Pi 只记录 `package.json.version`，不会展示历史记录。Pi 1.11.0 仍不为没有 Changelog 的旧包建立基线，因此从这种旧包升级到首个带 Changelog 的版本时，也只会建立基线；这次更新的内容可直接看分发仓库根目录的 `CHANGELOG.md`。
2. **发现并更新。** 下一版发布后，用同一 Profile 启动 Pi。Pi 在交互界面异步检查未固定 ref 的已安装 Git Package；有更新时显示 **Package Updates Available**，但不会自动安装。退出 Pi 后执行：

   ```sh
   pi update --extensions
   ```

   这会更新已安装包；只更新示例插件可用 `pi update git:github.com/xkai-site/pi-usage-openai`。不带参数的 `pi update` 更新 Pi 自身，不更新插件。
3. **查看并验收。** 确认安装目录的 `git rev-parse HEAD` 与新标签对应同一提交。全新启动 Pi，不用 `/reload` 或恢复已有消息的会话；已有版本基线且新版本有说明时，**Extension Updates** 会显示高于上次见到版本的条目，并可复验插件仍已加载。用户设置 `collapseChangelog` 开启时只显示每包一行摘要。`/changelog` 查看的是 Pi 自身日志，插件详情仍可查分发仓库的 `CHANGELOG.md`。

需要固定版本（或回退）时，可在干净 Profile 安装 `pi install git:github.com/xkai-site/pi-usage-openai@v0.1.0`；已跟踪默认分支的 Profile 可先 `pi remove git:github.com/xkai-site/pi-usage-openai` 再安装固定版本。固定标签或提交不会收到下一版提醒，也不会跟随新版。其他插件沿用同一流程，替换仓库名并检查对应命令或扩展行为。详见 [Pi 包文档](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/packages.md#show-a-changelog)；不需要安装 `pi-updater`。
