# Pi 插件分发记录（2026-12-09）

本批发布均从 MyFlow `main` 的 [`43a5ca4e141b0e96ed5d9f6393806d29ba316b99`](https://github.com/xkai-site/myflow/commit/43a5ca4e141b0e96ed5d9f6393806d29ba316b99) 触发。触发前五个插件的清单与锁文件检查、严格 Changelog 检查均通过；发布工作流对各插件重新执行 Windows、Ubuntu、macOS 测试。

| 插件 | 版本 | 发布运行 | 分发提交与状态 |
| --- | --- | --- | --- |
| pi-edit-fallback | `v0.1.1` | [48211472044](https://github.com/xkai-site/myflow/actions/runs/48211472044) | `dc776614786e3e373086683d32ab35d21b108176`，已发布 |
| pi-image-generation | `v0.2.0` | [48211480429](https://github.com/xkai-site/myflow/actions/runs/48211480429) | `31b50ffe9c06a01aae956df75f692ccd71a0e6e8`，已发布 |
| pi-notification | `v0.2.7` | [48211491902](https://github.com/xkai-site/myflow/actions/runs/48211491902) | `9b603d23a5c2d3f1e090b41e8b85538dffa27f02`，已发布 |
| pi-usage-openai | `v0.3.1` | [48211499117](https://github.com/xkai-site/myflow/actions/runs/48211499117) | `98fb59231f71405c299f80d2f2af31d16d861c39`，已发布 |
| pi-video-generation | `v0.2.0` | [48211505647](https://github.com/xkai-site/myflow/actions/runs/48211505647) | `ce393b428416a8e56b57c763595ef14ce14e5658`，已发布 |

五个插件均通过三平台测试、严格 Changelog 门禁和发布作业。已核对每次运行的源 SHA；分发仓库的 `main` 与版本标签均指向发布作业记录的分发 SHA。未另做消费端安装升级或真实服务验收。

图片和视频的 RPC 生成命令改为返回任务 ID；调用方需用 `/image status ID` 或 `/video status ID` 取成品。更新前先确认旧任务均已结束；新版本的排空与重传规则见各插件的 Changelog。
