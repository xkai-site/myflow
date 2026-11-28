# Pi 1.7.0 兼容性升级

2026-11-28，基于干净的 `main`（`1caa4f9ca5cb66b13f16a90bde559c7f010771e2`）。历史记录按当时源码和环境保留。本次不修改五个插件的业务源码，不变更 `peerDependencies: "*"`，不增加 Provider 或新的状态管理。

## 发现与处理

- **已移除的宿主配置。** 发布包 `pi-coding-agent/CHANGELOG.md` 确认 1.7.0 移除安装/更新遥测、`PI_TELEMETRY` 和 `enableInstallTelemetry` 及其 getter/setter；1.6.1 已将 `showCacheMissNotices` 替换为 `notices.*`。全仓检索只发现离线脚本原有的 `PI_TELEMETRY` 执行引用，已删除。没有通知设置 API 的旧引用需要迁移。保留 `PI_OFFLINE`、`PI_SKIP_VERSION_CHECK`、隔离环境、拦截器及零网络尝试断言。保留 README 中 Qwen 网关迁移的历史版本说明、SDK 定位测试的合成旧版本以及历史验证报告。
- **已确认的上游限制：OSC 7577 丢失 `--no-notify`。** Pi `dist/cli/args.js` 的 `RESUME_FLAGS` 保留 `-e`、`--no-tools` 等受支持的启动限制，不保留扩展自定义 flag。`dist/modes/interactive/interactive-mode.js#getProgramResumeCommand` 用此列表生成报告，另加 `--agent-dir` 和 `--session` 等定位参数。在 ConPTY 中实测原进程静默、带签名的实际 OSC 报告保留 Profile、会话和限制参数却没有 `--no-notify`，正常退出另有 clear 帧。拿捕获的 argv 启动同一 CLI（print 模式、同一会话、假模型），出现一条 debug 完成通知和一条模拟 `run.settled` API 消息；显式补回 `--no-notify` 后两者均为零。`PI_NOTIFY_DISABLE=1` 的静默另由现有 CLI 测试验证，不能假定终端恢复进程继承它。已在通知 README 说明边界：手动恢复时重传 flag，或选用通知和消息 API 都关闭的 Profile。不向会话持久化 flag。

| 插件 | 变更与不改业务源码的依据 |
| --- | --- |
| `pi-notification` | 更新 README 及开发用 Pi TUI/lockfile 到 1.7.0，传递依赖版本不变。Pi `core/compaction/compaction.js#estimateTokens` 对 `excludeFromContext` 的 bash 记录计零；真实 TUI 执行相同输出的 `!!` / `!`，扩展读取 `ctx.getContextUsage()` 为 **2 → 2 → 3516** tokens，无需插件补算。宿主在空闲后发 `agent_settled`，真正退出走 `session_shutdown`；原有回归覆盖重试后仅一次结算、重复去除、reload/会话替换及 quit 收尾。扩充 SDK 夹具：`usage.cost.total` 与组件和不同，通知仍正确累计；模拟 1.7.0 `pi-ai/dist/api/openai-completions-reasoning.js` 的 opaque-only `thinkingSignature`，宿主最终消息保留它，模拟邮件仍只取最终可见文字（无中间轮次或推理数据）。不改变成本观察口径。 |
| `pi-image-generation` | 仅更新 README。`pi-ai/dist/{models.d.ts,types.d.ts}` 与发布实现仍支持 `createModels`、`createProvider`、`Models.generateImages`、`AssistantImages` 和自定义 provider 的 `ImagesOptions.metadata`。`aspectRatio` / `size` 和 reasoning/image output 用量字段是可选项；插件不消费这些计费字段，自身生成仍用原 metadata，`stopReason !== "stop"`、无图片等失败不会被当成成功。OpenRouter 失败和计量修正处于上游适配器，不迁移插件参数或加 Radius、OpenRouter。现有回归通过 GIF、SVG、Markup、Streaming、历史渲染及预览链路。 |
| `pi-video-generation` | 仅更新 README。真实 CLI RPC 注册并派发 `/video`，mock 提交/轮询/下载。首进程下载失败保留项目任务记录；下一进程 `/video tasks`、`/video resume` 只查询/下载、无第二次提交，生成文件并清理记录，RPC 得到无 ANSI 的文件链接。宿主 TUI 组件回归覆盖历史结果和链接。项目 `.tasks.json` 是视频业务状态，与 Pi 的 `--session`/终端自动恢复无关。 |
| `pi-edit-fallback` | 更新 README、真实宿主精确版本断言和类型检查、清理离线变量。目标 SDK 的 `ToolResultEvent`、`ToolResultEventResult` 和 `ToolRendererResolver` 保持当前扩展契约。真实 edit/batch 验证歧义识别、原元数据、幂等提示和成功 Diff；扩充原生渲染链测试，比较异步预览刷新前后 40/70/110 列、折叠/展开及重复渲染，诊断恰有一份，模型仍收到提示而 TUI 不显示恢复文字。 |
| `pi-usage-openai` | 仅更新 README。命令、UI、`session_shutdown` 仍符合 SDK 契约；续期走独立的 Codex CLI `auth.json`，不迁移为 Pi 模型鉴权。真实 RPC 验证命令查询、假 token 轮换先落盘后查询、`new_session` 后能再次查询、不重复续期，以及 429 友好报错。单元夹具覆盖会话替换时迟到回复不访问旧 UI。 |

