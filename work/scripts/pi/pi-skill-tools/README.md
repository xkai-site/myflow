# pi-skill-tools

两个可以单独加载的 Pi 扩展。Visibility 控制系统提示词里的全局 Skill 列表；Retrieval 用 `skill_select` 搜索 Pi 已注册的 Skill。手动调用仍用 Pi 的 `/skill:name`，不另设搜索命令。

## 安装

使用 Pi 1.8.0 或更新版本。运行时依赖由 Pi 提供，无需在插件目录安装 npm 包。若已使用其他注册 `skill_select` 的扩展，先停用其工具入口，避免重名。

在 MyFlow 根目录执行：

```sh
pi install ./work/scripts/pi/pi-skill-tools
```

本地包从源码路径加载。默认启用两个入口；也可以用 `pi config` 只启用 `extensions/visibility.ts` 或 `extensions/retrieval.ts`。安装、改变配置或增删 Skill 后，重启 Pi 或执行 `/reload`。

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

`skill_select({ query, limit })` 直接查询 `pi.getCommands()` 中的 Skill。每次调用都读取当前注册表，不依赖 Visibility、目录联接、额外模型或索引。Pi 未加载的资源（例如在包配置里排除的 Skill）不能被它找到。要保留检索和手动调用，请在 Visibility 里隐藏，而不是在 Pi Settings 里排除。

- `query`：准确名称或简短任务关键词，如 `React rendering performance`。省略或留空时按名称浏览。
- `limit`：返回条数，声明为 1–20 的整数，默认 5。参数由 Pi 在执行工具前转换和校验。
- 精确名称匹配忽略大小写和首尾空白，只返回该 Skill。否则按短语、完整单词、相关词形和不同关键词的覆盖情况排序；同分按名称排序，再截取前 `limit` 项。无结果时明确提示未命中，不回退到浏览。
- 英文按词边界匹配，兼顾常见复数、动词变形和动作名词，例如 `query / queries`、`migrate / migrations`。名称片段只辅助排序，单独搜 `play` 不保证找到 `playwright-cli`。不确定名称时可按任务搜 `browser automation`。
- 匹配项只提供名称、描述摘要和原文件路径，由 Agent 判断是否读取，不自动执行 Skill。
- 非英文保留字面匹配，不做中文分词、翻译或语义重排。工具提示会建议 Agent 在结果不理想时改用同义词或上位概念，例如用 `office conversion` 搜索处理 Excel 的能力。工具本身不生成改写，也不发起额外请求。

排序逻辑改编自 [Matt Riley 的 pi-skill-select](https://github.com/matt-riley/pi-extensions/blob/ffd72f72a92a4d71951e38f9a32f532fd6c98d4e/packages/skill-select/library.mjs)（MIT，见 [LICENSE](LICENSE)）。

## 开发与测试

使用 Node.js 24，在插件目录执行：

- `npm run test:unit`：并行运行英文匹配和排序测试，迭代检索算法时不启动 Pi。
- `npm test`：最多并行运行三个独立的测试文件。指定 Pi SDK 的 `dist/index.js` 绝对路径后还会运行离线宿主测试（未指定时跳过）：

```sh
PI_SDK=/path/to/node_modules/@earendil-works/pi-coding-agent/dist/index.js npm test
```

宿主测试在独立的临时项目中模拟模型响应，检查工具参数和输出、用户/项目/临时资源、提示词与会话记录、手动调用、注册表刷新和配置错误隔离。共享配置和 Session 的步骤串行执行，防止并发刷新改变其他断言的输入。

另用 `npm run eval` 运行[离线检索基准](eval/README.md)。固定 20 项目录、75 条查询，报告 Top-1、Hit@5、负例误召回和逐条变化；另用 64 组英文词对检查漏匹配与误归并。不依赖 Pi SDK。评估结果不作为契约测试的通过条件。两类测试都不验证真实模型是否主动搜索。
