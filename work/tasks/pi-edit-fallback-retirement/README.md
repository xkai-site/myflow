# pi-edit-fallback 退役记录

自本次变更合入 MyFlow `main` 起，停止开发、维护和分发。退役前的[完整包与验证记录](https://github.com/xkai-site/myflow/tree/1ddfe920468e977b56e6888e56d5099743a7290c/work/scripts/pi/pi-edit-fallback)保留在 Git 历史中。按[发布记录](../pi-plugin-release-2026-12-22/README.md)，最后发布版为 [v0.1.4](https://github.com/xkai-site/pi-edit-fallback/tree/v0.1.4)，本地对退役前源码执行 `git subtree split` 得到相同的分发提交 `f0c16d63441cdf2954cbbde01e2429cfe928c3bd`。

移除整个插件目录、首页链接、发布选项、离线测试步骤及其测试和类型检查例外。该包只声明宿主 peer 依赖，没有独占的共享依赖。其他包仍使用锁定的 Pi SDK、TypeScript 和 Node 类型声明；`pi-skill-tools` 仍需支持仅有宿主 peer、无锁文件的包。

历史实验不属于现行 CI。复跑 [Pi 1.7.0 CLI 验证](../pi-1.7.0-compatibility/verify-cli.py)时使用 `d4fa70a` 的完整工作树，复跑[五插件性能探针](../pi-performance-audit/host-probe.mjs)时使用 `e774120`。两者均依赖当时的插件集合，不应从当前树加载或绕过原网络隔离。

## 本地验证

以 `1ddfe92` 为基线，在临时 Git 仓库应用退役变更，使用 Linux、Node 24.22.2、Pi 1.10.0 和 TypeScript 5.9.3 验证：

- `node --test .github/scripts/*.test.mjs` 通过 72 项。`select-changed-plugins.mjs` 对本次差异及缺失基线均只选择剩余 5 个包。
- 5 个包的清单与锁文件、常规 Changelog、类型检查、仅生产依赖的独立加载（7 个入口）及 `npm test` 均通过。图片和用量的 `npm run test:host` 通过，用量单测另在 Node 24.5.0 通过。
- 5 个包各自的 `git subtree split` 提交在退役前后完全相同。严格 Changelog 检查结果也不变：4 个通过，`pi-skill-tools` 因已有 `[Unreleased]` 内容被阻止发布。未触发远端 CI 或发布。

## 分发仓库后续处理（未执行）

建议维护者从 `MYFLOW_RELEASE_TOKEN` 的授权范围移除 `xkai-site/pi-edit-fallback`，核对分发仓库的 `main`、标签及发布记录，在仓库简介注明停止维护后设为只读归档。保留仓库、提交及所有版本标签，不推送新版本。归档不会卸载已有副本，也不会阻止读取历史版本。
