# pi-usage-openai：迁移至 Pi 原生认证

基线：MyFlow `079a6ca`，Pi / pi-ai 1.7.0，Node.js 24.22.1。本次将插件升级至 `0.2.0`（登录来源变更）。Git Package 入口及宿主依赖声明不变，没有新增运行依赖。

## 发布记录

- MyFlow 源提交：`0ed588517cf0cb5b19f0bbfb98bf83baa9be6732`（`main`）。
- 发布版本：`pi-usage-openai v0.2.0`。
- [Actions 发布运行](https://github.com/xkai-site/myflow/actions/runs/47113119088)成功；Windows、Ubuntu、macOS 测试与发布作业均通过。
- 分发提交：`c2eff099eba684bc884e0a87ad4ff42bfb97526b`；分发仓库 `main` 与 `v0.2.0` 标签均指向该提交。
- Pi 1.7.0 干净 Profile 已安装公开 Git 包，安装 HEAD 与 `v0.2.0` 一致。真实 Pi 宿主对隔离 Git Package 的加载及命令/认证回归通过；未使用真实 OpenAI 账号。跨版本 `pi update` 尚未验收。

## 接口核实与职责

- **使用当前 Profile，而非当前模型。** Pi 1.7.0 的 `core/extensions/types.d.ts` 向命令暴露 `ctx.modelRegistry`。`core/model-registry.js` 中的 `getProviderAuth(providerId)` 直接调用当前宿主 `ModelRuntime.getAuth(providerId)`；返回 `AuthResult | undefined`，认证失败会拒绝 Promise。不需要模型 ID、额外 Session 或模型请求。插件只传 `openai-codex`，不改变对话的 Provider、模型或推理等级。
- **不使用 `getApiKeyAndHeaders(model)`。** 该方法同样委托运行时取有效认证，但入参是 `Model<Api>`，返回 `{ ok: true, apiKey?, headers?, baseUrl?, env? }` 或 `{ ok: false, error }`。它面向模型请求，会合并模型级请求配置、在无认证解析结果时考虑兼容请求配置，并且不保留 `AuthResult.source`。
- **固定到原生订阅来源。** pi-ai 的 `providers/openai-codex.js` 将内建 OAuth 标为订阅认证，`auth/resolve.js` 在成功解析存储的 OAuth 凭据后返回 `source: "OAuth"`（1.7.0 的实现标签，不是通用认证枚举）。适配层只接受指定 Provider 的这个来源，不使用 API Key 或 `openai` 的凭据，也不接受扩展替换的 Codex OAuth。
- **账号头与令牌。** pi-ai 的 `auth/oauth/openai-codex.js` 在登录或续期时从 `payload["https://api.openai.com/auth"].chatgpt_account_id` 提取账号，但 `toAuth()` 只返回 `apiKey: credential.access`，没有公开账号字段或原生账号头。适配层使用 Pi 的 access token；如 Pi 返回了 `ChatGPT-Account-Id` 则复用，若同时有 claim 则核对一致。没有该头时按 Pi 使用的同一 claim 提取。只读取 payload 来填接口参数，不验签、不据此判定过期，也不会转发其他 Provider 请求头。
- **续期与失败。** `pi-ai/dist/auth/resolve.js` 的请求时认证在剩余有效期不超过五分钟时由 Pi 执行续期并持久化。公开注册表不支持把额度接口的 401 反馈成 token 作废或强制续期；运行时的 `minOAuthValidityMs` 也是剩余有效期要求，不是 401 处理契约。插件在每次用户查询时取一次认证；401 不重试，提示通过 Pi `/login` 重新登录。Pi 的底层错误和响应正文不转发到界面。

已移除 `codex-auth.ts` 与旧续期测试：不再读取外部 Codex 登录文件、不维护过期判断、续期请求、并发锁、轮换或写回，也无回退开关。插件保留额度接口、解析和展示，OpenAI 服务端决定额度；`wham/usage` 仍不是稳定的第三方 API。

## 独立进程的可行性

Pi 公开导出的 `ModelRuntime.create()` 可直接在 Node 非交互进程中初始化，不需要 `createAgentSession()`。未来 Worker 可把同一 Profile 的路径传给 `authPath`（及所需的 `modelsPath`），选择 `allowModelNetwork: false, refreshOnCreate: false` 跳过创建时的目录/可用性刷新，再调用 `getAuth("openai-codex")`。宿主的 `--agent-dir` 或自定义 SDK 配置不会自动变成另一个进程的配置；进程内 API Key 覆盖、自定义 `CredentialStore` 或扩展注册也不会仅因共用目录而继承。禁用模型目录网络不等于禁用 OAuth 续期网络。

依据 `pi-coding-agent/dist/core/auth-storage.js`、`runtime-credentials.js` 与 `pi-ai/dist/auth/resolve.js`：Pi 默认文件存储以文件版本检测跨进程变更；续期进入 `CredentialStore.modify()`，在同一实际凭据文件路径的文件锁内重读、再次检测有效期，只有仍需续期时才调用 OAuth，并在解锁前写回轮换结果。这个保障依赖进程使用同一份可写存储及支持该锁语义的文件系统（或自定义存储提供等价互斥）；不同文件的复制品和只读存储不能共享续期。续期开始后，Pi 会让刷新和写回完成以免丢失轮换 token；独立进程退出前可调用 `settleCredentialWrites()`，不能依赖强制终止时落盘。另在 Windows 用一轮独立 SDK 检验：两个不创建 Session 的 Node 进程同时对同一临时 Profile 调用 `getAuth("openai-codex")`，合成凭据只触发一次模拟 OAuth 续期，两者均取得轮换后的 access token，且 refresh token 已由 Pi 写回。未实现 Worker，也未做压力测试。

## 验证

在 `work/scripts/pi/pi-usage-openai/`（Linux 使用独立复制目录）执行：

| 环境 | 命令 | 结果 |
| --- | --- | --- |
| Windows，Node.js 24.22.1 | `npm test`；指定真实 SDK 的 `PI_SDK` 后执行 `npm run test:host` | 通过：单测、真实 Git Package 安装/命令加载与认证续期回归 |
| Linux x86_64（WSL Ubuntu），Node.js 24.22.1 | 临时目录 `npm install --prefix <host> @earendil-works/pi-coding-agent@1.7.0`，再运行 `npm test` 与 `npm run test:host` | 通过：同一套测试，无全局 Pi SDK 或 Codex CLI 依赖 |
| Windows，TypeScript 5.9.3 | `tsc --noEmit --strict`（NodeNext，显式解析至 Pi 1.7.0 声明） | 插件源码和测试通过 |
| macOS | 共享 CI 的 `macos-15` runner 执行同样的单测与宿主验证 | 已配置，待 CI 运行 |

宿主测试将 Git 来源重写到临时仓库，用真实 Pi 安装并从干净 Profile 加载，确认 Anthropic 会话中查询不切换模型；仅有 `openai` OAuth 或 Codex API Key 时拒绝查询。模拟额度 401、Pi 续期失败和成功轮换，验证不自行重试、凭据由 Pi 落盘、错误脱敏、无模型请求。未访问真实 OpenAI 服务或实际账号，也未验证未发布版本的远端更新。
