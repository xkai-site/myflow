# pi-notification：Linux 无人值守凭据实施与验收

实现以 [确认的设计](./unattended-credentials-design.md) 为准，基于 MyFlow `2361120`；插件清单保持 `0.2.2`，未启动正式发布。只变更通知插件、任务记录及 [插件开发约定](../../../wiki/tech/pi-extension-development.md#凭据管理)，未改图片、视频插件或 CI 矩阵。

## 实现对应关系

| 契约 | 实现 |
| --- | --- |
| 无额外依赖；裸 Linux 有自然入口 | `/notify → 更多设置 → 邮箱配置 → 凭据存储方式`。系统库仍是未选择时的原有路径；选择「本机文件（未加密）」前显示同 UID、root、磁盘与备份风险，默认取消。显式选择无需原生库可用；随后用现有掩码输入、删除确认和邮件测试。 |
| 用户级、跨进程/重启 | `src/infrastructure/file-credentials.ts` 用系统账号的实际 HOME 下 `.local/share/pi-notification/credentials/`；`store` 记录非敏感选择，`qq-smtp` 独立保存授权码，不受 `HOME`、XDG、Profile 或会话覆盖影响。正常修改采用同目录原子替换并同步文件及目录项；删除保留 `store`。 |
| 无静默回退、更新与删除可见 | `src/mail/credentials.ts` 按当前选择调用现有 `CredentialStore`；每次取值重新解析，不缓存授权码或后端。损坏、拒绝访问、权限不安全与缺条目区分；选择文件后缺条目不回读系统库，系统库失败不创建文件。跨进程换后端时，已经打开的保存/删除弹窗不会撞写另一后端。写后回读校验；并发同条目以最后完成的文件操作为准。 |
| 静态和运行时约束 | 目录 `0700`，文件和临时文件从创建即 `0600`；检查路径链、所有者、实际打开的文件类型和权限，拒绝不安全的链接及不合法格式，有限字节读取。错误过边界时只有分类码和安全文案；授权码不进入普通配置、Pi `auth.json`、会话、日志或诊断。文件存储不是加密，也不隔离同 UID / root / 离线副本。 |
| 兼容与发布纪律 | 保留现有 Windows Credential Manager、macOS Keychain 和 Linux Secret Service 条目标识；仅 Linux 启用新选择。保留环境注入优先级，非空白注入（含无效值）的有效凭据读取不访问本机存储；显式管理不改注入。SMTP 地址筛选、TLS 验证、日志和传输代码未改。不新增依赖、服务或公共库；插件 `.gitignore` 排除根级 `credentials/`。 |

## 已执行的验证

所有测试用假授权码、离线假模型和受控 SMTP，不操作用户真实凭据或邮箱。真实 Linux 验收在 WSL Ubuntu 24.04 x64、Node 24.22.1、Pi 1.7.0 下运行；以独立非 root UID、独立系统账号 HOME 执行，用私有 mount namespace 提供夹具账号，不编辑 WSL 的真实账号配置。会话无 `DISPLAY`、`WAYLAND_DISPLAY`、D-Bus 或凭据注入。

| 验收层 | 实测结果 |
| --- | --- |
| WSL 文件和并发 | `npm ci --offline --legacy-peer-deps --ignore-scripts --allow-remote=none --no-audit --no-fund` 用已缓存的锁定 tarball 安装 11 项。`npm test` 退出 0：凭据单测 10 项、真实文件/多进程专项、SDK 路径、TUI 67 项、真实宿主与 CLI 全通过。文件测试覆盖目录/文件权限、权限破坏、链接（含硬链接）、损坏与超长值、丢失选择记录、系统库失败不回退、注入旁路、长期进程与并发读/写/删。首次并发测试发现已被正常 unlink 的旧 inode 可能返回 `nlink=0`，已修正；首次宿主套件发现 Linux 新菜单项使一个固定键数夹具移位，已修正并复跑通过。 |
| WSL 独立 Git 包和实际 TUI | `pi install git:github.com/xkai-site/pi-notification` 用隔离 Git URL 重写到本地 bare 分发仓库：首次安装 `edf1d8a`，两份独立 Profile 更新到 `6d53eb8` 后用实际 Pi/tmux 重跑；最终 `c2007de` 另在干净 Profile 安装并实际投递。库指令来自 Git 包，不用 `-e` 加载通知插件；`-e` 仅加载离线模型夹具。 |
| 实际投递 | 两个真实 Pi 实例使用不同 Profile。A 验证系统库失败与取消选择都不创建文件；显式选择后保存、掩码、开启邮箱并保存默认、手动测试。已运行的 B 发出第一条后台通知，A 更新后 B 的下一条使用新值；A 取消删除仍保留值，确认删除后 B 的下一次投递被阻止。SMTP 只替换 DNS 和网络传输，夹具验证受限地址、TLS 校验、发件人和授权码身份（只记录 A/B 标签）。关闭全部 Pi 后，新非交互进程不需解锁、注入或重输，仍可读取并投递；覆盖 `HOME`/`XDG_DATA_HOME` 不改变来源。另一个实际 UID 无法读取凭据文件；把夹具文件改为错误属主后，真实 Git 包的 `/notify` 明确拒绝取用并未泄漏假授权码。 |
| Windows | Node 24.22.1、Pi SDK/CLI 1.7.0；凭据单测 10 项、TUI 67 项和独立运行的真实 CLI 冒烟均退出 0；宿主凭据场景 J13g 通过。全套在宿主阶段因旧 Webhook M1/M2 断言失败退出 1；提取相同两例在 `2361120` 基线与修改后分别复跑，两边均未观察到预期投递/降级记录，未改 Webhook。系统库由隔离夹具保护，不操作用户 Windows Credential Manager。 |
| 分发清单 | 实际本地 Git 快照树不含运行时凭据目录、`qq-smtp`、`auth.json` 或 `node_modules`。在临时包目录放置假 `credentials/qq-smtp` 后执行 `npm pack --ignore-scripts --dry-run --json`，凭据被排除，新的适配器源文件包含在内。扫描实际安装的隔离 Pi Profile、stdout/stderr、通知日志和分发树，未出现输入的假授权码。 |

## 取舍与未覆盖

- 验证了保留磁盘、全部 Pi 退出后的新非交互实例；复验时本机 WSL 内核 boot ID 未变，未主动重启本机 WSL 或安东。真实服务器冷启动、公开仓库发布后的消费、macOS 实机、Windows/macOS 原生库实存实删和真实 QQ 到箱待另行验收。未执行远端 CI/CD、未连接安东。
- 只支持能安全识别的 Linux 账号 HOME 与信任路径。当前实现拒绝凭据路径链上的符号链接或不安全权限；有特殊家目录布局的环境可继续显式注入。多实例原子读写不做全局事务，重叠写后校验可报告无法确认；已经开始的投递不能撤回。保留启动时缺凭据禁止开启邮箱的原有门禁，启动已降级的实例在补齐后仍按原方式重读或启用。
- 明文文件权限无法防御同 UID Agent、root、离线磁盘或未加密备份。异常杀死进程可能留下同目录的 `0600` 临时文件；正常失败会清理，不承诺物理擦除或清理历史备份。高保护要求使用已有受管凭据方式，插件不代管密钥。
