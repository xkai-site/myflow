# pi-skill-tools

[Part of Myflow](https://github.com/xkai-site/myflow) · [反馈问题](https://github.com/xkai-site/myflow/issues) · [提交 PR](https://github.com/xkai-site/myflow/pulls)

用 `/skill-manager` 选择 Skill 何时进入 Agent 上下文。Management 管理偏好和冲突，Visibility 过滤系统提示词，Retrieval 提供 `skill_select` 检索，Feedback 在本地 Session 中记录检索和读取。四个扩展可以独立启停。

| 发现状态 | 系统提示词 | `skill_select` | `/skill:name` |
| --- | --- | --- | --- |
| Resident（常驻） | 是 | 是 | 是 |
| On Demand（按需） | 否 | 是 | 是 |
| Manual Only（仅手动调用） | 否 | 否 | 是 |

表中假定两个过滤入口都启用。只启用 Retrieval 时，提示词遵循 Pi 原生规则；只启用 Visibility 时，不提供搜索工具。发现状态不是文件访问权限，也不能清除历史上下文。

## 安装

使用 Pi 1.8.0 或更新版本。运行时依赖由 Pi 提供，无需在插件目录安装 npm 包。若已使用其他注册 `skill_select` 的扩展，先停用其工具入口，避免重名。

**正式版**：使用[官方 Git Package](https://github.com/xkai-site/pi-skill-tools)。分发仓库的 `main` 是最近一次发布，Myflow 的 `main` 可能包含未发布的改动。

```sh
# 首次安装
pi install git:github.com/xkai-site/pi-skill-tools
# 以后只更新此插件
pi update git:github.com/xkai-site/pi-skill-tools
```

**固定版本**：改用 `pi install git:github.com/xkai-site/pi-skill-tools@v0.6.0`。可从[标签列表](https://github.com/xkai-site/pi-skill-tools/tags)选择其他版本，按该标签下的 README 操作。固定后不会跟随新版本。

**本地开发**：在插件源码目录执行 `pi install .`。Pi 直接引用该目录，请保留路径，不要同时加载 Git 包。

默认启用全部四个入口。可以用 `pi config` 分别开关，也可以在 `settings.json` 的 `packages` 中指定扩展。安装或更新插件、改变扩展选择或增删 Skill 后，重启 Pi 或执行 `/reload`。

**从 0.5.0 升级**：未限制扩展的包条目无需更改。如果原来用 `packages[].extensions` 显式列出旧入口，要继续使用 `/skill-manager`、冲突提醒或 CLI，请在原列表中加上 `extensions/management.ts`。不要删除 `extensions/visibility.ts`，除非你希望提示词遵循 Pi 原生规则。以下示例只关闭 Feedback（`source` 换成实际安装来源）：

```json
{
  "source": "git:github.com/xkai-site/pi-skill-tools",
  "extensions": ["extensions/management.ts", "extensions/retrieval.ts", "extensions/visibility.ts"]
}
```

只启用 Management 可以管理偏好，但不会过滤提示词或提供检索。关闭 Management 后，Visibility 和 Retrieval 仍各自执行已保存的偏好；未确认的上游收紧仍按 Manual Only 处理，只是不再主动提醒。

只启用 Feedback 时，设置 `"extensions": ["extensions/feedback.ts"]`。此时仍记录注册入口的读取，但不会提供 `skill_select`。

## Skill Discovery Management

输入不带参数的 `/skill-manager` 打开三栏管理界面。每栏先列 `[Project]`，再列 `[Global]`，组内按名称排序。所在栏表示生效状态（手动保存时为预览），窄屏只显示当前栏。

- 用 `←` `→` 或 `Tab` 切栏，`↑` `↓` 选择，`PgUp` / `PgDn` 翻页。`Enter` 循环切换合法状态（冲突项改为接受上游），或按 `1` Resident、`2` On Demand、`3` Manual Only 直接指定。`D` 删除例外，重新跟随上游。
- `SKILL.md` 顶层 `disable-model-invocation` 省略或为 `false` 时默认 Resident；为 `true` 时默认 Manual Only，只能选 Manual Only 或 On Demand。后者显式允许检索，不修改原文件，也不绕过 Pi 原生提示词过滤。
- `*` 只表示当前栏与原栏不同，移回即消失。一般以本次打开时的位置为准；上游引起的冲突以变化前的 On Demand 为准。保存不重置原栏，重新打开才重新确定。
- `A` 切换自动保存，`C` 查看配置净变化，`S` 审核并保存，`Esc` 退出。审核页区分 `Saved` 和 `Pending`。即使回到原栏后没有 `*`，撤销已保存的移动或更新授权基准仍可能需要保存。退出前可保存或丢弃待保存项。自动保存默认开启，重启或 `/reload` 后恢复开启。
- `R` 查看只读资源：临时项、无法取得调用标记的项和未加载的项目记录。未知项不参与检索；未加载的全局记录保留但不展示。

### 上游变更与授权

只有一类更新需要你确认：原本可常驻，你选择了 On Demand，随后上游改成了 Manual Only。插件暂时按 Manual Only 处理，不替你授权检索，也不删除原偏好。启动 TUI 或 `/reload` 发现冲突时会显示一次黄色提醒，例如：

```text
correct is now Manual Only because its upstream policy changed. Review in /skill-manager.
```

打开 `/skill-manager`，焦点会落在 Manual Only 栏中第一个带黄色 `*` 的冲突项。下方只列出尚未处理的项：

```text
Accept All? [B]   On Demand → Manual Only (2)
› correct [Global]
  deploy [Global]
```

- `↑` / `↓` 选择，`Enter` 或 `N` 接受选中项的新默认值，今后跟随上游；`Y` 恢复选中项的 On Demand，按新基准授权检索。
- `B` 接受清单内所有剩余项，包括未滚动到的项。逐项处理后立即从清单移除，焦点移到下一项。例如先对 `correct` 按 `Y` 再按 `B`，只有 `deploy` 跟随上游，`correct` 仍可检索。
- 自动保存时，写入成功才显示绿色反馈，失败的范围留在清单中。关闭自动保存时，清单按预览更新，按 `S`、`Enter` 保存；退出时丢弃草稿，下次仍能处理这些冲突。

按 `Esc` 返回编辑器。也可以忽略提醒，稍后再处理。通知不会接管编辑器、暂停 Agent、发起模型调用或写入 Session。单独在编辑器键入 `y`、`n` 仍是普通文本。

每个作用域、每个 Skill 的一轮连续冲突只提醒一次。全局记录跨项目共享，项目记录按项目根目录隔离。忽略、重启或 `/reload` 不会重复提醒。若尚未处理时观察到上游恢复，原偏好自动生效，冲突移出清单；此后再次冲突才会再次提醒。描述或正文变化不计。普通 Skill 被选为 Manual Only 后上游也改成 Manual Only，仍保留原选择；原生 Manual Only 已授权 On Demand 后上游放宽，也不会自动常驻。没有偏好的 Skill 始终跟随上游。增删或修改 Skill 后请 `/reload`，插件不监视文件。

### `skill-manager` CLI

CLI 和 `/skill-manager` 共用管理器。只需启用 Management，不依赖 Visibility 或 Retrieval。插件不修改 PATH，也不向 Agent 的提示词或工具列表添加管理入口。用 `pi list` 查看安装路径。将下面的 `/path/to/pi-skill-tools` 换成该目录的绝对路径，即可在当前 Shell 使用（Windows 用 Git Bash）：

```sh
export PATH="/path/to/pi-skill-tools/bin:$PATH"
skill-manager --help
skill-manager list --on-demand
skill-manager list correct deploy --descriptions
skill-manager apply --on-demand correct --manual-only deploy
skill-manager apply --resident alpha --default beta
skill-manager list --conflicts
skill-manager accept deploy
skill-manager accept --all
```

例如，将所有 Manual Only 项移到 On Demand：先执行 `skill-manager list --manual-only`，核对作用域和授权范围。若返回 `[]` 则结束；若返回 `alpha`、`beta`，执行 `skill-manager apply --on-demand alpha beta`，再用 `skill-manager list alpha beta` 确认每项的 `effective`。各次调用不是一个事务。自动化时将 JSON 中的每个 `name` 作为独立参数传入，不将输出拼成 Shell 脚本。

包装脚本在当前工作目录启动一个离线、无会话的 Pi 进程，使用该进程的注册表，不读取管道输入。也可直接使用 Pi 的 print 参数，例如 `pi -p --offline --no-session --skill-manager="list --conflicts"`。直接调用时不要附加提示词或管道输入。CLI 不消费 TUI 的冲突提醒。

- `list [NAME...]`：按名称排序。可选一个筛选器：`--resident`、`--on-demand`、`--manual-only` 对应管理器的三栏，`--read-only` 对应只读页，`--conflicts` 只列待处理项。`--descriptions` 可与任一筛选器组合。未命中返回 `[]`。
- `apply`：每个 `--resident`、`--on-demand`、`--manual-only`、`--default` 后跟一个或多个名称，可组合。`--default` 清除例外。对上游 Manual Only 使用 `--on-demand` 是明确授权检索，不能用 `--resident` 让它常驻。
- `accept NAME...`：仅对仍有冲突的项接受上游；`accept --all` 接受全部剩余冲突。若需保留某项的检索权限，先 `apply --on-demand NAME`，再 `accept --all`。

名称精确匹配，区分大小写，不带 `/skill:`，不含空白且不以 `-` 开头。同一操作的重复名称只处理一次。修改立即保存，作用域由注册来源决定，全局修改影响所有项目。

#### JSON 与退出码

除帮助文本外，`skill-manager` 的标准输出是一行 JSON，宿主诊断写入标准错误。`list` 返回数组，例如：

```json
[{"name":"correct","scope":"global","upstream":"manual-only","effective":"manual-only","preference":"on-demand","baseline":"resident","conflict":true,"editable":true,"unloaded":false}]
```

`scope` 为 `global`、`project` 或 `temporary`。`upstream` 和 `baseline` 为 `resident`、`manual-only` 或 `null`；`effective` 还可为 `on-demand`。`preference` 为 `on-demand`、`manual-only`、旧名单的 `hidden` 或 `null`。`null` 表示未知或未设置。`conflict`、`editable`、`unloaded` 分别表示待处理、可编辑、未加载。仅指定 `--descriptions` 时附加 `description`，未加载时为 `null`。

`apply` 和 `accept` 返回三个数组，例如：

```json
{"applied":[{"name":"correct","scope":"global"}],"unchanged":[],"rejected":[{"name":"deploy","reason":"Skill preferences are busy: ..."}]}
```

- `0`：成功，包括无变化。`applied` 只含已写入的项，`unchanged` 是无需写入的项。
- `1`：`rejected` 列出被拒绝的名称及原因。名称不存在、作用域歧义、只读或非法状态等校验失败时整批不写；通过校验后按作用域分别保存，部分失败时以 `applied` 为准。配置读取或宿主启动失败返回 `{"error":"..."}`。
- `2`：参数错误（包括给同名项指定不同操作），返回 `{"error":"..."}`，不写入。脚本应判断退出码与结果字段，不依赖错误文案。

### 从 0.4.x 迁移（破坏性变更）

**不再兼容旧操作接口，保留已有配置。** 升级前检查自己的脚本、快捷键和扩展，移除旧调用。升级后重启 Pi 或 `/reload`。

| 已删除 | 迁移方式 |
| --- | --- |
| `/skill-visibility` 双栏界面 | 改用 `/skill-manager`。普通 Skill 原 `Hide` 对应 `2` On Demand，原 `Show` 对应 `1` Resident。`D` 清除例外，恢复跟随上游。 |
| `skill-visibility list/apply`、`pi -p --skill-visibility` | 改用 `skill-manager list/apply` 或 `pi -p --skill-manager`。普通 Skill 的 `--hide` 改用 `--on-demand`，`--restore` 改用 `--default`。新 JSON 契约见上文，不再自动注入 PATH。 |
| `visibilityApi().list/apply` 和旧源码导入 | 不再提供旧 API 或对应的公共编程接口。依赖它的自动化需先停用或改造；不要把 `skill_select` 当成完整注册表或管理接口。 |

新界面记忆各栏焦点，移动时临时跟随当前项，不覆盖目标栏的浏览位置。`C` 统计自打开界面以来的净变化，撤回已保存的修改时，在撤回操作保存前仍会列出。`S` 后按 `Enter` 确认，`Esc` 返回。退出确认页按 `D` 只丢弃待保存项。重新开启自动保存时若有待保存项，需先确认。

### 全局与项目偏好文件

沿用原路径和名称，不复制、删除或批量改写旧清单。CLI 中的 `manual-only` 在配置文件中仍写作 `manual`，无需迁移。用户级 Skill 写入 `config/skill-visibility.json`（默认 `~/.pi/agent/config/skill-visibility.json`）。名单使用实际名称，不带 `/skill:`。保存时保留未加载的名称和其他配置字段：

```json
{
  "denylist": ["break-ui", "correct", "frontend-design"],
  "discovery": {
    "correct": { "baseline": "manual", "state": "on-demand" },
    "frontend-design": { "baseline": "resident", "state": "manual" }
  }
}
```

项目级 Skill 单独写入 Pi 用户配置目录 `config/skill-visibility/<项目根路径的 SHA-256>.json`，记录根路径和 `hidden` 名单，例如 `{"project:demo": true}`。以最近的 `.git` 目录或文件所在目录为根，同一工作树的子目录共享，非 Git 项目使用 Pi 工作目录。移动项目目录会使用新的清单。旧项目清单里的 `user:` 例外不再生效，也不会自动提升为全局设置；下次保存项目清单时清理。

两份清单都用 `discovery` 按名称记录例外。`baseline` 是选择时的上游默认状态，`state` 是偏好，不写临时生效值。冲突提醒的 `notice` 标识只用于去重，未回答仍可处理。所有例外都不常驻，所以相应名称也在 `denylist` 或 `hidden`。选择当前上游默认值即删除例外。请用同一版本的管理器编辑，旧版插件不理解新授权和检索限制，尤其旧版项目写入会丢弃扩展字段。

只有旧名单记录（如示例中的 `break-ui`）时沿用旧隐藏语义：普通声明时 On Demand，原生 Manual Only 时仍为 Manual Only，恢复普通声明后又可检索。旧名单没有可靠的原始声明，既不推断授权也不产生更新提醒；用新管理器明确指定后才记录基准。未列出的 Skill 不需要迁移。

- 浏览、只读操作和未确认的手动修改不创建文件。首次保存项目例外才创建项目清单；删除最后一项且无其他自定义字段时删除清单。TUI 不改 Skill 文件或项目 `.gitignore`。默认清单在仓库外，若自行把 Pi 配置目录放进仓库，请自行忽略该目录。
- Visibility 在每轮开始、Retrieval 在每次查询时独立刷新两份清单。文件不存在时跟随上游，删除文件也会清除对应快照。读取或校验失败时，错误会指出文件和原因。清单本身是符号链接但目标丢失时，也按读取失败处理。该入口沿用同一清单上一次有效的快照；没有快照时，暂停该作用域的自主发现，仍可用 `/skill:name` 手动调用。另一作用域不受影响。
- 请按错误提示修复原文件或从备份恢复。下一次刷新即会应用修复或其他会话保存的修改，无需 `/reload`。插件不会用空名单覆盖损坏的文件。批量保存时两份清单独立写入，失败的部分保留为待重试。若同一项已由其他会话修改，请重新打开管理器再决定。
- 保存时独占相应清单旁的 `<文件名>.json.lock` 目录，从重读到替换或删除清单都持有锁。若提示清单正忙，等另一保存结束后重试。异常退出可能留下空锁目录，插件不会按时间自动清理。先退出所有可能写入该清单的 Pi 会话和其他写入进程，并确保清理期间不会启动新的写入；然后只对错误指出的空锁目录执行 `rmdir -- "/完整路径/清单.json.lock"`，再重新打开并重试。不要递归删除锁目录或删除清单文件。

### 对话中何时生效

移动和保存都不发起模型请求，也不向对话插入用户消息。保存后的下一次 `before_agent_start` 才过滤 `systemPromptOptions.skills`，不会中途改变正在执行的请求。以 Pi 1.12 为例，若 Skills 段有变化，Pi 在本轮用户消息前记录 `role: system` 的 `sections.skills` 更新；没有变化就不为此追加消息。支持中途系统消息的接口可以保留更新，不支持的接口会将其合并到开头，可能影响前缀缓存。旧消息不会被擦除，隐藏不是权限控制。

## Retrieval

`skill_select({ query, limit })` 每次从 `pi.getCommands()` 获取已注册 Skill，先按生效状态保留 Resident 与 On Demand，再匹配、排序和截断。关键词、精确名称和空查询浏览共用这一范围。未加载的资源既不能检索，也不能手动调用。

Pi 的命令列表不带调用标记。Retrieval 在 `session_start` 用 Pi `loadSkills` 补载缺少标记的注册入口，不扫描默认目录；按入口路径缓存，之后优先用 `before_agent_start` 的 `systemPromptOptions.skills` 更新标记。管理命令也可直接读取 `ctx.getSystemPromptOptions()`。候选集不依赖提示词过滤顺序，无法补载且没有宿主标记的入口不参与检索。

- `query`：准确名称或简短任务关键词，如 `React rendering performance`。省略或留空时按名称浏览。
- `limit`：返回条数，声明为 1–20 的整数，默认 5。参数由 Pi 在执行工具前转换和校验。
- 精确名称匹配忽略大小写和首尾空白，只返回该 Skill。否则按短语、完整单词、相关词形和不同关键词的覆盖情况排序；同分按名称排序，再截取前 `limit` 项。无结果时明确提示未命中，不回退到浏览。
- 英文按词边界匹配，兼顾常见复数、动词变形和动作名词，例如 `query / queries`、`migrate / migrations`。名称片段只辅助排序，单独搜 `play` 不保证找到 `playwright-cli`。不确定名称时可按任务搜 `browser automation`。
- 匹配项只提供名称、描述摘要和原文件路径，由 Agent 判断是否读取，不自动执行 Skill。
- 非英文保留字面匹配，不做中文分词、翻译或语义重排。工具提示会建议 Agent 在结果不理想时改用同义词或上位概念，例如用 `office conversion` 搜索处理 Excel 的能力。工具本身不生成改写，也不发起额外请求。

排序逻辑改编自 [Matt Riley 的 pi-skill-select](https://github.com/matt-riley/pi-extensions/blob/ffd72f72a92a4d71951e38f9a32f532fd6c98d4e/packages/skill-select/library.mjs)（MIT，见 [LICENSE](LICENSE)）。

无论 Feedback 是否启用，工具结果的 `details` 都包含 `total`（过滤后参与检索的总数，未应用查询和上限）、`matched`（实际返回条数）、`candidates`（按返回顺序排列的名称）、`limit`（生效上限）和 `algorithmVersion`。当前算法标识为 `myflow:skill-select:v2`，只在检索语义改变时更新，与包版本无关。模型看到的工具文本不包含这些元数据。

## Feedback

Feedback 只监听 `tool_result`，通过 `pi.appendEntry()` 将成功调用写成当前 Session 的 `custom` 条目。普通调用与 CodeMode 的 `ctx.executeTool()` 子调用共用同一条路径。不会解析返回文本、读取历史补记或修改工具结果。

| `customType` | `data` 中的业务字段 |
| --- | --- |
| `myflow:skill-retrieval` | `query: string`（工具收到的查询，省略时为 `""`）、`limit: number`、`candidates: string[]`、`total: number`、`algorithmVersion: string`。浏览和零结果也记录，未命中时 `candidates` 为 `[]`。 |
| `myflow:skill-read` | `name: string`，取 Pi 注册名。原生 `read` 对注册入口的每次成功读取各记一条，包括仅供手动调用的 Skill 和分段读取；不统计普通文件、未注册入口、同名替代工具、命令行读文件或 `/skill:name` 展开。 |

两类 `data` 都有 `toolCallId: string`；只有嵌套调用才有 `parentToolCallId: string`。后者标识父工具，不是 Session 树上的 `parentId`。读取不表示采纳或检索有效，两个事件之间没有自动归因。

- **路径**：按本轮 `ctx.cwd` 解析 `read` 的输入，用 Pi 的资源去重规则匹配 `pi.getCommands()` 中的 Skill 入口，包括符号链接和 Windows 路径大小写。首次读取时建立内存路径索引，变更注册信息或链接目标后请 `/reload`。依赖 Node.js 版 Pi 包内的 `dist/core/tools/path-utils.js` 和 `dist/core/source-info.js`；它们不是 SDK 公开导出。缺少这些模块的打包版本可能无法加载 Feedback，不影响其他入口。
- **存储**：仅使用 Pi Session，无独立日志或网络请求。`--no-session` 时条目仅在内存中。Feedback 不复制正文、文件路径或原始用户消息，但查询和 Skill 名称可能敏感；分享 Session 前请检查。关闭 Feedback 不会删除旧条目或原生工具记录。
- **顺序与恢复**：Pi 分配 `id`、`parentId` 和 `timestamp`。事件先于最终工具消息写入，并发时按完成顺序记录，不能依靠记录相邻性配对。压缩不会删除原始条目；查看当前分支用 `getBranch()`，`getEntries()` 还包含其他分支。Custom Entry 不进入模型上下文。回调异常由 Pi 隔离并报告，失败的记录不重试。

以下为 Pi 1.11.0 隔离测试场景的 Session JSONL 示例。注册的三个 Skill 中，`alpha` 仅供手动调用，`beta` 和 `gamma` 可检索。前两条是普通调用，后两条来自同一个 CodeMode 调用 `batch`。脚本检索 `beta` 却读取 `alpha`，两者分别照实记录。

```jsonl
{"type":"custom","customType":"myflow:skill-retrieval","data":{"query":"Demo","limit":1,"candidates":["beta"],"total":2,"algorithmVersion":"myflow:skill-select:v2","toolCallId":"select"},"id":"59fbe0db","parentId":"656bb0b4","timestamp":"2026-12-24T04:21:56.895Z"}
{"type":"custom","customType":"myflow:skill-read","data":{"name":"alpha","toolCallId":"read-0"},"id":"dd628a7c","parentId":"59fbe0db","timestamp":"2026-12-24T04:21:56.908Z"}
{"type":"custom","customType":"myflow:skill-retrieval","data":{"query":"beta","limit":5,"candidates":["beta"],"total":2,"algorithmVersion":"myflow:skill-select:v2","toolCallId":"batch/1","parentToolCallId":"batch"},"id":"432bbdea","parentId":"dd628a7c","timestamp":"2026-12-24T04:21:57.002Z"}
{"type":"custom","customType":"myflow:skill-read","data":{"name":"alpha","toolCallId":"batch/2","parentToolCallId":"batch"},"id":"d28e3345","parentId":"432bbdea","timestamp":"2026-12-24T04:21:57.005Z"}
```

## 开发与测试

使用 Node.js 24，在插件目录执行：

- `npm run test:unit`：并行运行英文匹配、排序、管理器、CLI 和偏好存储测试，不启动 Pi。
- `npm test`：最多并行运行三个独立的测试文件。完整回归包含离线宿主测试，必须指定 Pi SDK 的 `dist/index.js` 绝对路径，否则测试失败：

```sh
PI_SDK=/path/to/node_modules/@earendil-works/pi-coding-agent/dist/index.js npm test
```

宿主测试隔离临时配置、项目和 Session，通过真实 Pi Bash 工具和 print 子进程检查 CLI 输出、退出码和偏好共享。对话测试模拟模型响应，检查工具参数和输出、各类资源、提示词、手动调用、注册表刷新和配置错误隔离。`test/host.test.ts` 在默认安装和独立入口下检查损坏清单的作用域隔离、快照和恢复。`test/discovery.test.ts` 通过不同扩展组合、命令分发和反向加载顺序检查三栏交互、授权、通知去重、撤销和上下文隔离。`test/feedback.test.ts` 通过真实 Agent 循环、CodeMode 沙箱和 SessionManager 验证并发调用、路径识别、持久化、压缩、恢复、分支、独立启停和采集故障。共享配置和 Session 的步骤串行执行。

另用 `npm run eval` 运行[离线检索基准](eval/README.md)。固定 20 项目录、75 条查询，报告 Top-1、Hit@5、负例误召回和逐条变化；另用 64 组英文词对检查漏匹配与误归并。不依赖 Pi SDK。评估结果不作为契约测试的通过条件。两类测试都不验证真实模型是否主动搜索。
