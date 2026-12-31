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
    Management[Skill Management] -->|用户偏好| Policy
    Policy --> Visibility
    Policy --> Retrieval
    Visibility -->|常驻 Skills| Agent
    Retrieval -->|候选 Skills| Agent
    Retrieval -.->|检索| Feedback
    Agent -.->|读取| Feedback

    classDef extension fill:#e8f5e9,stroke:#66bb6a,color:#222
    class Visibility,Retrieval,Feedback extension
    style Policy fill:#fff3e0,stroke:#ffa726,color:#222
```
