# pi-notification v0.2.2：Linux Headless 凭据持久化调研

> 以下是 Secret Service 的复现与验收记录。新目标包含裸 Linux 冷启动后无人值守，当前推荐见[无人值守存储设计](./unattended-credentials-design.md)。

**当时的建议：先部署并验收同一用户的 D-Bus + GNOME Keyring，不换存储后端。** v0.2.2 已能在解锁后的 Headless Secret Service 上通过 `/notify` 保存、更新、读取和删除。后续插件改动应集中在 Linux 诊断和部署指引；本轮未改插件、未发布、未连接安东。

## 复现与定位

环境：Ubuntu 24.04 / WSL2 x86_64、Node 24.22.1、Pi 1.7.0、GNOME Keyring `46.1-2ubuntu0.2`。使用发布提交 [`fd04a1d`](https://github.com/xkai-site/pi-notification/commit/fd04a1dfab59897e836d02046277b9b87295a702)，核对原生 JS 包和 Linux x64 GNU 二进制的 SHA-512 与锁文件一致；`ldd` 无缺失依赖。GNOME 包只解包到隔离目录，使用非 root UID、独立 HOME/XDG 目录及私有 D-Bus，无桌面、无真实凭据。原生错误采集只针对 `myflow.pi-notification.v022-headless-lab / only-fake-data`；实际 TUI 验收另在隔离库中走插件正式条目。未发送真实邮件。

| 隔离环境 | 原生 `Entry` 或操作结果（JS `code` 均为 `GenericFailure`） | v0.2.2 表现与含义 |
| --- | --- | --- |
| 无 `DBUS_SESSION_BUS_ADDRESS`、无桌面、无可用会话总线 | 构造失败：`Platform failure: DBus error: Using X11 for dbus-daemon autolaunch was disabled at compile time, set your DBUS_SESSION_BUS_ADDRESS instead` | `unknown / connect`；点击保存时显示与安东报告一致的“无法打开本机凭据库：原因未确定”。原生模块已加载，缺的是从 Pi 进程可达的会话总线；现有分类器只认识另一条 X11 autolaunch 错误。 |
| 显式地址指向不存在的 socket | 构造失败：`Platform failure: DBus error: Failed to connect to socket <fixture>: No such file or directory` | 已正确分类为 `service_unavailable / connect`，解释了为何上一轮的坏 socket 夹具没有覆盖本次错误。 |
| 总线可用，没有 Secret Service provider | 构造失败：`Platform failure: DBus error: The name org.freedesktop.secrets was not provided by any .service files` | 已正确分类为 `service_unavailable / connect`。D-Bus 本身不保存凭据。 |
| GNOME provider 有响应，干净 HOME 未建默认 collection（`ReadAlias default` 返回 `/`） | 构造成功、未写入时读为空；首次写入失败：`Couldn't access platform storage: Secret Service: no result found` | 管理预检通过不代表可写；部署时必须先配置持久的默认 collection。不能仅凭 `no result found` 将任意失败归为缺默认库。 |
| GNOME `login` collection 存在且 `Locked=true`，已有夹具条目，无可用桌面解锁器 | 构造成功；读取失败：`Couldn't access platform storage: Secret Service: unlock prompt was dismissed` | 管理预检仍通过；读取是 `unknown / read`，并不是“无条目”。该错误表示解锁流程未完成，不应推断用户主动取消，也不能把任意 `GenericFailure` 当成锁定。 |

最小复现（在临时目录安装锁定版 `@napi-rs/keyring@2.1.0` 后运行；该命令只尝试构造，不读取或写入任何条目）：

```sh
env -u DISPLAY -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS node - <<'JS'
const { Entry } = require('@napi-rs/keyring');
try {
  new Entry('myflow.pi-notification.v022-headless-lab', 'only-fake-data', {
    linux: { store: 'secret-service' },
  });
  console.log('construct ok');
} catch (error) {
  console.log({ stage: 'construct', code: error.code, message: error.message });
}
JS
```

需确保实验进程没有可自动找到的真实用户总线。该原始错误只用于隔离诊断；插件不应将它直接透传给 TUI 或日志。对照源码：[N-API v2.1.0 的后端选择](https://github.com/Brooooooklyn/keyring-node/blob/v2.1.0/src/entry_builder.rs#L65)。Linux 显式选择 `secret-service` 会直接传播该后端的失败，不会跌落到 kernel keyutils。WSL 中定位到的是**环境条件未满足 + 插件遗漏一个明确的错误分支**，不是必须重装 N-API 模块，也没有证据显示上游存取失效。安东的同一提示也可能对应其他未识别错误；WSL 已能准确复现提示，因此未对远端做 SSH 诊断，远端实际缺哪一层仍待验收。

## 真机契约验收（WSL，非模拟 binding）

- 使用私有 `dbus-run-session`，在服务第一次启动时通过 stdin 提供一个**非空的假库密码**，让 GNOME Keyring 创建并解锁 `login`；`default` 指向该库，`Locked=false`。原生独立测试条目和 v0.2.2 `systemCredentialStore` / `createQqCredentials` 均完成未配置 → 保存并回读 → 跨 Node 进程读取和更新 → 删除并回读 → 再次删除无副作用。磁盘文件位于隔离的 `XDG_DATA_HOME/keyrings/login.keyring`，权限 `0600`，识别为 GNOME AES keyring，没有搜到假授权码或假库密码字节。该字节检查不是密码学审计。
- 真实 Pi 1.7.0 从 v0.2.2 发布快照用 `-e` 加载插件，离线运行于 tmux PTY。无总线地址时，点击“保存授权码到本机凭据库”复现了“无法打开本机凭据库：原因未确定”，没有打开授权码输入页。启用已解锁的 Secret Service 后，实例 A 在 `/notify → 更多设置 → 邮箱配置` 看到未配置，输入时屏幕只显示掩码，保存后显示已保存在本机；实例 A 未退出时，独立 Profile 的实例 B 看到已配置并更新。独立原生进程验证了两次写入的值（仅比较，不输出）。保留隔离 HOME、关闭总线和 provider，再启动新总线/provider 并解锁后，实例 C 能读到更新后的同一条；TUI 删除确认页先取消（值不变），再确认（消失）。再重启总线/provider 后，实例 D 和原生读取都确认条目缺失。成功日志只有操作结果；隔离 Pi Profile 与日志未搜到假授权码。
- 未解锁启动时 `Locked=true`，正确解锁后读回了磁盘上的值。另在已有 provider 的私有会话验证了通过 stdin `--replace --unlock` 能让新 daemon 接管**同一**总线并转为 `Locked=false`。无 `--replace` 对一个已运行且尚未初始化集合的 daemon 执行 `--unlock`，本实验未让服务取得可用默认库；不要靠命令退出码猜测成功，也不要在有共享应用的账号上随意替换 daemon。
- 同一发布快照另跑凭据单测（10 项）及真实 CLI 冒烟，全通过；坏 socket 下，启动注入仍绕过本机库，真实 CLI 的规则由假 SMTP 接受。这是注入回归，不代替上面的持久化验收。
- 覆盖了新 Pi、新 daemon、新总线和保留磁盘的恢复路径；**未验收**实际服务器冷启动、远程 SSH 重连、systemd 用户单元/PAM 集成、已有 tmux pane 的服务重启恢复和多实例同时争写。实例共享同一系统用户下的同一条目，不按 Pi Profile 隔离；顺序更新已验证，不承诺并发事务（写后校验可能发现另一实例抢先改了同一条）。

## 推荐的安东部署与验收顺序（待确认，不是已上线配置）

1. 用实际运行 Pi 的非 root 用户，先检查 `dbus-user-session` 对应的用户总线是否可达，以及 `org.freedesktop.secrets` 是否已运行或可激活。Ubuntu/Debian 首选发行版提供的 `dbus`、`dbus-user-session`、`gnome-keyring`；`libsecret-tools` 是可选诊断工具，实测 Linux 原生包并不依赖 `libsecret`。已有 Secret Service 时先确认其归属和解锁方式，不再启动第二个 provider 争用同一服务名。
2. SSH shell、tmux server / 新 pane 和 Pi 应使用**同一用户总线**，通常是 `unix:path=/run/user/$(id -u)/bus`。仅在 socket 及所属用户确认无误、且当前环境没有正确地址时，向启动 Pi 的环境显式设置 `DBUS_SESSION_BUS_ADDRESS`；先用下方命令检查。不要为每次 `pi` 启动各自包一个 `dbus-run-session`（私有总线会随其根命令结束，多实例也不共享同一解锁态）。已有 pane/Pi 仍持有旧环境；从正确环境起新 pane 或重启对应 Pi，而不重启整台主机。若要跨最后一个 SSH 登录维持用户 manager 与总线，可评估 `loginctl enable-linger`；这是管理员部署决策，既不解锁，也不等于让登录 scope 里的 tmux 存活。
3. 初次在持久 HOME 中创建一个有**非空、强库密码**的默认 `login` collection。操作者从 `/dev/tty` 无回显读取**库密码**，通过 stdin 交给 GNOME Keyring，不能写入文件、命令参数、环境、Pi 配置或历史。参考 [Git Credential Manager 的 Ubuntu Headless 指南](https://github.com/git-ecosystem/git-credential-manager/blob/main/docs/secretservice-headless.md)：其 `--daemonize --replace --unlock --components=secrets` 流程可能短暂中断同一用户的其他应用，适用于首配或明确允许替换的专用账号；若 daemon 已由 systemd/socket 管理，先确认包的启动/解锁行为及 provider 使用的控制目录，不盲目叠加 helper。验证活跃 provider 与正在解锁的是同一个，并实际得到 `Locked=false`，而不是只看命令退出码。重启或锁定后，同一库密码可再解锁，无需重输 QQ 授权码。SSH 公钥登录通常不能提供 PAM 自动解锁所需的密码；不假定 PAM 已生效，不使用空库密码绕过。
4. 检查以下三项（不查询或输出秘密），再用一次性夹具验收 `/notify` 的增读改删。在安东验收时覆盖旧/新 SSH、tmux 新 pane、两个 Pi、受控重启前后（重启前先确认允许停机；重启后先确认锁定再解锁）。常规运行中 TUI 管理的是 QQ 授权码，**不是** keyring 的解锁口令。若目标是无人值守冷启动也必须发信，需要另行决定可信机器身份、TPM 或远程密钥服务等自动解锁边界，不把库密码明文塞进 systemd unit 或 shell 配置。

```sh
busctl --address="$DBUS_SESSION_BUS_ADDRESS" list | grep -E '^org\.freedesktop\.secrets[[:space:]]'
busctl --address="$DBUS_SESSION_BUS_ADDRESS" call org.freedesktop.secrets \
  /org/freedesktop/secrets org.freedesktop.Secret.Service ReadAlias s default
# GNOME Login 方案预期上一行是 o "/org/freedesktop/secrets/collection/login"；
# 不接受 o "/" 或会话临时 collection。其他 provider 使用实际返回的对象路径。
busctl --address="$DBUS_SESSION_BUS_ADDRESS" get-property org.freedesktop.secrets \
  /org/freedesktop/secrets/collection/login org.freedesktop.Secret.Collection Locked
# b false 才是已解锁。
```

## 方案比较与安全边界

| 方案 | SSH / tmux、多实例、重启 | 成本和结论 |
| --- | --- | --- |
| **Secret Service + GNOME Keyring** | 同一 UID、同一可达总线及解锁态时，当前 TUI 原生管理。默认 `login` 库加密落盘；daemon 重启后再解锁。 | Ubuntu 上依赖少，无需给插件增加存储实现；需要维护用户总线和一次性的库初始化/后续解锁。首选。 |
| **`pass` + GnuPG**（参照 [GCM 的 GPG 存储](https://github.com/git-ecosystem/git-credential-manager/blob/main/docs/credstores.md#gpgpass-compatible-files)） | 不依赖 D-Bus；加密条目跨重启保留，终端 pinentry 负责解锁，跨 SSH/tmux 需正确 TTY 及 `gpg-agent` 缓存/过期策略。 | 需要初始化和备份私钥，处理 pinentry 与 TUI 对终端的争用。现有启动注入可用但不能在 TUI 管理注入源；若目标主机确实不能部署可靠用户总线，再设计显式选择的 `pass` 后端，不隐式回退。 |
| **托管密钥服务 / systemd 加密凭据** | 现成机器身份、IAM 或主机/TPM 密钥可解决无人值守启动；轮换和访问控制由平台承担。 | [AWS Secrets Manager](https://docs.aws.amazon.com/secretsmanager/latest/userguide/auth-and-access.html) 需 IAM 与网络；[`LoadCredentialEncrypted=`](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#LoadCredential=ID:PATH) 是服务级交付而非 TUI 可写库。只作为不同运维目标下的方案，不为本次引入。 |
| **内存缓存 / 明文配置** | keyutils 和 Git credential cache 不能跨重启；有的 CLI 会回退到明文（例如 [`gh auth login`](https://cli.github.com/manual/gh_auth_login)）。 | 前者不满足持久化，后者不满足静态安全约束，均排除。 |

[Secret Service 规范](https://specifications.freedesktop.org/secret-service/latest-single/)不强制按应用做访问控制；[GNOME Keyring 的安全说明](https://wiki.gnome.org/Projects/GnomeKeyring/SecurityFAQ)明确同用户程序能读取所有已解锁的库。加密落盘保护静态副本，并不隔离同 UID 的 Agent shell、插件或能接触相同总线的进程。Pi 发 SMTP 时仍须在进程内获得授权码。把 Agent 与高价值桌面/人类凭据分开，使用专用非 root UID、最小范围的发送授权码、可信插件和适当的工具隔离。仅建另一个 collection 或另起一个 Pi Profile 不构成安全隔离。另见 [pam_systemd 的会话生命周期](https://www.freedesktop.org/software/systemd/man/latest/pam_systemd.html)及 [loginctl 的 linger 语义](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html)。

## 待确认的最小插件改动

- **持久化没有必需的代码改动**：环境配置正确时 v0.2.2 已通过真 TUI 验收。保留现有 `secret-service` 显式选择、条目标识、验证后才报告成功的契约，以及 Windows/macOS 原有流程，不新增依赖、加密实现或公共模块。
- **发布诊断修复建议**：为实测的 `Using X11 for dbus-daemon autolaunch was disabled at compile time, set your DBUS_SESSION_BUS_ADDRESS instead` 增加窄匹配，仍归入 `service_unavailable / connect`。Linux 文案/文档明确区分“Pi 的会话总线”、“provider”、“已配置且解锁的持久默认库”。对于精确的 `unlock prompt was dismissed` 仅提示“系统库解锁未完成，请在运行 Pi 的 Linux 用户会话中解锁后重试”，不把它泛化成所有 `GenericFailure`，也不借此判断原因。没有独立证据时保留未知，不因单一 `no result found` 就宣称默认库缺失；不把原生错误、路径或凭据写入日志。
- `/notify` 不代管系统服务或库密码，不主动替换 daemon。不改变 `PI_NOTIFY_QQ_SMTP_AUTH_CODE` 优先级、读取/状态绕开本机库的行为，也不使保存/删除本机副本影响启动注入。覆盖上述实际错误的窄分类后，以真实 provider + v0.2.2 同类 TUI 流程复验，再安排发布；功能能否上线取决于安东的部署验收，不取决于分类补丁是否发布。
