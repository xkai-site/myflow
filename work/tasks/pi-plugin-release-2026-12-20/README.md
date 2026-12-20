# 七款 Pi 插件修复发布（2026-12-20）

本次按 [Git 分发流程](../../../wiki/tech/pi-plugin-release.md) 发布。前六款的 MyFlow 发布源为 [`b7e5ac5cd079688c418286bdd52d115d4a073e84`](https://github.com/xkai-site/myflow/commit/b7e5ac5cd079688c418286bdd52d115d4a073e84)，视频插件的发布源为 [`b51f0061fa829ced54494358f16d086384099ab8`](https://github.com/xkai-site/myflow/commit/b51f0061fa829ced54494358f16d086384099ab8)。插件提交列记录各目录的改动，不是工作流的触发提交。

| 插件 | 上次 → 本次 | MyFlow 插件提交 | 发布运行 | 分发 SHA |
| --- | --- | --- | --- | --- |
| pi-edit-fallback | 0.1.2 → [v0.1.3](https://github.com/xkai-site/pi-edit-fallback/tree/v0.1.3) | `eda9393` | [50581914887](https://github.com/xkai-site/myflow/actions/runs/50581914887) | `d9c993d9f26c3eb2e9b50b59392082a8fc11eb7d` |
| pi-image-generation | 0.2.1 → [v0.2.2](https://github.com/xkai-site/pi-image-generation/tree/v0.2.2) | `d616b99` | [50581919536](https://github.com/xkai-site/myflow/actions/runs/50581919536) | `a280a57d35d29f618965e85cc16cd02f88c31e46` |
| pi-notification | 0.2.8 → [v0.2.9](https://github.com/xkai-site/pi-notification/tree/v0.2.9) | `8b0493b` | [50581924383](https://github.com/xkai-site/myflow/actions/runs/50581924383) | `8371c1650287776046b52454b57cfbda502ac117` |
| pi-prompt-optimizer | 0.1.1 → [v0.1.2](https://github.com/xkai-site/pi-prompt-optimizer/tree/v0.1.2) | `869fd1e` | [50581929283](https://github.com/xkai-site/myflow/actions/runs/50581929283) | `fdfb1e8330b9f99081aaf0e58d1c5e53fe5e8887` |
| pi-skill-tools | 0.1.0 → [v0.1.1](https://github.com/xkai-site/pi-skill-tools/tree/v0.1.1) | `cc2b060` | [50581934057](https://github.com/xkai-site/myflow/actions/runs/50581934057) | `df55162bd62c09dc1d016b5c3c4532f7918a0685` |
| pi-usage-openai | 0.4.2 → [v0.4.3](https://github.com/xkai-site/pi-usage-openai/tree/v0.4.3) | `d4c265c` | [50581938518](https://github.com/xkai-site/myflow/actions/runs/50581938518) | `a8fd84ce9184f64c7dbdec2b690f58b2e21492fd` |
| pi-video-generation | 0.2.1 → [v0.3.0](https://github.com/xkai-site/pi-video-generation/tree/v0.3.0) | `b7e5ac5`、`b51f006` | [50582183798](https://github.com/xkai-site/myflow/actions/runs/50582183798) | `4802a29c8d7f73170cca276619d8592d513fbd4e` |

## 验证与异常处理

- 共享 CI 改动 `5dfd254` 补充入口路径、变更选择和独立包加载检查。本地 66 项共享检查通过。并发运行时出现的超时经逐项复测通过；视频按 CI 方式在独立目录安装锁定依赖，用 Node.js 22.19.0 运行。
- [首次主分支 CI](https://github.com/xkai-site/myflow/actions/runs/50581682212) 中，前六款的三平台测试均通过。视频在 macOS 和 Windows 的临时路径匹配测试失败，Windows 还无法替换打开中的文件。`b51f006` 仅修正测试：使用真实项目路径，并在文件关闭后、发布核验前模拟替换。[视频复验](https://github.com/xkai-site/myflow/actions/runs/50582047254) 三平台均通过。
- 七次发布均核对插件、源 SHA、Windows 2025、Ubuntu 24.04、macOS 15 的严格更新说明检查及测试、`publish` 作业。各分发仓库的 `main` 和版本标签均与发布作业的 `SPLIT` 一致，分发根目录树与对应 MyFlow 源目录树一致。
- 视频升级前先运行 `/video drain`，等任务完成且执行端退出。新版要求输出目录所在文件系统支持硬链接，否则新任务会在付费提交前停止。

发布物为 Git 包，未另发 npm 包，未进行消费端实际升级或真实付费服务验收。
