# MyFlow 测试工程 TypeScript 迁移

基线：MyFlow `7654fc4`；Windows x64、Node 24.22.1、npm 11.19.1、Pi SDK 1.7.0。适用规范为全局 `AGENTS.md`、仓库 README 及 [插件开发与维护](../../../wiki/tech/pi-extension-development.md)；仓库与任务目录无其他 `AGENTS.md`。

## 现状与计划

五个插件的入口和业务源码已是 TypeScript，包均为 `type: module`。`pi-usage-openai` 没有语言迁移项，其余四个的 `.mjs` 是测试或测试驱动。没有发现其他活动的 `.js` 源码。

| 职责 | 当前调用链与计划 |
| --- | --- |
| 单元测试、数据夹具及 SDK 定位 | npm/Node 直接执行或被测试导入；无 ESM 后缀约束，迁移为 `.ts`。保留显式定位、回退顺序和各插件独立的辅助文件。 |
| 宿主、CLI 和诊断 | Node 动态导入所选 SDK/TUI，SDK 以 Jiti 加载插件；真实 CLI 测试通过子进程运行已安装 bundle，编辑插件另有原样环境隔离和 `tsc` 驱动。迁移外层脚本，保留宿主版本、模拟服务及退出契约。 |
| CJS 预加载 | 编辑网络守卫经 `NODE_OPTIONS` 传给 npm/Node 子进程并同步 builtin ESM exports；通知使用模块缓存替代系统凭据库，Headless 邮件通过 `_load` 阻止读取真库并替换 DNS/SMTP。先比较 `.cts` 的直接、继承和分发目录加载行为，再判定是否迁移。 |
| 历史专项验收 | `pi-1.7.0-compatibility/verify-cli.py`、`fixtures.cjs` 和 `context-probe.ts` 只由已结束的 Pi 1.7.0 专项调用，未接入 npm/CI。保留真实 Windows ConPTY、RPC 与 OSC 原证据；有持续复用需求时再独立选用 PTY 依赖。 |

文件职责与加载链来自当前实现。没有证据表明普通测试最初采用 `.mjs` 是出于宿主限制；`type: module` 和 Node 已支持的原生类型擦除足以保持其 ESM 语义。

## 验证顺序

先验证原预加载与候选后缀的隔离，再建立基线，分组迁移测试并做无输出类型检查；最后从独立插件目录执行同一套入口。保存历史验收记录，不发布版本。

## 本批结果与后续范围

已将 21 个活动 `.mjs` 迁为 `.ts`，保留各插件原有 npm 命令。编辑和视频插件的活动 ESM 测试已全部迁移。图片插件迁移了 SDK 定位及回归、媒体夹具、挂起子进程和 Dispatcher 探针；通知插件迁移了 SDK 定位及回归、真实 CLI、配置校验、内容、凭据、路由、日志与终端验证。用量插件无改动。没有新增加载器、构建步骤或依赖，未更改插件业务源码、lockfile、工作流和发布版本。

静态契约复用宿主的会话、渲染器、命令及事件类型，并给进程结果、诊断事件、临时文件输入、测试替身和用例表补足类型。删除了个别纯单元测试为加载插件内已知路径而绕行的文件 URL 拼接；所选宿主及 Jiti 的动态加载保持原样。图片和视频的 `*.test.ts` 入口已经涵盖更名后的 SDK 定位用例，不再重复列出。

这不是全部迁移。尚有图片的六个宿主编排/子套件，以及通知的十个 `.mjs`（设置与 UI、生命周期、合并队列、Webhook、消息 API、邮件）。这些是普通 ESM，不是必须保留的文件；未以改后缀或关掉类型检查代替迁移。下一批先补通知各单元的消息、投递与配置夹具类型，再为两插件的宿主/终端替身统一明确各自的局部契约，分套件复跑 `npm test`、`npm run test:host`（图片另跑 `PI_IMAGE_TEST_REVERSE_MODELS=1 npm run test:host` 核对倒序夹具）。

### 保留的特殊脚本

