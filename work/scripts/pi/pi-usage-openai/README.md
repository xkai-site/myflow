# pi-usage-openai

[Part of Myflow](https://github.com/xkai-site/myflow) · [反馈问题](https://github.com/xkai-site/myflow/issues) · [提交 PR](https://github.com/xkai-site/myflow/pulls)

使用 Pi 原生 `openai-codex` 订阅 OAuth 查询 ChatGPT / Codex 用量（`/usage-openai`），并管理独立后台额度预热（`/usage-openai-warmup`）。**查询用量是只读的，预热后台默认关闭。** 当前 Plus 账号可在确认自动充值关闭后明确授权自动预热。不查询 OpenAI Platform API 用量或账单，不注册模型、工具或登录流程。

## 安装

要求 **Node.js 24.5.0 或更高版本**。**Pi 1.11.0 是兼容性回归基线，不是生产环境的精确版本要求。** 后台预热需要可定位 SDK 的 Pi npm 宿主，并通过下述运行时检查。只读的 `/usage-openai` 不经过后台兼容性门禁。

**正式版**：使用[官方 Git Package](https://github.com/xkai-site/pi-usage-openai)，由 Pi 安装运行依赖。分发仓库的 `main` 是最近一次发布，Myflow 的 `main` 可能包含[未发布的改动](CHANGELOG.md#unreleased)。

```sh
# 首次安装
pi install git:github.com/xkai-site/pi-usage-openai
# 以后只更新此插件
pi update git:github.com/xkai-site/pi-usage-openai
```

**固定版本**：改用 `pi install git:github.com/xkai-site/pi-usage-openai@v0.4.4`。可从[标签列表](https://github.com/xkai-site/pi-usage-openai/tags)选择其他版本，按该标签下的 README 操作。固定后不会跟随新版本。

**版本差异**：查看预热历史时，如果后台正在写入，开发版会重读一次。[v0.4.4](https://github.com/xkai-site/pi-usage-openai/tree/v0.4.4) 不含此修复。

**本地开发**：在插件源码目录先运行 `npm ci --legacy-peer-deps --ignore-scripts`，再用 `pi install .` 持续引用该目录。不要同时加载 Git 包。

安装或更新后重启 Pi 或执行 `/reload`。若预热后台仍在运行，请按[后台额度预热](#后台额度预热)中的说明关闭旧进程再开启新版。

## 使用

1. 在当前 Pi Profile 中运行 `/login`，选择 `openai-codex` 并完成订阅 OAuth 登录。
2. 运行 `/usage-openai` 查询一次额度并显示结果，不打开菜单。要刷新，再运行一次即可。即使当前对话使用 Claude 或其他 Provider，也无需切换模型或推理等级。

每次运行 `/usage-openai` 都会向 Pi 重新读取登录凭据。同一会话中，账号和访问令牌都相同的并发查询只共享尚未结束的用量请求，每次命令各自显示结果。请求结束后不缓存结果，后台预热始终独立采样。

从旧版升级后，不再需要安装或登录 Codex CLI，也不再使用 `CODEX_HOME` 或外部 Codex 凭据文件。登录、存储与按有效期续期均由 Pi 管理。额度接口若返回 401，插件不重试、不强制续期；请在 Pi 中通过 `/login` 重新登录 `openai-codex` 后再查询。

目前仅支持 `openai-codex` 的订阅 OAuth。新版 `openai` Provider 的 Sign in with ChatGPT 登录与现有额度接口的兼容性尚未验证；OpenAI Platform API Key 也不支持。插件不会回退到这些认证来源。

命令显示套餐、用量窗口及重置时间。非交互环境仍只查询并输出用量，不启停后台。额度来自 `https://chatgpt.com/backend-api/wham/usage`，这是可能随上游变化的内部接口，不保证涵盖全部订阅额度。插件不会输出凭据或原始响应；超过 256 KiB 的用量响应会被拒绝，最多显示 16 个附加额度窗口。关闭当前会话会取消在途查询；Pi 仍负责完成已经开始的 OAuth 轮换，但迟到的认证结果不会发起查询。

## 后台额度预热

1. 运行 `/usage-openai-warmup` 查看状态和每日计划（默认 `05:00`）。按计划检查额度，符合条件才会预热；打开界面不会查询用量或触发预热。
2. 先确认 Codex 的自动充值已关闭，再选择 **开启自动预热**。阅读费用风险后，选择 **我已了解费用风险，继续开启** 才会授权。只想查看额度时，直接运行 `/usage-openai`，无需开启后台。升级后如看到 **关闭旧版后台检查**，先关闭旧设置再开启预热；旧授权不会自动升级。
3. 选择 **修改计划时间**：用 `←` / `→` 切换小时或分钟，`↑` / `↓` 调整，`Enter` 保存，`Esc` 取消。要看上次为什么预热或跳过，选择 **查看检查记录** 后点开对应记录。退出界面不会关闭预热。

计划与后台运行：
- 使用界面显示的系统本地时区；时区变化会暂停原计划。启用或改时间时取下一个尚未到达的计划，每日最多一次计划检查。若已确认的旧窗口还未经过重置后的 60 秒缓冲期，会暂缓检查，不消耗当日机会；宽限期仍从计划时间起算，最多 10 分钟且不跨日。夏令时跳过不存在的时刻，重复时刻只接受第一次。另有每小时一次的只读基线观测（每组最多三次），用于记录实际窗口边界。
- 进程独立于 Pi Session。退出 Pi、切换 Session 或 `/reload` 不停止后台；在 **额度预热** 里明确关闭才停止。Linux 已实测关闭原 controlling PTY 后继续运行；Windows、macOS 生命周期由 CI 用例覆盖，仍待该版本实际运行。休眠时不保证检查，注销后不保证继续，关机或重启不会自动恢复。升级后仍运行的旧版本会继续持锁；在界面关闭并等它停止，再打开新版。只在一台设备上启用同一账号；没有跨设备去重。
- Worker 从宿主提供的路径加载 Pi SDK，实际版本必须与宿主的 SDK 版本相同。宿主、授权验证和 Worker 各自检查实际运行时的原生文件认证存储身份及路径；授权与启动必须指向同一个可写认证文件、同一个账号。无法确认时不启动后台，不回退到默认认证文件或其他账号。OAuth 轮换、跨进程锁和写入结算仍由 Pi 管理。
- 后台不使用 API Key、自定义、内存或只读认证存储，也不接受会改变请求的 `openai-codex` 覆盖。本地模型成本显示不影响预热；后台始终使用内建模型。账号、模型配置文件或时区变更会暂停，重新启用需明确确认。后台使用继承的 `HTTPS_PROXY` / `NO_PROXY`（若设置），不禁用 TLS 校验。

### 自动发送条件

**插件无法检测或关闭 Codex 自动充值。** 若自动充值开启，预热请求可能触发充值并产生额外费用。建议只给已关闭自动充值的 Plus 账号授权。如果要重新开启自动充值，先停止自动预热。此模式不是零费用保证，也不是服务端的「只走订阅」开关。

只在已授权的 Pi Profile 和同一个 Plus 账号上发送。三次新鲜用量观测都须明确报告 Credits 余额为零、`has_credits=false`、`unlimited=false`、周额度低于 99% 且服务端允许请求；还须确认旧窗口自然到期并经过 60 秒，主五小时窗口尚未启动。`0%` 本身不代表未启动：必须看到绝对重置时间随采样后移、倒计时接近完整五小时。缺数据、额度不足、活动窗口、模型不可用或授权变更都会跳过。

满足条件时，只向内建 **GPT-6 Luna** 发一个极短请求，不改用其他模型、不提前重置。先持久化发送意图，再核对授权、时窗及额度证据，并确认 Pi 凭据文件自最后一次原生认证校验前未变更；任一检查不通过就不发送。实际发送只提交一次 SSE 请求并只读复核；有歧义不重发。在一个真实 Plus 账号上已验证此模型请求后主五小时窗口由漂移转为固定，这不是其他账号或未来服务行为的保证。**每日最多一次，连续模式不开放。**

### 文件与恢复

状态位于实际 Pi 凭据文件旁的 `pi-usage-openai-<作用域摘要>/`，不在工作区或包目录。`config.json` 是用户授权，`launch.json` 是启动记录，`status.json` 是展示用的进程状态，`history.json` 保留最近约 30 个机会、可信窗口边界、最近一组安全观测（窗口槽位、时间、精度及使用率）和未确认凭证。不会保存 OAuth Token、账号原文或完整响应。配置和记录原子写入；同机单实例由操作系统文件锁保证，心跳过期不抢锁。后台停止时等待 Pi 凭据写入结算，不强杀轮换中的进程。`status.json` 损坏只会使运行状态暂不可用，不影响关闭或显式恢复；授权配置和历史记录损坏仍会阻止发送。Worker 发现历史损坏、删除或异常替换时会停止，并写入 `history-blocked.json`，即使新历史是合法 JSON 也不会自动解除。界面仍可撤权。请先撤权、保留现场并核验恢复 `history.json`（特别是未确认的发送凭证），再移除隔离标记并重新授权；不要删除持锁文件或不明执行凭证来强制重启。安装目录是可替换的，状态目录要求位于当前用户的本地文件系统。

## 开发与测试

在插件目录执行 `npm ci --legacy-peer-deps --ignore-scripts` 和 `npm test`。离线测试覆盖解析、窗口识别、每日/连续日程、授权变更、请求凭证恢复和会话关闭，不需安装 Pi SDK 或编译。

宿主验证需 Git、实际安装的 Pi npm 宿主和已缓存的 npm 依赖（Linux 终端测试还需 `python3`）。可用 `npm ci --cache <夹具缓存绝对路径> --legacy-peer-deps --ignore-scripts` 显式准备依赖，再以同一 `npm_config_cache` 运行 `npm run test:host`；`PI_SDK` 指向实际 Pi 安装的 `dist/index.js`。测试报告实际 SDK 版本，从本地 Git 来源安装和更新插件，覆盖宿主/Worker 版本不一致、错误的存储或账号被拒绝且不发请求，以及真实子进程的 OAuth 并发锁、凭据轮换、停机写入结算、崩溃恢复和原生 SSE 的单次请求策略。使用合成凭据和模拟响应，不使用真实账号、不产生费用。

执行 `npm run typecheck` 做严格静态检查，覆盖入口、源码及 `test/`，不生成文件。复用 `PI_SDK` 对应的宿主声明和 `@types/node@24`，并使用宿主安装中的 TypeScript 5.9.3（或通过 `PI_TSC` 指向已有的 `typescript/bin/tsc`）。如需重现基线，可运行 `npm install --prefix <宿主目录> @earendil-works/pi-coding-agent@1.11.0 typescript@5.9.3 @types/node@24`；要测试另一版本，在另一个目录安装对应版本并重设 `PI_SDK` / `PI_TSC`。

普通 CI 使用锁定的 Pi 宿主，在 Windows 和 Ubuntu 上运行插件测试及类型检查，发布前还会在 macOS 上运行相同检查。Ubuntu 额外用 Node.js 24.5.0 跑单元测试。独立的 [Usage 最新稳定版兼容性检查](https://github.com/xkai-site/myflow/actions/workflows/usage-pi-compatibility.yml) 每周在 Ubuntu 上测试 npm `latest`，也可手动运行；结果摘要记录实际版本和各项结果，不改普通 CI 宿主锁。通过启动检查不代表已完成兼容性实测；其他版本或环境不能仅凭版本一致宣称兼容。

## 许可证

MIT，见 [LICENSE](LICENSE)。
