# pi-usage-openai

Pi 扩展：使用 Pi 原生 `openai-codex` 的订阅 OAuth 登录查询 ChatGPT / Codex 订阅用量。仅提供 `/usage-openai` 命令，不查询 OpenAI Platform API 用量或账单，也不注册模型、工具或登录流程。

## 安装

以 **Pi 1.8.0** 为兼容基线。远程机器可用 Pi 原生 Git Package 安装；以后用同一来源更新：

```sh
pi install git:github.com/xkai-site/pi-usage-openai
pi update git:github.com/xkai-site/pi-usage-openai
```

默认跟随分发仓库的 `main`；需要固定版本时，在安装来源末尾加标签（如 `@v0.1.0`）。安装或更新后重启 Pi 或执行 `/reload`。开发机保留原有本地方式即可，无需重复安装 Git 包。在本插件目录运行 PowerShell：

```powershell
pi install .
```

Pi 本地安装引用该源码目录，后续加载仍需保留此路径。已运行的 Pi 执行 `/reload`，或重启 Pi。

## 使用

1. 在当前 Pi Profile 中运行 `/login`，选择 `openai-codex` 并完成订阅 OAuth 登录。
2. 运行 `/usage-openai`。即使当前对话使用 Claude 或其他 Provider，也能查询，无需切换模型或推理等级。

从旧版升级后，不再需要安装或登录 Codex CLI，也不再使用 `CODEX_HOME` 或外部 Codex 凭据文件。登录、存储与按有效期续期均由 Pi 管理。额度接口若返回 401，插件不重试、不强制续期；请在 Pi 中通过 `/login` 重新登录 `openai-codex` 后再查询。

目前仅支持 `openai-codex` 的订阅 OAuth。新版 `openai` Provider 的 Sign in with ChatGPT 登录与现有额度接口的兼容性尚未验证；OpenAI Platform API Key 也不支持。插件不会回退到这些认证来源。

命令显示接口可识别的套餐、用量窗口及重置时间，不会发起模型生成请求，也不会输出原始响应或凭据。额度来自 `https://chatgpt.com/backend-api/wham/usage`，这是可能随上游变化的内部接口，不是 OpenAI 承诺长期支持的第三方 API，也不保证涵盖全部订阅额度。

## 开发与测试

在本插件目录使用 Node.js 24.22.1 执行 `npm test`。离线测试覆盖认证适配、额度解析、错误处理，以及会话关闭后停止进度动画并丢弃迟到的界面更新。不需要安装 Pi SDK 或编译。

宿主验证需 Git 和真实 Pi 1.8.0：将 `PI_SDK` 设为该安装的 `@earendil-works/pi-coding-agent/dist/index.js` 的绝对路径，再执行 `npm run test:host`。测试在临时 Profile 中安装并升级独立 Git 包，实际运行命令，用合成凭据和模拟网络验证 Pi 的认证解析、续期及落盘；另用不创建 Session 的 `ModelRuntime` 验证原生认证和独立模型请求。不使用真实账号或 Codex CLI 登录文件。

## 许可证

MIT，见 [LICENSE](LICENSE)。
