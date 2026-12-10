# Pi 任务控制台：本机验证记录

改前源码 `0490594a5973c0b2eefd53196fc00bc0bc7ea8e3`。性能采样在同一台 Linux x86_64 主机上进行：4 个逻辑 CPU（AMD EPYC 7K62），Node 24.22.2；宿主夹具使用 Pi 1.8.0。不访问真实供应商。

表中的改后耗时和资源数据来自正式合并前的开发版本，不是最终 `main` SHA 的复测；其中包含未单独提交的工作区快照。保留原始样本，用同一探针可重新采样，不把两次结果混记。最终提交、CI 链接与验收范围见文末。

## 改前基线

在原源码运行。复测时把本目录复制到原始 SHA 的独立检出，按各插件的锁文件安装运行依赖，不从当前 `main` 加载旧适配器：

```sh
for scenario in single mixed; do
  for sample in 1 2 3 4 5; do
    node work/tasks/pi-task-console/baseline.mjs "$scenario"
  done
done
```

每个样本单独启动 Node，用临时目录及确定性媒体；`single` 是一条 t2v，`mixed` 是 9 × 4 MiB 素材的 r2v，与 12 条模拟通知同跑。一次 POST、四个 RUNNING 后成功、2 MiB 下载；每次模拟网络读取等待 10 ms，两次轮询间隔 5 ms。样本模拟适配器与保存路径，不包含 Pi 启动、跨进程 IPC 或真实供应商。见 [原始样本](baseline.jsonl)。

| 指标（范围，n=5/场景） | 单任务 | 混合 |
|---|---:|---:|
| 总时长 | 146.7–153.6 ms | 474.3–493.2 ms |
| 峰值 RSS | 102.2–103.8 MiB | 298.8–302.5 MiB |
| 图片载入/编码 | 不适用 | 94.3–108.3 ms |
| 供应商 POST（含本地序列化、落盘及模拟网络） | 35.8–41.6 ms | 272.8–279.8 ms |
| 本地任务记录写入 | 5 次（1 次初始，4 次 RUNNING） | 5 次（同左） |
| 通知同步提交最大值 | 不适用 | 1.35–1.44 ms |

改前**不支持**有界并发调度、已受理任务在 Pi 退出后继续由本机轮询/下载，不能为这些项目记为零耗时。适合对照的指标是同一夹具的处理量与资源；受理回执和真正完成分列。基线支持先用一个媒体准备/提交槽和一个下载槽，另保留四个在途任务槽：大引用请求不应同时构建多份 JSON，等待远端的任务也不能占提交槽。

## 改前/改后对照：多参考图上传阶段

同一探针、同一硬件，原始代码用 `git archive 0490594 work/scripts/pi/pi-video-generation` 解到独立目录。对原始目录与当时的开发目录交错运行以下命令，各 5 次。脚本的参数是带模板和源码的插件根目录：

```sh
node work/tasks/pi-task-console/video-upload-probe.mjs "$plugin_dir"
```

固定 9 × 4 MiB 本地素材、同一个模拟请求消费端（逐块消费或将旧字符串编码成 UTF-8）、10 ms 固定响应等待。原始见 [before](video-upload-before.jsonl)，改后见 [after](video-upload-after.jsonl)。

| 中位数 / 计数 | 原始 | 改后 |
|---|---:|---:|
| 输入读取与 Base64 | 96.6 ms | 84.6 ms |
| 构建并交付上传体、收到模拟回执 | 259.8 ms | 74.3 ms（约 3.50×） |
| 探针进程峰值 RSS | 292.4 MiB | 188.6 MiB（约低 35.6%） |
| 上传请求体 | 50,332,279 字节 | 50,332,279 字节 |

这是**仅上传阶段、模拟端点**的对照。脚本不包含 Pi 或本机 IPC，不代表全系统内存降低 35.6%，也不代表实际生成快 3.50×。协议单测另外校验 JSON 字段、多字节提示词、素材顺序和 `Content-Length`，不只比较字节数。真 Pi 的进程分离、取消与多任务重叠由宿主测试独立验证。

## 平台验证口径

