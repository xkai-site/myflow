# pi-video-generation

通过 Pi 的 `/video` 斜杠命令生成视频：文生视频（t2v）、单首帧图生视频（i2v）、参考图生视频（r2v）。

Pi 是视频任务的控制台：提交、查状态、取消，实际生成与保存交给插件随包提供的本机执行进程。不需要另装服务。外部程序可通过下文 RPC `prompt` 访问控制台。

当前适配器为 `dashscope`，模板使用 Qwen Token Plan 的三个 HappyHorse 模型。模板定义本地可选项，线上权限、地域、额度和价格由服务商决定。

## 安装与首次调用

远程机器使用 Pi 原生 Git 包，首次安装和后续更新分别执行：

```sh
pi install git:github.com/xkai-site/pi-video-generation
pi update git:github.com/xkai-site/pi-video-generation
```

安装或更新后重启 Pi 或执行 `/reload`。开发机可改用以下本地方式，不要同时加载两份。

以 **Pi 1.8.0** 为兼容基线，需要 **Node.js ≥ 22.19.0**。在本插件目录执行 PowerShell：

```powershell
npm ci --legacy-peer-deps --ignore-scripts
pi install .
pi list
```

随后在要保存视频的项目目录启动 `pi`；已有会话请重启或 `/reload`。在 **Pi 输入框**执行：

```text
/video config
```

首次没有活动配置时，依次输入独立的 **API Key**（遮蔽输入）和 **Base URL**，保存模板配置后返回。请从服务商工作空间获取两者；Base URL 填对应服务域名，例如 `https://workspace.cn-beijing.maas.aliyuncs.com`，不是 Pi 的 LLM 接口地址。插件固定访问该域名下 `/api/v1`，忽略 Base URL 中的路径、查询和片段。

确认费用后，在 Pi 输入框复制第一条生成命令：

```text
/video t2v --model happyhorse-1.1-t2v --param resolution=720P --param duration=5 -- 清晨海面，镜头缓慢推进
```

参数式调用**不再弹出确认框，直接提交**。也可输入 `/video`，按向导编辑提示词、选择任务/模型、输入图片路径、选择参数并确认；缺少配置时向导先完成 Key/Base URL 设置。

## 命令与输入

命令返回本地任务 ID，不等待服务商生成。多个 Pi 实例共享同一 Profile 的配额；到达执行上限时由执行端排队，队列满会拒绝新任务。

| 命令 | 作用 |
| --- | --- |
| `/video` | TUI 生成向导；RPC 中只显示用法 |
| `/video t2v/i2v/r2v ...` | 三选一任务类型，参数式生成，见下面示例 |
| `/video --help` | 查看语法（也接受 `-h`、`help`） |
| `/video config` | TUI 配置管理；RPC 只通知活动文件路径 |
| `/video tasks` | 查看当前项目任务；TUI 选中只查看，不会自动恢复 |
| `/video status <task-id>` | 查本地状态，已完成时返回结果路径 |
| `/video cancel <task-id>` | 请求取消；以任务最终状态为准 |
| `/video resume <task-id>` | 手动恢复已有远端 ID 的查询与下载，不重新生成 |
| `/video drain` | 停止当前执行端受理新任务，已受理任务结束后退出；更新前使用 |

以下图片必须先存在于 Pi 所在机器；将示例文件名替换为自己的图片路径：

```text
/video i2v --model happyhorse-1.1-i2v --image "first frame.png" --param duration=5 -- 镜头缓慢拉远
/video r2v --model happyhorse-1.1-r2v --image person.png --image product.png -- [Image 1] 中的人物展示 [Image 2] 中的产品
```

| 输入 | 契约 |
| --- | --- |
| `t2v` / `i2v` / `r2v` | 放在生成命令首位；与 `--model` 一起筛选已配置模型 |
| `--model MODEL` | 模板 ID 为 `happyhorse-1.1-t2v`、`happyhorse-1.1-i2v`、`happyhorse-1.1-r2v`；省略后必须恰好匹配一个模型，否则报错；没有 `--provider` 参数 |
| `--image PATH` | 可重复，按顺序加载本地文件；相对路径基于 Pi 当前项目目录，含空格路径加引号；不接受远程图片 URL |
| `--param KEY=VALUE` | 可重复但键不能重复；未知键或非法值报错；未传时使用活动模型配置默认值 |
| `--` | 结束选项解析，后面全部是提示词；建议始终使用以免提示词被当成选项 |
| 提示词 | 必填，模板上限为 5000 个 UTF-16 码元；含源码识别的中日韩汉字时，整段上限降为 2500 |

选项也接受 `--model=MODEL`、`--image=PATH`、`--param=KEY=VALUE`。单/双引号用于保留空格；这些不是 Shell 参数展开。

### 模板参数与图片限制

下表是随包 [model.json](model.json) 的真实默认值；修改活动配置后以活动文件为准。向导会询问非隐藏参数，不会自动替你确认默认选项。

