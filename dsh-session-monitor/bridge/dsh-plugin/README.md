# DSH 会话监视器本地发送桥

手机端「发送消息」到 DSH 会话需要进入 DSH 主进程调用 `sessionController.prompt(mode: 'queue')`，而不是另起会话或改写会话日志。

## 安装（一次性）

在装有 DSH 的电脑上执行（PowerShell，把 `<app>` 换成 dsh-session-monitor 目录）：

```powershell
dsh plugin --profile web add "<app>\bridge\dsh-plugin"
```

然后重启 DSH（桌面快捷方式 `DSH` 的启动器支持 `-Restart`，或关闭 DSH 终端窗口后重新打开）。插件启动后会在 `$DSH_HOME\monitor-bridge.json` 写入本机端口和访问令牌，监视器 App 会自动读取。

> 不装这个插件也能用：监视器会退回到 `dsh --profile headless --session-id <id>` 续接同一会话，但该会话若正在 Web 中运行会因写锁冲突被拒绝，且不会进入正在运行的 Web 会话的实时队列。装了插件后建议保留。

## 限制

- 只绑定 `127.0.0.1`，所有 `/send` 请求必须带 `Authorization: Bearer <token>`。
- 只支持向普通顶层会话发送文本，不支持子代理、归档会话或附件。
- 投递成功只代表目标会话的收件箱接受了消息；模型是否回答、何时回答取决于 DSH 自己的运行状态。
- 同端口还提供 `GET /models`（透传 `modelController.catalog()`，返回与 WebUI 同源的模型/思考强度目录）与 `POST /select-model`（调用 `sessionController.selectModel` 切换当前会话模型，并像 WebUI 一样保存默认选择）。两者都需要同一个 `Authorization: Bearer <token>`，模型切换仅支持非子代理的 DSH 会话。
