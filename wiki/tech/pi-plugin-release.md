# Pi 插件的 CI 与 Git 分发

在 MyFlow 的 `work/scripts/pi/<插件名>/` 开发，保留现有本地路径或单文件加载方式。分发仓库是同一 GitHub 账号下的同名公开仓库，只接收发布，不在其中编辑、合并 PR、移动标签或初始化 README。它的 `main` 是最近一次发布，不是 MyFlow 的开发进度。

## 测试与发布

- PR 测试合并结果，推送到 MyFlow `main` 测试本次推送涉及的插件。插件目录外的普通文档不触发插件测试；工作流、共用检查脚本（`.github/scripts/`）变动或无法确定比较基线时测试全部。删除整个插件不会执行已不存在的测试，也不会删除分发仓库。
- CI 和手动发布调用同一个 [测试工作流](../../.github/workflows/test-plugin.yml)：Node 24.22.1，宿主测试使用 Pi 1.8.0，五个插件均在 Windows、Linux 和 macOS 上运行。图片和 OpenAI 用量插件另跑 `test:host`，编辑插件用 `test:offline` 覆盖单测、宿主和类型检查，其余用各自的 `npm test`。用量插件的宿主门禁也运行独立 Worker、Git 更新和合成 OAuth 并发测试；Linux 额外用 Python 3 分配 controlling PTY，验证关闭终端后的存活。不需要账号、付费模型或发布 Token。
- 安装依赖前检查 Manifest / Lockfile。本地从 MyFlow 根目录运行 `node .github/scripts/check-plugin-lock.mjs work/scripts/pi/<插件名>`。有运行、开发或可选依赖时必须提交 `package-lock.json`；只有宿主 peer 依赖时可不带锁。有锁时，其顶层及 `packages[""]` 的 `name`、`version` 均须与清单一致；通过后仍由 `npm ci` 校验依赖树。
- 在 MyFlow 提交目标插件及其版本号；版本取插件自身 `package.json` 的稳定 `X.Y.Z`，有 lockfile 时同步版本。首发可用现有版本，后续版本必须递增。无需给 MyFlow 打标签。
- 在 Actions → **Release one plugin** → **Run workflow** 选择 `main` 和一个插件，或执行（以试点为例）：

  ```sh
  gh workflow run release-plugin.yml -R xkai-site/myflow --ref main -f plugin=pi-usage-openai
  ```

- 只有指定提交的该插件重新测试通过，发布作业才会运行。它用 `git subtree split` 保留插件子目录的 Git 历史，把该目录变成包根，再通过一次非强制的 `git push --atomic` 同时更新分发仓库的 `main` 和 `vX.Y.Z` 标签。重复或倒退版本、分支分叉、权限不足都不应强推；检查 Actions 日志，修复后再发布。成功的作业摘要记录源提交与分发提交。
- 发布产物就是 Git 提交和标签，不需要 npm 发布、压缩包或额外的安装程序。依赖安装仍可从 npm 下载。

## 一次性授权

MyFlow 的普通 `GITHUB_TOKEN` 只读本仓库，不能用于跨仓库推送。复用现有的 **fine-grained personal access token**；首次配置时选择资源所有者 `xkai-site` 并设置有效期：

- Repository access 选 **Only select repositories**。只授权受管理的插件分发仓库，不选 MyFlow。接入新插件时，把对应的分发仓库加入现有 Token 的选定范围。
- Repository permissions 只需 **Contents: Read and write**；**Metadata: Read-only** 随附。无需 Actions、Workflows、Administration、Packages 或账号级权限。
- 在 **MyFlow → Settings → Secrets and variables → Actions** 设置 Repository secret **`MYFLOW_RELEASE_TOKEN`**。也可在自己的终端运行以下命令，按提示粘贴，不要把 Token 写在命令行或聊天中：

  ```sh
  gh secret set MYFLOW_RELEASE_TOKEN -R xkai-site/myflow
  ```

当前只有发布作业的推送步骤引用此 Secret；测试和远程消费者无需它。发布作业沿用仅允许 `main` 部署的 `plugin-release` Environment。该限制保护部署作业，不把 Repository secret 限定为环境专用；请审查工作流变更。轮换时只需更换仓库中的 Secret。

## 远程机器安装与更新

五个插件的[首发验收记录](../../work/tasks/pi-git-distribution/README.md)列出了实际发布版本与加载结果。以 `pi-usage-openai` 为例，在远程机器或干净的 Pi Profile 中执行（Pi 1.8.0）；不要在已加载同一本地插件的 Profile 中再安装一份：

```sh
pi install git:github.com/xkai-site/pi-usage-openai
pi list
```

未指定 ref 时跟随分发仓库默认分支。重启 Pi 或执行 `/reload`，确认注册了 `/usage-openai`（例如 RPC 的 `get_commands` 返回该命令；无需查询真实账户）。发布此插件的**下一个**版本后，用同一 Profile 执行：

```sh
pi update git:github.com/xkai-site/pi-usage-openai
```

核对安装目录的 `git rev-parse HEAD` 与新标签指向同一提交，重启或 `/reload` 后再核对命令仍已注册。只有两个不同版本之间的更新才算完成更新验收。批量更新已安装包用 `pi update --extensions`，裸 `pi update` 更新的是 Pi 自身。

需要固定版本（或回退）时，可在干净 Profile 安装 `pi install git:github.com/xkai-site/pi-usage-openai@v0.1.0`；已跟踪默认分支的 Profile 可先 `pi remove git:github.com/xkai-site/pi-usage-openai` 再安装固定版本。固定标签不会自动升级到下一版。其他插件沿用同一流程，替换仓库名并检查对应命令或扩展行为。
