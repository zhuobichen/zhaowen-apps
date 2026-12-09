# weflow-cli 需要做什么 · 评审稿（需求 + 原因）

> 提请方：zhaowen-app 设计侧 · 2026-12-09 · **供你（owner）审核**；你批准后我才把同意项转给 weflow-cli 维护者。
> 规矩：**不提 issue、不提 PR**；每条需求都有「不做的退路」，**没有任何一条阻塞 app 评审与施工**。
> 代码事实均标注文件/行号（v1.28.4，2026-12-09 读取）；示例用占位符。
> 配套：设计稿 [DESIGN.md](../DESIGN.md) · 维护者实施规格 [upstream-facade-request.md](upstream-facade-request.md)（R1 的细化版）

---

## 0. 怎么审

每条给四样：**做什么 / 为什么 / 不做的退路 / 验收**。你在每条后面批「同意 / 否决 / 改…」即可。
否决 = 走退路，app 照做，只是体验或延迟差一档；我不会因为某条被否就停摆。

## 1. 总览

| # | 需求 | 优先级 | 上游成本 | 不做的退路 |
| --- | --- | --- | --- | --- |
| R1 | 公共门面 `createEngine()` + `exports`（含媒体解析） | P0 | 小（~300–500 行薄组装+测试） | 全走 CLI `--json`，热路径每次 +200–500ms |
| R2 | 长任务**机器可读进度**协议（`--progress-json`） | P1 | 小–中（改 6–10 个脚本的输出层） | 正则解析现有人读进度行 + 标「估算」 |
| R3 | config 写入**审计行** | P2 | 小 | app 自己在 app.db 记审计（姿态等价，少引擎侧一份） |
| R4 | 问答**流式**变体（可选） | P2 | 中，且需推翻既有决策 | 非流式 + thinking 态 + 轮询（v1 默认就这样） |
| D1 | 文档：把「GUI 内嵌 pty 跑 human-gated 命令」写成受支持集成模式 | P1 | 极小（纯文档） | app 自己写进自家 docs，引擎不背书 |

**明确不需要上游改的**（已核实存在，避免多要）：`capabilities --json` 平台三态、`check --json nextSteps`、`setup --yes/--non-interactive`（setup.ts:23/27）、`export/messages --non-interactive`、daily 的 `.articles.json` 机器索引、`weflow-message/v1` 契约与 coverage、sessions 摘要、avatar 命令、fav/sns/insights 的 `--json`、MCP 配置面、`init --account` 多账号显式选择。

---

## 2. 逐条

### R1 公共门面 `createEngine()` + `exports` map（含媒体解析）

**做什么**：`package.json` 加 `exports`（`"."` → 门面、`"./contracts"` → weflow-v1 类型）；新增 `src/engineFacade.ts` 薄组装现有 services；新增对照测试。方法面见 [upstream-facade-request.md](upstream-facade-request.md) §3，**其中必须含 `media.resolve(messageRef)`**（解密/定位单条消息的图片缩略图与原图，只读+缓存）。

**为什么**：
- 会话页翻页/滚动是**每次交互都要调引擎**的热路径。CLI 子进程每次起 Node ~200–500ms，翻十页就是几秒纯等待；门面进程内调用是 ms 级。这是「GUI 必须赢过自家 export HTML」那条产品判据（DESIGN §2.2）的直接支撑。
- 现在 package **没有 `main`/`exports`**（已核实），app 若 deep-import `dist/services/*` 等于把内部结构当契约，上游一重构就碎；门面是唯一有承诺的中间层。
- 媒体解析不给门面，app 就只能显示占位图——气泡页没有图，档案感塌一半。

**不做的退路**：全走 CLI `--json`（99 处现成）。代价：热路径延迟、媒体走 `media-export` 子进程批量解（慢但可用）。设计稿方案 A 已写好，切换只是一个 adapter 文件。

**验收**：门面与 CLI `--json` 同合成夹具输出一致（正对照在测试内）；现有命令面守卫 0 mismatch；不泄取密钥/内存扫描能力；只读不变式有守卫。

### R2 长任务机器可读进度协议

**做什么**：给导出/日报/图谱/朋友圈媒体这类分钟级任务加 `--progress-json`（或环境变量开关）：stdout 每阶段一行 JSON `{stage,done,total,unit}`，人读输出不变（双通道）。首批覆盖 `export_chat_html.py`、`biz_daily.py`、`sns media`、`compile_wiki.py`、图谱构建。

**为什么**：
- 导出中心是 app 的一等公民（DESIGN §6.6）：进度条、剩余估计、取消后的部分产出说明，都依赖**结构化**进度。
- 现状进度是**人读文本**：`export_chat_html.py:3077-3080` 打 `Formatting i/N...`、`:3213` 打 `[t+…s] label`。app 正则解析能跑，但上游改一个措辞就静默碎——正是引擎自己最恨的「静默失败」形状。
- 没有结构化进度，UI 只能转圈或标「估算」，分钟级任务里转圈=用户以为卡死=杀进程=数据半成品。

