# pi-skill-tools

三个可独立加载的 Pi 扩展。Visibility 分别控制全局和项目级 Skill 在系统提示词中的可见性；Retrieval 用 `skill_select` 搜索已注册的 Skill；Feedback 在本地 Session 中记录检索和读取。手动调用仍用 Pi 的 `/skill:name`。

## 安装

使用 Pi 1.8.0 或更新版本。运行时依赖由 Pi 提供，无需在插件目录安装 npm 包。若已使用其他注册 `skill_select` 的扩展，先停用其工具入口，避免重名。

在 MyFlow 根目录执行：

```sh
pi install ./work/scripts/pi/pi-skill-tools
```

本地包从源码路径加载，默认启用三个入口。用 `pi config` 可分别开关 `extensions/visibility.ts`、`extensions/retrieval.ts`、`extensions/feedback.ts`。安装、改变配置或增删 Skill 后，重启 Pi 或执行 `/reload`。

也可以在 `settings.json` 的 `packages` 中用对象替换原包条目。例如保留检索和可见性控制，**关闭 Feedback**（`source` 换成实际安装来源）：

```json
{
  "source": "/path/to/pi-skill-tools",
  "extensions": ["extensions/retrieval.ts", "extensions/visibility.ts"]
}
```

只启用 Feedback 时，设置 `"extensions": ["extensions/feedback.ts"]`。此时仍记录注册入口的读取，但不会提供 `skill_select`。

## Visibility

输入 `/skill-visibility` 打开双栏界面。两栏只列出可调整的 Skill：`Visible` 表示按当前设置会出现在系统提示词中，`Hidden` 表示被黑名单隐藏。其他扩展仍可进一步过滤。用 `←` `→` 或 `Tab` 切栏，`↑` `↓` 选择，`PgUp` / `PgDn` 翻页，`Esc` 退出。

两栏都先列出 `[Project]`，再列出 `[Global]`，同一来源按名称排序。`*` 表示该项有变更，不代表是否已保存。底部 `Changes` 显示变更总数，`S Review & save (N)` 中的数字是待保存数量。变更全部保存后，底部持续显示 `All changes saved`。

按 **Enter** 移动选中项。焦点临时跟随该项，不覆盖目标栏上次浏览的位置。切回原栏时选中原行的下一项，移走的是末项则选上一项。两栏分别记忆位置，排序变化后仍优先定位到之前选中的 Skill。

- **`R` 查看只读项**：分组查看仅手动、临时、调用标记未知的 Skill 和未加载的项目记录。临时项单独标明可见性。按 `R` 或 `Esc` 返回，双栏位置不变。没有只读项时不显示此入口。
- **`Denylisted` 标记**：表示该只读项仍保留你之前的隐藏选择。只读页不能修改记录。上游恢复普通调用或项目重新加载该 Skill 后，它会按原有选择回到 `Visible` 或 `Hidden`。
- **`A` 切换自动保存**：默认 `Auto-save: ON`，移动后立即保存。关闭时只预览修改。设置在当前扩展实例中保留，`/reload` 或重启后恢复开启。重新开启时若有待保存项，需先确认。
- **`C` 查看本次变更**：`Hide` 表示隐藏，`Show` 表示设为可见。清单显示来源、`Pending`（待保存）和 `Saved`（已保存），可用方向键或翻页键滚动。按打开界面时的状态统计净变化，移回原栏会抵消；若是在撤回已保存的修改，撤回操作在保存前仍会列出。
- **`S` 审核并保存**：检查待保存项，按 `Enter` 确认，`Esc` 返回继续编辑。直接退出时若仍有待保存项，可按 `Enter` 保存并退出、`D` 放弃待保存项并退出，或 `Esc` 返回。放弃不会回滚已保存的修改。

| 来源或状态 | 可执行的操作 |
| --- | --- |
| `Global` 用户级（含全局包） | 更新全局名单，对同一 Pi 配置下的所有项目生效。 |
| `Project` 项目级 | 只更新当前项目清单，不影响同名用户级 Skill。 |
| 仅手动、调用标记未知 | 仅供查看，保留已有隐藏记录。 |
| 临时资源 | 只读，不保存到项目清单。 |
| 本项目隐藏但当前未加载 | 仅供查看。不显示未加载的全局默认项。 |

Pi 识别 `SKILL.md` 顶层的 `disable-model-invocation`，不是 `disable`。缺省或显式 `false` 都遵循上述黑名单；`true` 表示仅手动。上游标记变化不会清除已有选择：例如隐藏后改成仅手动，再改回 `false`，该 Skill 仍不常驻，但恢复可检索。修改上游文件后执行 `/reload`。

### 全局与项目清单

用户级 Skill 写入 `config/skill-visibility.json`（默认 `~/.pi/agent/config/skill-visibility.json`）。名单使用实际名称，不带 `/skill:`。编辑时保留未加载的名称和其他配置字段：

