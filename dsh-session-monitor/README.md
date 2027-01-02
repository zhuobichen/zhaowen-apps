# DSH / Codex 会话监视器

> 观察 **DeepSeek Harness（DSH）和 Codex** 的会话状态：**哪些在运行、哪些刚刚完成；会话结束时弹一条通知**。
> 状态观察保持只读；手机端可以同时连接多台电脑并切换查看，按需查看**历史对话（文字与附件元数据）**，向指定会话发送文字、文件或相册图片，并长按选择复制消息文字。工具调用、工具结果、推理过程和系统注入内容不会进入手机历史接口。

## 做什么

- **DSH / Codex 分区**：电脑端窗口和手机端顶部都有「DSH」「Codex」两个分区（带会话数），分开显示各自的运行中与全部会话。
- **电脑端看对话与发消息**：电脑窗口里点任一会话进入详情：Markdown 渲染的历史、每秒刷新的进展条、加载更早消息、底部输入框发送（DSH 本地桥）；不再只是两块列表。
- **运行中**：汇总 DSH 与 Codex 当前正在运行的会话，显示来源（DSH / Codex）、标题、工作区、已运行时长、最后活动时间；长时间没有新事件会标注「暂无更新」（不会误报完成）。
- **其他会话**：列出 DSH WebUI 侧栏可见的**所有未归档会话**（`workspace.json` 的工作区与顺序、`archivedSessionIds` 归档过滤、投影缓存标题），以及 Codex 的 rollout 会话；非运行中的会话显示「最近完成 / 空闲」与最后活动时间（有异常时把出错/中断原因排在前面），按工作区稳定编号分组（同名工作区不会混在一起）。
- **子代理归属**：DSH 子代理会话（`parentSession`）不作为单独会话列出，挂到父会话下显示「含 N 个子代理（M 个运行中）」；子代理结束不单独通知。Codex 同样排除子代理上报。
- **实时进展**：会话详情顶部进展条每秒刷新：当前是「正在调用工具 X…」「正在生成回复（第 N 步）」「工具 X 已返回」还是「已完成/空闲」，并显示已运行时长、步数、工具调用次数、最后活动时间与工具参数摘要。
- **1 秒刷新**：手机与电脑端详情页每秒刷新消息与进展。
- **模型切换**：DSH 会话详情页提供与 WebUI 同源的模型目录（provider/model + reasoning effort），通过本地桥调用 `sessionController.selectModel` 切换当前会话模型并保存为默认选择。模型目录服务不可用时会显示桥未运行的提示。
- **文件下载与预检**：会话中的附件（`file` / `image` 块）与助手文字里的本地 Markdown 文件链接都可点击下载。点击后先调用 `/api/mobile/file-info`：显示真实文件名、大小，并明确显示「允许下载（已通过本会话白名单）」或「不允许下载（原因 + 校验码）」，确认后才开始下载。下载中手机端和电脑端都实时显示进度与速度（KB/s、MB/s）；手机使用系统 DownloadManager 保存到 Downloads，退出 App 后仍继续下载。`/api/mobile/file` 只放行**该会话对话里真实出现过的文件**（附件 sha256 或本地链接白名单），支持 Range 传输。需要「可阅读」权限。
- **手机上传文件 / 相册图片（支持多选）**：详情页输入框旁新增「附件」按钮，可一次从相册选多张图片（PNG / JPEG / WebP / GIF，单张 ≤50 MB）或多个文件（单个 ≤100 MB）；最多 **10 个附件**、合计 ≤100 MB。已选附件在输入框上方汇总显示，点击可逐个移除或清空。附件先复制到 App 私有 outbox，再随持久发送队列**合并成同一条消息**流式上传到当前 DSH 会话；退出详情页/切后台不会丢，失败会保留并重试。图片经 DSH 附件服务校验、归一化后作为 `image` 块进入会话，文件作为 `file` 块进入会话；历史中显示名称/大小/图片尺寸并可下载。上传需要「可发送」权限、DSH 本地桥以及 DSH 自带的 `fileUploads` 服务。
- **多台电脑同时连接与切换**：手机可保存多台电脑（各自独立的地址、设备凭据、权限、快照、通知游标），后台服务同时轮询全部已连接电脑并分别发送完成通知；主页顶部新增「电脑：xxx ▾」切换器，点开即可切换查看哪台电脑，设置里可查看/添加/移除电脑。旧版单电脑配对自动迁移，无需重配对。
- **DeepSeek 余额**：主页顶部显示当前电脑的 DeepSeek 余额（例如 `DeepSeek 余额 ¥7.23 · 3 分钟前`），每 15–30 秒刷新；数据来自该电脑 DSH 的 `dsh-balance` 插件落盘读数，监视器本身不访问余额 API、不读取 API key。电脑端窗口标题栏也显示余额。手机查看余额需要该电脑安装并加载 DSH 余额插件，且设备有「可阅读」权限。
- **文字选择与复制**：手机端**长按任意消息气泡**打开「选择并复制文字」面板：可在只读文本中自由拖选，也可点「复制全文」一键复制到系统剪贴板；普通（无链接）气泡也支持系统原生长按选区。电脑端可直接拖选气泡内文字复制。
- **可靠发送**：手机点发送时先把 `clientRequestId` 写入本地持久化队列，再由前台服务 `SendQueueService` 投递；立即退出详情页/切后台不会丢消息。连接不上电脑的消息会保留重试（幂等 requestId 避免重复）；返回「结果未知」的消息绝不自动重发。
- **格式化对话**：手机上用户与助手文字按 Markdown 渲染（标题、粗体/斜体、行内代码、代码块、列表、引用、链接、表格等宽块），不再是一大段纯文本。
- **发送回执**：每次发送带客户端生成的 `clientRequestId`，气泡显示「发送中 / 已排队 / 送达待确认 / 未发送 / 投递结果未知」；同编号同内容重复到达是幂等的，同编号不同内容返回 409。只有历史里出现带同一 `rpcId` 的用户消息才合并气泡并标为「已写入会话」，不再按文本内容去重。结果未知时**绝不自动重发**；失败时保留原文气泡，不覆盖用户新输入的草稿。
- **同步状态**：顶栏显示同步状态而非全局运行数：`正在读取…`、`已同步 · HH:MM`、或超过 15 秒无新扫描时的 `数据停留在 HH:MM`（保留旧列表、暂停发送、提供重新连接）；会话 5 分钟没有新事件显示「暂无更新」。
- **搜索与筛选**：桌面与手机都支持按标题或工作区搜索、切换「只看异常」；每个工作区首批显示 50 条并提供「显示更多」，搜索覆盖全部数据（第 201 条也能搜到）。「只看异常」包括出错、中断、中止，以及运行中超过 5 分钟没有新活动的会话。多个工作区可全部折叠或展开。筛选时临时调整分组，清除筛选后恢复各来源原有的折叠状态。
- **最近完成**：最近 12 小时内结束的 DSH / Codex 会话显示完成原因（完成 / 已中止 / 被中断 / 出错）、用时、距离现在多久。
- **发送通道**：桌面与手机都通过同一套受权限保护的回执接口发送（DSH 必须走本地发送桥 / Codex resume）。
- **与 WebUI 对齐**：会话标题优先取 WebUI 的投影缓存（`storages/session_projcache/sessions/<id>.json`），工作区名称取 `storages/workspace.json` 中的工作区 `title`（不是 cwd 目录名）；归档会话不进入列表。
- **通知点开进会话**：手机通知各自带独立 PendingIntent，直接打开对应来源与会话的详情；桌面通知点开也进入该会话详情。手机断线重连后通过结束事件游标补齐漏掉的完成事件（首次配对只建基线，一次补到 3 条以上合并成一条摘要通知）。
- **读写范围与权限**：电脑窗口用本机管理凭据（`config.json` 的 `apiToken`，不进仓库），可看全部、管理设备、签发配对码。手机首次配对只获得「监视（只看状态）」权限；看历史需「可阅读」，发消息需「可发送」，由电脑端逐台授予或撤销。未配对/已撤销返回 401，已登录但权限不足返回 403。

