# pi-prompt-optimizer 验证记录

## 配置并发、修复与 SDK 边界

在独立临时目录中，三个 Node.js 进程同时保存 `model`、`thinking` 和 `undoKey`，连续五轮均保留三项修改，未残留锁或临时文件。另用临时 Profile 验证同字段写入冲突、指令被其他会话修改、错误 JSON 的修复与取消、空指令的修复。通过真实 Pi 编辑器模拟 `ModelRegistry` 内部运行时不兼容，确认只有模型选择器被拒绝，仍可编辑指令。实际 SDK 回归基线为 Pi 1.10.0，不代表验证过其他版本。

## 改写请求与单行状态

用包含「请求澄清」的临时 `Optimization.md` 和直接提问的草稿检查 `fauxProvider` 收到的请求：系统指令包含固定改写规则及个人原则，用户消息以 `Refine this prompt:` 标注原文，主会话历史和工具未传入。验证回填、无改动、待投递、撤回和窄窗口的状态行与快捷键提示。检查 Pi 原生 Loader 实际切换动画帧、压缩等待时保留动画、取消后显示静态状态、会话关闭后清除组件。离线测试验证请求结构，不验证真实模型的改写质量。

## Alt+O、Alt+Z 和快捷键设置

Pi 1.10.0、Node.js 24.22.2。使用隔离的 HOME、临时 Profile、内存 Session 和离线 `fauxProvider`，在 Linux 默认键位和模拟 WSL 键位下分别运行 `node --test --test-concurrency=2 test/*.test.ts`，各通过 38 项，TypeScript 严格检查通过。覆盖优化回填、提前投递、压缩等待、撤回、并发编辑、原生设置界面、快捷键冲突、即时切换和恢复默认值。

在独立 PTY、临时 socket 和 tmux 3.4 中，分别注入 Alt+O 和 Alt+Z 的传统 ESC 前缀、CSI-u 和 modifyOtherKeys 序列，窗格均收到 `1b 6f` 和 `1b 7a`。Pi 编辑器已验证这两种输入，无需松键事件。未实测 Windows 物理键盘或终端全局快捷键。当前用法见[插件说明](../../scripts/pi/pi-prompt-optimizer/README.md)。

## 早期版本记录（旧快捷键和恢复命令已变更）

源码：MyFlow `b905a9e` 上新增的 [pi-prompt-optimizer](../../scripts/pi/pi-prompt-optimizer/README.md) 工作树版本。Linux，Node.js 24.22.2，Pi 1.10.0，tmux 3.4。使用临时 Profile 和 pi-ai `fauxProvider`，未使用真实模型或个人凭据。

## 宿主边界

- `pi-agent-core/dist/agent.js` 的 `PendingMessageQueue` 只接受成品，`drain()` 按模式直接消费一条或全部。`pi-coding-agent/dist/core/agent-session.js` 的 `sendUserMessage()` 通过 `prompt()` 处理忙闲转换，扩展 API 不返回异步回执。插件在优化完成前仅持有一条草稿和投递方式，不在 Pi 队列写占位内容。
- `interactive-mode.js` 的撤回入口同时恢复会话队列与压缩队列；`ctx.hasPendingMessages()` 只反映前者。手动压缩期间 Pi 拒绝直接投递，`session_compact` 钩子全部返回后才解除限制。回归测试使用后置异步钩子延迟解锁，验证此时仍能撤回，解锁后仅交接一次。
- `pi-tui/dist/terminal.js` 请求 Kitty 键盘标志 7。独立 tmux 服务开启 `extended-keys on`，在 raw PTY 发送 `CSI >7u`、`CSI ?u`、`CSI c`，仅收到 DA `CSI ?1;2c`。`send-keys w Enter s Enter Up Enter Down Enter` 得到 `77 0d 73 0d 1b 5b 41 0d 1b 5b 42 0d`，无松键。F6/F7 得到 `CSI 17~` / `CSI 18~`。不能从普通连续输入可靠推断同时按下。

## 结果

在 `work/scripts/pi/pi-prompt-optimizer/` 运行，以下检查均以 0 退出：

- `npm test`：21 项通过，无跳过。独立文件并行，配置用例在独立临时目录并行；真实宿主交互用例共享会话。复制整个插件到仓库外，用 `PI_SDK` 指向安装版 `dist/index.js` 复跑，结果一致。
- 在临时目录使宿主依赖可解析后，以 TypeScript 5.9.3 运行 `tsc --strict --noEmit --skipLibCheck --target es2024 --module nodenext --allowImportingTsExtensions --types node extensions/index.ts test/*.ts`。
- `node ../../../../.github/scripts/check-plugin-lock.mjs .`、`node ../../../../.github/scripts/check-plugin-changelog.mjs .`。

另在临时 Profile 下 `pi install <本地插件目录>`，通过独立 tmux 服务启动离线 Pi CLI 和模拟 provider。实测 `/optimize test command` 回填、Ctrl+Z 恢复、F6 后 Alt+Enter 提前入队、保留新草稿、主模型收到优化正文、Alt+↑ 撤回后回填、F7 取消后原文保留。未覆盖真实付费 API、物理键盘、Kanata 实机映射、其他系统或完整 Kitty 终端；松键测试使用注入的协议序列。
