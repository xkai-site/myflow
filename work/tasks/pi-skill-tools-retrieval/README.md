# pi-skill-tools 检索与契约验证

本文保留测试重写前的 A/B 对照和变异测试记录。复测当前算法请在 `work/scripts/pi/pi-skill-tools/` 运行 `npm run eval`，参见[离线检索基准 v1](../../scripts/pi/pi-skill-tools/eval/README.md)。基准使用本次的 20 项统一目录、75 条查询及 `new_same_catalog` 命中档位，不重跑旧插件或测量耗时。

2026-12-14，Windows、Node.js 24.22.1、Pi 1.10.0。结论限定在本机目录、手工标注的查询与本地词法检索。未调用模型或 TypeSafe，未测试真实 Agent 的工具触发率、选择与任务完成率。

后续的词形方案对比、排名归因和并发试跑见[英文词形与检索质量复测](english-quality.md)。

## 检索对照

[逐条结果](queries.tsv)中，`expected` 是事先指定的一个目标 Skill，不是所有可能相关项。候选按名次以逗号分隔，`-` 代表无目标或无返回。每个 Skill 各有名称、英文关键词、英文改述三种查询；另有 5 个中文查询和 10 个无专用 Skill 的任务。非盲测，部分关键词来自描述；不能外推为真实准确率。

| 同一份 Pi 目录（20 项） | 原版 | 新版 |
| --- | ---: | ---: |
| 英文任务首位 / 前五命中 | 36 / 37（共 40） | 36 / 37（共 40） |
| 75 条查询中返回的有序列表完全相同 | 74 | 74 |

唯一有差异的查询是 `Can this MyFlow extension be published as a standalone package?`，首位相同。不是所有语料都等价：新版对描述也做短语归一化，保留 Unicode 字母和数字，只对 ASCII 英文取词干；仍不做翻译和中文分词。

| 各自工具，项目根目录 | pi-skill-select | pi-skill-tools |
| --- | ---: | ---: |
| 候选总数 / 目标目录中可搜到的 Skill | 24 / 17 | 20 / 20 |
| 精确名称首位 | 17/20 | 20/20 |
| 英文关键词首位 | 17/20 | 20/20 |
| 英文改述首位 | 12/20 | 16/20 |
| 两类英文合计首位 / 前五 | 29 / 30（共 40） | 36 / 37（共 40） |
| 其中黑名单目标首位 / 前五 | 23 / 24（共 28） | 24 / 25（共 28） |
| 中文查询首位 | 0/5 | 0/5 |
| 无目标任务仍返回候选（越少越好） | 4/10 | 5/10 |
| 工具执行 P50 / P95（毫秒） | 121.95 / 172.40 | 0.54 / 1.26 |

- 新增的 7 个英文首位命中里，6 个来自原版没收录的三个 npm Skill（`pi-subagents`、`workflow-authoring`、`workflow-patterns`），另 1 个是去掉上游仓库的 `arena` 后 `prototype` 升至首位。原版额外发现 7 个不在 Pi 注册表里的 Skill。由 `work/` 启动时，原版还少了 2 个项目 Skill，新版仍覆盖 20 个。
- 新版误报示例：`debug a Redis connection timeout` → `workflow-authoring`；两者都会把 `rotate nginx access logs` 匹配到 `web-design-guidelines`（access / accessibility 词干相同）。候选不等于 Agent 会实际使用。
- 改述弱点：Excel、Chromium、品牌配色三条未在新版前五找到目标。应另测真实用语和负例，而不是把试验权重或某个分数写成固定契约。

## 验证方法

