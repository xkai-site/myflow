# Pi 1.9.0 兼容性验收

基线为 MyFlow `main` 的 `b8f0810e8c505725827b366f49a9a84aa04e3c93`（与验收开始时的 `origin/main` 相同）；兼容性候选为 [PR #10](https://github.com/xkai-site/myflow/pull/10) 的 `68ee024369839b8c0b1d9144e173228eb5a251dc`。本次未发布插件、未推送分发仓库、未创建版本标签。旧版结论保留在 [Pi 1.8.0 任务](../pi-1.8.0-compatibility/README.md)，不作为本次测试结果。

## 上游变更与实际影响

对照官方 [v1.9.0 发布说明](https://github.com/earendil-works/pi/releases/tag/v1.9.0)、同标签（`1a6ac0bd`）的 [Coding Agent](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/CHANGELOG.md)、[AI](https://github.com/earendil-works/pi/blob/v1.9.0/packages/ai/CHANGELOG.md)、[TUI](https://github.com/earendil-works/pi/blob/v1.9.0/packages/tui/CHANGELOG.md) 日志，以及正式 npm 发布包的声明和实现。1.9.0 未列 Breaking Changes，但不能据此省略对 Usage 私有运行时结构和 Edit 渲染链的实测。

| 上游变化或现行契约 | MyFlow 的实测影响与处理 |
| --- | --- |
| `getAllTools()` 新报 `outputSchema`；Codemode 用 `api()` 查找工具，工具列表移入系统提示的 `codemode` 段。 | 五个插件均不依赖这些发现接口。Edit 仍用 `tool_result` 增强原生工具结果，通过 `registerToolRenderer` 只在展示时隐藏提示；实际 `extensionRunner.resolveToolRenderers` → `withBuiltInRenderers` → `ToolExecutionComponent` 保留成功 diff 和原生错误外框，后续模型上下文仍收到一份恢复提示。无需使用新元数据。 |
| Provider Model 增加可选 `rank`、`label`，`ProviderModelConfig` 补齐 `samplingParamsByThinkingLevel` 和 classifier `compat`；另有 Google AI Ultra OAuth。 | 图片用独立模型目录和原有 `getProviderAuth`，视频读自己的模板，均不靠 `/model` 排序。Usage 继续核验原生 OpenAI Codex provider，不改账户选择或请求参数。未接入新 provider、Codemode 或 classifier。 |
| 官方 TUI 新增 `fuzzyFilter.getPenalty`；Pi 会警告无效的 `keybindings.json` 并回退默认值。 | 插件不调用新排序参数；实际 `Input`、`SelectList`、键盘、`ctx.ui.custom` 和 `BorderedLoader` 重跑通过。没有重写键位或选择器。 |
| Git 更新修复 `autoload: false` 只筛选全局包的项目配置被错误另行安装/提醒。 | 本次验证的是五个实际使用的未固定 ref 的全局 Git Package；没有使用项目级筛选，不新增该特性的插件回归。 |
| `pi.appendUsage()` 和打开外部 Session 后新建会话的默认目录行为是 **1.8.0** 引入，不是本次新增。 | 当前通知和旧任务记录中的早期成本实现不同：**Session Cost** 读取 Pi 的原生总额，包含独立 Usage Entry、工具、压缩和分支摘要；**Run Cost** 是首次 `agent_start` 至 `agent_settled` 的入账增量，不是只按助手消息相加，也不补发迟到用量。现有测试同一轮验证助手 `$0.25` + 独立 Usage `$0.50` = `$0.75`，另验晚到费用、工具、重试、分支和 JSONL 恢复。媒体会话替换不改变后台任务的项目或 Profile 归属。 |
| OAuth 存储身份与进程边界。 | `ModelRegistry.runtime` 及 CLI bundle / 独立 SDK 的类身份仍各自有效。`runtime.credentials.store` 仍可通过同宿主创建的原生文件存储核验；要求 `store.authPath` 为绝对路径且与 `store.storage.authPath` 一致，继续使用同一实际 auth 文件。跨 bundle 的对象、仿制自定义存储、旧版/未来补丁版本均被拒绝；原生 OAuth 锁、写入结算和独立 Worker 轮换实测不改。 |

## 必要修改

- 将 [CI 宿主](../../../.github/scripts/pi-host/package.json) 固定为 `@earendil-works/pi-coding-agent@1.9.0`，运行 `npm install --prefix .github/scripts/pi-host --package-lock-only --ignore-scripts --no-audit --no-fund` 重新解析依赖，再向独立目录复制清单和锁并用 `npm ci` 验证。三平台矩阵、各包的 Node 门禁及 CI 选择逻辑不变。
- **Usage**：唯一生产行为变化是预热管理和独立 Worker 的精确 SDK 门禁从 1.8.0 改到 1.9.0；只读查询不走该门禁。增加针对 1.8.0 / 1.9.1 拒绝、CLI bundle / SDK 类身份的回归。保留认证错误或存储不符时的 fail-closed；更新待发布说明，不升包版本。
- **Edit**：更新宿主断言、类型检查门禁和 README；不修改生产扩展。**Notification**：仅更新 Pi TUI 开发依赖和由 npm 生成的锁；不改成本、事件、投递或静默逻辑。**Image / Video**：生产代码和测试不改，只更新验证基线及说明。
- 五份 README 和[分发指南](../../../wiki/tech/pi-plugin-release.md)同步；插件版本、`peerDependencies`、`engines` 和运行依赖未改。公开 Git 包仍是既有发行物，已发布的 Usage `v0.3.1` 可加载，但其 Worker 仍保留原来的 1.8.0 门禁；1.9.0 Worker 通过的是本次候选版本的本地 Git 包回归。

## 本地回归

2026-12-10，OpenCloudOS 9.4（Linux x86_64），Node 24.22.2、npm 12.2.3；宿主正式 Pi 1.9.0，类型检查使用锁定的 TypeScript 5.9.3。各命令在对应 `work/scripts/pi/<插件>` 下运行，设置 `PI_SDK` 为隔离宿主的 `dist/index.js`，Edit 和 Usage 另设置 `PI_TSC`；有锁包使用 `npm ci --legacy-peer-deps --ignore-scripts --allow-remote=none --no-audit --no-fund`。Usage 给夹具单独预填 npm 缓存，Video 按 CI 在临时独立包目录用 Node 22.19.0 / npm 10.9.3 运行。

| 插件 | 命令与实测结果（退出 0） |
| --- | --- |
| Edit | `npm run test:offline -- --report <临时报告>`：37 单元、真实宿主、严格类型检查通过，Node 网络尝试为零。未设置个人单文件安装路径，既有可选一致性检查未运行；隔离 install、remove、reload 和渲染断言均执行。 |
| Image | `npm test`：114 通过；`npm run test:host`：49 个宿主用例和 17 个后台用例通过。覆盖原生进度、提交回执与 Escape 竞态、会话销毁时抑制迟到输出、历史预览、失败与暂不可达、同 ID 重传不重发；Linux symlink/FIFO 实测。 |
| Video | `npm test`：最低 Node 22.19.0 独立包 14 个单元、11 个宿主/后台用例及独立输出渲染检查通过。受理后跨 Pi 进程续跑、并发、取消、任务状态、用户恢复而不重复生成和历史成品链接均已验证。 |
| Usage | `npm test`：56 通过（Node 24.5.0 另用相同 Node 测试入口复跑 56 通过）；`npm run test:host`：11 通过；`npm run typecheck` 通过。包含独立 Worker 脱离 controlling PTY、并发轮换/写回及停机竞态、不同认证路径与存储对象身份。 |
| Notification | `npm test`：轻量组 26 个测试入口、CLI/SDK 生命周期/UI 3 个入口通过（UI 脚本自身 71 项）。`message_end`、`turn_end`、`agent_settled`、`session_shutdown`，原生组件、静默、成本、模拟渠道和回环 HTTP 均执行。 |

另执行 33 个 Manifest / Lockfile 和 Changelog 检查器自测，五个包的普通模式检查及 `git diff --check` 均通过。通知独立验收的首次试跑把临时目录放在带插件名的深路径下，CLI stdout 的 cwd 命中测试禁词，诊断页面的定宽断言也未通过；改回默认短临时目录后原断言通过，主工作树与 CI 未跳过或放宽用例。

**OSC 7577。** 在 Linux controlling PTY 跑正式 CLI，隔离 Profile、假的模型、回环 HTTP 和合成终端 token。`--no-notify` 下运行正常结算但人类 OSC 和机器 POST 均为零，配置不改。验证宿主上报的 OSC 7577 摘要与 argv：保留会话、Profile、显式扩展和内置资源参数，不保留 `--no-notify`；SIGHUP 保留恢复记录。用原样 argv 恢复同一会话，确认新进程不再静默：一次人类通知与一次 `run.settled` POST；主动退出清除恢复记录。这里验证 PTY 和恢复命令，不等同于特定终端应用自动重启；由环境提供的 `PI_NOTIFY_DISABLE=1` 仍需在恢复进程中再次具备。

## Git Package 安装与更新

在干净的临时 Profile 和工作目录执行 `pi install git:github.com/xkai-site/<插件>`，确认五个安装 HEAD 都是公开的当前标签。使用 `pi --offline --no-session --mode rpc` 的 `get_commands`（stdin 发送 `{"type":"get_commands"}`）确认 `/image`、`/video`、`/notify`、`/usage-openai`、`/usage-openai-warmup` 都来自对应 Git 包；Edit 没有命令，用 SDK `DefaultResourceLoader` 确认其 `tool_result` 和渲染器各注册一次，无扩展加载错误；首次 TUI 启动不展示历史 Changelog。

更新用另一隔离 Profile，将同一批 Git URL 通过进程级配置映射至本机克隆，将默认分支从真实旧标签移到真实新标签，不改公开仓库，不造版本。真正的 TUI 检查到五项 **Package Updates Available**，此时本地 HEAD 均仍旧；执行 `pi update --extensions` 后再核对 HEAD 和加载。给已安装包重跑 `get_commands` 和 Edit hook 检查，结果与初装一致。

| Git Package | 实测升级（目标 HEAD） | 更新后全新 TUI 启动 |
| --- | --- | --- |
| `pi-edit-fallback` | `v0.1.0` → `v0.1.1` (`dc776614`) | 旧版没有 Changelog，首个带 Changelog 的版本只建立基线 |
| `pi-image-generation` | `v0.1.1` → `v0.2.0` (`31b50ffe`) | 同上 |
| `pi-video-generation` | `v0.1.0` → `v0.2.0` (`ce393b42`) | 同上 |
| `pi-notification` | `v0.2.6` → `v0.2.7` (`9b603d23`) | 同上 |
| `pi-usage-openai` | `v0.3.0` → `v0.3.1` (`98fb5923`) | 有旧版基线，显示 **Extension Updates** / `pi-usage-openai [0.3.1]`，再次启动不重复 |

## 实际 CI 与未验证边界

[Plugin CI #48445172740](https://github.com/xkai-site/myflow/actions/runs/48445172740) 使用候选 PR 的测试合并提交 `77c903e414ea4781f20e1191ed53aeb7db4c7fd3`、Node 24.22.1 及本次升级后的宿主锁（视频另用 Node 22.19.0，Ubuntu Usage 另用 24.5.0）。变更检查及全部 15 个插件/平台作业均成功。

| 插件 | Windows 2025 | Ubuntu 24.04 | macOS 15 |
| --- | --- | --- | --- |
| Edit | 通过 | 通过 | 通过 |
| Image | 通过 | 通过 | 通过 |
| Video | 通过 | 通过 | 通过 |
| Usage | 通过 | 通过 | [通过](https://github.com/xkai-site/myflow/actions/runs/48445172740/job/148806877009) |
| Notification | 通过 | 通过 | [通过](https://github.com/xkai-site/myflow/actions/runs/48445172740/job/148806877089) |

- 三平台作业复用既有门禁：例如 Windows 跳过 POSIX FIFO，Linux 专有的通知凭据文件验证和 Usage controlling PTY 不在 Windows/macOS 上运行；手工隔离 Git Package 五包联测与 OSC 7577 实测仅在本次 Linux 环境进行。
- 不进行真实 OAuth 或付费模型请求；不验证真实订阅权限、额度/账单、媒体质量、特定终端恢复或系统通知/邮件最终投递。后台显式取消/断开并不保证远端请求被撤销；没有改变任务 ID、幂等、取消和远端状态契约。