## 怎么启动

要求：Windows、Node.js 22.15+（需要 `zlib` 的 zstd 解压，本机实测 Node 24.24）、本机有 Edge 或 Chrome（用来显示窗口；没有时退回默认浏览器）。

- **双击 `启动.vbs`** —— 无控制台窗口，后台起服务 + 打开一个无地址栏的独立小窗（Edge/Chrome 的 `--app` 模式，独立 profile，不挤进你日常的浏览器）。
- 需要带图标的 Windows 桌面快捷方式时，在项目目录双击一次 `create-shortcut.vbs`。如果移动了项目，重新运行脚本。页面图标与快捷方式共用 `assets/favicon.ico`，Windows 标题栏和任务栏的实际显示取决于浏览器及系统缓存。
- 或者命令行调试：`启动.cmd`。**零 npm 依赖，不需要 `npm install`**（只要 Node.js）。
- 首次运行会自动探测会话目录：`<应用目录>/.data/config.json` → `%DSH_HOME%/sessions` → `~/.dsh/sessions` → `~/dsh/home/sessions` → 从应用目录向上查找 `dsh/home/sessions`；都没有时窗口里会有「选择 DSH 数据目录」按钮（也可以从设置里「更换」）。

关闭窗口后**后台服务继续运行**（手机 App 要随时来拉状态/收提醒）；要停掉服务运行 `停止.cmd`。后台服务监听 `0.0.0.0:47810`（局域网 + Tailscale 可达）。**手机不直接使用管理令牌**：在电脑窗口「设置 → 一次性配对码」生成 6 位码（2 分钟有效、用后即失效），在手机「连接电脑」里输入电脑地址与配对码；手机先确认电脑名称，再用一次性码换取本机独立的设备凭据（只存哈希在电脑端）。电脑端「设置」里可查看已配对设备、逐台切换权限或撤销。首次运行若本机有防火墙，需以管理员运行一次 `允许防火墙.cmd` 放行 TCP 47810。

