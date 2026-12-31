# Skill Discovery Management

`pi-skill-tools` 管理的是 Agent **如何发现**已注册的 Skill，不是文件访问权限。用户在 Pi 中输入 `/skill-manager`，只需选择一次发现状态。下表假设 Visibility 和 Retrieval 都已启用。

| 发现状态          | System Prompt | `skill_select` | 用户 `/skill:name` |
| ------------- | :-----------: | :------------: | :--------------: |
| Resident（常驻）  |       ✓       |       ✓        |        ✓         |
| On Demand（按需） |       —       |       ✓        |        ✓         |
| Manual Only（仅手动调用） |       —       |       —        |        ✓         |

## 数据流

```mermaid
flowchart TD
    Catalog[Skill Catalog] -->|上游声明| Policy[Skill Policy]
    Catalog --> Management
    Management -->|保存偏好与提醒记录| Preferences[(Global / Project)]
    Preferences -->|各入口独立读取| Policy
    Policy --> Visibility
    Policy --> Retrieval
    Visibility -->|常驻 Skills| Agent
    Retrieval -->|候选 Skills| Agent
    Retrieval -.->|检索| Feedback
    Agent -.->|读取| Feedback

    classDef extension fill:#e8f5e9,stroke:#66bb6a,color:#222
    class Management,Visibility,Retrieval,Feedback extension
    style Policy fill:#fff3e0,stroke:#ffa726,color:#222
```

四个绿色节点是独立扩展。Policy 是共享的判定规则，不是由 Management 启动的服务。Management 注册 TUI 命令和 CLI 参数，在启动及 `/reload` 时检查冲突；提醒记录只用于去重，不能授予检索权限。显式指定旧入口的用户需[补上 Management](../../../work/scripts/pi/pi-skill-tools/README.md#安装)。

Visibility 在 `before_agent_start` 只从本轮 Skills 中移除条目，原生调用标记由 Pi 过滤。Retrieval 在每次 `skill_select` 时从注册表构建候选集，不能把已过滤的提示词当成注册表。Feedback 只观测成功的工具结果。

两个消费者各自按清单路径缓存快照。文件不存在时清除对应快照并跟随上游；读取失败时报告错误，沿用该文件上一次有效快照，没有快照则暂停该作用域的自主发现。下次刷新重新读取，不改写原文件，也不改变手动调用。
