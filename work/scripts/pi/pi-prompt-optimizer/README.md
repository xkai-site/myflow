# pi-prompt-optimizer

在 Pi 原生输入框中优化一条文字草稿。优化请求独立于主会话。默认只回填，不发送；也可以在优化中提前指定完成后的投递方式。

## 使用

仅支持 Pi TUI。Pi 1.10.0 是兼容性回归基线，不是精确版本限制。使用本地源码时，进入本目录运行 `npm ci --legacy-peer-deps --ignore-scripts` 安装依赖，再用 `pi -e .` 临时加载，或用 `pi install "$PWD"` 安装本地包后重新加载 Pi。Pi SDK 由宿主提供。

| 操作 | 效果 |
| --- | --- |
| Alt+O（Refine） | 把当前草稿交给优化模型，结果回填原输入框 |
| `/optimize 文本` 或 `/optimize` | 优化指定文本；不带参数时可打开原生多行编辑器 |
| Alt+Z（Undo） | 优化中取消请求和待投递意图；回填后尚未改稿时恢复原文 |
| `/optimize-cancel` | 取消尚未完成的优化，不中断主会话 |
| `/optimizer-settings` | 设置优化模型、思考强度、优化指令和快捷键 |

修改、清空或提交草稿后，即使重新输入相同文字，旧结果也不会覆盖它。没有可撤销的优化时，撤销键交回 Pi。Tab 补全、Enter 提交和 Ctrl+Z 默认保持原生行为，无需外部键盘映射。

### 自定义快捷键

在 `/optimizer-settings` 选择 `Refine` 或 `Undo`，**输入键名**（例如 `Alt+U`、`Ctrl+R` 或 `F8`），按 Enter 保存并立即生效。留空提交恢复该项默认值，Esc 取消。

支持 Alt 或 Ctrl 加单个英文字母，以及 F1–F12。两个键不能相同，不能占用 Pi 已绑定的主编辑器操作或与 Tab、换行、退格和提交混淆。撤销键可复用 Pi 的编辑撤销键（例如 WSL 默认的 Alt+Z）。若 `/reload` 后 Pi 键位与优化器冲突，按键优先交给 Pi；解除冲突并重载后，原优化器设置自动恢复生效。若系统或终端拦截快捷键，可换用其他键。

## 提前投递与撤回

优化中、原文未被修改时，按一次 Pi 的提交或 Follow-up 键即可释放输入框，继续写下一条。实际键位以 `/hotkeys` 和当前 Profile 为准。

| 动作 | Pi 绑定 | 常见默认键 |
| --- | --- | --- |
| 完成后按 Steering 投递 | `tui.input.submit` | Enter |
| 完成后按 Follow-up 投递 | `app.message.followUp` | Linux/macOS Alt+Enter；Windows/WSL Ctrl+Q |
| 撤回并继续编辑 | `app.message.dequeue` | Linux/macOS Alt+↑；Windows/WSL Alt+Q |

Pi 1.10.0 不能安全替换已入队的指定消息。插件只保存当前优化任务的一条待投递意图，不向原生队列写入占位符。`Refining · Steering` 或 `Refining · Follow-up` 表示已选投递方式，还没交给 Pi。优化中和等待压缩或树导航解锁期间，单行状态前显示 Pi 原生动画；结束后显示静态结果。状态栏不显示原文，窄窗口会隐藏放不下的快捷键提示。后写的普通消息仍由 Pi 处理，可能先执行。

- **成功**：只交接一次。交接时 Pi 空闲就开始处理，生成中按所选方式排队，手动或自动压缩及 `/tree` 分支摘要期间等待解锁。提前投递不展开模板；若结果以 `/` 开头，交接时加一个普通空格，避免被按行首斜杠识别命令的输入钩子执行。其他正文和输入历史不加空格。`pi.sendUserMessage()` 没有异步回执；交接后由 Pi 报告错误，插件不自动重试。
- **交接前撤回**：取消投递意图，恢复原文并继续优化。若已有 Pi 队列或新输入，保留它们，只替换撤回的原文部分。交接后使用 Pi 原生撤回，不再由插件干预。
- **取消或失败**：不发送任何内容。待投递的原文恢复到空输入框；若已有新草稿，保持新草稿不变，原文保留在 Pi 输入历史。普通编辑、清空或提交后不会重新塞回旧原文。
- **生命周期**：一次只优化一条，请求限时 120 秒。开始树导航时取消已有优化；导航期间新建的优化可以等待解锁。切换会话、重载或退出会中止任务并清理内存，不跨会话投递。取消不保证服务商停止计费。

## 配置与隐私

用 `/optimizer-settings` 打开设置，修改后立即保存，下一次优化生效。选择模型和思考强度不会切换当前 Pi Session 的模型或思考强度。原生模型选择器依赖宿主 `ModelRegistry` 中的 `ModelRuntime`；如果无法确认该运行时，插件会提示手动设置 `model`，其他设置仍可使用。

- `~/.pi/agent/prompt-optimizer/Optimization.md`：个人改写原则，例如保留术语、精简措辞。可在 `Guidelines` 中编辑，不能为空。首次使用时仅在文件缺失时初始化。插件在系统指令中固定要求只改写、不回答或执行原任务、不追问，保留原意和语言，仅返回正文。无需在个人文件中重复这些规则。
- `~/.pi/agent/prompt-optimizer/settings.json`：可选字段 `model`（`provider/modelId`）、`thinking`、`refineKey`（默认 `alt+o`）、`undoKey`（默认 `alt+z`）。默认跟随主会话模型，思考强度默认 `off`，按实际模型能力调整。手动改文件后用 `/reload` 重新加载快捷键。

多个会话通过设置界面同时修改时，插件在写入前加锁并合并不同字段。同一字段或指令文件有冲突时，保留磁盘上的版本并提示重新编辑。外部编辑器不参与插件的文件锁。

配置格式错误时，运行优化会报错，不自动回退。使用 `/optimizer-settings` → `Repair prompt-optimizer/settings.json` 修复原文，或通过 `Guidelines` 补回空的指令。取消或校验失败不会替换文件。文件无法读取时请先检查权限。

路径由 Pi 的 `getAgentDir()` 决定；使用 `PI_CODING_AGENT_DIR` 时读写对应的独立 Profile。

**临时升级兼容（v0.1.1 至 v0.2.0，含 v0.2.0）**：首次读取各文件时自动将 Profile 根目录的 `prompt-optimizer.json` 迁移到 `prompt-optimizer/settings.json`，将 `Optimization.md` 迁入同一子目录。目标文件已存在时以它为准，不改动旧文件。迁移失败时请检查权限和两处文件，必要时手动迁移后执行 `/reload`。更早版本存放在插件安装目录中的指令仍需手动迁移。

每次优化将固定规则和个人改写原则作为系统指令，将 `Refine this prompt:` 和展开大段粘贴后的原文作为独立的用户消息，不带 Session ID、历史、工具或项目指令。凭据和服务商由当前 Profile 管理。优化会向模型服务商传输原文，可能产生费用。

## 开发与测试

使用 Node.js 24.22 和 Pi 1.10.0，在本目录运行 `npm test`。测试从 `PI_SDK`（安装版 `pi-coding-agent/dist/index.js` 的绝对路径）、Pi 托管安装目录或本地包解析 SDK。配置使用临时目录，交互测试使用真实 Pi 编辑器、选择器、内存会话和离线 `fauxProvider`。协议事件回放不能代替物理键盘验收。
