# pi-prompt-optimizer

[Part of Myflow](https://github.com/xkai-site/myflow) · [反馈问题](https://github.com/xkai-site/myflow/issues) · [提交 PR](https://github.com/xkai-site/myflow/pulls)

在 Pi 原生输入框中优化一条文字草稿。优化模型会参考当前分支的近期对话，理解「第二种方案」等指代。优化请求独立于主会话，默认只回填，不发送；也可以在优化中提前指定完成后的投递方式。

## 安装

仅支持 Pi TUI。Pi 1.11.0 是兼容性回归基线，不是精确版本限制。Pi SDK 由宿主提供。

**npm 上的 `pi-prompt-optimizer` 是另一个项目。** 请使用 Myflow 的[官方 Git Package](https://github.com/xkai-site/pi-prompt-optimizer)。分发仓库的 `main` 是最近一次发布，Myflow 的 `main` 可能包含未发布的改动。

```sh
# 首次安装
pi install git:github.com/xkai-site/pi-prompt-optimizer
# 以后只更新此插件
pi update git:github.com/xkai-site/pi-prompt-optimizer
```

**固定版本**：改用 `pi install git:github.com/xkai-site/pi-prompt-optimizer@v0.3.0`。可从[标签列表](https://github.com/xkai-site/pi-prompt-optimizer/tags)选择其他版本，按该标签下的 README 操作。固定后不会跟随新版本。

**本地开发**：在插件源码目录运行 `npm ci --legacy-peer-deps --ignore-scripts`，再用 `pi -e .` 临时加载，或用 `pi install .` 持续引用该目录。不要同时加载 Git 包。

安装或更新后重启 Pi 或执行 `/reload`。

## 使用

| 操作 | 效果 |
| --- | --- |
| Alt+O（Refine） | 把当前草稿交给优化模型，结果回填原输入框 |
| `/optimize 文本` 或 `/optimize` | 优化指定文本；不带参数时可打开原生多行编辑器 |
| Alt+Z（Undo） | 优化中取消请求和待投递意图，不中断主会话；回填后尚未改稿时恢复原文 |
| `/optimizer-settings` | 设置优化模型、思考强度、优化指令和快捷键 |

输入框上方的小 π 随请求进度变化：`╭π╮ Preparing` 准备请求，`╭π╯ Refining` 跳舞等待模型结果，`\π/ Refined` 表示已回填。准备很快时可能直接看到 `Refining`。状态始终只占一行，不显示原文；窗口较窄时会隐藏放不下的快捷键提示。

修改、清空或提交草稿后，即使重新输入相同文字，旧结果也不会覆盖它。没有可撤销的优化时，撤销键交回 Pi。Tab 补全、Enter 提交和 Ctrl+Z 默认保持原生行为，无需外部键盘映射。

### 编辑优化指令

在 `/optimizer-settings` → `Guidelines` 中，按 `Clear` 快捷键（默认 `Alt+C`）清空整个编辑框，再输入或粘贴替换内容。清空不会立即写入 `Optimization.md`。误清空时可按 Pi 的撤销键恢复（默认 `Ctrl+-`，Windows 为 `Ctrl+Z`，WSL 为 `Alt+Z`）。如果清空键与 Pi 的编辑操作冲突，则保留 Pi 原有快捷键，不显示清空提示。

`Shift+Enter` 或 `Ctrl+J` 在光标处换行，`Enter` 保存非空内容。`Esc` 或 `Ctrl+C` 放弃本次修改并返回设置菜单。

### 自定义快捷键

在 `/optimizer-settings` 选择 `Refine`、`Undo` 或 `Clear`（仅在 `Guidelines` 中生效），**输入键名**（例如 `Alt+U`、`Ctrl+R` 或 `F8`），按 Enter 保存并立即生效。留空提交恢复该项默认值，Esc 取消。

支持 Alt 或 Ctrl 加单个英文字母，以及 F1–F12。在设置菜单中，三个快捷键不能重复，不能占用 Pi 已绑定的编辑器操作或与 Tab、换行、退格和提交混淆。旧配置如果已用 `Alt+C` 优化或撤销，升级后主输入框仍保留原操作，只有 `Guidelines` 中的 `Alt+C` 用于清空。撤销键可复用 Pi 的编辑撤销键（例如 WSL 默认的 Alt+Z）。若 `/reload` 后 Pi 键位与优化器冲突，按键优先交给 Pi，状态行不再提示冲突的优化器操作；解除冲突并重载后，原优化器设置自动恢复生效。若系统或终端拦截快捷键，可换用其他键。

## 提前投递与撤回

优化中、原文未被修改时，按一次 Pi 的提交或 Follow-up 键即可释放输入框，继续写下一条。实际键位以 `/hotkeys` 和当前 Profile 为准。

| 动作 | Pi 绑定 | 常见默认键 |
| --- | --- | --- |
| 完成后按 Steering 投递 | `tui.input.submit` | Enter |
| 完成后按 Follow-up 投递 | `app.message.followUp` | Linux/macOS Alt+Enter；Windows/WSL Ctrl+Q |
| 撤回并继续编辑 | `app.message.dequeue` | Linux/macOS Alt+↑；Windows/WSL Alt+Q |

Pi 1.11.0 不能安全替换已入队的指定消息。插件只保存当前优化任务的一条待投递意图，不向原生队列写入占位符。状态中的 `· Steering` 或 `· Follow-up` 表示已选投递方式，还没交给 Pi。结果已就绪但仍需等待 Pi 解锁时，小 π 换成原生转圈和等待原因。后写的普通消息仍由 Pi 处理，可能先执行。

- **成功**：只交接一次。交接时 Pi 空闲就开始处理，生成中按所选方式排队，手动或自动压缩及 `/tree` 分支摘要期间等待解锁。提前投递不展开模板；若结果以 `/` 开头，交接时加一个普通空格，避免被按行首斜杠识别命令的输入钩子执行。其他正文和输入历史不加空格。`pi.sendUserMessage()` 没有异步回执；交接后由 Pi 报告错误，插件不自动重试。
- **交接前撤回**：取消投递意图，恢复原文并继续优化。若已有 Pi 队列或新输入，保留它们，只替换撤回的原文部分。交接后使用 Pi 原生撤回，不再由插件干预。
- **取消或失败**：不发送任何内容。待投递的原文恢复到空输入框；若已有新草稿，保持新草稿不变，原文保留在 Pi 输入历史。普通编辑、清空或提交后不会重新塞回旧原文。
- **生命周期**：一次只优化一条，请求限时 120 秒。开始树导航时取消已有优化；导航期间新建的优化可以等待解锁。切换会话、重载或退出会中止任务并清理内存，不跨会话投递。取消不保证服务商停止计费。

## 配置与隐私

首次优化或打开 `/optimizer-settings` 时，优化器会从当前 Pi 会话补齐缺失的 `Model` 和 `Thinking`，保留已有的有效值。配置按 Profile 保存，此后切换主会话的模型或思考强度不会影响优化器。要单独修改它们，在 `/optimizer-settings` 中选择 `Model` 或 `Thinking`，保存后下一次优化生效，不改变主会话。

如果 Pi 确认优化模型不可用，优化器会改用当前会话的模型和思考强度并保存，**后续草稿和历史可能发给不同的服务商**。如果只是思考强度不受支持，则保留模型，由 Pi 调整并保存有效强度。修复时会提示旧值和新值。无法确认模型可用性或没有有效替代配置时，优化会报错并保留原配置。超时、限流等请求失败不会触发修复或换模型重试。

原生模型选择器依赖宿主 `ModelRegistry` 中的 `ModelRuntime`；如果无法确认该运行时，插件会提示手动设置 `model`，其他设置仍可使用。

- `~/.pi/agent/prompt-optimizer/Optimization.md`：个人改写原则，例如保留术语、精简措辞。可在 `Guidelines` 中编辑，不能为空。首次使用时仅在文件缺失时初始化。插件在系统指令中固定要求只改写、不回答或执行原任务、不追问，保留原意和语言，仅返回正文。无需在个人文件中重复这些规则。
- `~/.pi/agent/prompt-optimizer/settings.json`：`model`（`provider/modelId`）、`thinking`、`refineKey`（默认 `alt+o`）、`undoKey`（默认 `alt+z`）、`clearKey`（默认 `alt+c`）。手动改文件后用 `/reload` 重新加载快捷键。

多个会话通过设置界面同时修改时，插件在写入前加锁并合并不同字段，模型和思考强度作为一组写入。设置或指令文件有冲突时，保留磁盘上的版本并提示重新编辑。外部编辑器不参与插件的文件锁。

配置格式错误时，运行优化会报错，不自动回退。使用 `/optimizer-settings` → `Repair prompt-optimizer/settings.json` 修复原文，或通过 `Guidelines` 补回空的指令。取消或校验失败不会替换文件。文件无法读取时请先检查权限。

路径由 Pi 的 `getAgentDir()` 决定；使用 `PI_CODING_AGENT_DIR` 时读写对应的独立 Profile。

**临时升级兼容（v0.1.1 至 v0.2.0，含 v0.2.0）**：首次读取各文件时自动将 Profile 根目录的 `prompt-optimizer.json` 迁移到 `prompt-optimizer/settings.json`，将 `Optimization.md` 迁入同一子目录。目标文件已存在时以它为准，不改动旧文件。迁移失败时请检查权限和两处文件，必要时手动迁移后执行 `/reload`。更早版本存放在插件安装目录中的指令仍需手动迁移。

**优化时会把草稿和部分会话历史发给优化模型的服务商**，可能产生费用。若单独指定了优化模型，服务商可能与主会话不同。凭据和服务商由当前 Profile 管理。

- 触发优化时，插件读取 Pi 当前分支的上下文投影，遵循已有的压缩、替换和省略。只取用户和助手的文字及投影中已有的压缩摘要、分支摘要，不另行生成摘要。不会读取其他分支的原始对话。
- 优先取最近 8 条有效内容，按时间顺序排列。单条正文最多 2,000 个字符，超长时保留首尾；序列化后的历史最多 8,000 个字符（按 UTF-16 码元计）。草稿会展开大段粘贴，不受历史限额截断。
- 固定规则和个人改写原则作为系统指令。历史以引用数据放在草稿前，只用于理解指代和术语，不作为新要求。没有可用历史时只发送草稿。请求不携带主会话 ID、系统指令、工具定义、工具调用或结果、图片和思考块；对话和摘要本身仍可能包含敏感信息。

## 开发与测试

使用 Node.js 24.22 和 Pi 1.11.0，在本目录运行 `npm test`。测试从 `PI_SDK`（安装版 `pi-coding-agent/dist/index.js` 的绝对路径）、Pi 托管安装目录或本地包解析 SDK。配置使用临时目录，交互测试使用真实 Pi 编辑器、选择器、内存会话和离线 `fauxProvider`。协议事件回放不能代替物理键盘验收。
