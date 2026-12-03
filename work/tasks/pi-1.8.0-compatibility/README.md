# Pi 1.8.0 兼容性升级

2026-12-03，基于 MyFlow `main` 的 `0ba3f4f23c09f6d8c39c061f3cce8bbb5204dead`。五个插件在 Windows 和 WSL Ubuntu 下通过 Pi 1.8.0 回归；macOS 已接入同一门禁，尚未运行。未改变生产逻辑、通知成本口径或凭据所有权，未发布插件。

## 上游变更与实际影响

对照正式标签 [v1.7.0 → v1.8.0](https://github.com/earendil-works/pi/compare/v1.7.0...v1.8.0)（`fb0fe823` → `867444aa`），核对 `packages/{coding-agent,ai,tui}/CHANGELOG.md`、同标签源码与正式 npm 包的 SDK、`dist/*.d.ts` 和实现。下表的上游路径均相对 Pi 仓库。

| Pi 1.8.0 契约与依据 | MyFlow 的调用和处理 |
| --- | --- |
| `appendUsage({ kind, provider, model, usage, note? })`：`coding-agent/src/core/extensions/{types,runner}.ts` 接入 `agent-session.ts` 和 `session-manager.ts`，追加类型为 `usage` 的 Session Entry；`usage-totals.ts`、原生 footer 和 `AgentSession.getSessionStats()` 统计它，不把它加入模型消息。 | 五个插件目前均不调用。通知从 `message_end` 的 Assistant Message 读成本，`turn_end` 只用于确定完整回复候选；不因宿主追加独立 Entry 而增加 Run Cost 或 Session Cost。新增差异回归，统计语义不变。账户额度百分比不是模型 Usage。 |
| `getShellConfig()`：`coding-agent/src/utils/shell.ts` 对 Windows Git Bash 等非 WSL 的 `bash.exe` 返回 `commandTransport: "env"`；命令放入 `SHELL_COMMAND_ENV_VAR` 指定的变量，其它 Shell 仍可走参数。原生工具自己应用策略。 | 五插件无直接调用。编辑扩展的 `renderShell` 是渲染外框选项；恢复提示建议由模型使用现有 bash，不会调用 Shell 或自动应用补丁。真实原生 bash 验证 `git apply --check` 成功才写、检查失败不写，未添加 Shell 适配层。 |
| `SessionManager.open(file)` 仍读取原文件；未传目录时，后续新建、分叉、克隆使用有效 cwd 的默认目录，而非原文件所在目录。显式 `sessionDir`（CLI flag、环境变量或设置）继续保留；`usesDefaultSessionDir()` 按是否显式提供判断，新增 `getCustomSessionDir()`。打开本身不创建目录，写入时才创建。依据 `coding-agent/src/core/{session-manager,agent-session-runtime}.ts`。 | 插件生产代码不调用 `open()`、不按 JSONL 的父目录存媒体或任务。视频任务仍在 `ctx.cwd/.pi/generated-videos/.tasks.json`；生成历史仍通过 `pi.appendEntry` 写入当前 Session。新增真实 SDK 回归：打开外部 JSONL → `/new` 对应的 runtime 替换 → 默认目录改变 → 原项目任务仍可恢复。 |
| OpenRouter 的 `openrouter-images` 从 chat API 改为 `POST /images`；旧 chat 名改为 `openrouter-chat-images`，持久化目录中的旧模型由 Pi 迁移，旧自定义 Pi `models.json` 若用该名称需要手动改。核对 `ai/src/api/openrouter-{chat-,}images.ts`、`coding-agent/src/core/remote-catalog-provider.ts`。`ai/src/types.ts` 的 `ImagesOptions` 和 `ClassifierOptions` 均新增可选 `sessionId`，`ai/src/models.ts` 的模型查找、注册及请求契约仍兼容。 | 图片仍用独立 `createModels()`、`createProvider()`、`getModelOfType("image", ...)` 和 `generateImages()` 调自身 Codex / Ali Wan 适配器；特殊 GIF/SVG/Markup 走既有专用路径。没有 OpenRouter 或 classifier 调用。适配器使用显式凭据、`signal`、`fetch` 和自己的 `metadata`，不按 Session 路由，不必传 `sessionId`，也不迁移专用能力到原生生图。 |
| 终端流因 `EPIPE` / `EIO` 等消失时，`coding-agent/src/modes/interactive/interactive-mode.ts#handleTerminalLost` 先脱离终端输出，调用 runtime 销毁路径，尝试 abort、保存中断的回合并派发 `session_shutdown`，最多 5 秒后退出 129。非终端的同类异常不是终端丢失；强杀不保证触发事件。`agent_settled`、`message_end`、`turn_end` 和 `session_shutdown` 的既有扩展契约仍适用。 | 通知在 quit 路径按既有预算尽力刷新并销毁渠道；reload、new、resume、fork 丢弃旧实例待处理工作，不把 `agent_end` 当最终结算。用量插件停止进度计时并跳过失效 UI。媒体路径保持既有 Escape/超时语义，不把断开终端等同用户撤销远端任务。 |
| `tui/src/components/input.ts` 的 `setValue()` 将光标移至末尾并形成一步撤销，重置连续输入/剪切/粘贴状态；`keys.ts` 统一解码 Kitty 和 xterm `modifyOtherKeys` 的可打印字符，Shift+Backspace/Delete 进入默认编辑键绑定。 | 图片、视频的提示词和参考路径使用宿主 editor，数值使用宿主输入；通知复用原生 `Input`，已有 paste 初始化对新宿主仍有效。没有重写键盘协议。宿主 `ctx.ui.input` 第二参数仍是 placeholder 而非初值；图片标记路径不能靠它预填。自定义掩码输入不等同原生 `Input`，详见边界。 |
| `ai/src/utils/oauth/` 的浏览器 OAuth 回调关闭会清理残留连接（#12724）；`ai/src/api/openai-codex-responses.ts` 修正有效输出额度缩小时的 WebSocket 续接（#12444）。`coding-agent/src/core/{model-registry,model-runtime}.ts` 的认证委托及 `getAuth`、独立请求、写入结算接口仍在。 | 用量插件经 `getRegisteredNativeProvider()` / `getRegisteredProviderConfig()` 拒绝扩展覆盖，用 `getProviderAuth("openai-codex")` 取 `source: "OAuth"` 的 Pi 原生结果；保持与当前聊天模型无关，401 不强刷不回退。图片的 Codex 适配器是独立 HTTP/SSE，不走上游聊天 WebSocket。浏览器回调和 WebSocket 修正不需要插件迁移。 |
| `ToolResultEvent`、`ToolResultEventResult`、`registerToolRenderer()` 以及内置单项/批量 edit 诊断及渲染：`coding-agent/src/core/extensions/{types,runner}.ts`、`tools/{edit,edit-diff,renderers/edit}.ts`。 | `pi-edit-fallback` 仍只增强歧义失败，保留既有 `content` 各块、`details`、`structuredContent`、`usage`；恢复块供模型使用并在原生 edit TUI 中隐藏，仍可能存在于 Session 或其它消费者的工具结果中。原生成功 diff 和正常 edit 不变。 |

## 变更与分发决策

- [.github/workflows/test-plugin.yml](../../../.github/workflows/test-plugin.yml)：隔离安装正式 Pi 1.8.0，保留 Node 24.22.1、变更选择、逐插件作业和手动发布共用门禁；将现有 `windows-2025`、`ubuntu-24.04`、`macos-15` 矩阵用于五个插件。没有增加发布仓库、秘密或发布触发器。
- **`pi-edit-fallback`**：更新宿主精确版本断言、真实 SDK 类型检查和 README；生产扩展不改。
- **`pi-image-generation`**：更新 README。Linux 真宿主测试发现原断言把 `file:///tmp/...` 里的 `/tmp/...` 也计为重复路径；改为明示检查一个精确编码 URL 和一个字面路径（两者都必须存在且不重复）。另一次 Windows 并跑时永久挂起用例的子进程达到原 15 秒外层超时，单独复跑和最终回归通过；未放宽超时或业务断言。
- **`pi-video-generation`**：`test:host` 新增真实 SDK 加载、向导、原生 loader Escape、远端仍运行时的任务保留、会话替换、`input` 钩子、恢复不重提及成品验证；保留原生输出/历史渲染测试。视频业务和目录配置不改。
- **`pi-usage-openai`**：更新精确宿主版本；增加本地 Git 源真实 install → update → SDK 加载，覆盖真实 registry 的两种扩展覆盖拒绝、Pi 续期/落盘和独立 `ModelRuntime` 请求。保留 401/失败脱敏和旧会话不输出的现有断言。不引入 Worker 或 Codex CLI 认证回退。
- **`pi-notification`**：唯一本轮需变更的开发依赖为 `@earendil-works/pi-tui` **1.8.0**，官方 registry 锁文件同步，其他版本未变。新回归证实独立 Usage Entry 与通知/HTTP 的统计差异；交付和生命周期逻辑不改。

五份 README 及[共用分发说明](../../../wiki/tech/pi-plugin-release.md)已同步。图片运行依赖及锁未改；另外三个包无锁文件、无额外运行时 npm 依赖；宿主提供的 Pi peer 均保留 `"*"`，不是声明任意版本均已经验证。当前公开包已能在 1.8.0 加载，本轮没有生产修复或运行依赖变化，不为 README、门禁或开发依赖单独升版。以后若要公开分发本轮文档/测试，也必须按现行规则递增相应插件版本、同步锁的根版本；不要复用已有标签。`git subtree split` 和对分发仓库 `main`/标签的非强制原子推送保持不变。

## 回归证据

Windows x64 / Git Bash 使用托管安装的正式 Pi 1.8.0（SDK、AI、TUI、CLI），WSL2 Ubuntu 24.04.2 x86_64 使用独立目录 `npm install @earendil-works/pi-coding-agent@1.8.0` 的正式版。两边均为 Node 24.22.1、npm 11.19.1；编辑类型检查使用 TypeScript 5.9.3。有锁的插件按测试工作流执行 `npm ci --legacy-peer-deps --ignore-scripts --allow-remote=none --no-audit --no-fund`。在各插件目录设置 `PI_SDK=<目标宿主的 dist/index.js>`；编辑另设 `PI_TSC=<typescript/bin/tsc>`。Windows Git Bash 设置 `MSYS_NO_PATHCONV=1`。

| 插件／执行入口 | Windows | Linux（WSL2） |
| --- | --- | --- |
| 编辑 `npm run test:offline -- --report <临时路径>` | 37 单元通过；原生 edit/batch、补丁 Shell、renderer 40/70/110 列及折叠、安装/卸载/reload、元数据及后续模型上下文通过；真实 SDK 类型检查通过，Node 网络尝试为零 | 同左，通过 |
| 图片 `npm test`、`npm run test:host` | 111 + 53 通过；文件 symlink 权限不足按既有用例模拟，目录 junction 实测 | 111 + 53 通过；文件及目录 symlink 实测 |
| 视频 `npm test` | 13 单元/定位用例、新增真实宿主用例及预览测试通过 | 同左，通过 |
| 用量 `npm test`、`npm run test:host` | 21 单元 + 1 集成通过，含 Git 更新、Anthropic 当前模型、原生 OAuth 轮换和 SSE | 同左，通过 |
| 通知 `npm test` | 单元组 19 个测试入口；真实 CLI、SDK 生命周期、设置 UI 三组通过。真实重试/取消、等待输入/压缩、reload/会话替换、框架清理、凭据、渠道和模拟 HTTP 消息均在原测试覆盖内 | 同左，通过 |

- **附加类型检查。** 在 WSL 用同一正式 SDK 声明和 TypeScript 5.9.3 对新增的用量及视频宿主用例做了额外的 `strict` / `noEmit` 检查（临时配置，目标 ES2024）；未新增工程级类型检查依赖。
- **终端和按键补证。** Windows ConPTY：真实 CLI 的 `/video` editor 以 `prefill` 打开，继续输入得到 `prefillX`，Escape 退出且不提交；图片账户设置在隔离 Profile 保存合成 Key。对真实 CLI 的 stdout 注入 `EPIPE`，验证通知及探针各恰好一次 `session_shutdown(quit)`，进程退出 129。WSL Ubuntu 用 Python `openpty` 启动新进程会话（无 controlling TTY）并关闭 PTY master，实测通知清理一次、退出 129。两平台用发布的 TUI `Input` 驱动原始 xterm/Kitty 键序列，验证预填末尾插入、Shift+Backspace 和清空后的两次撤销。Windows 注入能验证宿主分支，不等同物理关闭 Windows 控制台。
- **公开 Git Package。** Windows 临时 Profile 中对五个正式公开来源执行真实 `pi install git:github.com/xkai-site/<插件>`，由真实 SDK 从安装路径加载 `/usage-openai`、edit `tool_result`、`/image`、`/video`、`/notify`。已验标签分别为 `v0.2.0`、`v0.1.0`、`v0.1.1`、`v0.1.0`、`v0.2.5`。用量额外在同一个未固定来源的 checkout 重建已发布旧版 `v0.1.1` (`45160d14`)，验证注册后 `pi update git:github.com/xkai-site/pi-usage-openai` 到 `v0.2.0` (`c2eff099`)，再验证注册。当前工作树的 install/update 另由 Windows/Linux 的本地 Git 测试在两个提交之间实际更新并执行命令；前述公开测试验证的是既有发行物，不代表本轮已发布。
- 使用临时目录、模拟 HTTP/SMTP、测试凭据或回环服务；未登录真实账号、未发起计费模型请求。公开包安装仅做 Git/npm 下载。macOS runner（及远端 Windows/Linux CI）本轮未执行，不以矩阵配置作为通过证据。

## 后续依据

**独立 Worker。** 已在真实 SDK 中用不依赖 `AgentSession` 的第二个 `ModelRuntime`，显式定位临时 `authPath`、禁用目录网络刷新，调用 `getAuth("openai-codex")` 触发 Pi 轮换，随后用 `completeSimple(..., { transport: "sse" })` 经原生适配器解析模拟响应，`settleCredentialWrites()` 后确认新凭据。主会话仍是原 Anthropic 模型、无消息。后续进程须使用同一目标 Profile 的实际可写认证存储（必要时显式注入 `modelsPath` 等），不能默认继承 UI 内存覆盖或扩展注册；不支持覆盖时拒绝查询。Pi 文件型存储在锁内重读凭据再决定刷新，不能使用各自的 auth 文件副本替代进程间互斥。停止时不应强杀正在轮换的认证，应让其有界完成并等待写入结算。目录刷新禁用不等于禁用 OAuth HTTP。仍需另测真实进程并发、异常退出窗口及任务取消/退避方案；本轮没有预热、调度或 Worker 实现。

**统计与 JSONL。** 通知 Run Cost 只累加本轮观察到且完整上报的助手 `usage.cost.total`（包括被观察到的重试）。Session Cost 是该通知实例从本次 `session_start` 起观察到的助手成本，不回算旧历史，`/reload` 初始化新实例和统计。Pi 原生统计读取整个 Session 的 Entry 集合（不限定当前分支），还计算 tool result、compaction、branch summary 及独立 Usage Entry。实测同一已落盘 Session 中助手为 `$0.25`、`turn_end` 追加 `$0.50`：通知和 HTTP 快照仍为 `$0.25`，Pi 原生为 `$0.75`，重开 JSONL 保留 `type: "usage"`，模型上下文仍只有正常的 system/user/assistant 消息。分析器要按 `type` 分流，以 `provider/model/kind` 归因，使用上报的 `usage.cost.total`，避免把已随消息或工具结果入账的同一笔成本重复加入。`usage` 有 `id`、`parentId`、时间戳和可选 `note`，不应将“全 Entry 统计”误作“分叉复制全部历史”。in-memory 不落盘；未落盘 Session 单有用量并不保证创建 JSONL。若后续要改通知，应先约定归属、晚到费用结算、reload/分叉和去重，再考虑如何观测独立用量，不直接用 `/session` 总额替代 Run Cost。

## 未验证的边界

- 待 PR 的真实 macOS 作业，以及宿主实际跑在 Windows 事件/信号而非注入中的物理控制台关闭。只证明宿主可执行 shutdown 和现有通知收尾，不保证强杀或退出时外部通知必达。
- 图片/视频活动请求不是所有宿主销毁路径都绑定 `session_shutdown`；本轮实测的是显式 Escape、视频 Session 替换后恢复和终端关闭时宿主/通知收尾，不承诺退出中止远端计费或在途提交一定已拿到任务 ID。值得单独设计关闭策略。用量插件关闭后不碰旧 UI，但未强制取消已开始的 OAuth 或额度 HTTP。
- 自定义密钥输入的 xterm `modifyOtherKeys` 直输与公开 `ctx.ui.input` 的 placeholder/预填差异是既有边界；本轮原生 Input 测试不代表所有掩码组件均支持这些键序列。也未复测 OSC 7577 的真终端恢复；v1.8.0 源码的 resume flag 白名单仍不含扩展 `--no-notify`，保留 README 的静默提醒。
- 未验证真实 Codex 浏览器重复登录、WebSocket 续接、OpenRouter 服务或账单、远端 OAuth 权限/用量 API、SMTP/Webhook/系统通知最终投递、实际媒体质量及真实终端图像显示。没有更改历史验收记录。
