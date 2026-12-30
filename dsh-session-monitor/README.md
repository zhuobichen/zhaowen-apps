# DSH 会话监视器

> 只读观察 DeepSeek Harness（DSH）的会话状态：**哪些在运行、哪些刚刚完成；会话结束时弹一条桌面通知**。
> 不发送消息、不操控会话、不读聊天正文、不联网。

## 做什么

- **运行中**：列出当前所有还没结束的 DSH 顶层会话，显示标题、工作区、已运行时长、最后活动时间；长时间没有新事件会标注「较久无新动静」（不会误报完成）。
- **最近完成**：列出最近 12 小时内结束的会话，显示完成原因（完成 / 已中止 / 被中断 / 出错）、用时、距离现在多久。
- **桌面通知**：会话结束的瞬间弹一条系统通知，标题会写明「会话完成 · <会话标题>」，正文是工作区与用时。
- **只读**：不提供给会话发消息的能力，也不写任何会话文件。

## 怎么启动

要求：Windows、Node.js 22.15+（需要 `zlib` 的 zstd 解压，本机实测 Node 24.24）、本机有 Edge 或 Chrome（用来显示窗口；没有时退回默认浏览器）。

- **双击 `启动.vbs`** —— 无控制台窗口，后台起服务 + 打开一个无地址栏的独立小窗（Edge/Chrome 的 `--app` 模式，独立 profile，不挤进你日常的浏览器）。
- 或者命令行调试：`启动.cmd`。**零 npm 依赖，不需要 `npm install`**（只要 Node.js）。
- 首次运行会自动探测会话目录：`<应用目录>/.data/config.json` → `%DSH_HOME%/sessions` → `~/.dsh/sessions` → `~/dsh/home/sessions` → 从应用目录向上查找 `dsh/home/sessions`；都没有时窗口里会有「选择 DSH 数据目录」按钮（也可以从设置里「更换」）。

关闭窗口后**后台服务继续运行**（手机 App 要随时来拉状态/收提醒）；要停掉服务运行 `停止.cmd`。后台服务监听 `0.0.0.0:47810`（局域网 + Tailscale 可达，接口都要令牌），令牌与配置保存在 `.data/config.json`（不进仓库）。

## 它是怎么知道状态和完成事件的

数据源只有一个：`<DSH_HOME>/sessions/<工作区>/session-*/session.v4.jsonl.zstd`。

- 日志是按 append 写出的 zstd 帧序列。首次对每个最近 48 小时有改动的会话做整段解压，之后**只解压上次字节偏移之后的新帧**；半帧未写完时跳过、下一轮重试。
- 状态判定只用显式标记，不猜正文：
  - **运行中** = 最后一个 `turn/start` 的 `seq` 大于最后一个 `turn/end` 的 `seq`
  - **完成** = 出现新的 `turn/end`，原样读取 `reason.kind`（`completed` / `aborted` / `interrupted` / `error`）
  - 标题取最后的 `session/title`，工作区取 header 里的 `cwd`，用时 = `turn/end.time - turn/start.time`
- **子代理会话**（`header.delegationDepth > 0`）不展示、不通知，避免被内部委派刷屏。
- **启动基线**：启动前就已存在的完成事件不会补发通知（只进「最近完成」列表）；启动之后才结束的才弹通知。如果应用启动期间某个新会话很快跑完、第一次扫描时已经结束，只要结束时间晚于启动时间也会补一条。
- 扫描在工作线程里跑；大日志首次解析需要几秒，窗口先显示「正在读取会话…」，不卡界面。

## 通知与窗口

- 通知由页面通过浏览器的 Notification API 弹出（Edge/Chrome 的 `--app` 窗口会转成 Windows 系统通知；与 DSH 的 done-toast / session-notify 插件同一机制）。首次使用需要在页面里允许一次通知权限：首次点击页面会弹授权，或到「设置 → 桌面通知 →「授权并测试」」。授权按浏览器 profile 记住；窗口最小化时仍会弹，关闭窗口即退出。
- 界面使用 **Edge/Chrome `--app=<url>`** 的无地址栏窗口，profile 独立放在 `.data/browser-profile/`。
  - 说明：没有用 Electron —— 本机的 Electron 43 运行时启动即崩溃（`0xc0000005`，试了 42 也如此），所以改用本机浏览器承载窗口 + Node 本地服务。窗口没有托盘图标，关闭窗口只关界面，后台服务仍在跑（`停止.cmd` 停服务）。
- 本地服务只绑 `127.0.0.1`，带每进程随机 token；`启动.vbs` 启动时把带 token 的 URL 交给浏览器，随后换成 HttpOnly Cookie。API 默认需要 token，避免本机其它页面顺手读到会话标题。
- 设置（右下角齿轮）：更换/打开会话目录、发一条测试通知、开机启动（在 Windows「启动」文件夹写一个 `.vbs`，可在设置里关掉）。

## 设置与本地文件

应用目录下的 `.data/`（已 gitignore）：

| 文件 | 作用 |
| --- | --- |
| `config.json` | 会话目录覆盖（`sessionsRoot`） |
| `endpoint.json` | 当前实例端口与一次性 token（退出时删除；用于避免重复起第二个实例） |
| `browser-profile/` | Edge/Chrome 独立 profile |
| `tmp/` | 子进程（通知、文件夹选择框）的临时目录 |

## 目录结构

```
src/
  monitor.js        纯 Node 扫描/解析层（可单测，不依赖浏览器/服务）
  worker.js         工作线程：定期 scan 并把快照/完成事件发回主线程
  server.js         本地 HTTP 服务：静态页、/api/snapshot、/api/events (SSE)、配置/通知/选择目录
  launcher.js       启动器：起服务 + 用 Edge/Chrome --app 开窗（已有实例则直接开窗）
  renderer/         index.html / style.css / app.js（无框架，暖纸配色 + 深色自适应）
assets/             应用图标（scripts/make-icons.py 生成）
test/monitor.test.js  7 条扫描逻辑单测（合成日志）
启动.vbs / 启动.cmd   双击启动入口
```

本地数据全部保留在本机；没有遥测。

## 开发与测试

```powershell
npm test          # node --test test/monitor.test.js（零依赖，无需 npm install）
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
- 首次启动要完整解压最近 48 小时改动过的日志（本机约 7 秒，几百 MB 级会话），之后增量读取很快。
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
