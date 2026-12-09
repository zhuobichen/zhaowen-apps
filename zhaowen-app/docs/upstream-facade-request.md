# 上游改动请求：weflow-cli 引擎门面（engine facade）

> 提请方：zhaowen-app（weflow-cli 的桌面外壳）设计侧 · 2026-12-09
> 状态：**供维护者过目**。按用户决定，**不提 issue、不提 PR**；本文档交维护者评审，是否做、怎么做、何时做由维护者按仓库规矩定。app 侧不碰 weflow-cli 任何文件。
> 配套设计稿：<https://github.com/zhuobichen/zhaowen-apps/blob/main/zhaowen-app/DESIGN.md>（§6.3–6.5）
> 文中示例一律占位符（`联系人A`、`示例群`、`YOUR_API_KEY`）；不含真实数据、密钥、路径。

---

## 1. 为什么需要这个改动

zhaowen-app 的热路径（会话列表、消息翻页、搜索、收藏、朋友圈、洞察、日报索引、概念页）需要**进程内、毫秒级**调用引擎服务。现有三条路都不合适：

| 路 | 问题 |
| --- | --- |
| CLI 子进程 `--json` | 每次起 Node ~200–500ms；翻页/滚动场景累积明显。适合长尾命令，不适合热路径 |
| 扩 8766 daemon HTTP | **违背既有决策**：`src/panel/server.ts` 明确「面板那条路上不加新端点」；且 daemon 面保持最小是安全姿态 |
| app 直接 deep-import `dist/services/*` | 无公共 API 承诺，内部重构即破坏下游；等于把内部结构当契约 |

因此请求上游长出一个**薄而受控的公共门面**：`createEngine()`。app 只认门面与既有 CLI/数据契约，两边各自迭代不互锁。

## 2. 改动清单（全部加法，不改现有行为）

1. **`package.json` 加 `exports`**（当前无 `main`/`exports`，已核实）：
   - `"."` → `dist/engineFacade.js`（+ types）
   - `"./contracts"` → `dist/contracts/index.js`（weflow-v1 消息契约的类型与 schema）
   现有 `bin`（`weflow-cli` / `weflow-mcp`）与 `files` allowlist 不受影响；`dist/` 已在 allowlist 内。
2. **新增 `src/engineFacade.ts`**：`createEngine(opts?)` 返回受控服务面（§3）。内部是现有 services 的**薄组装**，不新写业务逻辑。
3. **新增 `test/engine-facade.test.ts`**：门面每个方法与对应 CLI `--json` 输出做**同数据对照**；正对照放在脚本内（空对照判比较无效，遵循仓库「负声明需正对照」规矩）；夹具用合成数据。
4. **文档协议同步**（按仓库 AGENTS）：`docs/DECISIONS.md` 新增条目（公共 API 面与安全边界）；`docs/PROJECT_STATE.md` 更新能力面；`docs/DOWNSTREAM.md` 加门面用法节；CHANGELOG 记一条用户（下游开发者）可见变化；双 README 是否提门面由维护者定（建议 DOWNSTREAM 为主、README 一句带过）。

预估工作量：门面本体 ~300–500 行薄组装 + 对照测试；一个 PR 可完成。

## 3. 门面 API 面（建议）

`createEngine({ dataRoot?, pythonCommand?, onLog? })` → 以下方法。**返回形状一律复用现有 JSON/契约，不发明第二套视图模型**：

| 方法 | 映射现有实现 | 对应 CLI |
| --- | --- | --- |
| `capabilities()` | capabilities 组装 | `capabilities --json` |
| `sessions.list({query?,filter?})` | chatService / sessions 域 | `sessions --json` |
| `messages.page({session,cursor?,dir,limit})` | messageQuery（weflow-v1 envelope + coverage） | `messages --json` / `export json --contract weflow-v1` |
| `search.messages({q,since?,until?,session?,type?})` | 搜索域 | `search-messages --json` |
| `favorites.list({type?,keyword?,page})` | favorites 服务 | `fav list --json` |
| `sns.timeline({page,withComments?})` | sns 服务 | `sns timeline --json` |
| `insights.awaiting/promises/bonds/today/network/timeline(opts)` | insights 域 | 各同名 `--json` |
| `daily.index({from?,to?})` / `daily.day(date)` | 读 `output/biz-daily/` 索引 | `daily-server` 数据面 |
| `wiki.search/page/graphPath/lint(opts)` | wiki 域 + 图谱缓存路径 | `wiki … --json` |
| `config.get(key)` / `config.set(key,value)` | configService（**白名单键 + 审计**） | `config get/set` |
| `privacy.gates()` | privacy/whitelist 服务 | `capabilities` 安全段 |

Cursor 语义严格按 [DATA_CONTRACT](https://github.com/zhuobichen/weflow-cli/blob/main/docs/DATA_CONTRACT.md)：`createTime + localId` tie-break，`coverage.mayHaveMore` 原样透出；**localId 不作全局唯一**。

## 4. 明确不做（边界）

- **不**给 8766 daemon 加端点；**不**在本请求里做流式 ask（那是另一个请求，需先推翻「不加新端点」决策，默认不做）。
- **不**暴露取密钥、进程内存扫描、平台自动化类能力；门面只读微信库（继承只读不变式：immutable / 临时副本）。
- **不**新增写工具面：写仅限 config 白名单键（带审计），与 CLI 现状一致。
- **不**改任何现有命令的行为、参数、输出；`check_readme_commands.py` 守卫面不变（无新 CLI 命令）。
- **不**在返回值里带密钥/token/wxid 以外的敏感字段超出 CLI 现状；脱敏沿用 privacy 服务。

## 5. 兼容与版本

- 属**加法**：minor 发布（建议 1.29.0）引入；门面方法遵循 DATA_CONTRACT 既有弃用规矩（minor 不改字段语义、弃用先标 deprecated 留至少一个 minor）。
- 下游钉 `^1.28.4`；启动握手读 capabilities，低于门面引入版时引导升级（app 侧逻辑，上游无需配合）。
- `test/pack-contents.test.ts` 需确认新 dist 文件随包（allowlist 已覆盖 `dist/`，预计零改动，跑一遍确认）。

## 6. 验收标准（维护者侧）

1. `npm run build` + `npm test` 全绿，含新对照测试（正对照在内）。
2. 门面各方法与 CLI `--json` 在合成夹具上输出一致（形状与语义）。
3. 现有 385 条 doc commands 守卫 0 mismatch（无命令面变化）。
4. DECISIONS / PROJECT_STATE / DOWNSTREAM / CHANGELOG 按协议同步。
5. 安全复核：门面不泄敏感能力、config 写带审计、只读不变式有测试守卫。

## 7. 若维护者否决

app 侧退路已设计：**全走 CLI `--json`**（方案 A），接受热路径延迟代价；设计稿其余部分不受影响。本请求不阻塞 app 评审与 M1 骨架（M1 的引擎依赖可先用 A 落地，门面到位后切换）。

---

*评审意见请直接批注本文档或口头转达；维护者决定做之后，由维护者按仓库规矩自行提交，app 侧等待版本号即可。*