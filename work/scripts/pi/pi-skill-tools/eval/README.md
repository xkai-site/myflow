# 离线检索基准 v1

在插件目录执行 `npm run eval`（Node.js 24）。只调用 `searchSkills`，不加载 Pi、读取用户目录或调用模型。与 `npm test` 的行为契约分开：样本损坏会报错，排名变化只报告，不自动改写基线或阻止发布。

## 样本与指标

[目录](catalog.json)冻结 20 个 Skill 的名称和描述，路径在运行时合成。[查询](queries.tsv)来自 2026-12-14 的本地对照实验。每行依次是分组、查询、预先指定的目标和当时的命中档位。目标不是从检索结果反推的；`-` 表示目录里没有专用 Skill。

| 分组 | 查询 | Top-1 | Hit@5 |
| --- | --- | ---: | ---: |
| exact | 精确名称 | 20/20 | 20/20 |
| en | 英文关键词 | 20/20 | 20/20 |
| paraphrase | 英文改述 | 16/20 | 17/20 |
| zh | 纯中文 | 0/5 | 0/5 |

- 正例：`first` 为首位命中，`top5` 为第 2–5 位命中，`miss` 为前五未命中。Hit@5 包含首位。
- 负例 `none`：`empty` 为返回空，`noise` 为返回任意候选。基线误召回 5/10，越低越好。这不等于 Agent 一定会误用 Skill。
- 每条只标一个目标，部分关键词接近描述。样本用于同条件比较，不估算真实任务准确率、Agent 自主搜索率或目录覆盖率。

评估先看分组指标，再检查逐条变化，防止新增命中掩盖旧任务退化。同一档位内的位置变化不算退化。优化算法时不要同时修改目录、标签或历史档位；换语料时另建版本，保留旧组用于对照。

## 英文词形诊断（独立于 v1 排名）

[词对样本](word-pairs.json)用一个只含目标词的描述测试 `searchSkills`，交换查询和描述再测一次。相关词要求双向都能搜到；对照词只要任一方向搜到就记一次误召回。这样既能观察词形归并，也能发现短语匹配绕过词边界的情况。

这 64 组人工样本用于开发期诊断，特别挑选了常见词尾、共享前缀和容易混淆的技术词，并非独立盲测。它们不参与上面 75 条查询的分母。标签表示检索意图，例如将操作系统 `Windows` 和窗口操作 `windowing` 视为不同任务；纯词法无法稳定区分这类多义词。

## 目录来源

仅收录检索所需的描述性元数据，不含 Skill 正文、脚本或本机路径。第三方条目来自以下项目，原有权利归各自作者所有：

- [emilkowalski/skills](https://github.com/emilkowalski/skills)、[ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill)、[vercel-labs/skills](https://github.com/vercel-labs/skills)、[vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills)
- [product-manager-skills](https://github.com/deanpeters/product-manager-skills)、[agent-scripts](https://github.com/steipete/agent-scripts)、[playwright-cli](https://github.com/microsoft/playwright-cli)、[anthropics/skills](https://github.com/anthropics/skills)、Tabbit
- Pi 包 `pi-btw`、`pi-subagents`、`@quintinshaw/pi-dynamic-workflows`、`@sentiolabs/pi-frontend-design`

另含 MyFlow 的 `myflow-plugin-release` 和 `release-changelog`。
