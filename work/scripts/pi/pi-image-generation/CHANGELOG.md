# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Changed

- **RPC 破坏性变化：** 生成和编辑返回任务 ID，不再等待成品；使用 `/image status ID` 取结果，`/image cancel ID` 请求取消。每个 Profile 只有一个在途任务，由独立安装包内的执行端负责，Pi 退出或重载不停止已受理任务。`--request-id` 只重传同一意图；远端结果不明时不自动重发。
- 保留本地 Key、启动环境、Pi registry 的授权顺序；OAuth 刷新留在 Pi，执行端只接收本次请求授权，不接收刷新令牌。
- TUI 历史只显示图片元数据，不在打开会话时读取原图；用 `/image --preview` 选择一张图，校验通过后才显示原图链接和终端预览。

### Fixed

- 按实际读取字节限制参考图和生成图下载；无 `Content-Length` 的超限下载也会立即停止。Wan 请求一张图时拒绝异常数量，不额外下载或重发生成。

## [0.1.1]

### Fixed

- 按锁文件安装 `/image` 的依赖时改用 npm 官方下载地址，不再需要访问原先写入的第三方镜像；依赖版本不变。