上游证据取自实际安装的 1.7.0 发布包（Changelog、`dist` 实现及声明），没有用其他 checkout 或旧 SDK 替代。

## Profile 隔离：已运行事实

Pi `dist/main.js` 在初始化运行资源前调用 `applyAgentDirArg`，将 `--agent-dir` 转为绝对路径并设置 `PI_CODING_AGENT_DIR`。静态检查：图片在扩展 factory 取目录；通知在 factory、会话初始化/重读和保存时取目录；视频在命令执行时取目录。三者均未在模块顶层捕获目录。

- 使用临时 HOME、默认 Profile 哨兵、两个显式 Profile 和假凭据。`--agent-dir` 单独生效，也覆盖冲突的 `PI_CODING_AGENT_DIR`；仅使用环境变量仍按预期生效。
- **真实 CLI RPC：** 用只接受预期凭据的 fixture 验证图片 Qwen 专用 Key、视频模型配置/Key 和项目输出。`/notify` 在旧环境变量启动方式读到该目录的关闭配置。**Windows ConPTY：** 实际驱动设置菜单，写入 flag 指向的 Profile 下的图片 Key、视频 Key、通知稀疏默认设置；通知 API 的配置及模拟认证头也在重放测试中实际读取。
- 监控三插件在非选中 Profile 的对应文件 `open`/`readFile`，结果为零，且对照文件字节未变。图片、视频生成文件及视频临时任务记录写在项目，不写入 Profile。没有访问个人 Profile 或真实系统凭据库。

## 回归与复跑

Windows x64 / Git Bash；Node `24.22.1`、npm `11.19.1`、TypeScript `5.9.3`（仅编辑测试，预置在临时工具目录）。CLI、SDK、Pi AI、宿主 TUI 均为同一托管安装 `C:/Users/HP/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/` 下的 **1.7.0**。CLI 用 `pi --version` 核对，并用 SDK 同包的 `dist/bundle/cli.js` 再核对；通知单元测试使用 `npm ci --legacy-peer-deps --ignore-scripts` 安装的本地 `@earendil-works/pi-tui@1.7.0`。有宿主的测试显式设 `PI_SDK` 为该目录下 `pi-coding-agent/dist/index.js`；Git Bash 使用 `MSYS_NO_PATHCONV=1`，通知不设置 `PI_SKIP_CLI` 或 `PI_BIN`。

