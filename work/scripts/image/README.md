# Image

独立的图片生成与编辑 CLI，命令名为 `image`。通过 ChatGPT 账户的 Codex 订阅后端发起请求，不使用 OpenAI Platform API Key。模型权限和额度由服务端决定。

原 Pi `/image` 扩展已在 Myflow 退役。Image 不注册 Pi 命令，不加载会话，也不要求安装或启动 Pi CLI。旧扩展的凭据和任务不会自动迁移；原独立 CLI 的账户、任务和输出路径保持不变。

## 打包与安装

使用 Node.js ≥ 22.19.0 和 npm。在本项目根目录（Myflow 中的 `work/scripts/image/`）执行：

```sh
npm ci --ignore-scripts
npm pack
```

`prepack` 会编译 CLI 和 Worker。将生成的 `.tgz` 复制到目标机器，在文件所在目录安装：

```sh
npm install -g --omit=dev --ignore-scripts ./image-standalone-0.1.0.tgz
image --help
```

安装时需要获取运行依赖。请保留对应平台的原生可选包，不要使用 `--omit=optional`。运行时不需要 Myflow 源码或 TypeScript。此处使用本地包，不通过 Pi 插件仓库安装或更新。

## 登录与使用

```sh
image status             # 仅检查本地 OAuth 配置，不刷新
image login              # 在交互终端按提示完成浏览器设备代码授权
image check              # 解析请求凭据，必要时刷新；不请求图片
image generate --help    # 查看模型 key
```

已有账户需显式执行 `image login --replace`。按 Ctrl+C 取消登录，不会预先删除原凭据。`check` 成功不代表账户具有图片权限。刷新失败或请求返回 401 时请重新登录。

在要保存图片的项目目录中执行（以下为 POSIX shell 示例，生成和编辑会消耗额度）：

```sh
id=$(image request-id)
image generate --request-id "$id" --size 1024x1024 -- 一只水彩橘猫
image status "$id"
```

`request-id` 只输出 ID。`generate` 返回 `ID 状态`；`accepted` 仅表示本地 Worker 已受理，调用进程可退出。稍后在**同一用户、同一项目目录**执行 `image status ID`。成功时第二行是经校验的图片绝对路径。

编辑示例（上一任务结束后运行）：

```sh
image generate openai-flare-26 --image "source photo.png" --quality high -- 把天空改成傍晚
```

- 省略 `--request-id` 时自动创建任务。自动化建议先签发并保存 ID，以便在提交进程异常退出后查询。相同 ID 和相同意图只读取已有回执，参数冲突会被拒绝。不要在提交后替换输入文件。
- `submission_unknown`、`unreachable` 或未确认回执不等于未提交。请核对原 ID、结果目录和供应商状态，**不要自动换 ID 重试**。一旦进入提交阶段，即使取消也无法保证撤回请求。
- 每个独立账户目录同时只接受一个任务。Worker 完成后退出，不需要常驻服务。取消通过 Task Client 的 `cancelImageTask` 原语提供；CLI 不含 `cancel` 或 `tasks` 子命令。

### 参数与文件

`image generate [model-key] [选项] -- <提示词>` 按 shell 的 argv 解析，`--` 之后均为提示词。模型、默认值和限制见 [models.jsonc](models.jsonc)，默认 `openai-flare-26`；旧 `openai` 仍指向 GPT Image 2。已退役的 `wan` 等选择器不会改投默认模型。

- 按模型支持情况使用 `--size`、`--quality`、`--complexity`、`--format`、`--background`。常规输出为 PNG、JPEG 或 WebP；透明背景与 JPEG 不兼容。单值选项不能重复。
- `--image PATH` 可重复，第一张为原图，路径相对于提交目录。当前最多 16 张，受单张字节数、编码长度及任务 48 MiB 总预算限制。
- GIF（`--frame-count`、`--frame-duration-ms`）、SVG 和 Markup（`--markup PATH`）为按模型启用的实验能力，默认关闭，未验证线上支持。SSE 适配器仅做离线测试。
- 账户凭据为 `~/.image/auth.json`，任务回执和签发记录在 `~/.image/pi-image-background/`，保留窗口为 7 天，按需清理。明文凭据不要分享或提交。POSIX 下目录和文件须归本人且仅本人可访问，Windows 请检查 ACL。
- 成品和诊断分别在项目的 `.pi/generated-images/` 和 `.pi/image-generation-logs/`，不随回执清理。保留 `.pi` 路径是为了兼容已有文件，不依赖 Pi Profile。诊断中的 HTTP 成功不等于成品已保存。
- 图片请求只允许官方 HTTPS 端点，不跟随重定向。Worker 使用 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY`，同名小写变量优先。代理不可用时不回退直连。

## 开发与验证

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
npm test
```

`npm test` 包含 `npm pack`、临时目录仅安装生产依赖、限缩 PATH 后的跨进程 CLI 调用。登录和刷新使用模拟 OAuth；生成与编辑用本地模拟服务，不需要真实账户或付费请求。日常 CI 在 Windows 和 Ubuntu 执行。

- `src/cli.ts`、`src/tasks.ts` 负责命令分派；`command.ts` 和 `model-config.ts` 解析参数、校验模型配置。
- `src/auth.ts` 的 `createImageAuth()` 提供 `status`、`login`、`resolve`、`dispose`。只使用 Pi SDK 1.11.0 的 `ModelRuntime` 管理独立 OAuth 存储与刷新，不读取 Pi 或 Codex CLI 的账户库。调用者须等待 `dispose()` 完成，避免中断正在写回的令牌轮换。
- `src/background/` 管理签发、幂等回执、任务锁和 Worker。只有新任务通过校验并请求授权时，Task Client 才调用 `resolve`，不把刷新令牌交给 Worker。
- Worker 通过 `src/execution.ts` 调用 `openai-codex-images.ts`。`image-files.ts` 校验输入并原子保存成品，`result-file.ts` 在输出路径前复核文件。
