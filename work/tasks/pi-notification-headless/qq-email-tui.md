# pi-notification：连接 QQ 邮箱与 TUI

承接 MyFlow `7fe5e8c` 的 Linux 无人值守凭据存储。本轮只改邮箱设置和首次确认所需的凭据操作；不改 SMTP、通知开关、路由语义或配置作用域。独立包 v0.2.3 发布验收见文末。

## 使用轨迹

| 原流程 | 新流程 |
| --- | --- |
| 先填地址 → 进入独立授权说明页 → 返回 → 选择存储（Linux）→ 找到保存入口 | 「连接 QQ 邮箱」→ 在同一流程中打开或复制官方链接、手动粘贴授权码 → 补齐收件地址 → 手动开启邮箱通知 → 手动测试 |
| 凭据存储、获取、保存和删除长期同屏 | 未连接突出连接；已连接可编辑地址、更新、断开及测试；细节归入高级设置 |
| 启动注入仍显示普通本机写删操作 | 注入有效时跳过授权步骤，无效时提示修正并重启；显式管理本机副本才读取本机存储 |

发件地址已有值时不重填；已有凭据但地址不全时，首页邮箱开关进入邮箱页后直接聚焦缺项。新增或更新授权码不启用通知、不改接收方式、不发送测试；「保存为默认设置」仍先核对待保存范围。

## 实际渲染

以下摘自 `test/fixtures/notification-layout.json` 和 `PI_NOTIFY_ACCEPTANCE_FRAMES=1` 的渲染输出；邮箱地址、授权码及特殊确认的账号路径均为夹具。

```text
邮箱通知
QQ 邮箱未连接
  邮箱通知  关闭
→ 连接 QQ 邮箱 ›
  高级设置 ›
```

```text
连接 QQ 邮箱
请在 QQ 邮箱中生成授权码（发送凭据，不是登录密码）。
https://mail.qq.com/ ↗  Ctrl+O
设置 → 账号与安全 → 安全设置 → 生成授权码
查看官方获取指引 ↗  Ctrl+G
https://help.mail.qq.com/detail/106/985
发件 QQ 邮箱  fake@qq.com
授权码
› ●●●●●●●●●●●●●●●●
Enter 确认   Esc 取消
```

```text
保存邮箱凭据
当前环境没有可用的系统凭据库，授权码将以
未加密文件保存。
  保存到
  /home/mock-account-with-a-very-long-
  name/.local/share/pi-notification/cr
  edentials/qq-smtp
→ 取消
↑↓ 选择   Enter 确认   Esc 返回
```

| 状态 | 实际可见信息与操作 |
| --- | --- |
| 已配置 | `已配置`＋`测试：未测试`，发件 `fake@qq.com`、邮箱通知开关、收件地址；`发送测试邮件`、`更新授权码`、`断开连接`、有待保存修改时的范围审查入口、`高级设置`。 |
| 启动注入 | `已配置 · 由启动环境提供`、`授权码须在启动环境中更新，之后重启 Pi。`；地址、开关、测试继续可用，无更新或断开。假 SMTP 接受后显示 `测试：服务已接受，尚未确认收件`。 |
| 断开连接 | `删除当前存储中的授权码，影响当前系统用户的所有 Pi 对话。`、`不撤销 QQ 端授权，不修改开关或路由。`，默认聚焦 `取消`。 |
| 高级设置 | `邮箱 · 高级设置` 显示 `凭据存储`；本机文件模式同时显示完整路径。仅支持的平台显示 `切换凭据存储方式`；有本机副本时可删除；可打开 `凭据说明与诊断`。 |

## 凭据选择与失败处理

- 启动注入优先；已选文件继续用文件；其余先对系统凭据库做只读预检。只有适配器报告 `service_unavailable` 且支持文件时，连接流程才可弹出未加密确认。写入失败不是触发确认的条件。
- 确认前不落盘。Linux 适配器串行化选源和文件修改；确认时重查服务、后端及选源文件版本，拒绝过期确认（包括其他实例切走后又切回）。保持原有 `0700`/`0600` 校验和原子替换。文件回读通过才提交 `store`，然后校验选源和文件。若最终提交失败，可能剩下未启用的文件副本；提交后校验失败则报告当前观察到的选源，不承诺已经回滚。显式切换不复制、迁移或删除副本。
- 等待确认时，授权码仍在 `SecretPrompt` 的私有缓冲中；取消、提交或组件销毁时清理。无 OAuth、回调、浏览器自动化或新增依赖。本机库异常正文及授权码不进入布局、配置、会话或日志。

## 验收范围

| 环境 | 命令 | 结果 |
| --- | --- | --- |
| Windows x64、Node 24.22.1、Pi SDK/CLI 1.7.0 | `npm test`（指定 `PI_SDK`）；另跑 `npm run test:cli` | 有一次全量退出 0。最终代码的全量运行中，单元组（凭据 11、设置模型 13、设置操作 19）、SDK 定位、TUI 69、Pi 宿主均通过；既有 Windows CLI print 回环 HTTP 用例偶发未在退出前观察到投递，导致该次全量退出 1。单跑 CLI 全部通过；未调整 CLI 测试或投递实现。 |
| Ubuntu/WSL2 x64、Node 24.22.1、临时账号目录夹具 | `node test/credentials.ts && node test/file-credentials.ts` | 退出 0。实际 Linux 文件权限和安全路径、跨进程读写与选源变化、写入和提交故障、锁冲突均通过。 |

TUI 覆盖键盘导航、明暗主题、40/70/110 列快照，以及 24 列特殊确认长路径。凭据和邮件投递均用夹具。未登录 QQ 或发真实邮件，未验证桌面浏览器、真实系统凭据库、实机 SSH/tmux 或系统重启。

## v0.2.3 分发验收

- MyFlow 源提交 [`cb1b855`](https://github.com/xkai-site/myflow/commit/cb1b855a89827d210319f79a1143409e059d7821) 已推送 `main`。[变更 CI](https://github.com/xkai-site/myflow/actions/runs/46866057597) 与[独立发布](https://github.com/xkai-site/myflow/actions/runs/46868122193) 均成功，Windows、Ubuntu、macOS 测试通过。
- 分发仓库的 `main` 和 [`v0.2.3`](https://github.com/xkai-site/pi-notification/tree/v0.2.3) 均指向 [`d2fd077`](https://github.com/xkai-site/pi-notification/commit/d2fd0777635fcf4f4211e4d0e50d74140a13845d)。发布作业记录与远端引用一致，包根树与源提交对应的插件子目录一致。
- Windows x64、Pi 1.7.0、Node 24.22.1：隔离 Profile 用 `pi update git:github.com/xkai-site/pi-notification` 从 v0.2.2（`fd04a1d`）更新，另一干净 Profile 用 `pi install git:github.com/xkai-site/pi-notification` 全新安装。两者的版本和 HEAD 均与 v0.2.3 一致；重启到离线 RPC 后，`get_commands` 各返回唯一的 `/notify`，来源为对应 Git 包的 `extensions/index.ts`。未发真实通知或访问真实凭据库。