## 它是怎么知道状态和完成事件的

数据源：

- DSH：`<DSH_HOME>/sessions/<工作区>/session-*/session.v4.jsonl.zstd`（只监视顶层会话，子代理不展示也不通知）。
- Codex：`$CODEX_HOME/sessions/<Y>/<M>/<D>/rollout-*.jsonl` 与 `$CODEX_HOME/archived_sessions/rollout-*.jsonl`（`CODEX_HOME` 默认 `~/.codex`）。状态取自 `event_msg` 的 `task_started` / `task_complete` / `turn_aborted` / `error`。

- 日志是按 append 写出的 zstd 帧序列。首次对每个最近 48 小时有改动的会话做整段解压，之后**只解压上次字节偏移之后的新帧**；半帧未写完时跳过、下一轮重试。
- 状态判定只用显式标记，不猜正文：
  - **运行中** = 最后一个 `turn/start` 的 `seq` 大于最后一个 `turn/end` 的 `seq`
  - **完成** = 出现新的 `turn/end`，原样读取 `reason.kind`（`completed` / `aborted` / `interrupted` / `error`）
  - 标题取最后的 `session/title`，工作区取 header 里的 `cwd`，用时 = `turn/end.time - turn/start.time`
- **子代理会话**（`header.delegationDepth > 0`）不展示、不通知，避免被内部委派刷屏。
- **Codex 历史**只读取 `response_item` 中 role 为 user / assistant 的 message 文本块；`function_call`、`function_call_output`、`reasoning`、developer/system 消息全部跳过。

## 手机端：历史与发送

手机端不再只能看状态：