```json
{
  "denylist": ["break-ui", "frontend-design"]
}
```

项目级 Skill 单独写入 Pi 用户配置目录 `config/skill-visibility/<项目根路径的 SHA-256>.json`，记录根路径和 `hidden` 名单，例如 `{"project:demo": true}`。以最近的 `.git` 目录或文件所在目录为根，同一工作树的子目录共享，非 Git 项目使用 Pi 工作目录。移动项目目录会使用新的清单。旧项目清单里的 `user:` 例外不再生效，也不会自动提升为全局设置；下次保存项目清单时清理。

- 浏览、只读操作和未确认的手动修改不创建文件。只有首次保存项目级隐藏项才创建项目清单，保存移出最后一项的修改时删除。TUI 不改 Skill 文件或项目 `.gitignore`。默认清单在仓库外，若自行把 Pi 配置目录放进仓库，请自行忽略该目录。
- 全局和项目名单在每轮开始时刷新，其他已打开的会话也会读取各自适用的新设置，无需 `/reload`。全局配置损坏会导致 Visibility 加载失败；运行中读取失败则沿用对应名单上一次有效的设置。项目清单损坏时新会话报告错误并仅使用全局名单。批量保存时每份清单分别写入一次；若部分失败，已保存项和待重试项会分开显示，不会覆盖损坏的清单。
- 保存时独占相应清单旁的 `<文件名>.json.lock` 目录，从重读到替换或删除清单都持有锁。若提示清单正忙，等另一保存结束后重试。异常退出可能留下空锁目录，插件不会按时间自动清理。先退出所有可能写入该清单的 Pi 会话和 `skill-visibility` 进程，并确保清理期间不会启动新的写入；然后只对错误指出的空锁目录执行 `rmdir -- "/完整路径/清单.json.lock"`，再重新打开并重试。不要递归删除锁目录或删除清单文件。

### 对话中何时生效

移动和保存都不发起模型请求，也不向对话插入用户消息。保存后的下一次 `before_agent_start` 才过滤 `systemPromptOptions.skills`，不会中途改变正在执行的请求。以 Pi 1.12 为例，若 Skills 段有变化，Pi 在本轮用户消息前记录 `role: system` 的 `sections.skills` 更新；没有变化就不为此追加消息。支持中途系统消息的接口可以保留更新，不支持的接口会将其合并到开头，可能影响前缀缓存。旧消息不会被擦除，隐藏不是权限控制。

## Retrieval

`skill_select({ query, limit })` 每次从 `pi.getCommands()` 获取完整的已注册 Skill，在匹配和截断前排除 `disable-model-invocation: true` 的条目。关键词、精确名称和空查询浏览共用这一范围。

- Visibility 黑名单只隐藏提示词条目。未声明 `disable-model-invocation` 或显式设为 `false` 的 Skill 仍可检索。
- 声明为 `true` 的 Skill 即使也在黑名单中，仍只能通过 `/skill:name` 手动调用，不会被检索到。此设置不限制文件读取。
- Pi 未加载的资源（例如在包配置里排除的 Skill）既不能检索，也不能手动调用。

Pi 的命令列表不带调用标记。默认由 Retrieval 先于 Visibility 在 `before_agent_start` 从 `systemPromptOptions.skills` 读取 `disableModelInvocation`，只按入口路径保存标记，不以当轮提示词为候选集。首轮前直接调用工具或前置扩展移除条目时，使用 Pi 的 `loadSkills` 仅补载缺少标记的注册入口，不扫描默认目录。此时以磁盘文件为准，无法补载的入口不参与检索。修改 Skill 后请执行 `/reload`。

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

- `npm run test:unit`：并行运行英文匹配、排序和可见性测试，不启动 Pi。
- `npm test`：最多并行运行三个独立的测试文件。完整回归包含离线宿主测试，必须指定 Pi SDK 的 `dist/index.js` 绝对路径，否则测试失败：

```sh
PI_SDK=/path/to/node_modules/@earendil-works/pi-coding-agent/dist/index.js npm test
```

宿主测试隔离临时配置、项目和 Session，模拟模型响应，检查工具参数和输出、各类资源、提示词、手动调用、注册表刷新和配置错误隔离。`test/feedback.test.ts` 通过真实 Agent 循环、CodeMode 沙箱和 SessionManager 验证并发调用、路径识别、持久化、压缩、恢复、分支、独立启停和采集故障。共享配置和 Session 的步骤串行执行。

另用 `npm run eval` 运行[离线检索基准](eval/README.md)。固定 20 项目录、75 条查询，报告 Top-1、Hit@5、负例误召回和逐条变化；另用 64 组英文词对检查漏匹配与误归并。不依赖 Pi SDK。评估结果不作为契约测试的通过条件。两类测试都不验证真实模型是否主动搜索。