| 工作目录（各插件在 `work/scripts/pi/`） | 实际执行 | 结果 |
| --- | --- | --- |
| `pi-usage-openai` | `npm test` | 31 通过 |
| `pi-image-generation` | `npm test`、`npm run test:host`；再以 `PI_IMAGE_TEST_REVERSE_MODELS=1` 重跑两项 | 每次 111 个普通用例、53 个宿主用例均通过；Windows 的文件 symlink 权限不足时按现有规则模拟，目录 junction 为真实。 |
| `pi-image-generation` | `node test/host-dispatcher-probe.mjs --direct` 与 `--tunnel` | 均通过。宿主 Undici `8.12.4`，各一次 POST，回环延迟约 70 秒；CONNECT 仅 tunnel 模式有一次。未使用真实代理或外网。 |
| `pi-video-generation` | `npm test`（含 `test:unit`、`test:host`） | 13 个单元/SDK 路径用例通过；真实 SDK/TUI 依赖加载的输出、OSC 8 及历史回归通过。 |
| `pi-notification` | `npm test`（unit、SDK 定位、UI、宿主、真实 CLI） | 单元组、SDK 定位 4、UI 65、SDK 生命周期和 CLI 全通过。首次总运行被外层 110s 工具超时中断；按原断言完整复跑退出 0。 |
| `pi-edit-fallback` | `PI_TSC=<typescript/bin/tsc> npm run test:offline -- --report <临时报告路径>` | 37 个单元、宿主、类型检查均退出 0；拦截器自检通过，测试阶段 Node（含 npm/CLI 子进程）网络尝试为零。未覆写旧报告。 |
| 仓库根目录 | `PYTHONUTF8=1 python work/tasks/pi-1.7.0-compatibility/verify-cli.py "$PI_SDK"` | Python `3.12.2` + pywinpty `2.0.14`，真实 CLI RPC/ConPTY、Profile 隔离、`!!` 计量、OSC 报告/argv 重放通过。临时文件退出清理；零被拒 Node 网络调用、零对照文件读取。 |

专项脚本复用编辑插件的 Node 网络守卫、通知的假模型/系统凭据库替身。调试时发现 RPC 用 stdin EOF 会提前结束异步命令、CLI 会装入 Undici 全局 fetch；只修测试设施：依次等待 RPC response 后才结束输入，启动阶段保持 fixture fetch 和底层网络拦截，不跳过用例或调整业务预期。

## 未验证与后续建议

- ConPTY 测到真实 Pi 的 TUI 按键路径和 OSC 字节；argv 重启由测试模拟终端的动作，**未**验收 Rex 等具体终端的信任配置、真实重启和 Windows Ctrl+Break 硬件/终端路径。未验证 Konsole/Kitty 的真实图像显示或操作系统通知。
- Provider、邮件及消息 API 测试使用 mock 或回环接收；没有调用真实付费模型、不发送真实 SMTP/Webhook/系统通知。真实 Copilot wire reasoning 回放、OpenRouter/Radius、在线账号权限/计费与媒体质量不在本次验证范围。Node 守卫不是操作系统级断网。
- 独立后续建议（源码审查推断，非本次回归）：同一项目用另一 Profile 恢复视频时会用后者的 Provider 配置，业务记录不绑定 Profile；使用原 Profile 恢复。用量插件可另测响应体阶段的超时分类；通知成本如需与最终账单对齐，可另评估其他扩展在后续 `message_end` 处理器中改写 usage 的情况。

## 变更清单

相对于 `work/scripts/pi/`：

- `pi-edit-fallback/README.md`、`test/host.mjs`、`test/offline.mjs`、`test/typecheck.mjs`
- `pi-image-generation/README.md`
- `pi-video-generation/README.md`
- `pi-notification/README.md`、`package.json`、`package-lock.json`、`test/host-lifecycle.mjs`、`test/fixtures/probe-ext.ts`
- `pi-usage-openai/README.md`

`work/tasks/pi-1.7.0-compatibility/` 新增 `README.md`、`verify-cli.py`、`fixtures.cjs`、`context-probe.ts`。无自动提交或推送。