- `GET /api/mobile/history?source=dsh|codex&sessionId=<id>&limit=60&before=<seq>`：返回 N 条**用户/助手对话**；传 `before` 时返回该 seq 之前的一页（更早的消息），响应含 `hasMore`、`oldestSeq` 与 `truncated`。需要「可阅读」权限。读取在独立工作线程里进行并按文件大小/修改时间与查询缓存；历史按稳定消息编号合并，追加新消息不会丢页，新页与已加载范围有缺口时自动向前翻页补齐。Codex 分页游标是文件内绝对字节偏移，追加日志后同一消息编号稳定；只读尾部时响应 `truncated:true`，界面提示「仅显示近期历史」。DSH 侧只接受 `user/message`（`source.kind` 为 `user` 或旧格式无 source）与 `assistant/message` 中的文字，并跳过非 `append` 表面替换；技能/时间/审批等注入上下文、工具调用与工具结果、推理块都在电脑端过滤。`file` 与 `image` 块只提取附件元数据（`files` / `images` 数组：`attachmentId`、`name`、`bytes`，图片另含 `width/height/mediaType`），不返回本地存储路径。Codex 侧同理，跳过工具调用与输出、reasoning、developer/system 消息。响应还带：
  - `progress`：实时进展（`running / activity / label / detail / step / steps / toolCalls / runningSince / pendingTool / lastTool / lastAssistant / lastEventAt / quietMs / elapsedAt`），由最近 600 条事件（Codex 为最近记录）计算；不返回工具输出正文。
  - `pending`：DSH 投影缓存 `rows.inbox`（next-turn / next-step）中 user 来源的排队消息（带 `msgId`、`pending:true`），发送后尚未落到 `user/message` 时也能看到。
  - 消息带 `msgId`（DSH 消息 `id` / Codex `payload.id`）与 `rpcId`（DSH `source.rpcId`）供手机端与待处理项、发送回执关联去重。
  - 超过 64MB 的 DSH 大日志从文件尾部读取最多 64MB 的帧（`truncated:true`），不再直接返回空历史。
- `POST /api/mobile/send`：body `{ "source": "dsh|codex", "sessionId": "<id>", "text": "...", "clientRequestId": "<8~120 位>" }`，只接受非空纯文本（最多 16000 字），需要「可发送」权限。服务端先按 `设备+来源+会话+请求编号` 落回执再调用发送器：同编号同内容返回原状态（幂等），同编号不同内容返回 409 `REQUEST_CONFLICT`；响应含 `requestId/state/messageId`。`state` 为 `pending / queued / accepted / delivered / failed / unknown`；`unknown`（例如桥超时）表示结果未知，调用方不得自动重发。`GET /api/mobile/send-status?...&requestId=<id>` 可查询回执。Codex 发送前校验会话 cwd 目录仍存在（`SESSION_DIR_UNAVAILABLE`），DSH 凭完整会话索引确认会话。
- `POST /api/mobile/send-attachments`（v0.7.0+，手机默认使用）：一次上传多个文件/图片并合并成同一条 DSH 消息。请求体是 `DSM2`(4 字节) + 元数据长度(4 字节大端) + UTF-8 元数据 JSON + 按 `files` 顺序拼接的原始文件字节；元数据含 `source/sessionId/text/clientRequestId/files:[{kind("image"|"file"),name,mediaType,bytes}]`，必须带 `Content-Length`。需要「可发送」权限。服务器只读取帧头与元数据，**不落临时文件、不整文件入内存**，把完整帧直接流式转发给 DSH 桥的 `/send-attachments`。最多 20 个附件、合计 ≤100 MB；单张图片 ≤50 MB，仅支持 PNG/JPEG/WebP/GIF。回执按「设备+来源+会话+请求编号」幂等（内容指纹含文字与所有附件的类型/名字/字节数）。返回 `requestId/state/kind("multi")/attachments/receipts` 等；`unknown` 语义同纯文字发送。
- `POST /api/mobile/send-attachment`（旧版 v0.6.0 兼容保留）：单附件帧 `DSM1` + 元数据 + 原始文件字节；新 App 不再使用。随附文字说明约 1300 个汉字以内。
    - `GET /api/mobile/snapshot` 仅返回展示必需字段（不含本机路径 `cwd`、令牌、工具参数），并带 `scan: { ok, lastSuccessAt, error }`；`GET /api/mobile/events?since=<游标>` 返回结束事件流（不传 `since` 或传 `baseline` 只取基线 `latestId`），用于断线补通知与去重。
    - `GET /api/mobile/file?source=dsh&sessionId=<id>&attachmentId=sha256:...` 或 `&path=<本地文件绝对路径>`：文件传输通道。只允许该会话对话中引用过的附件/本地链接，未引用返回 400 `FILE_NOT_REFERENCED`；需要「可阅读」权限。
    - `GET /api/mobile/file-info?source=dsh|codex&sessionId=<id>&attachmentId=...` 或 `&path=...`：下载前预检。通过白名单时返回 `{ok:true, allowed:true, name, bytes, kind, check}`；未通过返回 HTTP 200 的 `{ok:true, allowed:false, code, error}`，客户端据此明确提示「不允许下载」，不会发起下载请求；需要「可阅读」权限。
    - 图片附件（`image` 块）从 `<DSH_HOME>/attachments/v1/objects/<sha256 前两位>/<sha256>` 读取；普通文件附件从 `file-objects/` 或 `files/<前缀>/<sha256>/<名字>` 读取。二者都只对当前会话历史中出现过的 `attachmentId` 放行。
    - `GET /api/mobile/models?source=dsh&sessionId=<id>`：返回当前模型（读投影缓存 `rows.modelSelection`）与 DSH `modelController.catalog()` 模型目录（provider/model/思考强度）。`POST /api/mobile/select-model` body `{source:"dsh", sessionId, provider, model, reasoningEffort?}`：调用 `sessionController.selectModel` 切换当前会话模型，需要「可发送」权限。
    - `GET /api/mobile/balance`：返回当前电脑 DSH 余额插件读到的 DeepSeek 余额：`{ok, available, kind, amount, total, atMs, note, ageMs, line}`。数据来自 `<DSH_HOME>/plugins/dsh-balance/state.json`；未安装/未读取时 `available:false` 并在 `line` 说明原因。需要「可阅读」权限。
