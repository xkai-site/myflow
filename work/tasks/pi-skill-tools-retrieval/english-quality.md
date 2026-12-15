# 英文词形与检索质量复测

范围：MyFlow `d2b79ae` 上的未提交 `pi-skill-tools`，Windows、Node.js 24.22.1。原算法指本轮前的五字符截断版本，**不是**上游 `pi-skill-select`。以下均为本地对照，未调用模型。[v1 的 20 项目录、75 条查询和历史命中档位](../../scripts/pi/pi-skill-tools/eval/README.md)保持不变。

## 分开比较词形和排序

用相同目录、查询和 limit=5 调用各版本的 `searchSkills`。词对另测：单条候选，名称为 `probe`，描述为一个词，另一个词作查询，再交换方向。相关词须双向命中，对照词任一方向误召回就计一次。表中是实际检索结果，不是仅比较词干字符串。

| 排序 | 词形 | 相关词命中 ↑ | 对照词误召回 ↓ | 英文改述 Top-1 | 无目标任务误召回 ↓ |
| --- | --- | ---: | ---: | ---: | ---: |
| 原版 | 固定前缀 | 21/32 | 17/32 | 16/20 | 5/10 |
| 原版 | Porter2 | 30/32 | 12/32 | 15/20 | 5/10 |
| 新版 | 固定前缀 | 21/32 | 15/32 | 17/20 | 5/10 |
| 新版 | Porter2 | 30/32 | 8/32 | 17/20 | 5/10 |
| 新版 | 有限词形规则 | 32/32 | 1/32 | 17/20 | 4/10 |

所有组合精确名称和英文关键词首位均为 20/20，英文改述 Hit@5 均为 17/20，纯中文 0/5。复测固定排序时，只替换 `wordForms`：旧算法或 Porter2 对小写 ASCII 单词返回单个词干组成的数组，其余词原样返回。Porter2 使用临时安装的 [porter2@2.0.0](https://www.npmjs.com/package/porter2/v/2.0.0)（MIT、零运行依赖、解包约 21 KB），不是对所有 [Snowball](https://snowballstem.org/algorithms/english/stemmer.html) 实现的结论。

- 词形：Porter2 仍合并了 `access/accessibility`、`import/important`、`conversion/conversation` 等。新版不再把任意英文子串当命中，并用常见词尾生成可比较的词形。没有新增安装步骤或运行依赖。
- 排序：原先 `one` 可以在 `done` 中命中。减少这类噪声后，含 `advisors` 的改述使 `council-mode` 从第四升到第一。另一个变化是 `rotate nginx access logs` 不再返回网页可访问性指南。其余 73 条的**命中档位**不变，不代表候选列表完全相同。
- 代价：片段不再独立召回，`play` 找不到 `playwright-cli`，`agent` 也不再仅凭 `subagents` 命中该包。已知完整名称可精确查询，否则建议描述具体任务。
- 样本用于开发，不是盲测。32/32 不能外推为一般英语的正确率。`windows/windowing` 仍会混淆，额外检查的 `analysis/analyses`、`remove/removal`、`reduce/reduction` 仍未归并。不要按每个例外无限扩充规则。
- 无词汇重叠的改述仍会漏检。手动将三条漏检任务分别概括为 `visual brand logo`、`office conversion`、`browser automation` 后，首位分别是 `design`、`markdown-converter`、`playwright-cli`。这些改写没有计入基准，也不证明 Agent 一定主动改写。

## 性能与运行验证

- 检索：对 20 条英文关键词、20 条英文改述、10 条无目标任务依次检索，每批循环 3 次，轮换各方案执行顺序。预热 3 批，取随后 7 批单次平均耗时的中位数。原版约 0.68 ms，仅替换 Porter2 约 0.84 ms，新版约 0.83 ms。只计内存检索，不含宿主启动或模型。
- 测试：[Node 默认已并行运行不同测试文件](https://nodejs.org/api/test.html#test-runner-execution-model)。本机可用并行度 8，原来只有两个文件。参考 `pi-notification` 限制文件并发；现在排序、词形和宿主各一个进程，SDK 加载及互不依赖的宿主初始化可重叠，配置、prompt、reload 继续串行。三次文件串行与三次并行试跑的中位数约 6.33 s 和 6.05 s，启动时间波动较大，不据此断言相对历史版本有固定加速。反复调整算法时只运行纯单元测试收益最明确。
- 在 `work/scripts/pi/pi-skill-tools/` 指定 Pi 1.10.0 的 `PI_SDK` 运行 `npm test`，在仓库外独立副本指定锁定的 1.8.0 SDK 运行同一命令，均退出 0（22/22，无跳过）。独立副本 `npm run test:unit` 退出 0（12/12，Node 报告约 0.46 s），`npm run eval` 退出 0；两版临时 TypeScript 5.9.3 严格无输出检查均退出 0。未运行远程多平台 CI。
