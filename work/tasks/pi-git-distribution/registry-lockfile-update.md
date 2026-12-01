# 图片与通知插件：官方 npm 源更新验收

MyFlow 源提交 [`867f29a`](https://github.com/xkai-site/myflow/commit/867f29a9690e3cd3d220ecac5b9a7088553337cc) 将两个锁文件的镜像下载地址改为 `registry.npmjs.org`，未改变依赖版本或完整性哈希。[源仓库 CI](https://github.com/xkai-site/myflow/actions/runs/46711124785) 的五个插件全部通过；两个发布作业均在各自插件重新测试通过后完成分发。

| Git 包 | 原安装 | 更新后（分发 `main` 与版本标签一致） | Actions |
| --- | --- | --- | --- |
| pi-image-generation | v0.1.0 · `0e1cd02` | [v0.1.1](https://github.com/xkai-site/pi-image-generation/releases/tag/v0.1.1) · `7dc251f` | [发布记录](https://github.com/xkai-site/myflow/actions/runs/46711587800) |
| pi-notification | v0.2.0 · `c024b15` | [v0.2.1](https://github.com/xkai-site/pi-notification/releases/tag/v0.2.1) · `32f9512` | [发布记录](https://github.com/xkai-site/myflow/actions/runs/46711596028) |

消费端实测环境为本机 Windows x64、Pi 1.7.0、Node 24.22.1、npm 11.19.1，使用隔离的 Pi Profile 和工作目录，不是 anton 本机。

- **跨版本更新：** 发布前按未固定 ref 的 Git 来源安装旧版，仅在安装旧版时使用临时换源参数。发布后，在同一 Profile 使用官方 npm 源、空缓存和 `allow-remote=none`，不设置 `npm_config_replace_registry_host`，直接运行 `pi update --extensions`。两个安装目录的 HEAD 均从旧提交更新到表中新标签，包版本与标签一致。
- **全新安装：** 在另一空 Profile 和空 npm 缓存中，分别用 `pi install git:github.com/xkai-site/<包名>` 安装；同样未使用换源参数，两个 HEAD 均与对应标签一致。
- **加载：** 更新和新装后分别启动离线 RPC，`get_commands` 均返回唯一的 `/image` 和 `/notify`，来源为对应 Git 包。未调用图片服务或发送真实通知。