- 本机管理接口（`/api/snapshot`、`/api/events`、`/api/prefs`、`/api/choose-root`、`/api/open-root`、`/api/quit`、`/api/pairing/code`、`/api/devices*`）只接受本机管理凭据，设备凭据一律 403。
- 本机窗口的 `GET /api/balance` 返回同一份 DeepSeek 余额（仅本机窗口可访问），用于桌面窗口标题栏显示。
- 每页 60 条，手机端顶部「加载更早消息」用 `before` 游标继续向前翻页，不丢早期对话；单条文本截断到 20000 字。Codex 历史只读最近 64MB，DSH 历史按需从后往前解析，避免为了看最后一屏解压整份大日志。
- 对同一会话有发送中的请求时返回 `SESSION_BUSY`，避免手机重复点击造成重复投递；桥插件与监视器之间的超时已对齐（桥 30 秒、客户端 35 秒），桥侧超时返回 `UNKNOWN_DELIVERY` 而不是可重试的失败。

### DSH 发送：本地桥插件（推荐）

DSH 的会话控制器只存在于正在运行的宿主进程里。为了让手机消息真正进入 Web 中正在运行的同一会话，需要一次性安装随 App 提供的桥插件（在装 DSH 的电脑上执行）：

```powershell
dsh plugin --profile web add "<dsh-session-monitor目录>\bridge\dsh-plugin"
```

然后重启 DSH（或像开发时一样触发 profile patch 热加载）。插件只监听 `127.0.0.1` 的随机端口，把端口和访问令牌写入 `$DSH_HOME\monitor-bridge.json`，并在收到带 Bearer 令牌的 `/send` 时调用 `sessionController.prompt(mode: 'queue')`——消息会进入目标会话的收件箱（运行中会话在下一个输入边界读取，空闲会话会被唤醒续跑），不会另开新会话。

插件还提供 `/models`、`/select-model` 与 `/send-attachment` / `/send-attachments`：

- `/send-attachment`：接收原始字节流（query 带 `sessionId/requestId/kind/name/mediaType/text`），调用 DSH 自带的 `ctx.fileUploads.uploadStream`（文件）或 `uploadImageStream`（图片）拿到同会话的 staged `receiptId`，再用 `content: [文字?, { type: 'file', receiptId }]` 调用 `sessionController.prompt(mode: 'queue')`。图片会由 DSH 校验并归一化，作为 `image` 块入库；文件作为 `file` 块入库。需要 DSH 版本自带 `fileUploads` 服务；若未加载会返回 503 `UPLOAD_UNAVAILABLE`。
- `/send-attachments`（v0.7.0+）：接收 `DSM2` 多附件帧（`sessionId/requestId/text/files` + 原始字节），按顺序逐个调用 `uploadImageStream` / `uploadStream` 拿到多个 `receiptId`，再用 `content: [文字?, { type: 'file', receiptId }, ...]` 合并成**一条** `sessionController.prompt(mode: 'queue')`。图片会作为多个 `image` 块进入同一轮消息。
- 附件上传仍受桥 Bearer 令牌保护；桥只绑定 `127.0.0.1`，不会对外暴露。
- `GET /model-info?provider=...&model=...` 是只读诊断接口，返回 DSH `ctx.llm.resolveModelInfo()` 的能力声明（`inputModalities` 等）。**若模型实际支持图片、但 DSH 报 `MODEL_DOES_NOT_SUPPORT_IMAGES`**：先查该接口确认 `inputModalities` 是否包含 `image`；自定义 `openai-completions` 路由（如 `ds/deepseek-flash` 官方直连、`bailian/deepseek-v4.1-flash-1214` 百炼）默认按纯文本处理，需要在 profile patch 的模型条目加 `input: [ text, image ]` 后热加载/重启 DSH。内置 `deepseek-flash` 目录本身已声明支持图片；`deepseek-v4-pro` 默认不支持图片。

