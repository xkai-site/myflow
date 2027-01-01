# pi-notification

[Part of Myflow](https://github.com/xkai-site/myflow) · [反馈问题](https://github.com/xkai-site/myflow/issues) · [提交 PR](https://github.com/xkai-site/myflow/pulls)

Pi 通知扩展，以 **Pi 1.11.0** 为兼容基线。

- **人类通知**：运行结束、工具失败、压缩失败或等待输入时，发送本机、Webhook 或邮件提醒。
- **消息 API**：独立的只读 HTTP 推送，供 Dashboard 和自动化接收结构化事件与状态快照，默认关闭。

## 安装与快速上手

**正式版**：使用[官方 Git Package](https://github.com/xkai-site/pi-notification)。分发仓库的 `main` 是最近一次发布，Myflow 的 `main` 可能包含[未发布的改动](CHANGELOG.md#unreleased)。

```sh
# 首次安装
pi install git:github.com/xkai-site/pi-notification
# 以后只更新此插件
pi update git:github.com/xkai-site/pi-notification
```

**固定版本**：改用 `pi install git:github.com/xkai-site/pi-notification@v0.3.0`。可从[标签列表](https://github.com/xkai-site/pi-notification/tags)选择其他版本，按该标签下的 README 操作。固定后不会跟随新版本。

**从 [v0.2.10](https://github.com/xkai-site/pi-notification/tree/v0.2.10) 升级**：首次加载前请[核对原 QQ 发件地址](#凭据属于授权目标不属于渠道-id)，旧授权码只绑定一个账号。除内置 `email` 外，邮箱渠道需明确选择服务商。旧对话若只记录了邮箱开启开关，请在 `/notify` 中核对账号后重新开启一次；明确关闭的选择仍然有效。

**本地开发**：在插件源码目录运行 `npm ci --omit=dev --legacy-peer-deps --ignore-scripts`，再用 `pi -e ./extensions/index.ts` 临时加载，或用 `pi install .` 持续引用该目录。不要同时加载 Git 包。

安装或更新后重启 Pi 或执行 `/reload`。项目级扩展需要项目已被信任。装好后默认只用本机提醒：执行完成和执行失败会提醒，等待输入默认关闭。

打开 `/notify` 进入通知设置。首页显示有效状态，并可直接操作：

1. **通知总开关**：暂停或恢复当前对话的通知。
2. **提醒时机**：执行完成、执行失败、等待输入。失败包含运行失败和上下文压缩失败。
3. **接收方式**：首页的渠道开关控制所有使用该渠道的提醒。用「邮箱通知」开启或关闭，用「邮箱管理」编辑地址、凭据或修复未使用的渠道；「统一接收选择」只编辑跟随统一设置的规则，不会打开邮箱配置。
4. **发送测试通知**：区分等待发送、发送中、未发送、服务已接受与发送失败；具体结果和诊断按需展开。
5. **更多设置**：通知内容、通知预览、免打扰、专业设置、状态与诊断。

普通修改立即用于**当前对话**。`Enter` 对开关执行切换，对页面入口执行进入，对操作项执行相应动作。普通列表不重复显示快捷键说明；在设置项按 `?` 查看详情，再按 `?` 查看完整操作帮助，也可通过「更多设置 → 操作帮助」进入。

有实际差异时，首页显示 **「保存为默认设置」** 入口、**「N 项更改」** 数量与当前对话修改标记；保存前核对具体项目及影响范围，默认选中取消。邮箱页同名入口只保存邮箱参数/开关与统一接收选择，不夹带提醒时机、隐私等其它修改。两者都使用一次原子稀疏写入；失败保留当前对话修改，不改默认文件。`Ctrl+S` 仍可单项保存。

数量只统计**当前值与默认设置不同的实际字段**，普通/逐规则入口去重；「执行失败」涉及两个开关，可能计为两项。撤销差异或保存成功后入口自然消失，不额外显示成功横幅。保存不删除同值的对话修改；详情 `a` 才取消它。其它已打开对话不立即改变，重读配置仍遵守原有对话修改。

| 操作 | 作用 |
|---|---|
| `↑↓` / `Enter` / `Esc` | 浏览、执行、返回；日常开关 Enter 原地切换 |
| `Space` | 快速切换开关 |
| `?` / `/` | 查看设置详情（详情中再按 `?` 打开操作帮助）/ 搜索界面可编辑的设置 |
| `Ctrl+S` | 把当前项**已生效的值**保存为以后默认，不保存悬停候选或整个页面 |
| `Ctrl+T` | 首页聚焦渠道时只测试该渠道；邮箱页只测试邮箱；逐规则页测试该规则的接收方式；首页「发送测试通知」及其它普通位置测试统一接收选择 |
| `Ctrl+R` | 重读配置 |
| `Ctrl+O` | 查看状态、投递统计与配置错误 |
| 详情中的 `a` / `d` | 使用默认设置 / 确认后恢复此项内置默认 |

测试会忽略重要程度、免打扰和频率限制，但**不绕过**强制静默、通知总开关、渠道开关或可用性检查；不会修改开关、路由或配置。

非 TUI 下 `/notify` 只打印状态，不打开设置或写盘；print/json 模式通过 stderr 回显，保持 stdout 干净。`--no-notify` 或 `PI_NOTIFY_DISABLE=1` 强制停止通知和消息 API 的所有外发，不改配置文件。

**终端自动恢复（OSC 7577）**：Pi 1.11.0 生成的恢复命令会保留会话、非默认 Profile 路径及 `-e` 等内置资源和限制参数，但不会保留插件自定义的 `--no-notify`。恢复命令不记录原 Pi 进程的环境变量，不能依赖 `PI_NOTIFY_DISABLE=1` 续用。恢复后的通知和消息 API 可能按配置重新外发。需要静默时，请手动恢复并显式传入 `--no-notify`，或确认恢复使用的专用 Profile 与对话覆盖均不会开启通知或消息 API。

## 配置

用户配置位于 `~/.pi/agent/pi-notification/config.json`（使用自定义 agent 目录时随之变化），不读取项目级通知配置。生效顺序为**内置默认 → 用户配置 → 本对话选择**，配置文件只写需要覆盖的字段：

```json
{
  "version": 1,
  "quietHours": { "enabled": true, "start": "23:00", "end": "08:00", "exceptLevels": ["error"] }
}
```

- `Enter` 的修改只影响本对话；同一会话 `/reload`、`/resume` 后保留，`/new`、`/fork` 不继承。邮箱的开启确认只对当时的[授权目标](#凭据属于授权目标不属于渠道-id)生效。
- `Ctrl+S` 只保存当前一项已生效的值：「执行失败」保存两个失败开关，「统一接收选择」只保存路由多选，不夹带渠道开关、邮箱地址、凭据或其他项的修改。路由新增了只在本对话中存在的账号时，请先保存该账号，或在首页一起保存。更改邮箱授权目标时，旧目标的开启状态不会自动转给新目标。
- 保存后仍保留本对话选择；详情中的 `a` 才取消该项的本对话修改。`d` 确认后删除同范围长期设置并取消本对话修改，不删除接收定义、地址或凭据。
- 恢复渠道开关前按最新默认设置计算目标；仅由关闭变为开启时，执行与正常开启相同的可用性检查。确认后提交时重新检查，缺少邮箱地址、授权码不可用或渠道不可用时不修改默认文件或本对话覆盖。关闭渠道不要求启用条件。恢复开关不会自动加入统一选择或改写逐规则路由。
- 手工或 Agent 编辑同一个 JSON 后按 `Ctrl+R` 或 `/reload` 生效；已修改的本对话项继续优先，并明确标识。
- 损坏的配置文件拒绝覆盖：通知降级为仅本机失败提醒，API 单独关闭。
- API 参数、Webhook URL 与认证 headers 只通过 JSON 配置，不进入本对话选择。

保存或恢复默认设置时，插件使用与配置文件同目录的 `config.json.lock` 锁目录，避免多个 Pi 进程互相覆盖。若提示配置正在写入，请稍后重试；插件不会自动清除锁。若进程异常退出后仍提示占用，**先确认所有可能写入该配置的进程均已退出**，再用 `rmdir` 删除空锁目录：

```sh
rmdir "$HOME/.pi/agent/pi-notification/config.json.lock"
```

自定义 agent 目录请使用对应路径。目录非空时不要递归删除，也不要删除 `config.json`。手工编辑器不遵守此锁，请勿与插件同时写入。

### 统一接收方式与规则

顶层 `channels` 默认 `["terminal"]`，每条规则默认 `channels: "inherit"`，表示跟随统一接收方式。

- 规则的显式数组是**单独设置**，`[]` 表示该类不发送。即使某个显式数组恰好与统一设置相同，也仍按单独设置处理，改统一选择不会覆盖它。
- 要让所有提醒跟随统一设置，在「更多设置 → 专业设置」明确确认「让所有提醒跟随统一接收方式」。该确认默认只改本对话，结果项 `Ctrl+S` 才长期保存；只改六条接收方式，不改开关或等级。
- 取消统一接收选择不会关闭逐规则例外仍在使用的渠道；彻底停用某渠道请直接关闭首页的渠道开关。统一接收选择在首页，逐规则设置位于「更多设置 → 专业设置」。
- 顶层 `channels` 与 `"inherit"` 是 version 1 的扩展：新版插件可读旧 JSON，旧插件不识别，使用新配置前请升级插件。

| 规则 | 默认 | 等级 | 说明 |
|---|---|---|---|
| `runCompleted` | 开启 | info | 最终运行完成；输出截断时改为 warning |
| `runFailed` | 开启 | error | 最终运行失败 |
| `runAborted` | 关闭 | info | 用户取消 |
| `toolFailed` | 开启 | warning | 默认并入运行结果；可设 `mode: "immediate"` 按 `threshold` 提醒 |
| `compactFailed` | 开启 | error | 压缩失败；主动取消不提醒 |
| `waitingForUser` | 关闭 | info | select / confirm / input / editor；不包含 custom |

完成判定使用最终 `agent_settled`：取消标记优先，否则读取最新 assistant 结果。自动重试和继续执行不作为独立完成通知；没有足够证据时为 unknown，默认不通知。completed 不保证业务目标成功。

### 常用参数

| 配置项 | 默认 | 用途 |
|---|---|---|
| `enabled` | true | 人类通知开关，不影响显式开启的 API |
| `channels` | ["terminal"] | 统一接收方式，可多选；与独立消息 API 无关 |
| `rules.*.channels` | "inherit" | 跟随统一选择，或显式自定义数组（`[]` 不投递） |
| `minLevel` | info | 最低通知等级：info / warning / error |
| `coalesce.windowMs` | 1500 | 同一运行的通知合并窗口 |
| `coalesce.cooldownMs` | 3000 | 同类通知的冷却时间 |
| `quietHours.enabled` | false | 本地时间免打扰，支持跨午夜；起止相同表示全天 |
| `content.mode` | `brief` | 通知内容：`brief` 简要 / `full` 完整（仅邮箱附全文） |
| `shutdownFlushMs` | 200 | 退出时通知与 API 共用的收尾预算 |

希望每次运行都提醒，就把 `coalesce.windowMs` 和 `coalesce.cooldownMs` 都设为 `0`。规则开启只表示通过筛选：还需通过等级、免打扰及频率限制，并有可用渠道。其余可靠性参数（工具失败策略与阈值、等待输入类型、超时/重试/并发/队列/熔断等）只在 JSON 中调整。完整默认值见 [`src/config.ts`](src/config.ts)，配置类型见 [`src/types.ts`](src/types.ts)。

人员 Webhook 和 SMTP 在独立的短时 Node 子进程中投递，Pi 的运行钩子不等待传输。无需迁移通知配置、凭据或接收端协议，终端提醒和机器 API 仍由 Pi 会话处理。退出只给 `shutdownFlushMs` 的收尾时间（包含子进程启动），冷启动可能用尽较短的预算；重载、切换会话或退出超时会丢弃旧待发队列并取消在途传输。投递是尽力而为，不做离线补发，接收方已收到的请求无法撤回。

人员通知的重试和熔断按渠道独立处理，不影响机器 API：

- Webhook 沿用 HTTP 传输层分类：网络错误、408、429 和 5xx 在 `delivery.timeoutMs` 总预算内最多额外重试 `delivery.maxRetries` 次。其它 4xx（如 401）和拒绝重定向不重试。网络错误重试仍可能重复送达。
- 人员外发单次投递超时、子进程中断未取得完成回执，或邮件交给 SMTP 传输库后无法确认是否被接受时，结果未知，不自动重发。邮件仍逐个尝试其他收件人；明确失败时的重试跳过已接受的收件人。若同一批有结果未知的收件人，整批停止重试。
- 默认连续 3 次投递失败后熔断，从最后一次失败起冷却 30 秒。到期只允许一次探测，不在探测内重试；成功恢复，失败重新冷却。日志 `delivery.attempts` 和测试回执统计实际渠道尝试次数（不是收件人数），熔断拦截为 0；仅真正开始重试时记录 `delivery_retry`。

### 通知内容

在 `/notify → 更多设置 → 通知内容` 选择模式，也可在用户配置中设置 `"content": { "mode": "brief" }`。同页「通知预览」跟随当前模式，只使用示例数据，不读取对话或发送通知。

本机通知、邮件主题和 Webhook 共用 `运行状态 [用时，成本] - 会话名称`，例如 `已完成 [2分35秒，$0.0246] - myflow`。未命名时用项目目录名；标题过长时按显示宽度只缩短名称。没有可靠的用时或成本就省略相应字段，两项都缺失时省略方括号。独立的等待输入、压缩失败事件不提供本次运行成本。

**成本口径**

- **Session Cost**（消息 API 的 `snapshot.sessionCostUsd`）是生成快照时 Pi 已记账的会话总成本，与 `/session` 使用相同口径：所有分支和压缩前的历史都保留，纳入助手消息、带 Usage 的工具结果、压缩和分支摘要，以及 Pi 1.8.0 引入的独立 Usage Entry（由 `pi.appendUsage()` 写入，不进入模型上下文）。`/reload`、`/resume` 从 Pi 恢复的记录读取，不从零重新累加。
- **Run Cost**（通知标题与消息 API 的 `costUsd`）是首次 `agent_start` 至最终 `agent_settled` 之间会话已入账的增量。自动重试、压缩恢复和同一逻辑运行的后续执行沿用同一基线；运行中通过 `/notify` 启用通知或通过 `Ctrl+R` 启用 API，也使用该基线。历史成本、首次 `agent_start` 之前的预压缩和运行外的手动压缩或分支摘要，不计入本次运行。
- 这是按**入账时点**计算的区间差值，不是按任务归因的账单。结算后才入账的 Usage 不回填已发送的结果；空闲时入账的费用只反映在后续会话快照中。若后台或上一轮费用恰在下一轮的采样区间入账，Pi 的记录不足以区分归属，该费用仍反映在该区间增量中。不会为了成本变化单独发送消息。
- 成功、失败和取消都按同一口径结算；没有新增费用时 API 保留已知的 `0`。未观察到开始、两次采样不全、会话总成本回退等情况省略 Run Cost，不用 `0` 代替未知值。不能读取有效总额时也省略 Session Cost，不影响运行状态判断或投递。

**通知正文**

- **简要（`brief`，默认）**：正常完成且无异常时正文为空。异常正文补充原因，错误文本先脱敏后限制为 200 个 Unicode 码点；工具失败只报次数，不罗列工具名。
- **完整（`full`）**：仅邮件正文增加「当前上下文已使用 42%」（示例，数据不可用或为 0% 时省略）与「Agent回复」，正文不重复主题。纯文本保留最终回复的原始 Markdown；HTML 按段落、标题、列表、代码块等排版；原始 HTML、图片、链接和表格保留源文本，不执行或主动加载外部资源。工具调用、工具结果和中间回复都不会被选中；失败、中止、最终回合无文本或无法确定时写明「没有最终回复。」。模型因输出上限而停止时，若有最终文本则完整转发**模型实际生成的部分**，标题标明「输出已截断」。

旧版六个内容字段读取时忽略，不会使配置降级，也**不会**把原先的摘录开关迁移成完整模式。下次保存或恢复用户默认值时清除旧字段，保留其它设置；历史会话覆盖在恢复时清理，新快照不再写入旧字段，不重写历史会话文件。

## 接收渠道

### 本机通知

自动选择 Windows toast、kitty OSC 99 或其它终端的 OSC 777。始终发送简要内容，标题尽量保留关键字段；实际可见宽度由终端或系统决定。Windows toast 超时且显示结果不明时，不重试以免重复弹出。macOS 不提供原生横幅。

非 TTY 默认不发本机通知，避免污染 print/json 的 stdout 或意外弹窗。显式指定 `PI_NOTIFY_CHANNEL=toast` 可在非 TTY 下使用系统通知，不写 stdout。

### 邮件服务商与多账号

`/notify → 邮箱管理 → 邮件服务商` 配置当前渠道，或用 **添加邮箱账号** 创建独立渠道。先选预置，再指定渠道 ID，例如 `work`。自定义 SMTP 用 `Tab` 切换字段，`↑↓` 切换 TLS 方式。新增或切换连接时渠道关闭，先核对服务器、发件地址、认证账号和收件人，再连接、开启并按 `Ctrl+T` 测试。首页每个邮箱都有单独的开关和管理入口。按 `Enter` 只在本对话生效；邮箱页批量保存只包含当前邮箱及统一接收选择，其中其他尚未保存的账号不会写入路由，仍留在本对话。跨账号的修改可在首页一起审查保存。删除渠道定义可编辑用户文件，断开凭据与删除定义是两件事。

| `transport.profile` | 服务器及连接 | 认证 |
|---|---|---|
| `qq`（内置默认） | `smtp.qq.com:465`，TLS | 完整发件地址和 [QQ 邮箱授权码](https://help.mail.qq.com/detail/106/985) |
| `163` | `smtp.163.com:465`，TLS | 完整发件地址和客户端授权码；在网页版「设置 → POP3/SMTP/IMAP」开启服务。[网易授权说明](https://help.mail.126.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac286624f309a1a7089) · [客户端设置参考](https://consumer.huawei.com/cn/support/content/zh-cn00406699/) |
| `custom` | DNS 主机名 `host`、整数 `port`（1–65535）、`security` 选 `tls` 或强制 `starttls` | `username` 可省略，默认等于 `from`，须有权使用发件地址。使用服务商签发的 SMTP 专用凭据 |

只有内置 `id=email` 的邮箱省略 `transport` 时默认使用 QQ。其他邮箱未指定 `transport` 时不投递，也不参与旧 QQ 凭据绑定；请在该账号的「邮件服务商」中明确选择目标后再开启。

预置不接受覆盖服务器、端口或用户名；自定义不允许明文、跳过证书校验、任意 Nodemailer 参数或 URL。所有邮箱沿用 1–128 位可打印非空格 ASCII 授权码限制。暂不支持 OAuth、API 或免认证中继。收件人用最多 50 个独立的邮箱地址，不写显示名或地址组；非法成员会使配置校验失败，并非部分发送。

示例：默认发往本机和工作邮箱，失败单独发往备用账号和中继。账号可以来自同一服务商；`id` 控制路由，`type: "email"` 选择邮件通知，`transport` 作为一个整体指定连接。

```json
{
  "version": 1,
  "channels": ["terminal", "work"],
  "rules": { "runFailed": { "channels": ["backup", "relay"] } },
  "providers": [
    { "id": "terminal", "type": "terminal", "enabled": true },
    { "id": "work", "type": "email", "enabled": true, "options": {
      "transport": { "type": "smtp", "profile": "163" },
      "from": "work@163.com", "to": ["team@example.org"] } },
    { "id": "backup", "type": "email", "enabled": true, "options": {
      "transport": { "type": "smtp", "profile": "163" },
      "from": "backup@163.com", "to": ["ops@example.org"] } },
    { "id": "relay", "type": "email", "enabled": true, "options": {
      "transport": { "type": "smtp", "profile": "custom", "host": "smtp.example.org",
        "port": 587, "security": "starttls", "username": "notifier" },
      "from": "alerts@example.org", "to": ["ops@example.org"] } }
  ]
}
```

#### 凭据属于授权目标，不属于渠道 ID

完整身份由协议、Profile、规范化主机名、端口、TLS 模式、认证用户名和发件地址决定。相同目标的不同路由共享凭据；更改其中任一身份字段不会转移旧码。在设置中更改发件地址、服务商或自定义 SMTP 授权目标后，需要重新开启邮箱，即使新目标已有凭据。单项保存或恢复默认值也不会沿用旧目标的开关；若同时改了多个身份字段，建议核对后在邮箱页一起保存。修改主题、收件人、路由或渠道 ID 不改变账号。更新或删除前请核对目标；如需管理原账号，请切回原连接参数。账号凭据不随配置保存、对话覆盖或默认值恢复而复制。

**恢复对话与重读配置：** 在本对话开启邮箱时，会话快照记录该渠道确认过的账号标识，不保存授权码。`Ctrl+R`、`/reload` 或恢复会话时，按默认配置和会话修改合成后的目标核对。目标不变时保留开启确认，收件人、主题等修改仍生效。目标不匹配时仅关闭该邮箱，状态与诊断会提示重新开启，不改默认文件；即使新账号已有凭据也不发送。明确关闭的会话开关不随目标变化而失效。

**旧对话升级：** 旧快照如果只记录了邮箱开关为 `true`，无法确认当时的目标，本对话中该邮箱保持关闭。请在 `/notify` 核对后重新开启一次。原有关闭选择、非邮箱开关和其他设置继续生效。未单独修改开关的邮箱仍跟随默认值，但会话参数若指向另一账号，不能沿用默认账号的开启状态。

**恢复异常：** 渠道 ID（如 `secretary`）是名称，不是凭据字段。邮箱参数里的明文凭据仍会被拒绝。会话邮箱与默认渠道同名但类型不同，或该邮箱的会话参数无效时，只关闭受影响的渠道，其他有效设置继续生效。请在 `/notify` 按 `Ctrl+O` 查看原因，核对渠道 ID 或参数后重读配置。

快照是完整记录，最新快照损坏时不会退回旧快照重新开启渠道。能识别的关闭选择仍保留；无法可靠读取会话或判断总开关时，关闭本对话通知，请核对后再开启。有效的空快照仍表示清除本对话修改、沿用默认设置。用户文件损坏而降级时，会话新增的邮箱也不会投递。以上处理不改写默认文件或历史会话。

- 填好发件地址后，在该邮箱「高级设置 → 凭据说明与诊断」查看专用变量 `PI_NOTIFY_SMTP_AUTH_<标识>`。标识是 `JSON.stringify(["smtp",profile,host,port,security,username,from])` 的 UTF-8 SHA-256 大写十六进制，**不包含授权码**。优先级：账号专用变量 → 仅旧 QQ 目标可用的兼容变量 → 此账号选定的存储。无效注入不回退。
- 原版只有一个不含账号信息的 QQ 槽。**升级前先核对原发件地址**。首次加载时优先绑定用户文件中 `id=email` 的 QQ 地址（即使已关闭），否则取文件中首个有地址的 QQ 渠道；没有文件地址时，在首次实际使用旧码或保存时绑定。旧码只能用于 `smtp.qq.com:465` 的隐式 TLS、用户名等于发件地址的 QQ 目标。系统账号 HOME 下 `.pi-notification-qq-account` 以独占创建保存非秘密的账号标识，不复制或删除旧码。多个系统用户、主机或未共享 HOME 的安装各自绑定；不要移除、替换该标识或将其与旧凭据分开恢复。绑定损坏时停止使用旧码。
- 新目标使用系统凭据库 `pi-notification.smtp` / `<标识>`，Linux 文件使用 `credentials/<标识>/{store,smtp}`，各自选源。授权码只在掩码输入或启动器取密时提供，不写入下面的 JSON 示例。

### QQ 邮箱

从 **首页 → 邮箱通知** 开始。已有完整配置时不再要求连接；缺少地址或凭据时只补缺项。若只想管理邮箱而不启用通知，请从 **首页 → 邮箱管理** 进入。

1. 首次连接在同一页填写发件 QQ 邮箱和授权码，`Tab` / `Shift+Tab` 切换。已有地址会预填。可以直接粘贴授权码，不会自动打开浏览器；如需生成，在 [QQ 邮箱](https://mail.qq.com/) 按「设置 → 账号与安全 → 安全设置 → 生成授权码」操作。用 `Ctrl+O` 请求打开邮箱，`Ctrl+G` 显示可复制的[官方帮助地址](https://help.mail.qq.com/detail/106/985)并请求打开。授权码不是登录密码。
2. 按 `Enter` 确认授权码。默认使用系统凭据库；已选本机文件则继续使用。**只有 Linux 在写入前明确识别到系统凭据服务不可用**时，才会额外显示「保存到 + 实际路径」，说明文件未加密，且默认取消。未确认不会写入凭据或切换存储方式。已连接但缺地址时，直接补地址，不用重新生成授权码。
3. 补齐收件地址（多个用逗号分隔）。如果是从开关进入，会继续开启操作：有已开启规则使用邮箱时直接开启；否则，若有规则跟随统一接收方式，默认选中取消，确认才一起开启邮箱并加入统一选择。独立规则不被覆盖。若所有规则都独立设置或全部关闭，按引导选择具体提醒，再返回开启。取消不会隐式开启。关闭立即停止邮箱通知，不删路由、地址或授权码。
4. **正常通知验证**：在「邮箱管理」查看实际接收提醒，运行相应任务，并检查收件箱及状态与诊断。显示「开启（未使用）」时选「设置接收方式」，不用重新连接或先关再开。「发送测试邮件」只验证当前邮箱投递链路，SMTP 接受既不代表已经到箱，也不代表正常提醒会发邮件。
5. 有邮箱相关待保存修改时，选择「保存为默认设置」并核对范围。授权码独立保存，不进入配置 JSON 或会话；也可以用 `Ctrl+S` 只保存当前地址或开关。

**更新与断开：** 「更新授权码」复用官方链接及掩码输入，不需要重填地址或重选存储。「断开连接」默认取消；确认后只删除当前选定存储中的授权码，影响同一系统用户的所有 Pi 对话，不撤销 QQ 端授权，也不改变通知开关或路由。

**启动环境提供授权码：** 有效注入时显示「已配置 · 由启动环境提供」，跳过凭据输入，可继续编辑地址、开关及测试。更新授权码需要修改 Pi 的启动环境并重启；无效注入也不会回退到本机存储。需要管理本机副本时，可显式进入「高级设置 → 管理本机授权码副本」，不会影响当前注入值。

**高级设置：** 查看当前存储及路径、删除选定存储中的本机副本，或查看凭据说明与诊断。Linux 可显式切换本机文件与系统凭据库，不自动复制、迁移或删除其他存储的凭据。主题前缀仍在专业设置中修改。

#### 平台与安全边界

系统库复用锁定版本 [`@napi-rs/keyring 2.1.0`](https://github.com/Brooooooklyn/keyring-node/tree/v2.1.0) 的原生后端，需要匹配的原生二进制。本机文件方式不加载原生模块、不实现加密算法或自建密钥文件。

| 环境 | 管理能力与限制 |
|---|---|
| Windows | 当前用户的 Windows Credential Manager；沿用原 service/account，不迁移或复制旧凭据 |
| macOS | 当前用户的 Keychain；解锁状态和系统访问授权决定能否读写 |
| Linux 桌面 | 明确使用可访问的 Secret Service，例如 GNOME Keyring、提供 Secret Service 的 KWallet；需要会话 D-Bus 和已解锁的凭据服务 |
| Linux Headless（含 SSH/tmux） | 可显式使用本机文件，无需桌面、D-Bus 或原生 keyring；也保留 Secret Service 与启动注入 |

旧 QQ 账号使用系统库时保留条目 `pi-notification.qq-smtp` / `authorization-code`。Linux 不退回临时 kernel keyutils。只有未设置或全空白的环境变量才使用选定的本机存储；任何非空注入都不读取本机凭据，除非用户显式管理本机副本。原生模块加载失败、锁定、权限或未知错误、选源异常及写入失败都不触发文件推荐或明文回退。

**Linux 本机文件：** 目录在系统账号 HOME 的 `.local/share/pi-notification/credentials/`，不随 Pi Profile、项目或环境中的 `HOME` 改变。目录权限 `0700`、文件 `0600`；`store` 保留选择，`qq-smtp` 保存授权码。选择以后无需解锁，正常重启后同一用户的新 Pi 自动取用；更新或删除后其他实例下次取用即感知。权限或格式异常时停止取用，不改选其他来源。文件未加密，权限不防同 UID 程序、root、离线磁盘或未加密备份；建议使用专用账号，并排除或加密备份。文件删除不擦除备份，也不撤销 QQ 端授权。

首次确认使用文件时，先保存并回读文件，再提交并校验 `store`。如果另一个 Pi 已更改选择，需重新打开连接流程。如果选源提交前失败，可能留下未启用的本机副本；若提交后无法确认持久化，界面会报告失败阶段和观察到的存储选择，不声称成功或回滚。短暂的 `store_busy` 可重试；若所有 Pi 均已退出且凭据目录仍有空的 `.store-lock`，通常是写入进程异常退出留下的锁目录，确认无人操作后可移除该空目录再重试。

**排障：** “原生 keyring 模块加载失败”检查插件安装、平台及匹配的原生二进制；“系统凭据服务不可用”检查同一用户的会话 D-Bus 与 Secret Service（或改用注入）；“凭据库未解锁”先解锁再重试。只有凭据库正常返回无条目才显示“未配置授权码”。不能确认原因时只报告失败阶段和未知原因，不将权限问题、解锁提示被取消或未知异常视为无条目。解锁或恢复服务后，可重读配置再试。操作反馈与诊断只使用插件生成的文案、原因码和阶段，不输出底层异常正文。

状态显示的是本地条件，不验证 QQ 端授权是否仍有效。授权码只为输入、凭据操作或发送进入进程内存，JavaScript 字符串不能保证物理清零。插件不把它写入配置、Session Overlay、日志、错误详情或布局快照。

#### Linux Headless：从启动环境注入

在**实际运行 Pi 的 SSH shell 或 tmux pane** 内，从已经配置的可信凭据管理器启动 Pi。交互式服务器可使用 [pass + GnuPG](https://www.passwordstore.org/)；把单行授权码用 `pass insert myflow/pi-notification/qq-smtp` 交互存入，使用终端型 pinentry。以下 Bash 启动示例不含授权码，取密失败或为空时不启动：

```bash
(
  set +x
  export GPG_TTY="$(tty)"
  code=$(pass show myflow/pi-notification/qq-smtp) || exit 1
  [[ $code =~ [^[:space:]] ]] || exit 1
  export PI_NOTIFY_QQ_SMTP_AUTH_CODE="$code"
  unset code
  exec pi
)
```

- 打开 `/notify → 邮箱管理`，确认「由启动环境提供」，填地址并开启总开关和邮箱渠道，再在邮箱页按 `Ctrl+T`。不用保存本机授权码或先改路由；常规提醒才需要在统一或逐规则路由中选中邮箱。SMTP 接受不等于实际到箱。
- 各实例用各自的启动器取密；无需设置 tmux 全局环境。重新 attach、`Ctrl+R`、`/reload` 均不会给正在运行的 Pi 注入新环境。轮换/移除后用新来源**重新启动每个实例**；若移除注入后不想用旧的本机副本，也要单独处理该副本。移除本地来源不等于 QQ 端撤销。服务器重启后，`pass` 的加密条目仍在，GPG 可能要求重新解锁。
- 无人值守可由部署使用 [systemd 加密 credentials](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#Credentials) 或已有托管密钥服务。若使用 systemd，unit 启动器从 `$CREDENTIALS_DIRECTORY` 读取指定条目并注入 Pi；插件不读取这个目录、不解锁和不保存外部凭据。重启恢复取决于部署的机器或服务身份。
- 环境变量不是进程内安全隔离。Pi、同进程扩展和继承环境的子进程可能读取它。限制插件、子进程与进程转储的访问，按实例最小授权；不要把授权码放入命令参数、历史、shell 启动文件、tmux 全局环境、仓库或可共享日志。若部署禁止凭据进入进程环境，请使用系统库或另行评估宿主适配，不使用明文文件回退。

| 操作入口 | 是否改渠道开关 | 是否改路由 |
|---|---|---|
| 首页及邮箱管理页的邮箱开关 | 是，开启时检查地址与凭据；关闭始终允许 | 仅在确认后加入统一选择，不改独立规则 |
| 填地址、获取/保存/更新/删除授权码 | 否 | 否 |
| 统一接收选择 | 否 | 只改顶层 `channels` |
| 逐规则接收 | 否 | 只改该规则的 `channels` |
| 使用默认值、恢复内置默认 | 只恢复所选项；恢复邮箱内置开关为关闭 | 只在所选项是路由时修改 |
| 配置重新加载 | 按文件及会话覆盖重新求值；新开启邮箱同样检查前置条件，缺项不启用并提示 | 仅应用显式配置，不因授权/测试失败改写 |

启动或重新加载时，文件中声明开启但缺少前置条件的邮箱不会在当前实例启用，并明确提示；文件声明和路由不被改写。运行中已开启的邮箱若丢失凭据，投递前校验阻止发送并报告不可用；重新开启、使用默认和重新加载不能绕过检查。启用检查只在本地检查配置与凭据状态，不连接 SMTP 验证 QQ 端授权是否已撤销。自定义邮箱渠道也会拒绝整个不合法的收件人列表，不会只向其中的有效地址投递。内容模式不改变通知规则、路由、去重、重试或逐收件人接受记账。

#### 模块边界

```mermaid
flowchart LR
  Pi[Pi hooks] --> Runtime --> Lifecycle
  Lifecycle --> Rules[规则 / 费用 / 路由]
  Lifecycle --> API[独立机器 API]
  Rules --> Admission[受理与窗口] --> Service[队列与并发]
  Service --> Channels[渠道代次 / 全文许可] --> Reliability[熔断 / 重试 / 截止时间]
  Reliability --> Local[本机与调试]
  Reliability --> Worker[每次尝试独立 Worker]
  Worker --> Webhook
  Worker --> Email[Email 内容与逐收件人回执] --> SMTP
  Worker --> Target[Profile 与授权目标] --> Credentials[凭据源] --> SMTP
  TUI --> Actions[设置事务] --> Config[声明与运行快照]
  Actions --> Target
  Config --> Runtime
  Config --> Channels
```

`providers/catalog.ts` 集中内置渠道创建、校验和全文能力。`effective-config.ts` 在声明上叠加临时限制，`submission-policy.ts` 只在成功入队后提交窗口。`delivery-channels.ts` 按渠道定义值保留正常实例及熔断状态，重读配置时重新评估临时降级的渠道；定义更改、关闭或移除即取消对应在途工作，恢复旧值也不会复活旧请求。撤销全文许可会取消在途全文并阻止重试，未开始的请求只发简要。已经被接收的外部操作无法撤回。

`delivery-worker.ts` 独立加载 `mail/sender.ts`，校验声明并解析目标，按同一目标装配 `infrastructure/mail-accounts.ts` 和 `mail/smtp.ts`，不接收主进程的凭据对象。`providers/email.ts` 通过 `MailSender` 逐地址发送，接受回执经 IPC 返回，在重试时跳过已接受地址。新增同协议、同认证方式的预置只需在 `mail/profiles.ts` 的 `mailProfiles` 增加 `{ id, label, preset: { host, port, security } }`，再补文档与独立 Worker 测试；若协议不同，再扩展目标解析、凭据身份与 `MailSender` 工厂。

- `src/mail/credentials.ts`：有效凭据解析与本机管理分离，仅依赖注入的环境读取函数和 `CredentialStore`（`check/get/set/delete`）；不依赖 Pi、TUI 或文件系统。其它宿主可显式注入自己的存储适配器，Pi 用户配置不包含后端选择项。
- `src/infrastructure/keyring.ts`：按需加载的原生适配器，Linux 固定 Secret Service，在原生边界归类已知异常。
- `src/infrastructure/file-credentials.ts`：Linux 用户级存储方式及本机文件，负责路径、权限、有界读取和原子持久化；SMTP 不感知存储后端。
- `src/settings-actions.ts` / `src/channels.ts`：通用设置操作、启用检查和就绪状态，消费结构化凭据状态；浏览器能力可由宿主注入，无能力时展示可复制的官方 URL。
- `src/ui.ts` / `src/ui-secret.ts`：Pi TUI 展示与屏蔽明文输入。`src/commands.ts` / `extensions/index.ts`：Pi 宿主适配和依赖装配；同一个凭据核心同时注入设置与 SMTP 发送器。

邮件发送纯文本和轻量 HTML；主题与通知标题一致（可加前缀）。主题、纯文本和 HTML 合计超过 1 MiB UTF-8（MIME 编码前的资源上限）时，整封邮件不发送，投递诊断会明确显示超限，不发送截断的「全文」。SMTP 接受不保证进入收件箱。只接收邮件时，可关闭首页的本机通知，逐规则例外也不会继续向本机发送；原路由仍保留。

以下字段位于配置区（不含授权码），Agent 也可直接编辑；`channels` 与规则里的 `"inherit"` 写法与界面一致：

```json
{
  "version": 1,
  "channels": ["terminal", "email"],
  "providers": [{
    "id": "email", "type": "email", "enabled": true,
    "options": { "from": "sender@qq.com", "to": ["reader@example.com"] }
  }],
  "rules": { "runFailed": { "channels": "inherit", "level": "error" } }
}
```

### Webhook v1（通知）

Webhook 保留 v1 字段与投递契约，发送经过规则筛选的简要标题与正文；即使选择 `full`，也不附上下文使用率或回复原文。`title` / `body` 是展示文案，自动化请使用 `event`、`level` 等结构化字段。Webhook 与下方消息 API 是不同契约。

人类 Webhook 子进程使用与 Pi 1.11.0 相同的 Undici 环境代理，不依赖 Node 的 `--use-env-proxy`，兼容 Node.js 22.19.0。使用 Pi 已生效的 HTTP(S) 代理地址（包括 `httpProxy` 或 `HTTP_PROXY` / `HTTPS_PROXY`）；Pi 安装代理后修改这些环境变量，不会改变已生效的地址。`NO_PROXY` 按投递时的值及 Undici 规则处理，包括主机名、IP、可选端口和 `*`，同时支持小写变量。子进程沿用 Node CA 来源、TLS 版本及 cipher list 启动选项。`NODE_EXTRA_CA_CERTS` 须为绝对路径且能成功加载。如果代理、启动选项或额外 CA 无法继承，则不发送，不回退直连。不执行 `--require`、`--import` 或自定义 loader；使用这些启动选项的宿主须改用受支持的 Node 设置才能发送人类 Webhook。自定义进程内 `fetch` / dispatcher 不属于子进程传输配置。机器 API 仍使用 Pi 会话自身的 HTTP 设置。

```json
{
  "version": 1,
  "providers": [
    { "id": "terminal", "type": "terminal", "enabled": true, "options": {} },
    {
      "id": "hook",
      "type": "webhook",
      "enabled": true,
      "options": { "url": "https://example.com/notify", "secretEnv": "PI_NOTIFY_WEBHOOK_SECRET" }
    }
  ],
  "rules": {
    "runCompleted": { "channels": ["terminal", "hook"] },
    "runFailed": { "channels": ["terminal", "hook"] }
  }
}
```

启动 Pi 前设置 `PI_NOTIFY_WEBHOOK_SECRET`：配置只保存环境变量名，不保存密钥。`options.headers` 可加认证头，但不能覆盖保留头。

POST 载荷示例：

```json
{
  "source": "pi-notification",
  "version": 1,
  "event": "run_failed",
  "level": "error",
  "title": "运行失败 [1秒，$0.0246] - myflow",
  "body": "失败原因：provider error",
  "dedupeKey": "<sessionId>:<runId>:run_failed",
  "sessionId": "…",
  "runId": "…",
  "durationMs": 1200,
  "at": 1700000000000
}
```

请求头为 `X-Pi-Notify-Event` 和可选 `X-Pi-Notify-Signature: sha256=<hex>`，签名方式与消息 API 相同（原始 body 的 HMAC-SHA256）。

## 消息 API（Dashboard / 自动化）

### 开启

```json
{
  "version": 1,
  "enabled": false,
  "api": {
    "enabled": true,
    "url": "https://dashboard.example.com/pi/messages",
    "secretEnv": "PI_MESSAGE_SECRET"
  }
}
```

启动前设置 `PI_MESSAGE_SECRET`，重读配置后生效。上面的 `enabled: false` 只关闭人类通知；API 不受通知规则、免打扰或频率限制。

| API 参数 | 默认 | 说明 |
|---|---|---|
| `enabled` | false | 独立输出开关 |
| `url` | 空 | 单个 HTTP(S) POST 地址 |
| `secretEnv` | 空 | HMAC 密钥的环境变量名；为空时无签名 |
| `headers` | `{}` | 附加认证头，不得覆盖保留头 |
| `includeLabels` | false | 是否包含清洗、限长的会话名/项目短标签 |
| `timeoutMs` | 5000 | 单条投递总预算，含重试；1–120000ms |
| `maxRetries` | 1 | 额外重试次数；0–10 |
| `queueLimit` | 100 | 等待队列上限；1–1000 |

### 接收契约

每条事件是一个独立 POST，`Content-Type: application/json; charset=utf-8`，携带**事件后的完整快照**：

```json
{
  "source": "pi-notification",
  "schemaVersion": 1,
  "type": "run.settled",
  "eventId": "stream-uuid:3",
  "streamId": "stream-uuid",
  "seq": 3,
  "sessionId": "session-uuid",
  "runId": "stream-uuid-1",
  "occurredAt": 1700000001000,
  "data": { "runId": "stream-uuid-1", "status": "completed", "stopReason": "stop", "toolFailures": [] },
  "snapshot": {
    "state": "done",
    "prompts": [],
    "lastRun": { "runId": "stream-uuid-1", "status": "completed", "startObserved": true, "durationMs": 1000 }
  }
}
```

| 事件 | 含义 |
|---|---|
| `session.started` / `session.updated` / `session.ended` | 会话开始、标签更新或结束；started 声明观察覆盖范围 |
| `run.started` / `run.settled` | 逻辑运行开始/最终结果 |
| `tool.failed` | 工具失败及计数 |
| `compaction.started` / `compaction.settled` | 压缩操作开始/结果；可能只有 settled |
| `prompt.opened` / `prompt.closed` | 可观察的输入对话打开/关闭 |
| `state.snapshot` | 当前状态，例如重新开启 API 或切换端点后 |

- run 结果为 `completed | failed | aborted | unknown`；`length` 表示截断，unknown 不当作成功。快照状态为 `idle | working | blocked | done | error | unknown`。
- 未观察到开始时 `startObserved=false`，不提供开始时间、耗时或 `costUsd`。`costUsd` 是已结算的区间增量；`snapshot.sessionCostUsd` 是该快照时的 Pi 会话总成本，两者均可省略。
- 非 agent 操作使用 `operationId` / `promptId`，不伪造 runId。不发送输入、助手回复、工具参数/结果、压缩内容或完整 cwd；标签默认关闭，错误说明限长并脱敏。完整字段见 [`src/types.ts`](src/types.ts)。

### 签名、去重与顺序

请求头：`X-Pi-Message-Event`、`X-Pi-Message-Id`、可选 `X-Pi-Message-Signature: sha256=<hex>`。接收端应限制 body 大小，校验 schema 和签名后返回 2xx。签名使用**实际 UTF-8 body 字节**，不可 parse 后重新序列化：

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(rawBody, signature, secret) {
  if (!secret || !/^sha256=[a-f0-9]{64}$/.test(signature ?? "")) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}
```

- 使用 `eventId` 做幂等；2xx 只表示接受消息，不代表自动化动作完成。
- `seq` 只在同一 `streamId` 内递增；重复或迟到消息不能覆盖较新快照，**不能跨 stream 比较 seq**。runtime 重建时 streamId 改变，建立新流后拒绝已退休旧流的迟到消息；用 sessionId/runId 关联任务。

### 投递与覆盖限制

- **Best-effort**：有界 FIFO；网络错误、408、429、5xx 可有限重试，普通永久 4xx 不重试。重试保持相同 body 和 ID，但可能重复或丢失。
- 队列满时丢最旧的未发送事件，seq 可缺号；没有离线补发、重启重放或 exactly-once 保证。
- 端点或安全参数改变时取消旧请求/队列，重新开启或切换后发送当前快照；已被接收的请求不能撤回。reload/new/resume/fork 立即丢弃旧实例，`session.ended` 不保证送达。
- **无心跳、无控制接口**：Dashboard 应显示最后更新时间，不能据此宣称进程仍存活。仅覆盖公共扩展事件：登录/auth、部分内部对话、纯命令和后台子任务不完整可观察；custom 不视为等待输入。

## 安全与排障

HTTP 输出仅支持 http/https，拒绝内嵌 URL 凭据和重定向。配置指定 secretEnv 后，缺失密钥会拒绝发送，不会降级为无签名。公网推荐 HTTPS + HMAC，并限制接收端访问与留存。

人类通知包含会话名或项目目录名；不希望外传时，勿将通知路由到外部渠道。最终回复可能含文件内容、凭据或其它敏感信息，仅在明确选择 `full` 后经已启用并选中的邮箱发送；不会进入本机通知、Webhook、诊断日志或机器 API。切回简要后，尚未开始投递的通知不再发送全文；已开始发送的邮件无法撤回。错误脱敏无法保证识别所有敏感文本，请限制接收端访问与留存。

| 环境变量 | 用途 |
|---|---|
| `PI_NOTIFY_DISABLE=1` | 强制停止所有外发 |
| `PI_NOTIFY_CHANNEL` | 本机机制：auto / osc777 / osc99 / toast / off；off 不影响 HTTP 或邮件 |
| `PI_NOTIFY_QQ_SMTP_AUTH_CODE` | 仅绑定的旧 QQ 账号使用的兼容注入 |
| `PI_NOTIFY_SMTP_AUTH_<标识>` | 指定邮件授权目标的注入，优先于兼容变量和本机存储 |
| `PI_NOTIFY_WEBHOOK_SECRET` / `PI_MESSAGE_SECRET` | 示例使用的签名密钥名，可通过 secretEnv 自定义 |
| `PI_NOTIFY_LOG_FILE` | 启用 JSONL 诊断日志 |
| `PI_NOTIFY_DEBUG=1` | 将人类可读日志输出到 stderr |

未收到提醒时先按 `Ctrl+T` 测试：反馈会区分未发送及原因、排队、发送中、已提交给接收服务、失败，多个接收方式分别报告。终端/系统接口、SMTP 与 HTTP 的接受都**不等于**实际看到或到箱，需自行确认。再用 `Ctrl+O` 查看当前阻断原因和下一步，技术统计在后面的诊断详情。

## 开发与测试

在本插件目录执行：

```sh
npm ci --legacy-peer-deps --ignore-scripts
npm run test:api          # 消息 API 专项（全部用例）
npm run test:unit         # 配置、状态、渠道及 SDK 定位等轻量测试
npm run test:unit:serial  # 同一组轻量测试，每次只运行一个文件
npm run test:integration  # UI、真实 SDK 生命周期、真实 CLI 和回环 SMTP
npm test                  # 轻量组通过后再运行集成组
```

测试使用 Node.js 24.22.2 验证。轻量组使用开发依赖中的 Pi TUI 1.11.0 宽度工具；集成组使用本机 Pi 1.11.0 SDK/CLI 及其依赖。

Node 原生测试运行器按文件名发现测试：`test/*.test.{ts,mjs}` 为轻量组（含 SDK 定位和投递子进程，最多 4 个文件进程），`test/*.integration.{ts,mjs}` 为集成组（最多 2 个文件进程）。文件内的用例、Session 和 CLI 启停仍保序。排查资源竞争可用 `test:unit:serial`；局部修改可先跑下表对应专项。

CLI 冒烟不允许设置 `PI_SKIP_CLI`，设置后直接报错。旧环境变量 `PI_MESSAGE_TEST_FILTER` 与 `PI_NOTIFY_UPDATE_LAYOUTS` 不再生效。只想筛选消息 API 用例时，显式运行 `npm run test:api:filter -- "^真实 HTTP"`，按名称正则匹配，匹配不到则失败。只有 `npm run test:ui:update` 会更新布局快照；有意更新时请审查快照差异，再运行 `npm run test:ui` 验证。

验收时建议将环境变量 `PI_SDK` 设为目标安装的 `pi-coding-agent/dist/index.js` 绝对路径，SDK 测试与 CLI 冒烟就会使用同一安装；也可在单个脚本后通过 `--` 传入 SDK 路径。`PI_BIN` 用于选择启动器，不与 `PI_SDK` 或 SDK 路径参数同时指定。如果 PATH 或 `PI_BIN` 选中的启动器没有可确认归属的 SDK，CLI 测试直接用该启动器，SDK 测试则报错，不会转用另一份托管安装。日志记录实际执行的 SDK、CLI 入口及版本。Git Bash 运行宿主测试时另设 `MSYS_NO_PATHCONV=1`。

| npm 脚本 | 用途 |
| --- | --- |
| `test:credentials` | 纯核心与原生边界模拟：跨平台、无服务、读写删失败、优先级、脱敏和状态失效 |
| `test:routing` | 统一与独立接收方式、显式测试筛选 |
| `test:config` / `test:patch` | 配置校验、旧字段兼容、单项保存与恢复 |
| `test:content` | 内容模式、标题、事件文案和回复排版 |
| `test:registry` / `test:lifecycle` | 渠道注册、日志清洗、运行状态 |
| `test:terminal` / `test:service` | 本机通知、合并、冷却、队列与取消 |
| `test:webhook` / `test:api` / `test:email` | 签名、消息序列、回环 HTTP 与模拟邮件 |
| `test:sdk-path` | 临时多安装布局：确认不串用其他安装的 SDK/CLI |
| 轻量组中的 `test/delivery-process.test.ts` | 真实子进程验证代理失败后不直连、回环白名单、取消、HTTP 重试分类与尝试次数；模拟 SMTP 验证原始地址列表校验、重试跳过已接受的收件人及回执丢失时不重发 |
| `node --test test/smtp.integration.mjs` | 真实 Nodemailer 连接回环 SMTP，使用虚拟凭据和仅限该测试进程信任的自签名证书，验证 TLS、强制 STARTTLS、回执、超时与取消 |
| `test:ui` | 使用真实 Pi TUI `Input` 和 `SelectList` 验证键盘操作、焦点与布局 |
| `test:host` | 使用真实 SDK 验证 `/notify` 自定义界面接线、会话钩子及独立 Usage Entry 对运行/会话成本的影响 |
| `test:cli` | 使用真实 CLI 验证插件加载、命令派发、`--no-notify` 静默及 print/JSON 输出 |

测试使用临时目录、假模型/SMTP/凭据库与回环 HTTP，不修改真实用户配置、不读真实授权码，不发送真实邮件或系统通知。`test:ui` 从配置、启用到假 SMTP 验证外部注入，`test:cli` 另用真实 Pi 加载插件、查询来源并跑一次规则投递；这两条路径都拒绝访问本机凭据库。`test:credentials` 在 Linux 另使用真实文件系统和并发 Node 进程验证选源、权限、更新和删除；其他平台跳过这部分。原生错误分类使用受控信号，不替代在真实系统凭据服务上的验收；真实到箱需另行获得许可。发布 CI 在 Windows、macOS 和 Ubuntu 复用这些测试，不要求部署 pass、GPG、tmux 或 systemd。

## 许可证

MIT，见 [LICENSE](LICENSE)。
