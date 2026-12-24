# pi-skill-tools

三个可独立加载的 Pi 扩展。Visibility 控制系统提示词里的全局 Skill 列表；Retrieval 用 `skill_select` 搜索已注册的 Skill；Feedback 在本地 Session 中记录检索和读取。手动调用仍用 Pi 的 `/skill:name`。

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

在当前 Pi 配置目录下创建 `config/skill-visibility.json`（默认 `~/.pi/agent/config/skill-visibility.json`）：

```json
{
  "denylist": ["break-ui", "frontend-design"]
}
```

- 使用 Skill 的实际名称，不是目录名或 `/skill:` 命令。仅对用户级 Skill 生效，包括全局 Package；项目和临时资源不受影响。
- 未列入黑名单的 Skill 沿用 Pi 默认行为，包括上游的 `disable-model-invocation: true`。插件不会使原生隐藏项重新常驻。
- 加载时读取一次。文件不存在或数组为空时不额外隐藏。无法读取、JSON 损坏或列表格式错误时，Pi 报告此入口加载失败，系统提示词按原生规则构建；修正后执行 `/reload`。插件不写回配置或 Skill 文件。
- 只改 `before_agent_start` 的结构化提示词，不清除旧消息。隐藏不是权限控制：搜索结果、手动调用或显式读取仍会将相关内容带入会话。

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

- `npm run test:unit`：并行运行英文匹配和排序测试，迭代检索算法时不启动 Pi。
- `npm test`：最多并行运行三个独立的测试文件。指定 Pi SDK 的 `dist/index.js` 绝对路径后还会运行离线宿主测试（未指定时跳过）：

```sh
PI_SDK=/path/to/node_modules/@earendil-works/pi-coding-agent/dist/index.js npm test
```

宿主测试隔离临时配置、项目和 Session，模拟模型响应，检查工具参数和输出、各类资源、提示词、手动调用、注册表刷新和配置错误隔离。`test/feedback.test.ts` 通过真实 Agent 循环、CodeMode 沙箱和 SessionManager 验证并发调用、路径识别、持久化、压缩、恢复、分支、独立启停和采集故障。共享配置和 Session 的步骤串行执行。

另用 `npm run eval` 运行[离线检索基准](eval/README.md)。固定 20 项目录、75 条查询，报告 Top-1、Hit@5、负例误召回和逐条变化；另用 64 组英文词对检查漏匹配与误归并。不依赖 Pi SDK。评估结果不作为契约测试的通过条件。两类测试都不验证真实模型是否主动搜索。