**不再使用 headless 兜底**：外部 headless 进程会因 Web 会话写锁失败，早期版本却在 1.8 秒后误报 `accepted`。现在桥未安装/未运行时发送会明确失败（`BRIDGE_UNAVAILABLE` / `BRIDGE_UNREACHABLE`），不会假装已发送；请先安装并重启/热挂桥插件。

### Codex 发送

Codex 使用官方 CLI：后台运行 `codex exec resume --all <session-id> -`，消息通过 stdin 传入（不拼命令行，避免注入），并把子进程工作目录设为会话的 cwd。官方 CLI 会续接同一个 rollout 会话并写回日志。要求电脑上已安装并登录 Codex CLI；若桌面版正在独占操作同一会话，CLI 可能拒绝，错误会原样返回给手机。

> 发送属于可选能力：监视器只在你主动提交时发送文本，不会主动给任何会话发消息。
- **启动基线**：启动前就已存在的完成事件不会补发通知（只进「最近完成」列表）；启动之后才结束的才弹通知。如果应用启动期间某个新会话很快跑完、第一次扫描时已经结束，只要结束时间晚于启动时间也会补一条。
- 扫描在工作线程里跑；大日志首次解析需要几秒，窗口先显示「正在读取会话…」，不卡界面。

## 通知与窗口

- 通知由页面通过浏览器的 Notification API 弹出（Edge/Chrome 的 `--app` 窗口会转成 Windows 系统通知；与 DSH 的 done-toast / session-notify 插件同一机制）。首次使用需要在页面里允许一次通知权限：首次点击页面会弹授权，或到「设置 → 桌面通知 →「授权并测试」」。授权按浏览器 profile 记住；窗口最小化时仍会弹，关闭窗口后，后台服务继续运行，桌面通知暂停。
- 界面使用 **Edge/Chrome `--app=<url>`** 的无地址栏窗口，profile 独立放在 `.data/browser-profile/`。
  - 说明：没有用 Electron —— 本机的 Electron 43 运行时启动即崩溃（`0xc0000005`，试了 42 也如此），所以改用本机浏览器承载窗口 + Node 本地服务。窗口没有托盘图标，关闭窗口只关界面，后台服务仍在跑（`停止.cmd` 停服务）。
- 服务默认监听 `0.0.0.0:47810`（要用手机 / 局域网 / Tailscale 拉状态；想只留本机，在 `.data/config.json` 里把 `bindHost` 改成 `127.0.0.1`），本机管理凭据为随机 token；`启动.vbs` 启动时把带 token 的 URL 交给浏览器，随后换成 HttpOnly Cookie。手机请走一次性配对码换设备凭据。
- 设置（右上角齿轮）：更换/打开会话目录、发一条测试通知、生成手机配对码、查看已配对设备并逐台授权（监视 / 可阅读 / 可发送）或撤销、开机启动（在 Windows「启动」文件夹写一个 `.vbs`，可在设置里关掉）。

## 设置与本地文件

应用目录下的 `.data/`（已 gitignore）：

