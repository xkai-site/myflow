# Pi Git 分发首发验收

发布来自 MyFlow `main`，由手动工作流在目标插件测试通过后推送。消费端为 Windows x64、Pi 1.7.0、Node 24.22.1；工作目录、HOME、Codex 目录、Pi Profile 与日常开发环境隔离。使用公开 Git 来源，不给消费端配置发布 PAT。

| 插件 | MyFlow 提交 | 版本与分发提交 | 发布作业 | Git 包加载结果 |
| --- | --- | --- | --- | --- |
| pi-usage-openai | `bb9d614` | v0.1.0 · `6289fa4` | [首发](https://github.com/xkai-site/myflow/actions/runs/46703466479) | RPC 返回 `/usage-openai` |
| pi-usage-openai | `98e8007` | v0.1.1 · `45160d1` | [更新](https://github.com/xkai-site/myflow/actions/runs/46704024371) | 原安装更新，重启后命令仍来自 Git 包 |
| pi-edit-fallback | `8bfdfcf` | v0.1.0 · `8116526` | [首发](https://github.com/xkai-site/myflow/actions/runs/46704394556) | `tool_result` handler 和 edit 渲染器 |
| pi-image-generation | `8bfdfcf` | v0.1.0 · `0e1cd02` | [首发](https://github.com/xkai-site/myflow/actions/runs/46704405268) | `/image` |
| pi-notification | `8bfdfcf` | v0.2.0 · `c024b15` | [首发](https://github.com/xkai-site/myflow/actions/runs/46704418696) | `/notify` |
| pi-notification | `6b367af` | v0.2.6 · `9477343` | [发布](https://github.com/xkai-site/myflow/actions/runs/47135700709) | 测试通过；消费端加载待验 |
| pi-video-generation | `8bfdfcf` | v0.1.0 · `439fc8c` | [首发](https://github.com/xkai-site/myflow/actions/runs/46704429219) | `/video` |

1. 首发后执行 `pi install git:github.com/xkai-site/pi-usage-openai`，核对 `pi list`、包版本与安装目录 HEAD。以 `PI_OFFLINE=1 pi --no-session --mode rpc` 启动 Pi，发送 `{"type":"get_commands"}`，确认恰有一个 `usage-openai` 命令，来源为该 Git 包而非本地路径。
2. v0.1.1 仅更新安装说明与包版本。[变更 CI](https://github.com/xkai-site/myflow/actions/runs/46704021297) 只测试该插件。发布后在同一 Profile 执行 `pi update git:github.com/xkai-site/pi-usage-openai`；安装 HEAD 从旧标签移到新标签，包版本为 0.1.1，再次启动 RPC 验证通过。
3. 试点通过后才手动发布其余四个插件。逐个用 `pi install` 安装，并比对已安装版本、HEAD 和远端标签。最后用同一 Pi 版本的 `DefaultResourceLoader` 离线加载该 Profile：五个 Git 源各加载一个对应入口，无加载错误；注册结果如表。

首发试点验证了分发、安装和宿主加载。只有 pi-usage-openai 试点进行了跨版本更新；未使用真实账号查询、发送通知或调用付费生成服务。2026-12-03 发布 pi-notification v0.2.6：MyFlow 提交 `6b367af194638d259ee51f2712edf7bdcf561fce`，分发提交 `947734396fd9c12121bf376e46e477b63be92c7c`；Ubuntu、Windows、macOS CI 与发布作业均通过。消费端此次未安装/加载验证，后续更新验收待进行。后续发布与更新见[操作指南](../../../wiki/tech/pi-plugin-release.md)。
