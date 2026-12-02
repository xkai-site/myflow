# pi-notification：Linux Headless 凭据验收

裸 Linux 的无人值守存储已实现，见[实施与验收](./unattended-credentials-implementation.md)和[已确认设计](./unattended-credentials-design.md)。后续邮箱交互改进见 [QQ 邮箱连接与 TUI 验收](./qq-email-tui.md)。此前的 [Secret Service 实测](./secret-service-research.md)与[交互式加密文件探针](./bare-linux-vault-design.md)保留为调研记录。

基于 MyFlow `8497dc4` 的本次工作区改动，插件清单仍为 `0.2.1`。承接 [Pi 1.7.0 兼容性验收](../pi-1.7.0-compatibility/README.md)和 [Git 分发验收](../pi-git-distribution/README.md)。以下开发验收在正式发布前完成；发布验收见文末。未修改图片和视频插件。

## 交付边界

- `PI_NOTIFY_QQ_SMTP_AUTH_CODE` 有效或明确提供但格式非法时，有效凭据检查与读取均不加载原生模块、不初始化或读取本机凭据库。仅未设置或全空白时使用现有本机条目。保存和删除是独立、显式的本机操作。
- 原生边界区分模块加载失败、可识别的服务失败、锁定和权限信号；无法从绑定确认的异常保留未知。无条目与操作错误分开，写入/删除和回读校验分开。TUI、启动检查、SMTP 和诊断不输出原始异常或秘密。
- 独立 README 说明外部注入、轮换和安全边界；[插件开发规范](../../../wiki/tech/pi-extension-development.md#凭据管理)统一设计原则。[测试作业](../../../.github/workflows/test-plugin.yml)只为通知插件扩大 Windows、Ubuntu、macOS 矩阵，变更 CI 与发布共用；不在门禁中部署外部凭据工具。

## 实测

Node `24.22.1`、Pi SDK/CLI `1.7.0`。所有测试使用临时 Profile、假授权码、模拟 SMTP 或回环 HTTP；未接触用户真实凭据库，也未向 QQ 发信。

| 环境及工作目录 | 命令 / 验收 | 结果 |
| --- | --- | --- |
| Windows x64，`work/scripts/pi/pi-notification`，Git Bash 设 `MSYS_NO_PATHCONV=1` 及 `PI_SDK` | `npm test` | unit（含凭据 10 项、设置操作 18 项、邮件测试）、SDK 路径、TUI 66 项、宿主全套通过。并行跑 Linux 验收时，既有 CLI print 回环 HTTP 测试未在退出收尾预算内观察到 `run.settled`，整条命令退出 1；新增 Headless 用例通过。 |
| 同一 Windows 环境 | 单独重跑 `npm run test:cli` | 全部通过，退出 0。另在隔离的 `8497dc4` 源码副本跑该基线，也通过；未据此修改 HTTP/收尾实现。 |
| Ubuntu 24.04.2 LTS / WSL2 x86_64，隔离 HOME、Git 包安装目录；清除 DISPLAY/WAYLAND_DISPLAY，D-Bus 指向不存在的 socket | `npm ci --legacy-peer-deps --ignore-scripts --allow-remote=none --no-audit --no-fund`；设 `PI_SDK` 后 `npm test` | 全套退出 0，凭据 10 项、设置操作 18 项、TUI 66 项通过；从 TUI 配置并向假 SMTP 测试、真实 CLI 规则投递和状态均通过。 |
| 同一 Linux，仓库外临时项目、干净 Profile | `pi install git:github.com/xkai-site/pi-notification`；用隔离 Git URL 重写指向由插件子目录制作的本地 bare 仓库 | 安装退出 0，安装 HEAD 与夹具 `d4d4f8a` 一致。RPC `get_commands` 恰有一条 `notify`，来源为 Git 包的 `extensions/index.ts`，未通过 `-e` 加载通知插件。 |
| 同一 Git 安装目录与 Profile | 使用 Pi `-p /notify` 和假 provider；带启动注入执行假模型的一次正常结算 | 原生绑定存在但无会话总线时报告“系统凭据服务不可用”；临时移出隔离安装的 Linux 原生二进制时报告“原生 keyring 模块加载失败”。无总线且无该二进制时，注入后提示“由启动环境提供”，实际规则投递由假 SMTP 接受，日志 `providerId=email, ok=true`。守卫未记录原生模块访问，stdout/stderr 和 JSONL 无假授权码，诊断无 D-Bus 路径。 |

## 未覆盖与后续

- 未运行 GitHub Actions 矩阵或 macOS 实机；Windows Credential Manager、macOS Keychain 及 Linux Secret Service 的真实存取删和解锁未操作。锁定、权限、无条目、写入和校验失败由模拟测试覆盖。原生绑定不总能传递细分原因，未知异常不会被猜成锁定。
- Linux 验收是 WSL2 Headless，不含真实 SSH 重连、tmux 轮换、重启或 pass/GPG/systemd 部署生命周期；也不含真实 QQ 到箱。独立包验证使用本地分发夹具，不代表公开仓库发布或升级已验证。
- 图片和视频的现有凭据存储及迁移分别安排后续任务。统一约定不引入共享实现。

## v0.2.2 发布与消费端验收

- 源提交 [`b37d3c0`](https://github.com/xkai-site/myflow/commit/b37d3c0f887d42f535a122fc4afe65a38fe08cd8) 已推送 MyFlow `main`。[变更 CI](https://github.com/xkai-site/myflow/actions/runs/46808971009) 全部通过；[独立发布](https://github.com/xkai-site/myflow/actions/runs/46809287800) 中 Windows、Ubuntu 和 macOS 复验均通过，发布作业成功。
- 公开分发仓库 `main` 和 [`v0.2.2`](https://github.com/xkai-site/pi-notification/tree/v0.2.2) 均指向 [`fd04a1d`](https://github.com/xkai-site/pi-notification/commit/fd04a1dfab59897e836d02046277b9b87295a702)。
- Windows x64、Pi 1.7.0、Node 24.22.1：两个临时 Profile 分别用 `pi update git:github.com/xkai-site/pi-notification` 从 v0.2.1（`32f9512`）更新，以及用 `pi install git:github.com/xkai-site/pi-notification` 全新安装。两者的 HEAD 和版本均与标签一致；重启到离线 RPC 后，`get_commands` 各返回唯一的 `/notify`，来源是对应 Profile 中的 Git 包入口。未发真实通知或访问用户凭据库。