用临时目录复制独立插件内容，`npm ci --offline --legacy-peer-deps --ignore-scripts --no-audit --no-fund` 后运行 `PI_SDK=<Pi 1.8.0 dist/index.js> npm test`。Linux 上 Node 24.22.2 与 22.19.0 均通过 14 项单测、7 项进程/宿主测试及历史链接检查；类型检查与 CI 校验器 33 项也通过。覆盖退出后继续、同 Profile 多个远端任务重叠、单写锁、未知结果不重放、旧任务手动恢复、短写、队列满与排空。

临时分支 `ci/pi-video-task-console` 调用公共工作流，只测试视频插件，不合入 `main`、不发布。首轮 [Actions 47981118802](https://github.com/xkai-site/myflow/actions/runs/47981118802) 是 `5ebaf4f`：Linux 与 macOS 通过，Windows 测试清理临时目录时报 `EBUSY`，因为就绪文件已移除，分离进程仍短暂持有工作目录。只为测试清理增加有上限的文件系统重试，未改执行逻辑或测试断言。

复验提交 `37662ceb5b3e851ec949ec751c4ed4ed3d5d81fc` 的 [Actions 47981489843](https://github.com/xkai-site/myflow/actions/runs/47981489843) 三平台均通过：Ubuntu 24.04 30 秒，macOS 15 46 秒，Windows Server 2025 1 分 6 秒。三组均在独立包目录、Node 22.19.0 和 Pi 1.8.0 下跑完整视频测试。该次复验完成了步骤 3。

## 正式 PR 与合并

[PR #4](https://github.com/xkai-site/myflow/pull/4) 仅含视频插件及公共 `.github/workflows/test-plugin.yml`，无临时触发流程。评审落实：RPC 用稳定 `--request-id` 重传同一意图；保留期覆盖时钟偏差；排队期间不会切换计费凭据；本地成品已落盘时可无凭据补齐状态。README、Changelog 和合并消息都记录了 RPC 从等待成品变为返回任务 ID。

首轮正式 [PR CI 47983290259](https://github.com/xkai-site/myflow/actions/runs/47983290259) 的 Windows 视频恢复测试未观察到 `running`。后续增加失败状态诊断，并对 Windows 临时占用时的同一次原子替换做有上限的重试；不重试远端请求。复验 [PR CI 47984060243](https://github.com/xkai-site/myflow/actions/runs/47984060243) 16 个作业全部通过，评审无剩余合并阻断项。

已 squash 合入 `main`：`a17d5294965039a913634af32f956654297060c9`，合并文件树与通过 CI 的 PR head `8cc65050bedfbd0e930a807e67fdcd6d7e67c6d0` 一致；[合并后主干 CI 47984416178](https://github.com/xkai-site/myflow/actions/runs/47984416178) 16 个作业全通过。未发布、未打标签。

## 图片历史首屏与通知发送

仍使用页首的 Linux 主机和 Node 24.22.2。对图片和通知在 `0490594` 与本地改动间交错采样（各 5 个新进程）。基线可用 `git archive 0490594 work/scripts/pi/{pi-image-generation,pi-notification}` 解包。原采样两边使用相同锁文件；若用最终版复测，则按各自版本的锁文件安装。`PI_SDK` 指向同一 Pi 1.8.0 的 `dist/index.js`。

```sh
node work/tasks/pi-task-console/history-probe.mjs "$image_plugin_dir"
node work/tasks/pi-task-console/notify-hook-probe.mjs "$notification_plugin_dir"
NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 \
  node work/tasks/pi-task-console/notify-delivery-probe.mjs "$notification_plugin_dir" before  # 新版用 after
```

| 指标 | 改前 | 改后 |
|---|---:|---:|
| 文本历史首屏读入 20 张图的正文 | 84,077,300 B | **0 B** |
| 创建并渲染 20 条文字历史，中位数 | 156.46 ms | 1.73 ms（约 90×） |
| 历史探针单进程峰值 RSS，中位数 | 291.2 MiB | 165.4 MiB |
| 通知结算钩子应用侧耗时，p50 / p95（热态） | 15.28 / 15.35 ms | 0.17 / 0.22 ms |
| 同一通知钩子夹具的完成耗时，中位数 | 15.38 ms | 15.47 ms |
| API 与人员通知关闭时每轮费用读取 | 2 次 | 0 次 |
| 单次冷 Webhook 到收尾，中位数（固定 100 ms 回环响应） | 123.90 ms | 258.36 ms |
| 上述 Webhook 样本同时采集的父子进程 RSS 合计峰值，中位数 | 102.5 MiB | 185.1 MiB |

- [历史原始](history-before.jsonl) / [历史新版](history-after.jsonl)：固定 20 × 4,203,865 字节 PNG，终端图像协议关闭；用 `openSync`/`readSync` 计数正文。RSS 包括加载夹具与 SDK 的进程开销。新版本未读取文件时无链接，显式 `/image --preview` 校验单个文件后才解锁。不是生成任务的内存数字。
- [通知钩子原始](notify-hook-before.jsonl) / [通知钩子新版](notify-hook-after.jsonl)：假渠道固定占用 15 ms 同步初始化，5 个进程各 10 轮，热态剔除每个进程的首轮。此对照只隔离调度对钩子的影响，完成耗时没有改善。最终版为支持运行中启用通知或 API，在 `agent_start` 保留一次费用基线读取；同一探针确认最终版为 **1 次**，不是开发样本的 0 次。
- [真实回环 Webhook 原始](notify-delivery-before.jsonl) / [真实回环 Webhook 新版](notify-delivery-after.jsonl)：每样本恰好一个 HTTP POST。以 5 ms 间隔采样 `/proc` 里同一时点的父子 RSS 之和，接收端也在探针父进程内。分离进程有冷启动与内存成本，不是插件或系统端到端加速。

**阶段验收：** 图片历史和传输边界改完、执行端切换前，独立包通过 114 单测和 54 项 Pi 1.8.0 宿主检查（含原生 Codex 模拟过期刷新与 Qwen registry 网关）。通知用实际子进程和回环 HTTP 验证 reload 式失效后在途 socket 收尾、队列没有新 POST、静默仍拒绝；SMTP 使用隔离凭据和模拟服务，在独立 PID 运行。机器 API 的事件 ID、费用口径和重试契约保留。

### 图片执行端切换与合计内存

`/image` 不再在 Pi 读取整张路径引用图、发生成请求或保存产物。独立 Node 进程持 Profile 内核锁，每次仅一个在途任务，路径素材与附件合计 48 MiB 上限。Pi 在私有继承 IPC 中按任务提供必要的 registry 请求授权；不交接刷新令牌。生产扩展没有回落执行分支。

执行端切换时，独立包在 Node 22.19.0 + Pi 1.8.0 上通过 114 项单测、40 项 UI/宿主、6 项独立进程测试。进程测试覆盖 Pi 退出后通过另一会话查询、同 ID 重传及冲突、丢 IPC 回执、过期或迟到授权、Qwen 文件→环境→registry 顺序、两客户端竞争、收尾前拒绝再次发送、强退不补发，以及成品落盘后状态写入失败。只向固定回环夹具发请求。

```sh
node work/tasks/pi-task-console/image-execution-probe.mjs "$image_plugin_dir" before 3  # 新版用 after
```

给旧目录的 `test/` 复制新版 `controller-fixture.mjs`、`worker-fixture.mjs` 和 `background-fetch.mjs`，使两个版本使用同一 `PI_SDK`、同一离线接收端。原采样固定三张 4,203,865 字节参考图、一张同大小成品、接收端响应延迟 100 ms。两个版本各五次，交错执行。通过请求数、上传字节和成品哈希验证可比性：每样本 1 次 POST，16,815,706 字节，成品完全相同。

| 中位数 | 改前 | 改后 |
|---|---:|---:|
| 从启动 Pi 到控制进程退出 | 1.656 s（等待成品） | 1.202 s（收到任务 ID） |
| 从启动 Pi 到成品可查 | 1.657 s | 1.831 s |
| Pi 峰值 RSS | 290.8 MiB | 159.6 MiB |
| 同时采集的 Pi + 执行端 RSS 合计峰值 | 290.8 MiB | 254.0 MiB（降低约 12.6%） |

见 [改前样本](image-execution-before.jsonl) 和 [改后样本](image-execution-after.jsonl)。以 5 ms 采样 PID 树，脱离 Pi 后继续采样执行 PID；采样器和回环服务不计入图片进程。受理更快、进程合计峰值降低，但冷态从启动至生成完成反而更慢；不能把这组数据外推为实际供应商提速。

## 预热空闲 I/O 与离线 CI

### 空闲 worker

对 `0490594` 原版与新版分别启动真实后台 worker，连接 Pi 1.8.0 的原生文件认证，使用合成的有效账号，不发网络请求。以 `waiting` 就绪为起点监测 32 秒（每边一个样本）；通过 Node 预加载计数读、写、`lstat` 和 `fsync`，不将采样器计入 worker。保留原 1 Hz 配置变更检测、每 15 秒 UI 心跳和 SDK 账号所有权。

```sh
PI_SDK=/path/to/pi/dist/index.js node work/tasks/pi-task-console/usage-idle-probe.mjs "$usage_plugin_dir"
```

| 32 秒空闲窗口 | 改前 | 改后 |
|---|---:|---:|
| 配置正文读取 | 62 次 / 15,934 B | 0 次 / 0 B |
| 配置元数据检查 | 0 次 | 32 次 |
| 展示状态写入 | 2 次 / 232 B | 2 次 / 232 B |
| 展示状态和父目录的同步落盘 | 4 次 | 0 次 |

见 [改前原始](usage-idle-before.jsonl) 与 [改后原始](usage-idle-after.jsonl)。锁不变；缓存只用于空闲检查。读取额度、发送前和意图写入后仍重新校验，不用缓存授权。单样本不足以主张 CPU 改善；元数据检查和心跳仍存在。模拟测试覆盖持久化意图期间跨过时窗、额度证据过期、授权改变和只读恢复，不将本地确定未发送误当成远端取消。查询用量另验证响应字节上限、取消响应体及会话关闭后的迟到认证。

### CI 宿主与夹具

共用作业 `npm ci` 使用 `.github/scripts/pi-host/package-lock.json` 锁住 Pi 1.8.0、传递依赖和适用的 TS 5.9.3 / Node 声明。用量包独立 `npm ci` 同时为本地 Git 安装/更新预填下载缓存，宿主回归以 npm 离线模式运行。仍由同一可复用工作流验证 Windows / Linux / macOS 和发布；Edit fallback 的文件、包与测试入口未修改。

```sh
bash work/tasks/pi-task-console/ci-usage-probe.sh "$usage_plugin_dir" before "$seeded_npm_cache"
bash work/tasks/pi-task-console/ci-usage-probe.sh "$usage_plugin_dir" after "$seeded_npm_cache" .github/scripts/pi-host
```

Linux / Node 24.22.2 / npm 12.2.3；一次改前和一次改后，使用同一预热下载缓存，每次空宿主目录和临时包。没有 Actions runner 排队、跨网络缓存传输或多平台时间。下表保留原日志中的阶段耗时和测试计数，不包含含本机临时路径的原始安装日志。

| 阶段 | 原配置 | 锁定宿主及新版用量 |
|---|---:|---:|
| 宿主准备 | 4.99 s | 3.98 s |
| 用量依赖与夹具准备 | 0.40 s | 0.37 s |
| 单测 | 0.70 s（49 项） | 0.65 s（55 项） |
| 真实 Pi / Git 宿主 | 32.27 s（7 项） | 31.01 s（7 项） |
| 严格类型检查 | 3.41 s | 4.34 s |

另外由空 npm 下载缓存执行一次真实依赖准备，再在相同机器用热缓存重复（安装目录都由 `npm ci` 重建）：锁定宿主 5.83 → 4.18 s，独立用量夹具 1.63 → 0.37 s；仅用该独立夹具缓存运行 7 个离线宿主测试，31.73 s 通过。这是本机一次对照，不据此承诺 Actions 耗时收益。未引入跨作业缓存，不缓存 Profile、凭据或任务状态。

## 最终合并与验收

最早包含全部改动的 `main` 提交为 [`b8d93256f6147b8fd6143efa61197fb24d255816`](https://github.com/xkai-site/myflow/commit/b8d93256f6147b8fd6143efa61197fb24d255816)。以下各 PR 的最终受测树与 squash 合并树一致：

| PR | 合并 SHA | 最终 PR CI | 合并后 `main` CI |
| --- | --- | --- | --- |
| [#4 视频](https://github.com/xkai-site/myflow/pull/4) | `a17d529` | [47984060243](https://github.com/xkai-site/myflow/actions/runs/47984060243) | [47984416178](https://github.com/xkai-site/myflow/actions/runs/47984416178) |
| [#6 共享 CI](https://github.com/xkai-site/myflow/pull/6) | `434601f` | [48017786104](https://github.com/xkai-site/myflow/actions/runs/48017786104) | [48058758820](https://github.com/xkai-site/myflow/actions/runs/48058758820) |
| [#5 用量](https://github.com/xkai-site/myflow/pull/5) | `5b903e4` | [48068374829](https://github.com/xkai-site/myflow/actions/runs/48068374829) | [48124716101](https://github.com/xkai-site/myflow/actions/runs/48124716101) |
| [#8 图片](https://github.com/xkai-site/myflow/pull/8) | `ed8a60d` | [48126582776](https://github.com/xkai-site/myflow/actions/runs/48126582776) | [48127050400](https://github.com/xkai-site/myflow/actions/runs/48127050400) |
| [#7 通知](https://github.com/xkai-site/myflow/pull/7) | `b8d9325` | [48127435909](https://github.com/xkai-site/myflow/actions/runs/48127435909) | [48129815183](https://github.com/xkai-site/myflow/actions/runs/48129815183) |

共享 CI 合并后，五插件 × 三平台加变更检查 **16/16** 通过。随后三个 PR 用新门禁分别通过 Ubuntu、macOS 和 Windows 测试；用量的合并后 macOS 作业首次未获 runner，重跑后通过。最终 `b8d9325` 只按变更范围运行了通知的三平台测试，**不是**五插件在同一 SHA 上的全矩阵。最终三个插件子树分别与各自受测的合并提交一致；五个插件的清单、锁文件、Changelog 校验及 33 项共享校验器测试通过，Edit fallback 未改。

合并前的定向回归还验证了：图片按代理路由、非法授权头不进回执、FIFO 不占住执行锁；通知在 Node 22 兼容代理、非法邮件配置不发送、Windows toast 不重复启动；用量读取期间换号不发送，展示心跳写失败不影响 Worker 和撤权。归档时用 `0490594` 和 `b8d9325` 各跑了适用探针的一轮冒烟验证，确认引用图片的请求字节及成品哈希一致，且新版历史读取仍为 0 B、新版用量空闲配置读取及 `fsync` 均为 0。这不是定点性能复测，不替换原样本。记录只涉及源码合并，未执行插件定版、打标签或分发。

## P0 后续独立回归验收

基于 `7beaf8547586ac0b8c93aded3980ca4236976f08`，仅补测试和文档。图片新增 5 个 TUI 宿主用例：后台失败、提交结果不明且不重试、暂不可达仍轮询原任务、查询失败和取消失败保留 ID。视频新增 1 个 TUI 任务列表用例，另在既有输出检查中补齐完整成品视图的窄屏中文路径和链接断言；图片沿用 P0 的深浅主题、窄屏、中文和渲染断言。

| 本地平台 | 图片（`npm test` + `npm run test:host`） | 视频（`npm test`） |
| --- | --- | --- |
| Linux x86_64，Pi 1.8.0 | Node 24.22.2：单元 114/114，宿主 66/66（49 + 17） | Node 22.19.0，独立包目录：单元 14/14，宿主 11/11；独立 `test/output-preview.ts` 通过 |
| Windows、macOS | 本地未运行 | 本地未运行 |

本地以 Node 测试运行器输出计数，两插件均无失败或跳过。视频 `test:adapters` 属于单测子集，重跑不累计。另以真实 Pi RPC 进程和离线模拟执行端跑通 README 的提交、查成品及同 ID 重传，模拟器只收到一次提交；该手动冒烟和视频输出检查均不计入用例数。本轮未运行图片独立 Dispatcher 诊断，未调用真实供应商，未发布。

推送 `f3b97b1` 后，[GitHub Actions](https://github.com/xkai-site/myflow/actions/runs/48225888998) 的 6 个插件作业全部通过：图片三平台均通过 114 个单测，Ubuntu 和 macOS 各通过 66 个宿主用例，Windows 通过 65 个、按既有规则跳过 1 个 POSIX FIFO 用例；视频三平台各通过 14 个单测、11 个宿主用例和独立输出检查。各平台实测结果分别记录，不累计为新增用例。