| `--param` 键 | 适用任务 | 允许值 | 未传时 |
| --- | --- | --- | --- |
| `resolution` | 全部 | `480P`、`720P`、`1080P`（区分大小写） | `1080P` |
| `ratio` | t2v、r2v | `16:9`、`9:16`、`1:1`、`4:3`、`3:4`、`4:5`、`5:4`、`9:21`、`21:9` | `16:9`；i2v 不接受此键 |
| `duration` | 全部 | 3–15 秒整数，步长 1 | `5` |
| `watermark` | 全部 | `true` / `false` | `false`；向导隐藏，命令仍可覆盖 |
| `seed` | 全部 | 0–2147483647 整数 | 不发送该参数，交给服务端；向导留空同义 |

所有输入图片只接受 JPEG、PNG、WebP，并校验文件签名、大小和尺寸，每张最多 **20971520 字节（20 MiB）**。

| 任务 | 图片数量与约束 |
| --- | --- |
| t2v | 0 张，不可传 `--image` |
| i2v | 恰好 1 张首帧图；宽、高均 ≥300px，宽/高在 0.4–2.5 之间 |
| r2v | 1–9 张参考图；每张短边 ≥400px；按输入顺序对应 `[Image 1]`、`[Image 2]` 等，可在提示词中引用 |

向导中图片路径每行一张，r2v 选图后可再编辑提示词。没有尾帧、多段视频或独立音频开关；服务返回的音轨随 MP4 保存。

## 活动配置

默认活动文件为 `~/.pi/agent/pi-video-generation/model.json`，自定义 Pi agent 目录时跟随该目录。包根目录的 `model.json` **只是无密钥初始模板**，不会覆盖已有活动文件；改模板不等于改运行配置。

`/video config` 可编辑 Provider/模型 JSON、替换 Key/Base URL、查看路径。JSON 编辑器用 `__PI_VIDEO_KEEP_EXISTING_API_KEY__` 代替现有 Key；保留占位值和 Provider ID 才会保留原密钥。校验失败不覆盖原文件。

无需重写完整 JSON：首次使用保留模板，设置 Key/Base URL 即可。无 TUI 时可将模板复制到活动路径，再在本机安全编辑这两个字段；插件不支持环境变量或 Shell 命令形式的 Key 引用。

| 配置字段 | 必要契约 / 模板值 |
| --- | --- |
| `version`、`providers`、`models` | `version: 1`，两个数组均不能为空 |
| Provider `id`、`name`、`adapter` | 模板为 `qwen-token-plan`、`Qwen Token Plan`、`dashscope`；只有此 adapter 可用 |
| Provider `apiKey`、`baseUrl` | 两者非空才视为已配置；远端必须 HTTPS，URL 不得含用户名/密码；仅本地兼容服务可用 `http://localhost` 或 `http://127.0.0.1` |
| Provider `pollIntervalMs` | 模板 `15000`；整数 1000–300000 毫秒 |
| Provider `taskTimeoutMs` | 模板 `900000`（15 分钟）；整数 30000–86400000 毫秒，限制整个本地轮询阶段，包括查询请求、响应读取和轮询间隔；不包含提交及下载阶段，也不保证远端任务停止或停止计费 |
| Provider `maxOutputBytes` | 模板 `536870912`（512 MiB）；整数 1024–4294967296 字节，限制单次下载 |
| 模型 `id`、`name`、`provider`、`task` | `provider` 引用 Provider ID，`task` 为 t2v/i2v/r2v；多 Provider 同名模型可能导致命令匹配歧义 |
| 模型 `prompt`、`inputImages`、`parameters` | 必填能力定义，默认值见上表；参数类型为 `select` / `integer` / `boolean`，`hidden` 仅控制向导是否询问 |

API Key **明文保存**在活动文件中。插件尝试设置 POSIX 目录 `0700`、文件 `0600`，Windows 权限仍由账户/系统控制。不要提交、分享活动文件，或把 Key 写进命令与提示词。生成会将提示词和图片发送到配置域名，请先核实域名可信、图片使用授权及费用。

## 异步任务、取消与恢复

