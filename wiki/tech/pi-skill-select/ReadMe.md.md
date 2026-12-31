# Skill Discovery Management

`pi-skill-tools` 管理的是 Agent **如何发现**已注册的 Skill，不是文件访问权限。用户在 Pi 中输入 `/skill-manager`，只需选择一次发现状态。下表假设 Visibility 和 Retrieval 都已启用。

| 发现状态 | System Prompt | `skill_select` | 用户 `/skill:name` |
| --- | :---: | :---: | :---: |
| Resident（常驻） | ✓ | ✓ | ✓ |
| On Demand（按需） | — | ✓ | ✓ |
| Manual（手动） | — | — | ✓ |

## 数据流

```mermaid
flowchart TD
    A["Pi 注册的 Skills"] --> B["Skill Catalog：名称、入口、作用域、调用标记"]
    B --> C["Skill Management：/skill-manager"]
    C -->|保存例外| D[("Global / Project Preferences")]
    B --> E["Skill Policy：上游默认值、偏好、生效状态、冲突"]
    D --> E
    E -->|预览与冲突| C
    D -->|所有例外都不常驻| F["Visibility：过滤本轮 skills"]
    P["Pi systemPromptOptions.skills"] --> F
    F --> H["Pi 原生 Invocation 过滤 → System Prompt"]
    E -->|Resident 和 On Demand| G["Retrieval：skill_select"]
    H --> K["Agent"]
    K -->|查询| G
    G -->|候选摘要与路径| K
    K -->|决定是否读取| L["原生 read"]
    A -.->|注册入口索引| J["Feedback：Session Custom Entry"]
    G -.->|成功的 tool_result| J
    L -.->|成功读取注册入口| J

    style B fill:#e8eaf6,stroke:#7986cb,color:#222
    style C fill:#ede7f6,stroke:#9575cd,color:#222
    style E fill:#fff3e0,stroke:#ffa726,color:#222
    style F fill:#e8f5e9,stroke:#66bb6a,color:#222
    style G fill:#e8f5e9,stroke:#66bb6a,color:#222
    style J fill:#e8f5e9,stroke:#66bb6a,color:#222
```

三个扩展可独立启停。`extensions/visibility.ts` 注册管理命令和提醒；只启用 Retrieval 时，检索仍读取偏好，但系统提示词由 Pi 自己决定。Feedback 不依赖另外两个扩展。

## 为什么要分开记录偏好和生效状态？

`disable-model-invocation` 省略或为 `false` 时默认 Resident；为 `true` 时默认 Manual，用户可以授权 On Demand，但不能设为 Resident。临时资源、未知调用标记及未加载的项目记录只读。没有例外时跟随上游；在管理器中按 `D` 可删除例外。

以 `correct` 为例：

1. 上游为 Resident，用户选择 On Demand。配置记录 `baseline: resident` 和 `state: on-demand`。
2. 更新后上游变为 Manual。原选择只表示不常驻，不能当作覆盖新限制的授权。实际状态暂为 Manual，保留原选择。启动 TUI 或 `/reload` 时黄色提醒一次，跨会话去重。
3. 输入 `/skill-manager` 回车，界面优先选中 Manual 栏的第一个 `!`。核对名称和 `[Global]` / `[Project]`，按 `Y` 授权检索并更新基准，或按 `N` 接受新默认值。默认自动保存；关闭时按 `S`、`Enter` 审核保存。`Esc` 退出。普通编辑器不接管 `y/n`。
4. 如果忽略，冲突仍可在管理器处理。若上游先恢复 Resident，原 On Demand 自动生效，冲突消失。以后再次观察到相同方向的变化才会再提醒。描述、正文变化不影响授权。

上游从 Manual 放宽到 Resident 时，已授权的 On Demand 不自动常驻。普通 Skill 被选为 Manual 后即使上游也变为 Manual，原偏好仍保留。这两种情况都不提醒。

## 检索与观测

[检索流程图（Obsidian Canvas）](retrieval_flow.canvas) · [排序实现](../../../work/scripts/pi/pi-skill-tools/src/search.ts) · [离线评测](../../../work/scripts/pi/pi-skill-tools/eval/README.md)

`pi.getCommands()` 给出注册表，不含调用标记。Retrieval 在启动时用 Pi `loadSkills` 补载注册入口，随后优先使用宿主已加载的标记。检索基于注册表，而非经过过滤的提示词。每次查询先刷新偏好并过滤候选，再执行原有词法匹配、排序和截断。

例如 `skill_select({ query: "browser automation", limit: 1 })` 可以找到未常驻的 On Demand Skill。空查询按名称浏览，精确名称命中只返回该项；其余查询按短语、关键词及词形等证据加权，同分按名称排序。支持中英文混合字面匹配，不翻译或做语义重排。工具只返回候选，是否读取由 Agent 决定。

Feedback 监听成功的 `tool_result`：`myflow:skill-retrieval` 记录检索结果（含零命中），`myflow:skill-read` 记录实际读取的注册入口，包括 Manual。`/skill:name` 展开本身不是 `read`。两类记录不自动配对，不进入模型上下文。管理操作和提醒不产生这两类记录。

## 迁移边界

**旧操作接口已删除，旧配置仍可读取。** `/skill-visibility` 改用 `/skill-manager`；`skill-visibility list/apply`、`--skill-visibility` 和 `visibilityApi().list/apply` 没有新的脚本接口，不再向 `PATH` 添加命令。升级前移除依赖旧接口的自动化。

全局 `config/skill-visibility.json` 和项目 `config/skill-visibility/<项目根路径 SHA-256>.json` 沿用原位置。旧 `denylist` / `hidden` 仅表示不常驻：普通声明按 On Demand 处理，原生 Manual 仍为 Manual。只有用户明确选择后才写入带基准的 `discovery` 记录。详见[配置、锁与迁移说明](../../../work/scripts/pi/pi-skill-tools/README.md)。
