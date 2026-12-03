# pi-notification：Linux Headless 凭据验收

裸 Linux 的无人值守存储已实现，见[实施与验收](./unattended-credentials-implementation.md)和[已确认设计](./unattended-credentials-design.md)。v0.2.3 的交互验收见 [QQ 邮箱连接与 TUI 验收](./qq-email-tui.md)；后续普通开启与接收路由的契约、画面及宿主验收见[邮箱管理与接收方式](./email-reception.md)。此前的 [Secret Service 实测](./secret-service-research.md)与[交互式加密文件探针](./bare-linux-vault-design.md)保留为调研记录。

本次邮箱管理与接收方式调整基于 MyFlow [`ee6021b`](https://github.com/xkai-site/myflow/commit/ee6021b8e0c89c6720e53d464dbd8be905f309f9)，发布版本为 `0.2.4`。交互契约、实际画面与宿主测试场景见[邮箱管理与接收方式](./email-reception.md)；本次测试、发布及消费端验收记录见文末。承接 [Pi 1.7.0 兼容性验收](../pi-1.7.0-compatibility/README.md)和 [Git 分发验收](../pi-git-distribution/README.md)。未修改图片和视频插件。

## 交付边界

- `PI_NOTIFY_QQ_SMTP_AUTH_CODE` 有效或明确提供但格式非法时，有效凭据检查与读取均不加载原生模块、不初始化或读取本机凭据库。仅未设置或全空白时使用现有本机条目。保存和删除是独立、显式的本机操作。
- 原生边界区分模块加载失败、可识别的服务失败、锁定和权限信号；无法从绑定确认的异常保留未知。无条目与操作错误分开，写入/删除和回读校验分开。TUI、启动检查、SMTP 和诊断不输出原始异常或秘密。
- 独立 README 说明外部注入、轮换和安全边界；[插件开发规范](../../../wiki/tech/pi-extension-development.md#凭据管理)统一设计原则。[测试作业](../../../.github/workflows/test-plugin.yml)只为通知插件扩大 Windows、Ubuntu、macOS 矩阵，变更 CI 与发布共用；不在门禁中部署外部凭据工具。

## v0.2.2 发布与消费端验收

- 源提交 [`b37d3c0`](https://github.com/xkai-site/myflow/commit/b37d3c0f887d42f535a122fc4afe65a38fe08cd8) 已推送 MyFlow `main`。[变更 CI](https://github.com/xkai-site/myflow/actions/runs/46808971009) 全部通过；[独立发布](https://github.com/xkai-site/myflow/actions/runs/46809287800) 中 Windows、Ubuntu 和 macOS 复验均通过，发布作业成功。
- 公开分发仓库 `main` 和 [`v0.2.2`](https://github.com/xkai-site/pi-notification/tree/v0.2.2) 均指向 [`fd04a1d`](https://github.com/xkai-site/pi-notification/commit/fd04a1dfab59897e836d02046277b9b87295a702)。
- Windows x64、Pi 1.7.0、Node 24.22.1：两个临时 Profile 分别用 `pi update git:github.com/xkai-site/pi-notification` 从 v0.2.1（`32f9512`）更新，以及用 `pi install git:github.com/xkai-site/pi-notification` 全新安装。两者的 HEAD 和版本均与标签一致；重启到离线 RPC 后，`get_commands` 各返回唯一的 `/notify`，来源是对应 Profile 中的 Git 包入口。未发真实通知或访问用户凭据库。

## v0.2.4 开发与发布验收

- Windows x64、Node `24.22.1`、Pi SDK/CLI `1.7.0`，插件目录执行 `npm test`：单元、SDK 路径、UI（71 项）、宿主生命周期及 CLI 冒烟全部通过。测试使用隔离 Profile、假凭据和模拟 SMTP；未访问用户凭据库或发送真实邮件。`test/file-credentials.ts` 的 Linux 文件系统专项因当前平台而跳过。
- 本次改动的交互契约、TUI 布局及模拟正常提醒旅程见[邮箱管理与接收方式](./email-reception.md)。
- MyFlow 源提交 [`ee6021b`](https://github.com/xkai-site/myflow/commit/ee6021b8e0c89c6720e53d464dbd8be905f309f9) 已推送 `main`；[Plugin CI](https://github.com/xkai-site/myflow/actions/runs/47016465653) 的 Windows、Ubuntu、macOS 矩阵全通过。[v0.2.4 独立发布](https://github.com/xkai-site/myflow/actions/runs/47016798586) 测试与发布作业均成功。
- 分发仓库 `main` 与 [`v0.2.4`](https://github.com/xkai-site/pi-notification/tree/v0.2.4) 均指向 [`c90fa4f`](https://github.com/xkai-site/pi-notification/commit/c90fa4fb4c89b4eb44b3bd9643aa50b740d2fae8)；符合插件子树分发后的提交哈希与源提交不同。
- Windows x64、Pi 1.7.0：隔离 `--agent-dir` 全新执行 `pi install git:github.com/xkai-site/pi-notification`，安装 HEAD 与 v0.2.4 标签一致；`pi --mode rpc --no-session` 的 `get_commands` 返回 `/notify`，来源为该 Git 包中的 `extensions/index.ts`。已验证首发安装与加载；跨版本 `pi update` 待下一版本发布后验收。未发真实通知或访问用户凭据库。