- MyFlow 基线 `d2b79ae3da411d07dbafd63c3161eabe508e01f7` 加当时未提交的 `work/scripts/pi/pi-skill-tools`，原版 [ffd72f7](https://github.com/matt-riley/pi-extensions/tree/ffd72f72a92a4d71951e38f9a32f532fd6c98d4e/packages/skill-select)。上游该版 eval 文件有 41 条正例，仅 1 条目标存在于本机 20 项目录，未套用上游命中率。
- 用临时 Profile 引入同一批 12 个用户 Skill、4 个本地安装的 npm 包的 6 个 Skill 和受信任项目的 2 个 Skill。为原版还原迁移前的 3 个联接（btw、council-mode、frontend-design）。关闭网络，设置 `PI_SKILL_SELECT_TIEBREAK=0`。分两个 Pi SDK 内存会话独立加载原版入口和新包；只加载测试需要的扩展。
- `*_same_catalog`：将 Pi 的 20 项名称、描述、路径交给原版 `selectSkills` 和新版 `searchSkills`，限制 5。未直接用原版 `rankSkills`，避免绕过精确名短路。
- `*_tool`：在项目根目录分别调用注册的 `skill_select.execute`，逐条交替先后，校验返回路径存在。各预热 3 次后每个查询各 1 次，共 75 对；仅计工具执行，不含 Pi 启动、模型、结果校验。分位数取排序后第 ceil(p × 75) 个值。子目录另做覆盖探测，不计时。临时对照脚本 `node ab.mjs` 退出 0。
- 在新包目录设置 `PI_SDK` 为 1.10.0 的 `dist/index.js`，`npm test` 退出 0（5/5，无跳过）。上游仓库 `node --test packages/skill-select/test/*.test.mjs` 退出 1（27/30），两个 POSIX 路径断言和一个创建符号链接的 EPERM，未作为排序失败计入。

## 测试能发现什么

`test/host.test.ts` 改 HOME 后，真实用户目录不再被视为主目录。Windows 临时工作区位于原主目录下，无 Git 边界；Pi 向上搜索，将真实的 12 个个人 Skill 视为项目资源，导致 4 项测试目录实际有 16 项。给临时目录设置 Git 边界后只有 4 项。此问题发生在测试夹具，未在正常 Profile 复现。原测试会因外部 Skill 数量不同而改变检错能力，例如忽略 query 的变体在 16 项时报错，在 4 项时却通过。

每次仅在独立副本植入一项回归，指定 PI_SDK 运行 `node --test test/*.test.ts`。表中“拦截”指测试按预期失败（退出 1），“漏检”指测试全绿（退出 0）。使用 Git 边界隔离，原实现两个测试版本都通过。下表只针对这 12 个定向变体，不能解释为代码覆盖率。

| 故意引入的回归 | 现有测试 | 临时补强 |
| --- | --- | --- |
| 工具始终浏览，忽略 query | 漏检 | 拦截 |
| 工具忽略 limit | 漏检 | 拦截 |
| 返回结果不带描述摘要 | 漏检 | 拦截 |
| 不再排除非 Skill 命令 | 漏检 | 拦截 |
| 黑名单错误应用于项目 | 拦截 | 拦截 |
| 停止执行黑名单 | 拦截 | 拦截 |
| 无结果时错误地要求使用 Skill | 漏检 | 拦截 |
| 返回错误路径 | 拦截 | 拦截 |
| 同分时不再按名称排序 | 漏检 | 拦截 |
| 去除短语加权 | 漏检 | 拦截 |
| 去除精确名称短路 | 拦截 | 拦截 |
| 去除五字符词干截断 | 拦截 | 拦截 |

临时补强仅用于验证建议，不改正式源码或测试：在临时项目创建 `.git` 边界并断言精确目录；加入非 Skill 提示模板；精确查询既查正确的路径和描述也排除其他名称；多命中查询设置 limit=1，检查返回条数和总数；验证无命中；同分候选反序输入；连续短语与包含相同分散单词的描述竞争。还可补充工具调用参数的宿主校验、仅加载单入口和来自真实任务的独立标注集。

### 被测文件 SHA-256

```text
e259008bd78ac9423bcc508938e7b1495ea3c434d1089e4a7874a424b47151bf *extensions/retrieval.ts
f7450c4c777d680511f108b7e1434827edbaf12e05c0ed69c7c3e0ad275adc7f *extensions/visibility.ts
2e03d6ad690713c7d463c0264bd7f1a485347be3040c14efaec212bde09f9b9c *src/search.ts
7c29f5103cff806f7609ca9b3878a9690ec6086824f54939d11eb6df888de668 *test/host.test.ts
e0f0eca12d23e7e2b45caa8d00258b37b52820559395aefeaed01dc7c980e388 *test/search.test.ts
```
