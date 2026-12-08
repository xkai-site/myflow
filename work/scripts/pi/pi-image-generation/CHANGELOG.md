# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Changed

- **RPC 破坏性变化：** 生成和编辑返回任务 ID，不再等待成品；使用 `/image status ID` 取结果，`/image cancel ID` 请求取消。每个 Profile 只有一个在途任务，由独立安装包内的执行端负责，Pi 退出或重载不停止已受理任务。RPC 用 `/image request-id` 领取首次提交用的单次 ID，`--request-id` 只重传同一意图；重启后找不到旧回执时不会按新任务发送。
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
