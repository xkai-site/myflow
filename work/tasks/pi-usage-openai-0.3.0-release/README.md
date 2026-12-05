# pi-usage-openai v0.3.0 发布验收

2026-12-05，MyFlow `main` 提交 [`e59c0ae`](https://github.com/xkai-site/myflow/commit/e59c0aec0d20039b562d4a45d479a33efd45da3c) 接入五个插件的 Changelog 门禁。[Plugin CI](https://github.com/xkai-site/myflow/actions/runs/47523114146) 的仓库检查及五个插件在 Windows、Linux、macOS 的 15 个测试作业全部通过。

只发布 `pi-usage-openai` 的待发布版本 `0.3.0`。[手动发布作业](https://github.com/xkai-site/myflow/actions/runs/47523851156) 在同一源提交通过三平台测试与严格 Changelog 检查，再原子推送分发仓库 `main` 和 `v0.3.0`。`git ls-remote` 核对两者均指向 [`09f04ee`](https://github.com/xkai-site/pi-usage-openai/tree/09f04ee4a62b005d42afb2afefd66efb47d49f51)；该包根包含 [`CHANGELOG.md`](https://github.com/xkai-site/pi-usage-openai/blob/v0.3.0/CHANGELOG.md)，清单版本为 `0.3.0`。其他四个插件未发布。

消费端使用 Linux、Node.js 24.22.1、Pi 1.8.0、独立 HOME、工作目录及 Profile：

1. 发布前执行 `pi install git:github.com/xkai-site/pi-usage-openai`，实际安装 `v0.2.0`（`c2eff09`）。首次启动时旧包无 Changelog，Profile 未写入插件版本基线。
2. 发布后启动 Pi，实际显示 **Package Updates Available**，安装 HEAD 仍为 `c2eff09`。退出并执行 `pi update --extensions` 后，安装 HEAD 更新到 `09f04ee`，与公开标签一致。
3. 全新启动后，Profile 记录 `0.3.0` 为首个 Changelog 基线，未显示 **Extension Updates**。离线 RPC `get_commands` 确认 `/usage-openai` 和 `/usage-openai-warmup` 均由已安装扩展注册。未登录真实账号、查询额度或开启预热。

此前用隔离测试包已验证已有基线时的 **Extension Updates** 展示；公开分发的展示验收待下一个真实版本，不为验收另造版本。
