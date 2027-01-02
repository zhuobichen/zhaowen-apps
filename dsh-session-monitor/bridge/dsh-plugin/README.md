# DSH 会话监视器本地发送桥

手机端「发送消息」到 DSH 会话需要进入 DSH 主进程调用 `sessionController.prompt(mode: 'queue')`，而不是另起会话或改写会话日志。

## 安装（一次性）

在装有 DSH 的电脑上执行（PowerShell，把 `<app>` 换成 dsh-session-monitor 目录）：

```powershell
dsh plugin --profile web add "<app>\bridge\dsh-plugin"
```

然后重启 DSH（桌面快捷方式 `DSH` 的启动器支持 `-Restart`，或关闭 DSH 终端窗口后重新打开）。插件启动后会在 `$DSH_HOME\monitor-bridge.json` 写入本机端口和访问令牌，监视器 App 会自动读取。

> **必须安装**：早期版本会退回到 `dsh --profile headless --session-id <id>`，但该会话正在 Web 中运行时会被写锁挡住，且外层误判为 accepted。现在监视器不再使用 headless 兜底；桥未运行时发送会明确失败（`BRIDGE_UNAVAILABLE` / `BRIDGE_UNREACHABLE`）。

## 限制

- 只绑定 `127.0.0.1`，所有 `/send` 请求必须带 `Authorization: Bearer <token>`。
- 只支持向普通顶层会话发送文本或附件；不支持子代理与归档会话。v0.7.0 起支持 `/send-attachments` 一次上传最多 20 个附件并合并成一条消息（总大小 100 MB）；仍保留 `/send-attachment` 单附件兼容。依赖 DSH 自带的 `fileUploads` 服务。
- 投递成功只代表目标会话的收件箱接受了消息；模型是否回答、何时回答取决于 DSH 自己的运行状态。
- 同端口还提供 `GET /models`（透传 `modelController.catalog()`，返回与 WebUI 同源的模型/思考强度目录）与 `POST /select-model`（调用 `sessionController.selectModel` 切换当前会话模型，并像 WebUI 一样保存默认选择）。两者都需要同一个 `Authorization: Bearer <token>`，模型切换仅支持非子代理的 DSH 会话。
- `GET /model-info?provider=<provider>&model=<model>`：只读诊断接口，返回 `ctx.llm.resolveModelInfo()` 的结果（含 `inputModalities`）。如果某个自定义路由的模型实际支持图片、但 DSH 在发送图片时返回 `MODEL_DOES_NOT_SUPPORT_IMAGES`，先用它确认 `info.inputModalities` 是否包含 `image`；对于 `openai-completions` 自定义路由（例如 `ds/deepseek-flash`、`bailian/deepseek-v4.1-flash-1214`），通常是在 profile patch 的该模型条目补上 `input: [ text, image ]`（内置 `deepseek-flash` 目录已声明支持图片）。
- `POST /send-attachment?sessionId=...&requestId=...&kind=image|file&name=...&mediaType=...&text=...`：请求体是原始文件字节（`application/octet-stream`，上限 100 MB）。桥先调用 `ctx.fileUploads.uploadStream` / `uploadImageStream` 取得同会话的 staged `receiptId`，再用 `content: [文字?, { type: 'file', receiptId }]` 调用 `sessionController.prompt(mode: 'queue')`，把附件真正写入当前会话。图片类型仅支持 `image/png`、`image/jpeg`、`image/webp`、`image/gif`，由 DSH 归一化后入库。若当前 DSH 没有 `fileUploads` 服务会返回 503 `UPLOAD_UNAVAILABLE`。
- `POST /send-attachments`：请求体为 `DSM2`(4) + 元数据长度(4, 大端) + 元数据 JSON（`sessionId/requestId/text/files:[{kind,name,mediaType,bytes}]`）+ 按顺序拼接的原始字节。桥按 `bytes` 切分每个文件，逐个调用 `uploadImageStream` / `uploadStream` 取得多个 `receiptId`，再用一个 prompt 的 `content: [文字?, { type: 'file', receiptId }, ...]` 合并发送，因此多张图片会进入同一轮消息。最多 20 个附件、总计 100 MB。`/send-attachment` 单附件接口继续可用（旧版 App）。
