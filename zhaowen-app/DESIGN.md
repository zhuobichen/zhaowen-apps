# zhaowen-app 设计文档（评审稿 v0.1）

> 状态：**待评审，未施工**。本文是开工前的完整设计：调研结论、前端审美与技术栈、后端架构、里程碑与风险。
> 文档已于 2026-12-09 提交至公开仓库 `zhuobichen/zhaowen-apps` 的独立目录 `zhaowen-app/`（你的决定）；**代码施工仍等评审通过后才开始**。
> 引擎事实以 `weflow-cli` 仓库当前代码为准（v1.28.4，2026-12-09 读取）；外部网页结论均标注来源，未独立复核的会写明。
> 文中所有联系人/群名一律用占位符（`联系人A`、`示例群`），不出现真实数据。

---

## 1. 一句话定位

**zhaowen-app 是 weflow-cli 的桌面外壳：把「第二大脑」从命令行和悬浮球，变成一间可以走进去的书房。**

- 引擎不重写。weflow-cli 已经能做：读库、导出、搜索、公众号日报、知识库/概念图谱、关系洞察、挂证据的问答、MCP。app 只做三件事：**把这些能力变成看得见的界面、把长任务变成看得见的进度、把第一次使用变成走得通的向导**。
- 产品判据沿用 [POSITIONING.md](https://github.com/zhuobichen/weflow-cli/blob/main/docs/POSITIONING.md)：**不做「更好看的微信」**，做「能被带走、能被追问、能穿越时间的个人历史」。导出工具是入口，**能追问的大脑才是留下的理由**。
- 形态：Windows 优先的本地桌面应用（Electron），本地优先、零遥测；macOS/Linux 跟随引擎的平台能力分期开放。

### 1.1 目标（v1 必须做到）

1. 没装过 weflow-cli 的人，**不碰终端**就能完成 setup → init → check 并看到自己的会话列表。
2. 翻聊天像翻档案：快、能跳日期、能搜、每条消息能定位回原话。
3. 问一句「上个月我答应过谁什么」，答案每条结论**点得回原句**。
4. 公众号日报有一个**读得下去**的阅读页，而不是 HTML 文件堆。
5. 导出/日报/图谱这类分钟级任务，有队列、有进度、能取消、关掉重开不丢状态。

### 1.2 非目标（v1 明确不做）

- 不做微信 UI 替代品（气泡只是档案的呈现，不是聊天客户端）；不发消息、不碰账号操作。
- 不做单篇文章摘要当卖点（微信 4.1.15 自己做了）。
- 不做云同步、不做账号体系、不做遥测。
- 不 fork 引擎代码到 app 仓库里养第二份。

---

## 2. 调研

### 2.1 引擎盘点：weflow-cli 已经有什么

| 能力域 | 引擎现状（代码事实） | app 里变成什么 |
| --- | --- | --- |
| 会话/消息 | `sessions` / `messages` / `messageQuery`，多分片 `message_*.db`，只读连接不变式 | 会话浏览三栏页 |
| 导出 | `export` HTML/MD/JSON/TXT/Excel，`--zip --password`（AES-256），稳定契约 `weflow-message/v1`（[DATA_CONTRACT](https://github.com/zhuobichen/weflow-cli/blob/main/docs/DATA_CONTRACT.md)） | 导出中心（任务队列） |
| 搜索 | `search-messages`（FTS 原样定位）、`search`（语义）、`fav`（收藏） | 统一搜索页 |
| 关系洞察 | `awaiting` / `promises` / `bonds` / `today` / `network` / `timeline`，只读本地、不调模型 | 洞察仪表盘 + 首页卡片 |
| 公众号日报 | `daily`（抓取+AI 摘要+邮件排期）、`daily-server` 阅读器（127.0.0.1:8765） | 日报阅读页（取代裸 HTML） |
| 知识库 | Vault、概念页两条线（Wiki/Chat）、`wiki graph` 自包含 2D/3D HTML、`wiki lint` | 知识库页 + 图谱内嵌 |
| 朋友圈/收藏 | `sns timeline/comments/media`、`fav list` | 收藏·朋友圈页 |
| 问答/助手 | `ask`（路由→证据→判定→组句→校验，判不了说「看不清」）、`agent`、助手守护进程 | 问答页（挂证据 chips） |
| 给 AI 用 | MCP stdio + HTTP（8790，Bearer），36 工具；`capabilities --json` 机器可读能力面 | 设置页一键复制 MCP 配置 |
| 已有 GUI | `resources/panel/`：Electron 悬浮球外壳 + 吉祥物（眼珠跟鼠标）、回环 8766（每请求 token）、`/api/status /api/memory /api/ask /api/pair` | **复用吉祥物与配对/token 模式**；悬浮球保留为可选 companion |
| Python 工作流 | 109 个脚本约 2.8 万行，自管 venv `~/.weflow-cli/venv`（`setup` 建） | 向导代跑，进度进任务队列 |
| 体检 | `check` / `check --report` / `check --json`（含 `nextSteps`）、`init-state.json` 区分「没跑过/跑失败」 | 向导与设置页的健康灯 |

两条对设计有直接约束的既有决策：

- **面板那条路上不加新端点**（`src/panel/server.ts` 注释原话）。8766 保持最小面：status/memory/ask/pair。app 不往这条路上堆 API。
- **助手只有一个大脑**：面板与微信内问答共用同一份记忆/配额（文件落在 `~/.weflow-cli`）。app 的问答必须接进同一个大脑，不能自己再养一份记忆。
- `/api/ask` 的语义要原样继承：**单飞**（上一句没完返回 429 BUSY，不入队）、**超时≠取消**（504 后那一轮仍可能跑完、仍落记忆占配额）。UI 必须照这个语义画，不能假装能取消。

### 2.2 同类桌面软件对比

| | WeFlow (weflow.top) | Moect | MemoTrace 留痕 | chatlog | WeChatMsg/PyWxDump | **zhaowen-app** |
| --- | --- | --- | --- | --- | --- | --- |
| 形态 | 桌面 GUI + 本地 HTTP API | 桌面 GUI（Win） | 桌面 GUI（Win，绿色免安装） | Wails GUI + CLI + HTTP/MCP | PyQt5 GUI | Electron 桌面 |
| 聊天浏览/导出 | ✅ 多格式 + 防撤回 | ✅ 七格式 + 朋友圈/表情包 | ✅ 气泡还原 + HTML/Word/PDF | ✅ 无限滚动 + 媒体渲染 | ✅ HTML/CSV | ✅ 五格式 + 加密 zip |
| 统计/年度报告 | ✅ 年报/双人报告/群画像 | ❌ | ✅ 可视化报告 | ✅（社区 chatlog-web 图表） | ✅ 词云/日历热图 | ✅ 洞察 + 年报（引擎 report） |
| 公众号日报 | ❌ | ❌ | ❌ | ❌ | ❌ | **✅ 独有** |
| 知识库/概念图谱 | ❌ | ❌ | ❌ | ❌ | ❌ | **✅ 独有** |
| 挂证据的自然语言问答 | ❌ | ❌ | ❌ | ⚠️ AI 总结（无证据链） | ❌ | **✅ 独有** |
| 关系洞察（承诺/欠话/温度） | ❌ | ❌ | ❌ | ❌ | ❌ | **✅ 独有** |
| MCP/给 AI 编辑器 | ⚠️ HTTP 映射 | ❌ | ❌ | ✅ | ❌ | ✅ 36 工具 |
| 任务队列 UI | ？ | ✅ 批量选择+队列 | ⚠️ 弹窗式 | ⚠️ | ❌ | ✅ 一等公民 |
| 深浅主题 | ？ | ✅ | ？ | ？ | ❌ | ✅ 全 token 双主题 |

来源：[WeFlow 功能综述（网闻录）](https://abxcyz.com/articles/2207)、[WeFlow 产品页综述（AI 星图）](https://myaiexp.com/zh/items/productivity/weflow)、[Moect 官网](https://mofan6.github.io/moect/)、[MemoTrace 介绍（3DM）](https://soft.3dmgame.com/down/400344.html)、[chatlog 功能镜像](https://ghub.com/bestK/chatlog)、[留痕体验文](https://xhh.club/e/p4HBYN3j762GPxdy0PJV)。

**每家偷师一点，每家避开一坑：**

- **WeFlow**：学「年度报告/双人报告」的仪式感（引擎已有 report/annual-report，app 给它一个生成入口和展示页）；学「本地 HTTP API 给脚本用」的开放姿态（我们已有 MCP，设置页露出）。
- **Moect**：学**叙事**——「把日常，好好留下来」，归档是有温度的动作，不是冷冰冰的 export；学**批量勾选 + 任务队列**的导出交互；学官网用**虚构数据交互演示**（app 的首启空态也用虚构示例，不碰真数据）。
- **MemoTrace**：学**气泡还原度与时间轴跳转**（引用、合并转发要能展开）；避开它的坑——导出完成只给一个弹窗路径，用户找不到文件（app：任务行内「打开所在目录」）。
- **chatlog**：学**服务页/AI 配置页**的信息组织（密钥、提供商、提示词各归其位）；学流式总结的体验方向（v1 先非流式，见 §6.7）。
- **WeChatMsg/PyWxDump**：反面教材——PyQt5 界面「无法检索、图片 bug、切换不流畅」，最后用户公认 **HTML 导出比 GUI 好用**。教训：**GUI 若不能比导出的 HTML 更好翻，就没有存在价值**。所以 app 的会话页必须赢过自家 export HTML：虚拟滚动、全局搜索、跳日期、证据定位。

### 2.3 审美参照（工具/阅读类，不是微信类）

| 参照 | 偷什么 | 用在哪 |
| --- | --- | --- |
| Readwise Reader / Matter（编辑式阅读） | 阅读宽度克制、衬线标题×无衬线正文、阅读进度条、quote card、高亮即笔记 | 日报阅读页、概念页 |
| Things 3（原生精修） | 纯底+近黑+一个强调色；缩进发丝线；展开成浮起卡片；强调色只给可点的东西 | 列表/会话行/任务行 |
| Linear（暗色 Bento） | 发丝线分块、靠层次不靠阴影、radial 晕光不霓虹 | 洞察仪表盘布局语法（配色仍走自家 token） |
| Raycast（命令面板） | Ctrl+K 一切可达、键盘优先、结果即动作 | 全局命令面板 |
| 自家悬浮球吉祥物 | 眼珠跟鼠标、blink/thinking/sorry/tired 序列帧已有 | app 内 companion 与问答状态 |

设计工作台对应条目：`app-huasu-app-zone`（第 10 原生精修 / 第 12 编辑式阅读 / 第 8 命令面板）、`fe-huasu-warm-editorial`、`fe-huasu-linear-bento`、`app-huasu-native-polish`。

### 2.4 生态风险（必须写进设计，不是脚注）

2026-01 起腾讯对 GitHub 微信导出/解密生态发起批量 DMCA（一次点名 4,195 个仓库，含 PyWxDump、WeChatMsg、chatlog、WeFlow、wechatDataBackup；多个头部作者主动删库）。来源：[社区整理](https://github.com/swaylq/juexing-skill/blob/main/references/get-your-data.md)（外部网页，未独立复核法务细节）。weflow-cli 目前仍在维护（MIT、自有仓库）。

对 app 的设计约束：

1. **合规姿态继承引擎**：只处理用户本人有权访问的本地数据；只读不变式；公开文档不展开进程内存/取密钥细节（引擎 AGENTS 规矩）。
2. **仓库与发布策略保守**：README 讲「个人数据档案/第二大脑」，不讲「破解微信」；取密钥向导只引导用户跑引擎既有命令，不在 app 文档里复述实现细节。
3. **不做自动更新强依赖**：更新走 GitHub Releases 手动/可选检查，避免把分发命脉押在单一渠道（见 §9 开放问题）。
4. 许可证建议 MIT（与引擎一致），但**这是你的决定**，列进开放问题。

### 2.5 调研结论

同类全部停在「读取层 + 导出层」；引擎的护城河在「分析层 + 证据层」。所以 app 的首页不该是导出按钮，而该是**今天的大脑**：那几年的今天、谁在等我回话、我答应过什么、今天读什么。导出放在它该在的地方——一个安静但随时可用的中心。

---

## 3. 信息架构与屏幕清单

### 3.1 导航

左侧固定 rail（图标+文字，可折叠成纯图标）：

```
今日        首页 Bento：今天的大脑
会话        三栏档案浏览
搜索        跨库统一搜索
问答        挂证据的助手对话
日报        公众号阅读
知识库      概念页 + 图谱
洞察        关系/承诺/温度仪表盘
收藏·朋友圈  收藏检索 + 动态时间线
导出中心    任务队列
设置        健康/账号/AI/隐私/外观/MCP
```

全局：`Ctrl+K` 命令面板（跳转/动作/直接问）；`Ctrl+1..9` 切页；托盘常驻（可选）；吉祥物 companion 默认**只在问答页与空态出现**，全局悬浮球作为可选开关（复用 panel 资产，不默认抢桌面）。

### 3.2 屏幕清单与优先级

| # | 屏幕 | 优先级 | 引擎依赖 |
| --- | --- | --- | --- |
| S0 | 首启向导（探测→setup→init→check→完成） | P0 | setup/init/check |
| S1 | 今日首页 | P1 | today/awaiting/promises/daily index |
| S2 | 会话浏览（三栏） | P0 | sessions/messages |
| S3 | 统一搜索 | P0 | search-messages/fav/search |
| S4 | 问答 | P1 | daemon /api/ask |
| S5 | 日报阅读 | P1 | daily 输出目录 |
| S6 | 导出中心 | P0 | export（job） |
| S7 | 洞察仪表盘 | P2 | bonds/promises/awaiting/network/timeline |
| S8 | 知识库+图谱 | P2 | wiki page/graph/lint |
| S9 | 收藏·朋友圈 | P2 | fav/sns |
| S10 | 设置 | P0（健康部分）/P1（其余） | check/config/capabilities |
| S11 | 命令面板 | P1 | 全部 |
| S12 | 年报展示页 | P2 | report/annual-report（job） |

---

## 4. 前端设计 · 审美

### 4.1 设计叙事：「暖纸档案室」

这个 app 管的事，在现实里长这样：**一间书房 + 一排档案柜**。读的时候是纸（日报、概念页、年报），翻的时候是档案（会话、搜索、任务）。所以界面分两种表面：

- **阅读表面**：暖纸底、衬线标题、克制行宽、大量留白——像出版物。
- **档案表面**：更冷的米白、发丝分隔线、等宽数字、紧凑行高——像索引卡。

强调色**不用微信绿**（避免「微信套壳」观感）：主色赤陶橙（纸上的印章），辅色黛青（档案夹的布脊）。微信绿只出现在「来源：微信」的小徽标上，作为**出处标记**而非品牌色。

### 4.2 三个候选方向（给你挑）

| | A 暖纸档案室（推荐） | B 原生精修（Things 3 式） | C 暗色仪器（Linear 式） |
| --- | --- | --- | --- |
| 底 | 奶油纸 #F6F1E7 | 纯白 #FFFFFF | 近黑 #101014 |
| 强调 | 赤陶橙 #C25E3A + 黛青 #2F6D62 | 一个蓝 #2E6BE6 | 去饱和蓝紫 #7C8CF8 |
| 气质 | 书房/出版物/有温度 | 工具/干净/无性别 | 数据仪器/开发者 |
| 与引擎品牌关系 | 延续 hero 的暖色与吉祥物 | 中性 | 与现有暖色资产冲突 |
| 风险 | 滑向「AI 默认奶油风」（工作台原话警告）→ 用档案表面的冷米白+等宽数字拉开 | 与同类工具观感趋同 | 长文阅读累，日报页要另做浅色 |
| 还原度 | 纯 CSS 95% | 95% | 90% |

**推荐 A**，理由：日报/知识库/年报是留存核心，阅读体验决定口碑；吉祥物与暖色 hero 资产可直接延续；洞察页用 Bento 布局语法但配色仍走 A 的 token，不会缝出第二种风格。**B/C 的完整 token 也已在工作台备着**，你选 B 或 C 只换 token 表，布局与组件规格不变。

### 4.3 Design Tokens（方向 A，浅色为默认）

#### 颜色

| token | 浅色 | 暗色 | 用途 |
| --- | --- | --- | --- |
| `--paper` | `#F6F1E7` | `#171310` | 窗口底 |
| `--surface` | `#FFFCF5` | `#211B15` | 卡片/气泡/输入框 |
| `--surface-2` | `#EFE7D8` | `#2A231B` | 嵌套面/侧栏/代码块 |
| `--ink` | `#231D15` | `#EFE7D9` | 主文字 |
| `--ink-2` | `#6F6558` | `#A99C8B` | 次文字 |
| `--ink-3` | `#9C9184` | `#7C7161` | 弱文字/占位 |
| `--hairline` | `#E4DAC8` | `#352D24` | 发丝分隔线/描边 |
| `--accent` | `#C25E3A` | `#E08A5C` | 主按钮/选中/自家气泡 tint 源 |
| `--accent-soft` | `#F4E0D3` | `#3A2A20` | 自家气泡底/选中行底 |
| `--teal` | `#2F6D62` | `#7FB8A8` | 链接/证据 chip/次按钮 |
| `--teal-soft` | `#DDEAE4` | `#22322C` | 证据 chip 底 |
| `--mark` | `#F5E3B3` | `#4A3D22` | 搜索命中高亮/阅读高亮 |
| `--ok / --warn / --bad` | `#3E7C4F / #B97F24 / #B4483C` | `#7FBF8E / #D9A94E / #D97F72` | 健康灯/任务状态 |
| `--wechat` | `#07C160` | 同 | 仅「来源：微信」徽标 |

暗色不是反色：纸变暖黑（`#171310` 带棕），强调提亮一档，阴影改黑底低透明。**所有组件只准引用 token，不准写死色值**（CI 加一条 grep 守卫）。

#### 字体

| token | 栈 | 用途 |
| --- | --- | --- |
| `--font-ui` | `"MiSans","HarmonyOS Sans SC","Microsoft YaHei UI",system-ui,sans-serif` | 界面正文 |
| `--font-serif` | `"Source Han Serif SC","Noto Serif SC",serif` | 品牌字标/页面大标题/日报文章标题 |
| `--font-read` | `"LXGW WenKai","Source Han Serif SC",serif` | 长文阅读可选字体（设置里三档：黑/宋/楷） |
| `--font-mono` | `"JetBrains Mono","Cascadia Code",Consolas,monospace` | 时间戳/计数/ID/代码 |

思源宋体与霞鹜文楷按子集化 woff2 随包（只打包常用字集，控制体积）；UI 字体走系统，不打包。

#### 字号 / 行高 / 行宽

`12` 注释 · `13` 次要 · `14` 正文 · `16` 导语 · `20` 节题 · `28` 页题（衬线） · `40` 品牌与年报大数字（衬线）。
UI 行高 1.5；阅读行高 **1.75**；阅读行宽 **68ch（约 720px）居中**；档案列表行高 44px（舒适）/ 36px（紧凑）。

#### 圆角 / 阴影 / 间距 / 动效

- 圆角：`6` 小控件 / `10` 卡片 / `14` 气泡与浮起卡 / `999` pill；Electron `-electron-corner-smoothing: 60%`。
- 阴影：`--shadow-1: 0 1px 2px rgb(35 29 21 / .05)`；`--shadow-2: 0 2px 6px rgb(35 29 21 / .07), 0 12px 32px rgb(35 29 21 / .09)`（浮起卡/命令面板）；暗色改 `rgb(0 0 0 / .4)` 系。**列表靠发丝线，不靠阴影**。
- 间距 4 基数：`4 8 12 16 24 32 48`。
- 动效：`120ms` 微反馈 / `200ms` 进出场 / `320ms` 页面切换；`cubic-bezier(.2,.7,.3,1)`；进场 = fade + 4px 上浮；列表 stagger ≤ 24ms/项；`prefers-reduced-motion` 全关。吉祥物 idle blink 4–7s 随机一次（序列帧已有）。
- 气泡：对方 = `--surface` + hairline 描边；自家 = `--accent-soft` 无描边；**不做微信绿气泡**。尾巴用 14px 圆角里那个 4px 角暗示方向，不画三角。

### 4.4 核心组件规格

| 组件 | 规格要点 |
| --- | --- |
| `SessionRow` | 44px 行；头像 32 圆角 10；名字 14/500；摘要 13 `--ink-2` 单行截断；右侧时间 12 mono `--ink-3`；置顶针 icon；选中 = `--accent-soft` 底 + 左侧 2px `--accent` 竖线；分隔线从头像右缘起（缩进发丝线） |
| `MessageBubble` | 最大宽 62%；文本 14/1.6；时间戳 hover 才显（12 mono）；引用块 = 左 2px `--teal` + `--surface-2` 底；合并转发 = 卡片内嵌 ≤3 条预览 + 「展开」；语音 = 波形条 + 时长 + 转写折叠；图片 = 圆角 10 缩略图 + 点击 lightbox；**每条右下角 hover 出「⌖ 定位」icon**（证据锚点） |
| `EvidenceChip` | pill；`--teal-soft` 底 `--teal` 字；`[1] 联系人A · 2026-11-08` 12px；点击 = 跳到原消息并 flash `--mark` 1.2s；问答答案里编号与 chip 一一对应 |
| `ArticleCard`（日报） | 来源徽标（类别色点）+ 标题 16/600 + 摘要 13 两行 + 阅读时长估计；已读 = 标题降为 `--ink-2` + 进度细线 |
| `JobRow`（导出中心） | 状态点（ok/warn/bad/running 旋转）+ 名称 + 参数摘要 13 mono + 进度条 2px + 右侧动作（取消/重试/打开目录）；失败行展开错误原文（脱敏后） |
| `HealthLight` | 三态圆点 + 一句人话 + 「下一步」按钮（直接吃 `check --json` 的 `nextSteps`，不自己编） |
| `CommandPalette` | 居中浮起卡 `--shadow-2`；输入 16；分组：跳转/动作/问一句；键盘全操作；结果右侧显示快捷键 |
| `MascotCompanion` | 复用 panel 序列帧；状态机：idle(blink)/thinking(问答中)/sorry(失败)/tired(配额尽)/happy(任务完成)；眼珠跟鼠标只在悬浮球模式启用 |
| `EmptyState` | 虚构示例数据（学 Moect）+ 一句叙事文案 + 一个动作按钮；**绝不显示真实联系人做演示** |

### 4.5 关键屏幕线框

**S2 会话浏览（三栏）**

```
┌────────┬──────────────────────────────┬───────────────┐
│ rail   │ 会话列表 280px                │ 消息时间线 flex │ 上下文 300px │
│        │ [搜索会话…]        [置顶|全部] │ ── 2026-11-08 ──│ 联系人A      │
│ 今日   │ ▸ 联系人A      11-08  [⌖]    │  [对方气泡]      │ 共同群 3 ·   │
│ 会话   │   示例群       11-07         │      [自家气泡]  │ 消息 12,408  │
│ 搜索   │   …(虚拟滚动)                │  [图片缩略图]    │ 活跃热力条   │
│ 问答   │                              │  [引用+展开]     │ [导出此会话] │
│ …      │                              │ ← 跳日期 [📅]    │ [搜此人说的话]│
└────────┴──────────────────────────────┴───────────────┘
```

时间线虚拟滚动、向上翻页加载更早（cursor = createTime+localId，见 §6.5）；日期分隔吸附顶栏；`Ctrl+F` 聚焦会话内搜索；上下文栏可折叠。

**S4 问答**

```
┌──────────────────────────────────────────────┐
│ 问答                          [默认|离线] [⌄轨迹]│
│                                              │
│   (吉祥物 thinking)                           │
│   答应过 2 件事，都还没做：                      │
│   1. 给「联系人A」发那份报表  [1]               │
│   2. 帮「示例群」问场地      [2]               │
│   ─────────────────────────                  │
│   [1] 联系人A · 2026-11-08 「周五前把报表发你」  │
│   [2] 示例群 · 2026-11-15 「我去问问场地的事」   │
│                                              │
│ [问一句…                            ] [发送]  │
│  上一句还在处理时：输入框禁用 + 「它还在想」     │
└──────────────────────────────────────────────┘
```

「看不清」原样显示为诚实徽标（`--warn`），不美化成道歉文案。轨迹抽屉默认收起（daemon 已给 trace）。

**S5 日报阅读**

```
┌──────┬───────────────────────────────────────┐
│日期轨 │  类别 chips：[AI][技术][文化][…]        │
│12-09 │  ┌ 文章列表 320px ┐ ┌ 阅读 pane ────────┐│
│12-08 │  │ ArticleCard   │ │ 衬线标题 28        ││
│12-07 │  │ ArticleCard✓  │ │ 来源·时间·阅读时长  ││
│ …    │  │ …             │ │ 正文 68ch/1.75     ││
│      │  │               │ │ [AI 摘要 ▾] [原文↗]││
│      │  └───────────────┘ │ 进度细线在顶栏      ││
│      │                    └───────────────────┘│
└──────┴───────────────────────────────────────┘
```

阅读 pane 顶部进度线；选中文字浮出「高亮/存为笔记卡」（写引擎卡片格式，走 job）；`[` `]` 翻篇。

**S1 今日首页（Bento）**

```
┌────────────────────────┬──────────────────────┐
│ 那几年的今天（1/3/5 年） │ 谁在等我回话 (n)      │
│ 三条原话卡，点击进会话    │ 列表 ≤5 + 查看全部    │
├───────────┬────────────┼──────────────────────┤
│ 我答应过的 │ 今日日报    │ 关系温度变化（spark） │
│ 未完成 n   │ 未读 n 篇   │ 变淡 top3            │
└───────────┴────────────┴──────────────────────┘
```

**S0 首启向导**：四步竖排进度（探测微信 → 建 Python 环境 → 初始化读库 → 体检），每步一个 HealthLight + 引擎原话提示 + 「下一步」；失败步给 `check --json nextSteps` 的命令按钮（代跑）；全程不出现终端窗口。多账号时按引擎规矩**必须显式选账号**。

### 4.6 暗色 / 无障碍 / 密度 / 语言

- 暗色：全 token 切换 + 跟随系统三档（浅/暗/系统）；阅读 pane 暗色下纸面换 `--surface`，不用纯黑。
- 无障碍：正文对比 ≥ 4.5:1（token 表已按此选值）；全键盘可达（rail/列表/面板都有焦点环 `--teal` 2px）；字号三档缩放（100/112/125%）只缩放阅读与正文，不缩放档案密度；动效可全关。
- 密度：舒适/紧凑两档（档案表面行高 44/36）。
- 语言：v1 简中；文案集中 `locales/zh-CN.ts`，结构预留 en（引擎 README 双语规矩在 app 仓库同样执行：改用户可见文案同步两种语言，v1 先只写 zh 但留键）。

---

## 5. 前端技术栈

### 5.1 外壳选型

| | Electron（选定） | Tauri 2 | Wails 3 |
| --- | --- | --- | --- |
| 引擎复用 | **直接跑 Node TS services + 既有 venv Python** | 需 Rust sidecar 重包 Node/Python，IPC 重写 | Go 宿主，同样要 sidecar |
| 既有资产 | panel 已是 Electron 外壳；koffi 原生 DLL（wcdb/wx_key）在 Node 侧现成 | 全部重验 | 全部重验 |
| Node 版本 | Electron ≥35 内置 Node 22.14+，满足引擎 `node:sqlite` 的 22.13 门槛（[Electron 37 = Node 22.16](https://electronjs.org/es/blog/electron-37-0)） | 无 Node | 无 Node |
| 包体积 | ~90–120MB（劣势，接受） | ~10MB | ~15MB |
| 结论 | **选它**：引擎是 Node+Python，外壳换语言等于重写桥 | 否 | 否 |

版本钉：**Electron 最新稳定 ≥37**（Chromium 138 / Node 22.16，corner-smoothing 可用）。

### 5.2 库清单

| 层 | 选型 | 理由 |
| --- | --- | --- |
| 构建 | electron-vite + Vite 6 | main/preload/renderer 三入口现成范式 |
| UI | React 19 + TypeScript strict | 生态与虚拟滚动/查询库匹配 |
| 服务端状态 | TanStack Query v5 | 分页/缓存/失效语义正好对应 cursor 翻页与 job 事件 |
| 客户端状态 | Zustand | 只装 UI 状态（布局/密度/主题/面板开合），不装数据 |
| 样式 | Tailwind CSS v4（`@theme` 接 token）+ 一份 `tokens.css` | token 单源；组件类不写死色值 |
| 长列表 | react-virtuoso | 消息时间线双向无限滚动 + 分组吸附 |
| 图表 | ECharts（按需引入） | 洞察 spark/热力/分布；年报复用引擎 HTML 时不引 |
| 图谱 | **内嵌引擎自包含 2D/3D HTML**（sandboxed iframe + postMessage 桥） | 不重写图谱；坐标缓存 `output/.graph3d-cache` 直接吃 |
| Markdown | marked + DOMPurify | 与引擎同栈，渲染概念页/日报摘要 |
| 契约 | zod | IPC 双向 schema 校验，main/preload/renderer 共用一份 |
| 测试 | Vitest + Testing Library；Playwright（Electron） | 单元 + 关键流程 e2e |
| 打包 | electron-builder：NSIS 安装版 + portable zip | 学 MemoTrace 绿色免安装；Win 优先 |
| 更新 | 可选检查 GitHub Releases（electron-updater 或自写检查器） | 默认不静默自更（§2.4 风险） |

### 5.3 renderer 工程规矩

- 目录按 feature 切：`features/{sessions,search,ask,daily,wiki,insights,favs-sns,exports,settings,onboarding,palette,today}`，每个 feature 自带 `components/ hooks/ viewmodels.ts`。
- **renderer 不 import 引擎任何代码**；只 import `contracts/`（zod schema + 类型）。数据一律走 preload 暴露的 typed API。
- Query key 规范：`['messages', sessionId, cursorDirection]`、`['daily', date]`…job 事件到达时精确 invalidate，不全局 refetch。
- 性能预算：冷启动到可交互 ≤3s（引擎懒加载）；会话列表首屏 ≤300ms；消息翻页 p95 ≤400ms；时间线滚动 60fps；renderer 常驻内存 ≤350MB（10 万条会话库实测验收）。
- 图片/媒体一律 `app-media://` 协议（§6.8），renderer 拿不到真实路径。

---

## 6. 后端设计

### 6.1 总原则

**app = GUI + app 本地状态；weflow-cli = 唯一引擎。** 不 fork、不复制 services 代码、不另养记忆。app 仓库里只有：外壳、界面、任务编排、app 本地偏好库、以及一层**引擎适配器**。

### 6.2 进程模型

```
┌────────────────────────── Electron ──────────────────────────┐
│ renderer (React, sandbox)                                    │
│   │ typed IPC (zod 校验, contextBridge)                       │
│ preload                                                      │
│   │                                                          │
│ main (窗口/托盘/协议/安全/job 持久化)                           │
│   │ MessagePort RPC (requestId + timeout + abort)            │
│ engine-host (utilityProcess)                                 │
│   ├─ weflow-cli services (库内调用, 热路径)                    │
│   ├─ pythonBridge → ~/.weflow-cli/venv/python (长任务子进程)   │
│   └─ CLI fallback: node cli.cjs <cmd> --json (长尾命令)        │
│   │                                                          │
│   └─ 助手问答 → 127.0.0.1:8766 daemon (若在跑) / 否则代起       │
└──────────────────────────────────────────────────────────────┘
        │ 只读                                   │ 读写(仅引擎自有产物)
        v                                       v
  微信本地库(immutable/副本只读)          output/ · ~/.weflow-cli/ · Vault
```

- **engine-host 用 utilityProcess**：重活（读库/Python/导出）不堵 main，崩溃不带走窗口；main 只做编排与持久化。
- **每条 RPC 都有超时与取消**，且取消一路传到 Python 子进程树（工作区门禁：每个 await 必自 settle、必接 abort；见 `zhaowen-dsh/docs/门禁-等待与取消.md` 同款规矩，app 仓库 CI 跑同款检查脚本思路）。
- 8765 阅读器端口**不再需要**（app 自己读 daily 输出目录）；8790 MCP 由设置页开关代管（起停走引擎命令）。

### 6.3 引擎接入：三个方案与取舍

| | A CLI 子进程 `--json` | B 库内 facade（推荐主路） | C 扩 daemon HTTP |
| --- | --- | --- | --- |
| 上游改动 | 0 | 小：加 `exports` map + `createEngine()` facade | 大，且**违背「面板不加新端点」既有决策** |
| 热路径延迟 | 每次起 Node ~200–500ms | 进程内，ms 级 | 网络回环，ms 级 |
| 契约稳定性 | CI 已守卫命令面（385 条 doc commands 0 mismatch） | 需新增 facade 契约测试 | 无 |
| 长尾覆盖 | 全（99 处 `--json`） | 只覆盖 facade 暴露面 | 只有 4 端点 |
| 结论 | **长尾与兜底** | **热路径主路** | **否决** |

**推荐 B + A 混合**：热路径（sessions/messages/search/fav/sns/insights/daily-index/wiki）走 facade；长尾（report/annual-report/sync/skill/plugin/导出细节参数）走 CLI `--json`。facade 未覆盖又无 `--json` 的命令，v1 不做进 UI（列进 backlog，不硬做）。

### 6.4 上游 weflow-cli 的最小改动清单（文档交维护者过目，不提 issue/PR）

> 流程（2026-12-09 定）：**不提 issue、不提 PR**。下面清单已扩写为独立文档 [upstream-facade-request.md](docs/upstream-facade-request.md)，由你转给 weflow-cli 维护者过目；做不做、怎么做由维护者按仓库规矩定。若否决，app 退方案 A（全走 CLI `--json`），不阻塞评审与施工。

1. `package.json` 加 `exports`：`"."`（createEngine facade）、`"./contracts"`（weflow-v1 类型与 zod schema）。**不改任何现有行为**。
2. 新增 `src/engineFacade.ts`：`createEngine({ dataRoot?, python? })` 返回受控服务面（chat/contact/search/favorites/sns/insights/dailyIndex/wiki/config/privacy/capabilities），内部就是现有 services 的薄组装；**不暴露取密钥/进程内存类能力**。
3. `test/engine-facade.test.ts`：facade 每个方法与对应 CLI `--json` 输出做**同数据对照**（正对照在内，空对照判无效——引擎 AGENTS 的负声明规矩）。
4. （可选，M3 后再议）daemon `/api/ask` 流式变体：需先写 DECISIONS 条目推翻「不加新端点」，**默认不做**；v1 问答非流式 + thinking 态。
5. 版本号与 CHANGELOG 按引擎规矩走；facade 属公共 API 面，进 DECISIONS。

> 这一步是「基于自己项目开发」的正解：上游长出一个**受控门面**，下游 app 只认门面与 CLI 契约，两边各自迭代不互锁。

### 6.5 IPC / RPC 契约（节选，完整表进 `contracts/ipc.ts`）

| channel | 入参 | 出参 | 引擎映射 |
| --- | --- | --- | --- |
| `app.capabilities` | – | capabilities JSON + 版本 | facade/CLI |
| `health.check` | `{report?}` | check JSON（含 nextSteps） | CLI |
| `setup.run` / `init.run` | `{account?}` | jobId | CLI（job） |
| `sessions.list` | `{query?,filter?,pinned?}` | `SessionVM[]` | facade |
| `messages.page` | `{session,cursor?,dir,limit}` | `{items:MessageVM[],nextCursor,coverage}` | facade（weflow-v1） |
| `messages.jump` | `{session,date}` | cursor | facade |
| `search.messages` | `{q,since?,until?,session?,type?}` | hits+snippet | facade |
| `search.semantic` | `{q}` | hits+score | facade/search |
| `favorites.list` | `{type?,keyword?,page}` | items | facade |
| `sns.timeline` | `{page,withComments?}` | items+media refs | facade |
| `insights.*` | `{days?,with?}` | 各洞察 VM | facade |
| `daily.index` / `daily.day` / `daily.article` | `{date}` | 目录/文章 VM（读 output 目录） | 文件读 |
| `daily.regenerate` | `{date,noAi?}` | jobId | CLI（job） |
| `wiki.search` / `wiki.page` / `wiki.graph` / `wiki.lint` | … | 页 VM / html 路径 / lint 报告 | facade+文件 |
| `ask.send` | `{text,sceneId?}` | reply+evidence+trace | **daemon 8766** |
| `ask.status` / `ask.memory` | – | status/memory | daemon |
| `export.start` | `{sessions[],format,range?,zip?,password?}` | jobId | CLI（job） |
| `jobs.list/get/cancel/retry` | … | job VM | app.db |
| `settings.get/set` | `{key,value}` | ok | facade config（白名单键+审计） |
| `media.resolve` | `{messageRef}` | `app-media://…` | main 协议 |
| `palette.query` | `{q}` | 动作/跳转列表 | 本地索引 |

事件通道：`job.progress` / `job.done` / `job.failed` / `ask.busy` / `engine.crashed` / `capabilities.changed`。
**MessageVM 直接复用 weflow-v1 字段**（localId/isSend/createTime/messageType/parsedContent/…），UI 不 invent 第二套消息模型；`coverage.mayHaveMore` 原样透传给翻页逻辑。

### 6.6 任务系统（一等公民）

- 持久化在 app.db `jobs` 表；kind：`export / daily / sns-media / setup / init / wiki-compile / graph-build / annual-report / note-card`。
- 生命周期：`queued → running → done | failed | cancelled | interrupted`（启动时把上次 running 标 interrupted，给「重试」）。
- 并发闸：Python 重任务 ≤2 同时；导出类 ≤1（IO 密集）；问答不占 job 闸（走 daemon 单飞）。
- 进度：Python 脚本 stdout 的 JSON 行（引擎已有部分脚本输出进度；没有的按阶段估算并**标明是估算**）；CLI 长任务用轮询输出文件 mtime/计数兜底。
- 取消：renderer → IPC abort → host AbortController → **kill 整棵子进程树**；超时分支自己 settle（门禁铁律）。daemon ask 的 504 **不假装取消**：UI 文案「不再等待，但它可能仍在跑」。
- 完成通知：托盘气泡 + JobRow 状态 + 吉祥物 happy 一帧；「打开所在目录」用 `shell.showItemInFolder`。

### 6.7 助手单脑策略

1. 启动时读 `~/.weflow-cli/assistant_endpoint.json`：daemon 在跑 → 问答走 8766（token 从 endpoint 文件读，**不进 argv、不进 renderer**，main 代持）。
2. 没在跑 → app 代起 daemon（等价 `weflow-cli assistant start` 的分离进程），再走同一条路。**app 内不 new 第二份 AssistantService**。
3. BUSY(429) → 输入框禁用 + 「它还在想」+ 轮询 status；TIMEOUT(504) → 诚实文案；quota-exceeded → tired 吉祥物 + 配额说明。
4. 记忆审计页直接吃 `/api/memory`（只读、桶由服务端定），设置页给「它记住了什么」入口——继承面板的隐私姿态。

### 6.8 app 本地存储与媒体协议

`~/.zhaowen-app/app.db`（`node:sqlite`，Node 22.16 内置，免原生重编译）：

```sql
prefs(key TEXT PK, value TEXT)            -- 主题/密度/字体/布局/悬浮球开关
pins(session_id TEXT PK, sort INTEGER)
reads(kind TEXT, ref TEXT, read_at INTEGER, progress REAL, PK(kind,ref))
jobs(id TEXT PK, kind TEXT, params TEXT, state TEXT, progress REAL,
     created_at INTEGER, started_at INTEGER, finished_at INTEGER,
     error TEXT, output_path TEXT)
history(q TEXT, kind TEXT, at INTEGER)
media_cache(hash TEXT PK, path TEXT, bytes INTEGER, at INTEGER)  -- 仅指针
```

**不存消息正文、不存联系人表**——聊天数据永远留在引擎域；app.db 只存 UI 状态与指针。
媒体：main 注册 `app-media://` 自定义协议，**白名单根**（引擎媒体目录 + 导出目录 + 缩略图缓存目录），路径穿越校验；缩略图缓存按内容 hash 命名落 `~/.zhaowen-app/cache/`，可一键清。

### 6.9 Python 运行时与首启

- 不随包带 Python（体积/许可/杀软误报）。向导代跑 `setup`（建 `~/.weflow-cli/venv`），复用引擎自管 venv；已装过 CLI 的机器直接探测复用。
- 探测不到可运行 Python → 向导给下载引导页（官方链接），不静默失败。
- macOS 密钥路径限制（需口令/临时关 SIP 等）按 `capabilities.platform` 三态显示：「可用 / 尚未标定 / 本平台不支持」，**不把未标定写成不支持**（引擎既有教训）。

### 6.10 安全与隐私清单

1. `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、无 remote 模块。
2. renderer CSP：`default-src 'self' app-media:`；图谱 iframe 单独 sandbox（`allow-scripts`，无 same-origin）。
3. 所有回环 HTTP 只绑 127.0.0.1；token 每进程随机、文件 0600 语义（Windows ACL 等价）；配对码一次性 60s（继承 panel）。
4. 密钥/token/ wxid /真实路径**不进 renderer、不进日志、不进崩溃报告**；日志脱敏走引擎 privacy 服务。
5. 微信库只读不变式继承（immutable / 临时副本）；app 自身代码 CI 加守卫：禁止对微信库路径开写连接。
6. 零遥测；崩溃报告默认关，开也只含堆栈与版本，不含数据。
7. 导出加密 zip 密码只存内存，不落 app.db。
8. 设置页写引擎配置走白名单键 + 审计行（谁/何时/改了什么），继承引擎 config 规矩。
9. 插件/MCP 开关代管时，展示引擎的确认门语义（未 trusted 插件需 confirm），app 不绕过。
10. 公开文档不展开取密钥/内存扫描实现（§2.4）。

### 6.11 大数据与性能策略

- 消息翻页 cursor 严格按 DATA_CONTRACT：`createTime + localId`  tie-break，**不把 localId 当全局唯一**。
- 会话列表/洞察结果进 Query 缓存 + app.db 轻缓存（指针级），冷启动先显缓存再后台刷新。
- 图谱：5 万概念页级别直接内嵌引擎缓存 HTML（坐标已缓存），iframe 懒加载 + 「重新布局」走 job；不在 renderer 重算力导向。
- 搜索命中高亮在 renderer 做（snippet 已由引擎给），不全文拉回。
- 图片：缩略图协议 + `loading=lazy` + lightbox 才取原图；语音转写折叠不预取。

### 6.12 版本兼容与能力握手

- `package.json` 钉 `weflow-cli: ^1.28.4`；启动握手读 capabilities：版本低于 facade 引入版 → 引导升级（给 npm 命令按钮代跑）；平台能力三态驱动向导与功能门（灰掉不可用功能并说明原因，不隐藏）。
- 契约测试：app CI 跑「facade vs CLI --json 同数据对照」+ weflow-v1 schema 快照；引擎 minor 升级不破坏字段语义（引擎既有承诺）。

---

## 7. 仓库结构与工程

```
zhaowen-apps/zhaowen-app/     # 已定（2026-12-09）：现有公开仓库 zhuobichen/zhaowen-apps 内的独立目录
  package.json                # electron-vite 单包，pnpm 或 npm 均可（建议 npm，与引擎一致）
  electron.vite.config.ts
  src/
    main/        index.ts windows.ts tray.ts jobs.ts protocol.ts security.ts daemon.ts
    preload/     index.ts api.ts
    engine-host/ host.ts rpc.ts facadeAdapter.ts cliAdapter.ts pythonJobs.ts
    contracts/   ipc.ts jobs.ts viewmodels.ts   # zod，三进程共用
    renderer/
      app.tsx routes.tsx
      styles/tokens.css
      features/{today,sessions,search,ask,daily,wiki,insights,favs-sns,exports,settings,onboarding,palette}/
      components/  # SessionRow MessageBubble EvidenceChip JobRow HealthLight Mascot…
      locales/zh-CN.ts
  resources/     icons/ mascot/（从引擎包复制序列帧，注明来源与许可）
  test/          unit/ e2e/ contract/
  docs/          DESIGN.md（本文） DECISIONS.md（开工后）
（apps 仓库根）.github/workflows/ci-zhaowen-app.yml   # paths 过滤只认 zhaowen-app/**，不扰 MapMate/VideoQuiz
```

CI 内容：build + unit + contract 对照 + token 守卫（组件禁写死色值）+ 只读守卫（禁对微信库开写连接）。
发布：electron-builder → NSIS 安装版 + portable zip；GitHub Releases 附 sha256（release tag 用 `zhaowen-app-vX.Y.Z` 前缀，与合集里其它项目区分）；README 双语（zh 先写、en 同改的规矩继承）；CHANGELOG 只记用户可见变化。

---

## 8. 里程碑与验收

| | 内容 | 验收标准 |
| --- | --- | --- |
| M0 | 本设计评审通过；建本地仓库骨架 | 你点头；仓库目录与本文 §7 一致 |
| M1 | 上游 facade（维护者按文档落地；未落地则先走方案 A）+ 外壳骨架 + 首启向导 + 健康页 | 干净 Win 机器不碰终端走完 setup→init→check 看到会话；多账号必选；失败步给 nextSteps |
| M2 | 会话三栏 + 统一搜索 + 导出中心 | 1 万条会话滚动 60fps；跳日期/会话内搜可用；导出 HTML 与 CLI 同契约；job 取消真杀进程树；关重开 interrupted 可重试 |
| M3 | 问答 + 日报阅读 | 证据 chip 点回原消息并 flash；BUSY/TIMEOUT/quota 三态 UI 语义正确；日报阅读页排版过 §4 验收（行宽/行高/进度/高亮） |
| M4 | 洞察 + 知识库图谱 + 收藏·朋友圈 + 年报页 | 洞察数字与 CLI 同数据一致；5 万页图谱经缓存可用；sns 媒体落地走 job 且带 confidence 展示（引擎的 `~`/low 语义不美化） |
| M5 | 暗色/无障碍/密度/打包/文档 | 双主题全 token；键盘全可达；NSIS+portable 出包；README 双语；CI 全绿 |

每个里程碑结束跑：`npm run build` + 单元 + 契约对照 + e2e 关键流程；涉及引擎改动按引擎 AGENTS 全规矩走（PROJECT_STATE/DECISIONS/CHANGELOG/双 README）。

---

## 9. 风险与开放问题

### 风险

| 风险 | 缓解 |
| --- | --- |
| DMCA 生态压力（§2.4） | 合规姿态 + 保守分发 + 不展开取密钥细节；法务结论不承诺 |
| 微信版本漂移 | 能力握手 + 三态门；引擎已有版本机制研究，app 只消费结论 |
| Python 首启体验 | 向导代跑 + 复用已有 venv + 明确引导页；不静默失败 |
| Electron 体积/杀软误报 | portable zip 备选；签名证书是钱的问题，列开放问题 |
| 大数据性能 | §6.11；M2/M4 有实测验收线 |
| daemon 单飞与超时语义 | UI 照 429/504 原样画，不假装可取消 |
| 上游 facade 引入公共 API 面 | 维护者按文档落地 + DECISIONS + 契约测试；facade 薄、不泄敏感能力 |

### 开放问题（等你拍板）

1. **产品名**：沿用「第二大脑」？还是另起（如「闻记」「档案室」）？repo 名定 `zhaowen-app`。
2. **审美方向**：A 暖纸档案室（推荐）/ B 原生精修 / C 暗色仪器？
3. **仓库归属**：已定（2026-12-09）——`zhuobichen/zhaowen-apps` 内独立目录 `zhaowen-app/`，PUBLIC。**许可证仍待定**：MIT？
4. **平台顺序**：Windows 优先、mac/Linux 分期（引擎 macOS 读库已有真机路径但密钥受限）——确认？
5. **上游 facade**：流程已定（2026-12-09）——不提 issue/PR，文档由你转维护者过目（[upstream-facade-request.md](docs/upstream-facade-request.md)）；**维护者是否同意改动**仍待回音。否决则退方案 A。
6. **更新与签名**：自动更新检查要不要？代码签名证书买不买（影响 SmartScreen 观感）？
7. **吉祥物**：app 内 companion 默认开？全局悬浮球默认关（可选开）——确认？
8. **v1 范围**：P0/P1 进 v1（S0-S6+S10+S11），P2（洞察/知识库/收藏朋友圈/年报）进 v1.1——还是全塞 v1？

---

## 10. 参考

- 引擎：[ARCHITECTURE](https://github.com/zhuobichen/weflow-cli/blob/main/ARCHITECTURE.md) · [POSITIONING](https://github.com/zhuobichen/weflow-cli/blob/main/docs/POSITIONING.md) · [DATA_CONTRACT](https://github.com/zhuobichen/weflow-cli/blob/main/docs/DATA_CONTRACT.md) · [PROJECT_STATE](https://github.com/zhuobichen/weflow-cli/blob/main/docs/PROJECT_STATE.md) · `src/panel/server.ts`
- 同类：[WeFlow 综述](https://abxcyz.com/articles/2207) · [WeFlow 产品页综述](https://myaiexp.com/zh/items/productivity/weflow) · [Moect](https://mofan6.github.io/moect/) · [MemoTrace](https://soft.3dmgame.com/down/400344.html) · [chatlog 镜像](https://ghub.com/bestK/chatlog) · [留痕体验](https://xhh.club/e/p4HBYN3j762GPxdy0PJV)
- 生态风险：[DMCA 社区整理](https://github.com/swaylq/juexing-skill/blob/main/references/get-your-data.md)（外部，未独立复核）
- 审美：设计工作台 `app-huasu-app-zone`(10/12/8) · `fe-huasu-warm-editorial` · `fe-huasu-linear-bento` · `app-huasu-native-polish`；[Readwise vs Matter](https://calmevo.com/readwise-vs-matter/) · [Matter 评测](https://productivity-apps.com/apps/matter)
- 技术：[Electron 37（Node 22.16）](https://electronjs.org/es/blog/electron-37-0)

---

*评审方式：直接在本文件上改或批注（GitHub 在线编辑或本地 clone 皆可，手动保存的 diff 我看得见）；你确认后我按 M0→M1 开工。未确认前不写代码、不改 weflow-cli。*