| 文件 | 作用 |
| --- | --- |
| `config.json` | 会话目录覆盖（`sessionsRoot`）与本机管理令牌 `apiToken`（删除该字段后重启即轮换；每次轮换后旧令牌立即失效） |
| `devices.json` | 已配对设备（只存设备凭据的 SHA-256 哈希，不存明文） |
| `receipts.json` | 发送回执（按设备+来源+会话+请求编号，只存内容哈希，不存正文） |
| `completions.json` | 结束事件游标流（供手机断线补通知） |
| `endpoint.json` | 当前实例端口与一次性 token（退出时删除；用于避免重复起第二个实例） |
| `browser-profile/` | Edge/Chrome 独立 profile |
| `tmp/` | 子进程（通知、文件夹选择框）的临时目录 |

## 目录结构

```
src/
  monitor.js        纯 Node 扫描/解析层（可单测，不依赖浏览器/服务）
  codex.js          Codex rollout 扫描与纯文字提取
  history.js        DSH / Codex 历史对话读取（只输出用户与助手文字）
  send.js           发送适配（DSH 本地桥 / Codex resume）
  devices.js        设备配对、一次性码、角色权限与撤销
  receipts.js       发送回执与幂等
  completions.js    结束事件游标流
  history-worker.js 历史读取工作线程与缓存
  worker.js         工作线程：定期 scan 并把快照/完成事件发回主线程
  server.js         本地 HTTP 服务：静态页、/api/snapshot、/api/events (SSE)、配置/通知/选择目录
  launcher.js       启动器：起服务 + 用 Edge/Chrome --app 开窗（已有实例则直接开窗）
  renderer/         index.html / style.css / app.js（无框架，暖纸配色 + 深色自适应）
assets/             应用图标（scripts/make-icons.py 生成）
test/                monitor.test.js / history.test.js / send.test.js / security.test.js / features.test.js（配对权限、回执幂等、事件游标、单/多附件上传、文件白名单与余额读取），共 30 条单测
bridge/dsh-plugin/  DSH 本地发送桥（127.0.0.1 + Bearer，发送/模型/附件）
启动.vbs / 启动.cmd   双击启动入口
```

本地数据全部保留在本机；没有遥测。

## 开发与测试

```powershell
npm test          # node --test test/*.test.js（零依赖，无需 npm install）
npm start         # 起服务并打开窗口
python scripts/make-icons.py   # 重新生成图标（需要 Pillow）
```

## 借鉴的同类项目（思路，不是代码）