- **活动 `.cjs`。** 用三份原件及临时 `.cts` 副本做最小实验。Windows / Node 24.22.1 的源码目录中，直接预加载、`NODE_OPTIONS` 继承、CJS 缓存替身和 builtin ESM 同步均有效；同时验证了网络记录、假库禁止写删、`_load` 拒绝真库、QQ DNS/SMTP 替身。将同一守卫置于 `node_modules/example/test` 后，`.cjs` 仍能预加载，`.cts` 报 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`。Node 在宿主之前预加载，Jiti 不能补救。保留原 `.cjs` 路径，继续支持从安装目录直接预加载和历史脚本复跑，不为隔离引入加载器。
- **历史 Python 与 `fixtures.cjs`。** `verify-cli.py` 只在 [Pi 1.7.0 兼容性记录](../pi-1.7.0-compatibility/README.md) 中复跑，使用真实 ConPTY 和 RPC；没有日常 CI 调用，也未发现后续任务依赖。保留脚本、HTTP/文件拦截夹具和证据。若将来要长期维护，`node-pty` [支持 Windows ConPTY](https://github.com/microsoft/node-pty#readme)，应先验证目标 Node/架构是否有可用构建产物；无可用预构建时，源码构建依赖 C++ 工具链和 Windows SDK。本批未安装或验收 `node-pty`，也未用普通管道替代真实 PTY。

## 验证记录

基线取自未修改的 `7654fc4` 独立目录。初次并行基线出现图片挂起子进程超时和通知 CLI 回环断言失败；串行并取消外部代理后，原断言复跑通过。未据此确认具体诱因，也未调整断言、超时或跳过条件。

迁移验证在仓库外的独立插件目录进行，图片和通知用现有 lockfile 执行 `npm ci --offline --legacy-peer-deps --ignore-scripts --allow-remote=none`。`PI_SDK` 指向 Pi 1.7.0 的 `dist/index.js`，`PI_TSC` 指向 TypeScript 5.9.3 的 `bin/tsc`；Git Bash 设 `MSYS_NO_PATHCONV=1`，回环不经代理，未设置 `PI_SKIP_CLI`。

| 范围 | 实测 |
| --- | --- |
| 新迁移的 TypeScript | 21 文件通过 `tsc -p <临时配置>`：`NodeNext`、`strict`、`noEmit`、`erasableSyntaxOnly`、`verbatimModuleSyntax`；`files` 指定本批迁移文件，`typeRoots` 和 `paths` 指向实际 Pi 安装内的 `@types`、Pi SDK 声明及 `jiti/lib/jiti.d.mts`。这不是既有源码的全仓 strict 检查。 |
| 编辑 | `npm run test:offline` 通过网络守卫自检、37 个单元、真实 SDK/Jiti、CLI 本地安装和移除、`npm run typecheck`；测试期间 Node 子进程零网络尝试。 |
| 视频 | `npm test` 通过单元及 SDK 定位，并使用实际 Jiti/TUI 测试历史条目、链接、OSC 8 及 RPC 输出。 |
| 图片 | `npm test`、`npm run test:host` 通过（111 + 53），包含保留原超时的挂起子进程；`node test/host-dispatcher-probe.ts --direct` 和 `--tunnel` 两种回环均通过。Windows 的文件 symlink 因 EPERM 走原有模拟，目录 junction 为真实。 |
| 通知 | `npm test` 通过单元、SDK 定位、UI、宿主和真实 CLI；覆盖 Headless 假邮件与拒绝真凭据库、print/json 回环 API、stdout 协议及静默模式。最后一次仅改凭据夹具的类型别名，另跑 `npm run test:credentials` 通过。 |
| 用量 | 无改动，迁移前 `npm test` 31 个用例通过。 |
| 独立 Git 包 | 四个变更插件分别从其独立目录构建临时 Git 来源，通过 `git insteadOf` 指向本机文件协议，在新 Profile 运行实际 `pi install git:…` 与 `pi list`，比对克隆提交，并由 Pi 的资源加载器验证对应入口的命令或编辑处理器和渲染器。安装使用离线 npm 缓存；零被拒网络尝试，无真实推送。 |

原始本机输出保存在 `%TEMP%/myflow-ts-final.d1xKvr/`，不替换历史任务的日志。

本批未跑 Ubuntu/macOS Actions、Node 22、历史 ConPTY 重验、倒序图片宿主变体及真实远端更新。跨平台可按 `.github/workflows/test-plugin.yml` 的矩阵复跑 `npm test`；历史 ConPTY 原命令见 [Pi 1.7.0 回归与复跑](../pi-1.7.0-compatibility/README.md#回归与复跑)。Node 预加载守卫是应用层隔离，不是操作系统级断网。
