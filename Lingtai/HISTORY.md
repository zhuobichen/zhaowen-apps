# 历史记录

只记「什么时期改了什么」，逐行代码变更看 git 历史。灵台原是一个独立仓库 `zhuobichen/lingtai-reader`（49 个提交，含并入的 `ebook-library`），2026-12-21 迁入 `zhaowen-apps/Lingtai/` 并改成桌面软件。

## 2026-06

- **06-26** 建库：本地书架阅读器 v2.0（书架 / 阅读器 / 笔记 / 分类 / AI 助手）+ 书籍导入。
- **06-27** 一轮密集迭代：分类管理（重命名/删除/Agent 工具）、回收站、暗色/亮色护眼、拖拽导入换位、Agent 生产级改造（上下文压缩、超时控制、步级日志、防进度丢失）；修复 SSE 超时、AI 回复为空、分类乱码、侧栏右键菜单等。
- **06-28** 卷轴阅读模式、自动阅读、缩放自适应、章节导航、笔记常驻/笔记中心、古典书架模式、Bing 搜索中文分词修复。
- **06-29** AI 面板修复：点击消失、跟随头像拖拽、浏览器缩放时 UI 不缩放。

## 2026-08

- **08-13** 拆 `server.py` 为 `server/` 包；补 README 与 MIT LICENSE。
- **08-16** 修复 txt 编码探测、AI 下载书籍 `book_id` 与 `scan_books()` 不一致。

## 2026-09

- **09-20** 建立电子书库 `ebook-library`：智能体与大模型方向书单（开放获取书源 + 阅读路线）。
- **09-24** 新增 PDF 文字提取（PyMuPDF + pdf.js 兜底）、书库面板、DeepSeek 接入（Agent 能读整本书、联网搜索下载、沙箱）。

## 2026-10

- **10-24** 把 `ebook-library` 并入为内置书库 `library/`（原仓库历史保留）；书库默认源改为内置 `library/`。

## 2026-12

- **12-21** 迁入 `zhaowen-apps/Lingtai/`，从「网页服务」做成桌面软件：
  - 新增 `desktop.py`：起本地服务 + 用 Edge/Chrome 的 `--app` 模式开应用窗口（独立 profile，关窗即退出）
  - 新增 `build.py`：PyInstaller 单文件打包 `Lingtai.exe`（无控制台、带图标、内置 PyMuPDF）
  - `server/constants.py` 支持打包态：资源从 `_MEIPASS` 读，可写数据（`data/`、`books/`）放 exe 同目录（绿色版）
  - `library/files/` 的电子书不进公开仓库（用 `library/scripts/fetch-free-books.sh` 自行下载）；原 `lingtai-reader` 仓库删除
  - 原仓库的 49 个提交没有带过来，时间线以本文件为准
- **12-31** 修掉两处会让人丢数据的缺陷（多 agent 复核 12-31 审计补丁时发现）：
  - **旧编码 key 读不到**：旧网页端用浏览器 `encodeURIComponent` 写 `library.json` 的 key，它与 Python
    `quote()` 对 `! ' ( ) *` 的处理不同。原先只按 `quote()` 比对，书名带括号的旧 key 既不会被合并、
    也读不到 —— 升级后笔记和阅读进度在界面上消失，再存一次还会分裂出新键。现在两种编码都认。
  - **回收站记录被重建**：排序首次初始化与 Agent 的分类/建笔记会给回收站里的书重建 `books` 记录，
    导致恢复报「书架已有同名记录」、过期清理与永久删除永远失败。写入侧全部拒绝并加用户可见提示；
    历史残留（只有 `position`/`category`/`notes` 的记录）在读取时并回回收站元数据后移除。
  - 顺带：Agent 建笔记的 id 改用 uuid（原来同一秒同内容会撞 id）；监视器 README 的监听地址说明与实现对齐。
  - 测试 12 → 20 项；`Lingtai.exe` 按本版重建并替换 release 资产。