- [Agent Island](https://www.everydev.ai/tools/agent-island)：托盘看板 + 读各 agent 自己写的会话文件 + 用显式回合结束标记判断状态 + 过滤子代理会话 + 警报排队。
- [Claude Code Traffic Light](https://belalovbm.github.io/claude-code-traffic-light)：状态灯（working / waiting / done）、「没有假完成」——等待后台任务时不误报 done、错误要显示为错误而不是 done。
- [Claude Usage for Windows](https://github.com/andybaxta/claude-usage-windows)：Windows 托盘小工具的产品形态与「单文件、极简依赖」的思路。
- [Tray for Claude](https://github.com/mapmodelers/ClaudeTray/blob/main/README.md)：一列会话 + 状态 + 通知的平台托盘面板。
- DSH 社区插件 [dsh-turn-alert](https://dshhub.org/ja/plugins/yurin7/dsh-turn-alert)、[@iridensity_gray/dsh-session-notify](https://dshhub.org/zh-TW/plugins/IridensityGray/dsh-session-notify) 以及本仓库作者自己的 `dsh-done-toast`：订阅 `turn/end` / running→idle 做完成提醒，以及「子代理默认不提醒」的默认值。

## 已知局限

- 仅按 Windows 验证（目录选择框、开机启动用到了 PowerShell/启动文件夹）；其它平台未做适配。
- **Codex 监视依赖 rollout JSONL 日志**（`$CODEX_HOME/sessions` / `archived_sessions`）。若本机 Codex 版本/配置只写其他存储（例如 SQLite history）或日志文件尚未落盘，监视器会把它当作无会话而不是猜状态；此时需确认 Codex 的 session rollout 落盘正常。
- **DSH 发送桥需要安装并生效**（重启 DSH 或按 profile patch 热挂）；桥未运行时发送会明确失败，不再返回假成功。
    - **模型切换需要电脑端安装并重启最新版 DSH 本地桥插件**（`bridge/dsh-plugin` 新增 `/models` 与 `/select-model`）；未安装时仍可查看当前模型但无法切换。
- **文件/图片上传也需要最新版桥插件**（v0.7.0+ 使用 `/send-attachments`，旧单附件 `/send-attachment` 保留兼容；依赖 DSH 的 `fileUploads` 服务）；未加载新桥时发送附件会失败并提示 `UPLOAD_UNAVAILABLE`，不会假装已发送。Codex 会话暂不支持上传附件；一次最多 10 个附件（协议上限 20）、合计 ≤100 MB。
    - 相册选图目前只把 PNG / JPEG / WebP / GIF 作为图片发送；HEIC 等其它格式会按普通文件上传（不会当作图片理解），需先在相册里导出为 JPEG。
- 公开构建的 Android App 不再内置任何地址或令牌（构建脚本忽略本机 `local.defaults.properties`），首次启动必须配对；一次性配对码是 6 位数字（未实现二维码扫描）。设备凭据目前保存在应用私有 SharedPreferences 中，未接入 Android Keystore / HTTPS。
- **连接另一台电脑需要**：那台电脑同样运行本会话监视器桌面端并生成 6 位一次性配对码；手机与它网络互通（同一 Wi-Fi，或都安装并登录 Tailscale，填它的 `100.x.x.x:47810` 地址）。若要在那台电脑上**看历史/发消息/传附件**，需安装最新版 DSH 桥插件（`bridge/dsh-plugin`）；若要显示 **DeepSeek 余额**，需在那台电脑的 DSH 安装并加载 `@zhuobichen/dsh-balance` 插件（且已配置 `DEEPSEEK_API_KEY` / 账号凭据）。每台电脑的设备权限独立：默认监视，看历史/余额/下载需「可阅读」，发送/上传/模型切换需「可发送」。
- 桌面端与手机端仍使用轮询 + 全量重建列表（未改成 RecyclerView / 虚拟列表）；桌面端大分组与搜索已分页，历史读取已移到工作线程。
- 手机历史显示文字与附件卡片（文件/图片的名称、大小、图片尺寸与下载按钮），不直接内嵌大图预览；工具调用、工具结果、推理和系统注入内容不提供查看。每页 60 条、可连续向前翻页；单条长度上限 20000 字。
- 首次启动要读取最近 48 小时改动过的日志：大日志先只解压尾部若干帧推断当前状态，明显更快；本机多会话全量首轮仍可能需要几秒到几十秒，之后增量读取很快。
- 会话目录被整体移动/删除后，会退回自动探测，必要时在设置里重新选择。
- 应用窗口关掉后后台服务继续跑，电脑端网页通知自然不再弹；手机端不受影响（见下）。

## 手机端（Android App，`android/`）

电脑端启动后，手机 App 通过局域网或 Tailscale 向电脑拉 `/api/mobile/snapshot`（Bearer 令牌，只读），在本地发通知：

- 运行中 / 最近完成两个列表，暖纸配色，和电脑端同一套设计。
- 发现新的 `turn/end` 就发 Android 通知（标题「会话完成 · <标题>」，正文工作区 + 用时）。
- 前台服务常驻（通知栏显示「DSH 会话监视 · 运行中 N」），退到后台/锁屏也能收；支持开机自启；设置里可开电池优化白名单。
- 设置里填电脑地址（每行一个，依次尝试，默认 LAN + Tailscale 两个）和令牌；首次可在电脑端「设置 → 手机 App 配对」看到。
- **本地打包**：`android/local.defaults.properties`（已 gitignore，不进仓库）里放 `servers=` 与 `token=`，打包时会编进 APK 作为默认配对信息；没有这个文件则 APK 首次打开需手动填。

```powershell
# 构建（JDK 21 + Android SDK 35 + Gradle 8.9）
gradle :app:assembleDebug
# 产物：android/app/build/outputs/apk/debug/app-debug.apk
```

手机连不上电脑时：在电脑上**右键 `允许防火墙.cmd` → 以管理员身份运行**一次（放行 TCP 47810）。

手机点开列表里的任一运行中或最近完成会话进入详情页：顶部返回、中间是对话气泡与附件卡片、底部可输入文字、选择附件并发送。详情页每秒刷新一次；长按消息文字可自由选择或一键复制全文；点击文件/图片先显示大小与白名单校验结果，再确认下载并显示实时速度。工具调用、思考过程、系统上下文不会出现。