**不做的退路**：正则解析现有行 + 明确标「估算」+ 阶段灯（按输出文件 mtime/计数兜底）。体验差一档，但可用；解析器加正对照测试防静默碎。

**验收**：开关关闭时输出字节级不变（旧消费者不受影响）；开启时每行可 `JSON.parse`；含 total 未知时的 `total:null` 语义。

### R3 config 写入审计行

**做什么**：`configService.set` 落一条审计（时间/键/旧值哈希/新值哈希/调用来源），`config audit --json` 可读；敏感值只存哈希不存明文。

**为什么**：app 设置页会代写引擎配置（AI 端点、隐私白名单、daily 开关）。引擎现有 configService **未见审计字段**（grep 无命中）。隐私姿态上「谁改了什么」应有一份引擎侧权威记录，而不是只信 GUI 自述；出了「摘要怎么突然出网了」这类问题能对账。

**不做的退路**：app 在 app.db 记自己的审计行（键/时间/来源=app），引擎侧无记录。姿态等价但少一份权威源；可接受。

**验收**：审计不含明文密钥；读审计不需要提权；现有 `config get/set` 行为不变。

### R4 问答流式变体（可选，默认不做）

**做什么**：daemon 加流式 ask（SSE 或分块），或门面暴露 `ask.stream()`。

**为什么**：`ask` 一轮可能几十秒（路由→取证据→判定→组句）。非流式期间 UI 只有 thinking 态；流式能先出路由/证据再出结论，等待感差很多。

**为什么标可选**：它要推翻「面板那条路上不加新端点」的既有决策（server.ts:336 注释原话），安全面也要重审。**我不建议 v1 做**；列在这里是让你知道这个体验债存在、以及它的价格。

**不做的退路**：v1 默认方案——thinking 吉祥物 + 「它还在想」+ BUSY/TIMEOUT 诚实语义（DESIGN §6.7）。完全可用。

**验收**（若做）：先写 DECISIONS 条目；流式不绕过单飞/配额/脱敏；504 语义不变。

### D1 文档：承认「GUI 内嵌 pty」是受支持的集成模式（纯文档）

**做什么**：在 OPERATIONS/DOWNSTREAM 加一节：human-gated 命令（`init` / `dbkey --force` / `sns capture-key` / `login-wechat`）允许 GUI 用**内嵌伪终端**（node-pty + xterm 一类）承载交互，人在 GUI 里看见并回答提示；禁止的是**无人值守绕过**，不是禁止换一块屏幕。

**为什么（这条是本清单里最重要的发现）**：
- `init --json` **只输出预览**，真初始化必须交互终端（bin/weflow-cli.ts:734、755-761；docs/AI_INTERFACE.md:79、PROJECT_STATE.md:581）。这是**故意的人类门**：防 agent 静默扫盘/取密钥/写配置。
- 所以 app「不碰终端走完向导」的承诺**不能靠上游开门实现**——开门就毁了这条安全决策。正确解是 app 内嵌一块真终端（pty），把提示原样渲染进向导页，人在 app 里点/答；人类门保留，只是屏幕换了。
- 这需要**零上游代码改动**；但值得引擎文档背书一句，否则下一个 GUI 集成者会以为只能外置终端、或试图绕门。

**不做的退路**：app 自家 docs 写清该模式；引擎不背书。功能不受影响。

**验收**：文档明确「pty 承载 ≠ 绕过人类门」；不新增任何无人值守路径。

---

## 3. 一条设计约束（不是需求，别审错对象）

**human-gated 命令永远人在回路**：app 向导里 init/取密钥/扫码登录这几步 = 内嵌终端 pane + 人话解释 + 引擎原样提示。macOS 口令输入走 UI 密码框 → `WEFLOW_PASSPHRASE` 环境变量（引擎已支持，bin/weflow-cli.ts:732），**口令不进 argv、不进日志**。这条是 app 侧自我约束，上游无需做任何事。

## 4. 审核清单

- [ ] R1 门面+exports（含 media.resolve）：同意 / 否决 / 改
- [ ] R2 进度协议：同意 / 否决 / 改
- [ ] R3 config 审计：同意 / 否决 / 改
- [ ] R4 流式（建议否决留债）：同意 / 否决 / 改
- [ ] D1 pty 集成文档：同意 / 否决 / 改
- [ ] 许可证（上一轮遗留）：MIT / GPL-3.0 / 不挂 / 再议

批准后：R1 以 [upstream-facade-request.md](upstream-facade-request.md) 为实施规格转维护者；R2/R3/D1 我补写同格式实施规格再转；被否项我在 DESIGN.md 里把退路转正。全程不提 issue/PR，除非你另说。