# MyFlow 插件工程审查与下架记录

审查基线为 [MyFlow main 的 971b2fe](https://github.com/xkai-site/myflow/commit/971b2fecd5c7c9311e5583b37ca08b6364b0fc24)。2026-12-21 至 22 日（UTC）在 Windows x64 上验证了基于该提交的工作树。基线有 7 个插件，变更后有 **6 个独立包、7 个扩展入口**。技能包有两个入口。

本次修复了三类问题。无锁包能绕过部分清单检查，四个包缺少持续的静态类型检查，两个插件的宿主测试受机器环境影响。保留各插件的独立 Git 包结构，没有引入根 workspace、共享运行库或新的打包流程。

## 下架范围

`pi-video` 是简称。历史 [package.json](https://github.com/xkai-site/myflow/blob/971b2fecd5c7c9311e5583b37ca08b6364b0fc24/work/scripts/pi/pi-video-generation/package.json) 的名称是 `pi-video-generation`，通过 `./extensions/index.ts` 注册 `/video`。[上次发布记录](../pi-plugin-release-2026-12-20/README.md)与只读查询一致。独立仓库 [v0.3.0](https://github.com/xkai-site/pi-video-generation/tree/v0.3.0) 和当时的 `main` 指向 `4802a29c8d7f73170cca276619d8592d513fbd4e`。

| 入口 | 处理及依据 |
| --- | --- |
| 发现和维护 | 从当前树移除 `work/scripts/pi/pi-video-generation/` 全部 35 个文件，含清单、锁、模型模板、入口、执行端、测试及安装说明。[选择脚本](../../../.github/scripts/select-changed-plugins.mjs)按提交树的直接子目录清单发现插件，允许整包删除，保留旧文件而单删清单会报错。没有另建可发现的归档包。 |
| 导航和安装 | 移除[首页](../../../README.md)条目及[分发指南](../../../wiki/tech/pi-plugin-release.md)中的专属测试说明。指南改用当前索引选包。优化器测试的模拟斜杠命令改用 `/fixture`，保留与 `/image` 一起验证命令文本不会误执行的断言。 |
| 依赖和分发 | 仓库无根 workspace 或 npm 批量发布配置，其他包的清单和锁无视频依赖。删除[手动发布工作流](../../../.github/workflows/release-plugin.yml)选项。Git 分发仍只从 `main` 取通过测试的单个子树，核对包名、稳定版本和更新说明，原子推送分发仓库的 `main` 与标签。 |
| 测试和定时任务 | 从[复用工作流](../../../.github/workflows/test-plugin.yml)移除专用复制安装、测试排除项、`PI_VIDEO_TEST_PACKAGE` 和 Node 22.19 专项步骤。[常规 CI](../../../.github/workflows/plugin-ci.yml)维持按差异选择。[定时兼容性任务](../../../.github/workflows/usage-pi-compatibility.yml)只测试用量插件。无定时发布任务。 |
| 历史和外部状态 | 历史提交、旧任务记录及其当时的实验脚本不变。`.gitignore` 仍排除本地 `.pi/generated-videos/`，避免旧输出进入版本控制。没有修改用户已安装的插件、历史标签、公开仓库、已发布包或发布 Token。 |

**生效边界。** 下架从包含本次改动的 MyFlow `main` 提交开始生效。已知旧仓库地址或标签的人仍能获取历史版。若要连旧工作流重跑也不能写入旧仓库，由维护者核实 `MYFLOW_RELEASE_TOKEN` 实际授权并按需移除该仓库。未读取 Secret，无法从代码断言现有授权范围。

## 共享工程改进

| 已验证的问题 | 改动与取舍 |
| --- | --- |
| [清单检查](../../../.github/scripts/check-plugin-lock.mjs)原本在无锁且只有宿主 peer 时提前返回，漏掉名称和版本的基本校验。 | 先检查非空字符串，再判断是否需要锁。补上缺名、空白名称、数值版本三条[回归](../../../.github/scripts/check-plugin-lock.test.mjs)。版本格式继续由已有的 Changelog 检查负责。 |
| 目录、首页和发布菜单各自维护一份信息。原有选择脚本只看提交树，无法发现遗留链接和选项。 | [索引测试](../../../.github/scripts/plugin-index.test.mjs)从当前包推导预期集合，核对目录名、清单名、README 文件、首页链接和发布选项。PR、主分支 CI 与手动发布均执行。没有再维护一份名单或永久禁用名称。 |
| 基线只给编辑和用量运行严格静态检查。其余四个包存在未受检查的宿主 API 假设、缺失声明和非擦除语法。 | [共享检查](../../../.github/scripts/typecheck-plugin.mjs)复用[锁定宿主](../../../.github/scripts/pi-host/package.json)中的声明和编译器。保留编辑的离线驱动、用量的独立 tsconfig 和跨 SDK 检查。六包均使用 `strict`、`noEmit`、`erasableSyntaxOnly`、`verbatimModuleSyntax`、`noUnusedLocals`。新增依赖仅为图片包的开发类型声明及其间接依赖。 |
| 临时样例静态引用包外 `.ts` 时，原始 `tsc --noEmit` 检查成功，独立子树中却没有那个文件。 | 六包都把 `rootDir` 限定到包根，同一反例得到 `TS6059`。这能约束编译器解析到的实现文件。动态拼接路径、JS 夹具和声明文件内部仍需其他验证，保留独立生产包加载和宿主测试。 |

## 逐插件判断

下表按五条原则分别记录，路径相对于对应包。标注共用检查的事项由仓库 CI 承担，其余判断针对包本身。历史回归用来确认哪些错误值得预防，不能据此推断具体错误是否由 Agent 引入。

### [pi-edit-fallback 0.1.3](https://github.com/xkai-site/myflow/tree/163a4610a4228b32dd6480026259ad968b7c3534/work/scripts/pi/pi-edit-fallback)

| 原则 | 代码证据与判断 |
| --- | --- |
| 源头防错 | **部分适用。** [enhanceEditFailure](https://github.com/xkai-site/myflow/blob/163a4610a4228b32dd6480026259ad968b7c3534/work/scripts/pi/pi-edit-fallback/extensions/index.ts)限定 `edit`、错误标记和非唯一诊断，有恢复标记就不重复追加。它只能看到工具执行后的结果，无法事先保证文本唯一。保留提示的职责，避免自动改文件或替 Agent 执行补丁。 |
| Agent 开发 | **已有。** `test/offline.ts` 复制独立源码，清空个人配置和缓存，先自检网络拦截，再跑单元、真实工具、安装与重载、类型检查。Windows 还需能启动原生 Git Bash。 |
| 类型与 Lint | **已有并加强。** 入口使用宿主的 `ToolResultEvent` 和渲染器类型。[类型驱动](https://github.com/xkai-site/myflow/blob/163a4610a4228b32dd6480026259ad968b7c3534/work/scripts/pi/pi-edit-fallback/test/typecheck.ts)保留精确 SDK 版本检查，增加包边界与未使用局部变量检查。 |
| 注释 | **保留。** 原始错误外壳为何会重复显示、为何显式回传 `structuredContent` 和精确识别旧提示，均涉及宿主行为，不能从函数名看出。 |
| 结构 | **适合单文件。** 唯一入口同时支持手动复制。验证辅助留在 `test/`，没有为它创建额外的 `src/` 或共享包。 |

### [pi-image-generation 0.2.2](https://github.com/xkai-site/myflow/tree/163a4610a4228b32dd6480026259ad968b7c3534/work/scripts/pi/pi-image-generation)

| 原则 | 代码证据与判断 |
| --- | --- |
| 源头防错 | **已有。** [命令解析](https://github.com/xkai-site/myflow/blob/163a4610a4228b32dd6480026259ad968b7c3534/work/scripts/pi/pi-image-generation/src/command.ts)拒绝缺值和重复单值选项，允许多张参考图。入口忽略扩展来源的斜杠文本。`src/credentials.ts` 校验凭据路径和目标端点。保留提交结果不明时不自动重发的约束。 |
| Agent 开发 | **已有。** `test/host-lifecycle.mjs` 与 `test/background-host.mjs` 使用真实 SDK、模拟服务及回环传输，覆盖取消、回执和后台任务。Windows 上的特殊文件限制见下表，不据此推断其他平台表现。 |
| 类型与 Lint | **已补。** `src/background/protocol.ts` 已定义任务阶段和双向消息联合。原有 `proper-lockfile` 缺少声明，两个取消测试直接访问未知异常。锁定 `@types/proper-lockfile@4.1.4` 为开发依赖，改用 `assert.rejects` 的错误属性匹配。 |
| 注释 | **保留。** `credentials.ts` 解释防止路径检查后被替换及 FIFO 阻塞的原因。入口说明落盘探测失败也要保留任务 ID，避免用户重复付费提交。 |
| 结构 | **已有。** 入口连接命令与宿主，`src/background/` 负责进程和协议，模型、凭据、文件输出单独维护。当前边界足以独立分发，无需抽取跨插件媒体框架。 |

### [pi-notification 0.2.9](../../scripts/pi/pi-notification/)

| 原则 | 代码证据与判断 |
| --- | --- |
| 源头防错 | **已有。** [service.ts](../../scripts/pi/pi-notification/src/service.ts)在发送和重试前重新核对静默、接收渠道以及详细内容权限。`delivery-policy.ts` 不支持继承某些代理时拒绝发送。修复只影响测试环境，生产策略未放宽。 |
| Agent 开发 | **已修。** 继承 `ALL_PROXY` 时，即便 `NO_PROXY=*`，三个本地 Webhook 场景也会失败。[宿主测试](../../scripts/pi/pi-notification/test/host-lifecycle.mjs)现在在加载 SDK 前移除继承的代理地址。真实回环代理和拒绝回退用例仍独立执行。 |
| 类型与 Lint | **已补。** `src/ui-primitives.ts` 将构造器参数属性改为显式字段，使 Node 能直接擦除类型。`test/fixtures/` 的假提供者、消息和事件改用 SDK 类型。移除失效的超时常量、冗余导入和未消费的时钟读取。 |
| 注释 | **已精简。** 移除重复测试目录、过期后缀和错误的约束条数。将重试时 `agent_end` 可多次出现、`agent_settled` 不能等待外发的解释移到注册点。 |
| 结构 | **局部保留。** `providers/`、`mail/`、`infrastructure/` 隔开传输与凭据，`settings-actions.ts` 和 `ui-*.ts` 已承担一部分设置职责。`ui.ts` 仍超过 1,800 行，只有接下来修改具体交互时才值得按状态拆分。 |

### [pi-prompt-optimizer 0.1.2](../../scripts/pi/pi-prompt-optimizer/)

| 原则 | 代码证据与判断 |
| --- | --- |
| 源头防错 | **已有。** [Draft](../../scripts/pi/pi-prompt-optimizer/src/draft.ts)按任务身份和 `editor / pending / detached` 状态决定回填、撤回或投递。输入被改后即使改回同文也不抢回草稿。斜杠结果交接前转义并禁用模板展开。保留该行为。 |
| Agent 开发 | **已修。** 真实 `InteractiveMode` 加离线 `fauxProvider` 验证编辑器和队列。在 Git 目录下跑测试时，断言结束后进程仍不退出。资源跟踪定位到页脚 Git 监听，[host.test.ts](../../scripts/pi/pi-prompt-optimizer/test/host.test.ts)清理阶段调用 `mode.stop()` 后正常退出。 |
| 类型与 Lint | **已补。** 接入共享检查，按 SDK 把 `showTerminalProgress` 放在 `terminal` 下，按助手消息角色收窄类型，避免空数组断言把可追加的错误列表收窄为 `never[]`。仍有测试专用的宿主内部接口断言，依靠真实交互回归补充检查。 |
| 注释 | **保留。** `editor.ts` 解释原生提交先清空输入框，`config.ts` 记录迁移窗口以及为何先建立不可覆盖的硬链接。新增注释只解释宿主关闭的原因。 |
| 结构 | **已有。** 入口订阅会话事件，草稿、编辑器、快捷键、配置分离。设置冲突和迁移策略集中于配置模块，未为测试引入新的宿主适配层。 |

### [pi-skill-tools 0.1.1](../../scripts/pi/pi-skill-tools/)

| 原则 | 代码证据与判断 |
| --- | --- |
| 源头防错 | **已有。** [Retrieval](../../scripts/pi/pi-skill-tools/extensions/retrieval.ts)用 TypeBox 将 `limit` 限为 1–20 的整数，每次查 `getCommands()`。Visibility 只筛选本轮提示词中的用户级 Skill。隐藏不提供访问控制，是否主动搜索仍由模型决定。 |
| Agent 开发 | **已有，有条件。** [宿主测试](../../scripts/pi/pi-skill-tools/test/host.test.ts)使用隔离配置，验证上下限、错误隔离和重载。未设置 `PI_SDK` 时会跳过该组。本次明确提供 SDK，26 项均执行。评测单独运行，避免将冻结目录的名次写成通用合格线。 |
| 类型与 Lint | **已补。** 入口依赖宿主提供的类型，`searchSkills` 接收只读目录。把源码、测试与 `eval/run.ts` 接入共享检查，均可直接通过，无需新增运行依赖或空锁文件。 |
| 注释 | **保留。** [search.ts](../../scripts/pi/pi-skill-tools/src/search.ts)解释汉字边界、片段仅辅助排序和算法来源。`english.ts` 用反例解释词形归并，不按行补充说明。 |
| 结构 | **适合双入口。** 可见性配置损坏时仍可用独立检索入口。词法、打分、固定语料各有归属。未将搜索与提示词过滤合并。 |

**检索边界。** [固定评测](../../scripts/pi/pi-skill-tools/eval/README.md)的精确名称、英文关键词各命中首位 20/20，英文改述首位和前五均为 17/20，纯中文前五为 0/5，负例误召回 4/10。英文相关词双向命中 32/32，对照词误召回 1/32。连续中文描述的字面匹配已有单测，纯中文查询与英文目录之间的语义映射仍缺失。5 条样本不足以决定引入词典、翻译服务或语义索引，未针对样本硬编码。

### [pi-usage-openai 0.4.3](../../scripts/pi/pi-usage-openai/)

| 原则 | 代码证据与判断 |
| --- | --- |
| 源头防错 | **已有。** [policy.ts](../../scripts/pi/pi-usage-openai/src/policy.ts)提交前复验授权、时窗和凭据并记录发送意图。[state.ts](../../scripts/pi/pi-usage-openai/src/state.ts)检查历史文件身份，异常时阻止继续发送。保留确认前后独立检查，避免把未确认请求当作未发出。 |
| Agent 开发 | **已有。** `test/host.ts` 走临时 Git 安装和升级、合成 OAuth 及实际子进程，`test/run-host.ts` 等进程退出再清理原生文件。每周兼容性任务与锁定宿主分开。测试没有启用真实额度预热。 |
| 类型与 Lint | **已有并加强。** [tsconfig.json](../../scripts/pi/pi-usage-openai/tsconfig.json)原有严格检查，`save<K extends keyof Files>` 约束文件名和数据形状。本次加包根和未使用局部变量检查，沿用按目标 SDK 解析声明的方式。 |
| 注释 | **保留。** `state.ts` 中的锁文件不能替换、已提交意图的含义和原子重命名后的文件身份说明，用于防止并发及恢复误判。 |
| 结构 | **已有。** 即时查询位于 `extensions/`，预热调度、执行、存储和授权在 `src/`，交互管理按需加载。移动旧查询模块收益有限，保留现有边界。 |

### pi-video-generation 0.3.0（下架前）

本节依据[固定源码](https://github.com/xkai-site/myflow/tree/971b2fecd5c7c9311e5583b37ca08b6364b0fc24/work/scripts/pi/pi-video-generation)与历史发布记录。下架后不再运行或扩展该包的测试。

| 原则 | 代码证据与判断 |
| --- | --- |
| 源头防错 | **已有历史实现。** `src/background/protocol.ts` 校验请求与任务 ID，`scheduler.ts` 约束状态转换，`video-files.ts` 将文件身份与发布结果关联，避免靠同名文件认领结果。 |
| Agent 开发 | **曾有专项检查。** 原工作流独立安装后用 Node 22.19 跑单测、宿主和预览。上次跨平台路径修正记录在 12 月 20 日的报告，未计入本次通过数。 |
| 类型与 Lint | **部分落实。** 已有 `ControlRequest`、`TaskPhase` 等类型，原发布作业没有独立严格类型检查。下架后不为它新增检查。 |
| 注释 | **有价值。** 调度器解释为何不重发可能计费的请求，文件模块说明硬链接和发布证据的顺序。这些信息随旧提交保留。 |
| 结构 | **原本独立。** 单入口、模板、适配器、后台控制器和测试均在同一子树。其他插件无需依赖它，整包移出当前树即可。 |

## 自动化验证

本地环境为 Windows x64、PowerShell 7.7.0、Git 2.56.0.windows.3、Node 24.22.1、npm 11.19.1、Pi SDK 1.10.0、TypeScript 5.9.3。使用仓库的宿主锁文件在插件之外安装 SDK，显式设置 `PI_SDK` 和 `PI_TSC`。测试使用临时 Profile、模拟凭据和本地回环服务。安装和具体检查方法见[验证说明](../../../wiki/tech/pi-extension-development.md#测试与验证)。

临时仓库中最终候选的 `work/scripts/pi` Git 树为 `94bb3c23ecb79b0563a815c20d1ce1f88cc1365f`，`.github` 树为 `e4212b504c9e3e3732ece73653f1ea153a46a612`。合入后可用 `git rev-parse HEAD:work/scripts/pi HEAD:.github` 核对被测文件内容。只读核对七个分发仓库，其 `main` 和上次发布记录中的对应标签均指向记录的分发提交。

下表按原测试驱动的统计口径列出。Node 将部分集成脚本按一个文件计数，文件内的断言、不同 Node 版本复测和失败后复测不累加。

| 包 | 实际执行与结果 | 由编译器读入的包内 TS 文件 |
| --- | --- | ---: |
| 编辑 | `npm run test:offline` 通过。42 项单测，真实原生编辑、Git 补丁、渲染、安装与卸载、重载和类型检查通过。网络守卫自检后未记录网络请求。 | 6 |
| 图片 | `npm test` 116 项通过。`npm run test:host` 第一组 56 项通过，后台组 16 项通过、2 项 POSIX FIFO 跳过。Windows 不能创建文件符号链接的两处按已有测试模拟 `lstat`，目录联接真实执行。 | 51 |
| 通知 | `npm test` 在新导出的独立包中通过。30 项单元及 3 个 CLI、生命周期、UI 测试文件通过，UI 文件内有 71 项断言组。Linux 文件凭据分支在 Windows 跳过。 | 57 |
| 提示词 | `npm test` 48 项通过，含配置并发迁移、编辑器交互、提前投递、压缩、重载和关闭。 | 12 |
| 技能 | `npm test` 26 项通过，宿主用例未跳过。`npm run eval` 已执行，结果见上文。 | 8 |
| 用量 | `npm test` 62 项、`npm run test:host` 22 项及 `npm run typecheck` 通过。另在 Windows Node 24.5.0 执行 `node --test test/*.test.ts`，同样 62 项通过。 | 24 |

| 检查 | 结果和可复核证据 |
| --- | --- |
| 共享脚本 | **通过。** 根目录 `node --test .github/scripts/*.test.mjs` 基线 66 项，修改后 72 项。另在临时副本分别注入旧首页链接、目录与清单名不符、发布列表多项及少项，四次均正确失败，恢复后通过。 |
| 变更选择 | **通过。** 在临时仓库中对基线与候选提交执行 `select-changed-plugins.mjs`，正常差异和不存在的基线均选出六包，无差异返回 `[]`。另用 YAML 解析器确认发布菜单只有这六包，发布依赖启用严格校验的复用测试。 |
| 类型检查 | **通过。** 六包均通过严格检查，另将 `tsc --listFiles` 与 Git 清单比对，158 个包内 `.ts` 文件全部覆盖。`skipLibCheck` 仍开启。`rootDir` 包外导入反例由原来通过改为报 `TS6059`。 |
| Lint 与语法 | **通过。** 四份工作流通过 actionlint 1.7.9，未运行 ShellCheck 或 Pyflakes。`node --check` 覆盖六包和共享脚本的 158 个 TS、32 个 MJS、5 个 CJS 文件。`git diff --check` 通过。仓库未配置 ESLint 或包级 `lint` 命令。JS 文件只做语法检查和相应运行测试。 |
| 清单和独立加载 | **通过。** 在临时 Git 提交上逐包运行 `git archive`。六包均通过 `check-plugin-lock.mjs`、`check-plugin-changelog.mjs` 普通和 `--release` 模式。有锁的四包以 `npm ci --offline --omit=dev --legacy-peer-deps --ignore-scripts --allow-remote=none` 安装生产依赖。`check-plugin-load.mjs` 通过，加载七个入口。 |
| 本地 Git 安装 | **通过。** 从候选包目录树创建临时本地 Git 源，限制 Git 使用文件协议、npm 使用离线缓存。在空白 Profile 逐个执行 Pi CLI 安装，核对六份安装目录的 Git 树，再用真实 SDK 按持久化配置同时加载。零加载错误，注册 7 个命令和 `skill_select`，编辑回退与可见性钩子存在，没有 `/video`。未更新个人 Profile。 |
| 分发子树 | **通过。** 在临时仓库执行 `git subtree split --prefix=work/scripts/pi/<插件名> <候选提交>`。六个分发根树逐一与候选源码子树相同，根目录均有 `CHANGELOG.md`。用 `git merge-base --is-ancestor` 核实六个拆分提交均包含对应的上次分发提交。两个不存在的路径 `pi-video` 和 `pi-video-generation` 均被拒绝。 |

### 失败复现和处理

- 用量包首次拆分时 Windows Git 的子进程创建失败。使用最终候选副本独立重跑，文件树与祖先关系检查均通过。这一步只创建本地测试对象。
- Windows 沙箱拒绝部分目录联接、硬链接和 Git Bash 启动。共享检查、编辑、图片、提示词、用量宿主的相关尝试失败。隔离目录内使用具备对应权限的环境重跑，保留原有断言。用量在工作进程持有原生文件期间出现 npm 清理告警，进程退出后外层清理和测试均成功。
- 通知宿主的三个 Webhook 失败来自继承的 `ALL_PROXY`。清理测试进程的代理后，用本地代理重新核验拒绝、直连例外、HTTP 状态分类及队列目标变更。单独的拒绝代理用例又两次撞上 15 秒外层超时。临时计时显示 10 个子进程串行耗时 18.75 秒，最慢 3.20 秒。现在总上限按 10 次启动计算，单次仍限 7 秒，父测试取消时同步终止子进程。
- 通知缺凭据用例还出现过一次误判。日志显示单次预算只有 600 毫秒，子进程尚未读取模拟凭据就返回超时。测试改用 6 秒总预算，允许 1 次重试，单次 3 秒，仍小于等回执的 5 秒。继续核对读取进程、次数、跳过与超时分类、无任何重试和零实际发送。未更改生产超时。
- 提示词的断言全部通过后，进程曾因 Git 文件监听未关闭而一直运行。停止旧测试进程并补上交互宿主释放后，完整套件约 4 秒退出，退出码为 0。没有使用强制退出选项掩盖资源泄漏。

### 本地验证范围与待决事项

- 六个包直接分发源码，均未定义 `build`。没有执行 `npm run build`、npm 发布、插件发布工作流或打标签。形式上的发布说明检查通过不代表版本可再次发布。未为内部维护改动提高版本或改写旧版说明。
- 上表只统计 Windows 本地运行。Ubuntu、macOS 和 Linux 控制终端的结果见对应提交的 [Plugin CI](https://github.com/xkai-site/myflow/actions/workflows/plugin-ci.yml)。未手动触发每周最新 SDK 任务，也没有使用真实付费服务、真实邮件收件箱或个人密钥库。
- 暂缓通知 UI 大规模拆分、所有 JS 夹具迁移以及跨语言语义检索。前两项应结合下一次功能修改和具体缺陷实施。跨语言搜索需要先确认是否接受额外语料、索引或在线服务。保留当前独立分发和按需加载边界。
