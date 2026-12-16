# myflow

个人 AI 工作流与 Pi 插件集合。各插件独立使用、测试和维护，本仓库用于集中存放与导航。

## 插件

插件源码统一维护在 [`work/scripts/pi/`](work/scripts/pi/) 下。插件 CI/CD 与独立 Git 分发只管理该目录的直接插件子目录；其他脚本、Skill 和任务资料不作为插件发布。选择所需插件后，按它的 README 安装和操作。

- [pi-usage-openai](work/scripts/pi/pi-usage-openai/README.md)
- [pi-image-generation](work/scripts/pi/pi-image-generation/README.md)
- [pi-video-generation](work/scripts/pi/pi-video-generation/README.md)
- [pi-notification](work/scripts/pi/pi-notification/README.md)
- [pi-edit-fallback](work/scripts/pi/pi-edit-fallback/README.md)
- [pi-prompt-optimizer](work/scripts/pi/pi-prompt-optimizer/README.md)
- [pi-skill-tools](work/scripts/pi/pi-skill-tools/README.md)

本机继续使用各插件 README 中的加载方式。远程机器从同名公开 Git 仓库安装已发布版本；安装、更新、版本固定及维护者的 CI/CD 操作见[插件 Git 分发指南](wiki/tech/pi-plugin-release.md)。

新增插件沿用同一机制完成注册、测试、版本管理和发布。Agent 使用项目 Skill [MyFlow 插件接入与发布](.agents/skills/myflow-plugin-release/SKILL.md)；在已信任的 MyFlow 项目中也可通过 `/skill:myflow-plugin-release` 调用。

## 维护资料

[插件开发与维护](wiki/tech/pi-extension-development.md)说明共用目录结构、职责边界与验证原则，不维护具体插件清单。功能、安装、配置、凭据及测试说明维护在各插件目录中；每次整理或验证的记录放在 [`work/tasks/`](work/tasks/)。