- 每个 Pi Profile 只有一个本机视频执行实例，不等于只能生成一条。最多 4 条在途、16 条等待，一次准备/提交和一次下载；等待服务商不占本机提交槽。参考图合计最多 180 MiB，由执行端在付费提交前预检。队列等待超过 15 分钟的生成请求不会提交。没有任务时无需启动服务，处理与收尾全结束后约 20 秒退出。
- 任务受理后，Pi 退出、切换会话或 `/reload` 不取消任务。取消要显式运行 `/video cancel`。仅远端尚为 `PENDING` 时尝试供应商取消；`cancel_unconfirmed` 表示本机已停止等待，不代表远端停止或不计费。
- 任务元数据存于 Profile 的 `pi-video-background/tasks/`，不含提示词、图片、Key 或签名 URL。执行端通过仅监听 `127.0.0.1` 的认证通道受控；请保证 Profile 目录仅账户本人可读写（Windows 由系统账户权限控制）。旧项目 `.pi/generated-videos/.tasks.json` 仍可读取，不改写；旧任务可手动恢复。新记录可保留约 7 天，过期后在启动或受理新任务时整理，不删除输出文件。
- 执行端被终止或机器重启，不自动续跑。`submission_unknown` 表示远端可能已接单，**不要重新生成**，先核查服务商。已知远端 ID 时，用 `/video resume <task-id>` 手动查询/下载；需要原 Provider、模型与工作空间访问权限。结果 URL 可能过期，服务商已清理的结果不能恢复。升级或回退前运行 `/video drain`，等已受理任务完成且实例退出再更新，期间不提交新任务。
- 若命令没有收到受理回执，用提示中的请求 ID 查询 `/video status`，不要新建请求试探。配置错误用 `/video config` 修正；下载超限或写入失败检查 `maxOutputBytes`、磁盘空间和目录权限。输出目录不能是符号链接。

## 结果获取与 RPC

成功后 MP4 保存到**提交时项目的 `.pi/generated-videos/`**，文件名与本地任务 ID 一致。插件检查 MP4 签名和下载长度、不转码，不保证 H.264 编码；无自定义输出路径参数。

在 TUI 中查看已完成任务会记录绝对路径和 **Open original video** 链接。支持的终端可 Ctrl+单击，否则复制 URL 手动打开；不自动启动播放器。移动或删除文件会使历史链接失效。新会话记录保留参数与路径，不保存生成提示词。

**RPC 破坏性变化：生成命令从等待成品改为返回本地任务 ID。** 旧客户端不能再在首次命令中等待 `Saved video:`；应先读取受理通知，再按任务 ID 查询状态。

外部程序先完成活动配置，在目标项目启动 `pi --mode rpc`，向该进程 stdin 逐行发送 JSON（每行以 LF 结束）：

```json
{"id":"video-1","type":"prompt","message":"/video t2v --model happyhorse-1.1-t2v --param resolution=720P -- 清晨海面，镜头缓慢推进"}
```

- 用 `prompt` 分发扩展命令，不用 `steer`、`follow_up` 或 RPC `bash`；RPC `images` 附件不是本插件输入，仍须用 `--image` 指定 Pi 主机本地路径。
- 读取 stdout 的 `extension_ui_request` 中的 `notify`。生成请求成功受理返回 `Video task accepted: <task-id>`，不是 `Saved video:`。再通过 `prompt` 调用 `/video status <task-id>`，已完成时通知包含 `Saved video:` 和无终端转义的文件 URL。
- `response.success: true` 只代表 Pi 处理了命令；不要等待 `agent_end` 或工具结果判定视频完成。用任务 ID 查询或取消；RPC `abort` 不取消该任务。
- 自动化客户端应为一次生成意图预先保存 `--request-id ID`（不是 RPC JSON 外层的 `id`）。ID 形如 `` `${Date.now().toString(36)}.${randomUUID().replaceAll("-", "")}` ``，`randomUUID` 来自 `node:crypto`。遇到回执丢失，先用 `/video status ID` 查询；需重传时，在同一 Profile 和项目使用原 ID 与完全相同的生成参数。重用 ID 不重复提交，不同参数会被拒绝。过期 ID 不可当作新请求，状态为 `submission_unknown` 时先核查供应商，勿换 ID 重发。
- 返回的是 **Pi 主机上的本地路径/URL，不是视频字节或公网下载链接**；远程客户端需自行取回该文件。

## 测试

在插件目录执行 PowerShell：

```powershell
npm ci --legacy-peer-deps --ignore-scripts
npm run test:unit
npm run test:adapters
npm run test:host
npm test
```

`npm test` 依次运行适配器单测与宿主回归。后者用独立 Pi 进程及模拟服务商验证同 Profile 并发、退出后重连、取消、排空、未知提交、手动恢复、输出故障和历史链接。仅本机执行实例使用随 npm 安装的 `fs-native-extensions` 内核锁，不要求单独管理服务。

`test/sdk.ts` 按命令行第二个参数 → `PI_SDK` → 本插件可解析的包 → Pi 托管安装 → PATH 定位 SDK。参数可为 `dist/index.js` 的绝对路径或 `file://` URL；其它安装方式可用 PowerShell 的 `$env:PI_SDK` 指定实际入口。全部测试与辅助文件位于本插件的 `test/`，复制本插件目录后即可独立测试。

测试覆盖适配器、超时、配置错误、URL 校验与结果渲染，使用模拟请求和临时文件；真实生成服务、账号权限、费用及人工 TUI 操作由实际环境验证。

## 许可证

MIT，见 [LICENSE](LICENSE)。
