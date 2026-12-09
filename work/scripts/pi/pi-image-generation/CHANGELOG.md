# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.2.0]

### Breaking Changes

- RPC 生成和编辑只返回受理通知，不再等待成品。客户端应从 `Image task accepted: ID` 取任务 ID，用 `/image status ID` 取结果，用 `/image cancel ID` 请求取消。自动化先用 `/image request-id` 领取 ID，再通过 `--request-id ID` 提交；重传须沿用同一 ID 和参数。找不到旧回执时不要换 ID 自动重发。

### Changed

- 图片任务由随包执行端处理，每个 Profile 同时接受一个任务。Pi 退出或重载不停止已受理的任务；更新或回退前用 `/image tasks` 确认没有在途任务。
- 保留本地 Key、启动环境、Pi registry 的授权顺序；OAuth 刷新留在 Pi，执行端只接收本次请求授权，不接收刷新令牌。
- TUI 历史只显示图片元数据，不在打开会话时读取原图；用 `/image --preview` 选择一张图，校验通过后才显示原图链接和终端预览。

### Fixed

- 执行端探测超时且锁仍被占用时，报告暂不可达而非任务退出；响应体和 Wan 下载取消后不发布迟到的结果。
- RPC 状态通知复用有界图片校验，通过后才提供原图链接；拒绝同长度替换的损坏图片或不安全 SVG。
- 按实际读取字节限制参考图和生成图下载；无 `Content-Length` 的超限下载也会立即停止。Wan 请求一张图时拒绝异常数量，不额外下载或重发生成。
- 独立执行端的图片请求及 Wan 下载遵循 Pi 的代理环境；所需代理配置失败或不可用时不回退直连。
- 拒绝非法的 registry 授权头，不在任务回执或状态消息中显示头值；Markup 拒绝 FIFO 等非普通文件，不阻塞任务锁。

## [0.1.1]

### Fixed

- 按锁文件安装 `/image` 的依赖时改用 npm 官方下载地址，不再需要访问原先写入的第三方镜像；依赖版本不变。
