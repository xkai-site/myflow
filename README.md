# myflow

Myflow 集中维护个人 AI 工作流、独立工具与 Pi 插件。请在本仓库[反馈问题](https://github.com/xkai-site/myflow/issues)或[提交 PR](https://github.com/xkai-site/myflow/pulls)，并注明产品及版本。

## 独立工具

[Image](work/scripts/image/README.md) 是独立的图片生成与编辑 CLI，无需安装 Pi CLI。请按项目说明用 `npm pack` 打包安装，使用 `image login` 单独登录。原 `/image` 扩展已退役，Image 不再通过 Pi 插件渠道分发。

## 插件

插件源码统一维护在 [`work/scripts/pi/`](work/scripts/pi/) 下。插件 CI/CD 与独立 Git 分发只管理该目录的直接插件子目录；其他脚本、Skill 和任务资料不作为插件发布。选择所需插件后，按它的 README 安装和操作。

- [pi-usage-openai](work/scripts/pi/pi-usage-openai/README.md)
- [pi-notification](work/scripts/pi/pi-notification/README.md)
- [pi-prompt-optimizer](work/scripts/pi/pi-prompt-optimizer/README.md)
- [pi-skill-tools](work/scripts/pi/pi-skill-tools/README.md)

上面的链接指向开发版文档。安装正式版请使用各插件 README 中的官方 Git Package，无需克隆 Myflow。同名分发仓库的 `main` 对应最近一次发布；使用固定版本时请查阅对应标签下的 README。发布与验收流程见[插件 Git 分发指南](wiki/tech/pi-plugin-release.md)。

新增插件沿用同一机制完成注册、测试、版本管理和发布。Agent 使用项目 Skill [MyFlow 插件接入与发布](.agents/skills/myflow-plugin-release/SKILL.md)；在已信任的 MyFlow 项目中也可通过 `/skill:myflow-plugin-release` 调用。

## Product conventions

Myflow is a monorepo. Products share engineering and distribution infrastructure, but each owns its features, versions, documentation and release schedule. Keep existing product names and link back to this repository with “Part of Myflow”.

- **Product sources.** The product directory is the single source of truth for code and public docs. On Myflow `main`, flag changes not yet released. Point users to the docs for their release, not a separately maintained copy. Personal research and historical reports are not product documentation.
- **Public documentation.** English is authoritative. Use `README.md` for English and `README.zh-CN.md` for the official Chinese translation. Link each to the other. Translations may lag briefly, but keep installation, configuration, security and migration guidance accurate in both.
- **Runtime text.** Write built-in user-facing messages in English. Preserve user input, Unicode support and existing language behavior. Keep business identifiers and machine contracts (commands, config keys, JSON fields and error codes) independent of wording. Map stable IDs to display text within the product when needed.
- **Behavioral text.** Review agent prompts and tool descriptions separately: rewording them can change model behavior.

Each product can migrate incrementally. Prefer English for new public docs, user-facing changelog entries and public module comments. Preserve historical entries; no bulk rewrite is required.

## 维护资料

[插件开发与维护](wiki/tech/pi-extension-development.md)说明共用目录结构、职责边界与验证原则，不维护具体插件清单。功能、安装、配置、凭据及测试说明维护在各插件目录中；每次整理或验证的记录放在 [`work/tasks/`](work/tasks/)。
