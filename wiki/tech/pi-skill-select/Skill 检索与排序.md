## 为什么 playwright-cli 排第一？

用户说「让浏览器自动填表」。假设 `playwright-cli` 已从提示词中[[Skill 可见性|隐藏]]，Agent 把任务提炼成两个英文关键词：

```js
skill_select({ query: "browser automation", limit: 1 })
```

### 从 20 个 Skill 里找候选

以 `eval/catalog.json` 的 20 项为例，假设都已注册且允许检索。每次调用都从 `pi.getCommands()` 取 Skill，先排除仅手动项。空查询按名称浏览，精确命中名称则只返回该项。

### 两个词分别贡献多少分？

`src/search.ts` 用词法加权排序，比对名称和描述。本例只有两项得分。每命中一个不同的关键词，额外加 2 分。

| 描述中的证据 | playwright-cli | tabbit |
| --- | ---: | ---: |
| 都有原词 `browser` | 1.5 + 2 | 1.5 + 2 |
| `automation` 匹配词形 `Automate` | 1 + 2 | 0 |
| **总分** | **6.5** | **3.5** |

只保留正分，按分数降序排列，同分按名称排序。**最后**才应用 `limit: 1`，所以只返回 `playwright-cli`。

### 返回候选后，谁决定要不要用？

- **Agent** 看到名称、摘要和 `SKILL.md` 路径。它判断是否要 `read`，检索工具不执行 Skill。
- **[[Skill 检索与读取记录|Feedback]]** 从 `details` 拿到候选名单。本例 `total: 20` 是可检索数，`matched: 1` 是截断后的返回数。

> [!question]- 换成 browser 自动化，为什么会打平？
> 英文由 `src/english.ts` 处理常见词形，中文按字面匹配，不分词也不翻译。两项描述都没有「自动化」，只靠 `browser` 各得 3.5 分。是否换词重试由 Agent 决定。

> [!info]- 命令表没有调用标记，怎么排除仅手动项？
> `extensions/retrieval.ts` 默认在 Visibility 过滤前，从 `systemPromptOptions.skills` 按入口路径记下 `disableModelInvocation`。缺标记时，`loadSkills` 只补读对应的注册入口，不扫描默认目录。只有确认标记为 `false` 的项才参与排序。
>
> 完整算法还会考虑名称、连续短语等证据。上表只列出这次查询产生的分数，工具不会把内部得分返回给 Agent。
