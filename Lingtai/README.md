<p align="center">
  <img src="static/img/lingtai.png" width="120" height="120" alt="灵台" style="border-radius: 24px;">
</p>

<h1 align="center">灵台</h1>

<p align="center">
  <em>灵台，心之舍也。一隅静地，安放书卷与思绪。</em>
</p>

<p align="center">
  <a href="#功能"><img alt="功能" src="https://img.shields.io/badge/功能-书架·阅读·笔记·AI-blue?style=flat-square&color=8B7355"></a>
  <img alt="后端" src="https://img.shields.io/badge/后端-Python_标准库-green?style=flat-square&color=6B8E5A">
  <img alt="前端" src="https://img.shields.io/badge/前端-原生_JS_ESM-orange?style=flat-square&color=B5651D">
  <img alt="依赖" src="https://img.shields.io/badge/第三方依赖-可选-blue?style=flat-square&color=5B7C5A">
  <img alt="数据" src="https://img.shields.io/badge/数据-书架本地存储-success?style=flat-square&color=4A6B4A">
</p>

---

灵台在本机保存书架、阅读进度和笔记。桌面程序和独立服务默认只监听 `127.0.0.1`。使用远程 AI 时，问题、阅读上下文与选取的正文可能发往配置的服务。联网搜索和下载会访问外部站点。

## 下载与运行

到 [zhaowen-apps 的 Releases](https://github.com/zhuobichen/zhaowen-apps/releases) 下载 `Lingtai.exe`（Windows 单文件，免安装）：

1. 双击 `Lingtai.exe`，会弹出一个应用窗口（Edge/Chrome 的 app 模式；都没有就退回默认浏览器）。
2. 书架数据在 exe 同目录的 `data/`，书在 `books/` —— 拷贝整个目录就是搬家，不写注册表。
3. 应用窗口用单独的浏览器 profile（`%LOCALAPPDATA%\Lingtai\browser-profile`），关窗即退出，不影响日常浏览器。
4. 内置书库在 `library/`（书单卡片 + `files/` 电子书）；打包版里带的是当时开放获取的那几本，其余可按 `library/scripts/fetch-free-books.sh` 自行下载，或在设置里指向任意外部书库目录。

> 从源码跑、自己构建 exe 见下面「快速开始」「构建桌面版」。

## 功能

### 书架
- 支持 **PDF / EPUB / TXT / CBZ** 等格式，拖拽即可导入
- 分类管理：侧栏分类、拖拽归类、自定义排序
- 回收站：新移入的书籍连同批注和进度保留 30 天。缺少文件标识的旧记录、文件发生变化或删除失败时会保留记录，请人工核查。旧版已丢失的信息无法自动恢复。
- 笔记中心：跨书聚合所有笔记，点击跳转回原文
- **书库**：内置藏书目录 `library/`（原 ebook-library 仓库已并入），一键导入书架；
  也可在设置中指向任意外部书库目录

### 阅读器
- 三种模式：**左右翻页 · 上下分页 · 卷轴滚动**
- 章节目录导航（自动解析 PDF 大纲 / EPUB 目录）
- 进度记忆 · 缩放控制 · 主题切换（暗色 / 亮色护眼）
- 底部工具栏点击展开收起，图标附文字标签

### 笔记
- 每本书独立笔记，进入阅读时自动展开常驻侧栏
- 位置锚定：记录阅读进度与页码，点击跳回原文
- 快捷键 `Ctrl+Enter` 保存 · `Esc` 关闭

### AI 助手
- 接入 OpenAI 兼容接口（本地或远程均可，默认指向 DeepSeek）
- 上下文感知：AI 了解当前阅读的书籍与进度
- **能读整本书**：正文分段返回，AI 可自行翻页读完全书再下结论
- Agent 模式：多步任务自主执行（搜索资料、创建笔记、管理分类）
- 联网搜索下载书籍 · 沙箱代码执行
- 悬浮可拖拽面板，位置持久化

## PDF 文字提取

AI 要读 PDF，得先把文字抽出来。这里做了分层，从上往下试：

| 层 | 用什么 | 说明 |
|---|---|---|
| 1 | 缓存 | `data/text_cache/`，抽过一次就不再抽 |
| 2 | **PyMuPDF（推荐）** | `pip install pymupdf`。391 页的书约 0.5 秒抽完 |
| 3 | 前端 pdf.js | 没装 PyMuPDF 时的兜底，**但只适合纯拉丁文 PDF** |

> ⚠️ **中文 PDF 请务必装 PyMuPDF。** 实测《大语言模型》第 2 页：
> pdf.js 只得 207 字符且**汉字全部丢失**，PyMuPDF 得 1063 字符且完整可读。
> 这是 pdf.js 对 CID 嵌入字体的能力上限，不是文件的问题。
>
> 后端检测到 PyMuPDF 可用时，会主动挡掉前端的 pdf.js 抽取 —— 缓存是先写先赢的，
> 一旦残缺正文落进去，靠谱的抽取器就再也轮不上了。

## 技术栈

| 层 | 技术 | 说明 |
|---|---|---|
| 后端 | Python 标准库 `http.server` | 零第三方依赖也能跑 |
| PDF 文字 | PyMuPDF | **可选但强烈建议**，`pip install pymupdf` |
| 前端 | 原生 JS（ES Modules） | 无构建工具 |
| PDF 渲染 | pdf.js | 本地化引入（含 cmaps，中文排版需要） |
| EPUB | epub.js | 本地化引入 |
| 压缩包 | JSZip | 本地化引入 |
| 存储 | 文件系统 + JSON | `data/library.json` |

## 快速开始（源码运行）

```bash
# 克隆 zhaowen-apps，进入 Lingtai/
git clone https://github.com/zhuobichen/zhaowen-apps.git
cd zhaowen-apps/Lingtai

# 建议安装：不装也能跑，但 AI 读不了中文 PDF（见下面「PDF 文字提取」）
pip install pymupdf

# 桌面方式启动（起服务 + 弹应用窗口）
python desktop.py

# 或者只起服务，自己开浏览器访问 http://localhost:8769
python server.py
```

将书籍文件放入 `books/` 目录，或直接在网页中拖拽导入。

AI 助手需在设置中填入 API Key 后启用。

## 构建桌面版

```bash
cd Lingtai
pip install pyinstaller pymupdf
python build.py
```

产物是 `dist/Lingtai.exe`（PyInstaller 单文件、无控制台窗口）。`static/` 与 `library/` 会打进 exe；
`library/files/` 里的电子书不进 Git 仓库，要连书一起打包就先跑 `library/scripts/fetch-free-books.sh`
（或把旧的本地书库文件放进 `library/files/`）。

## 目录结构

```
Lingtai/
├── desktop.py             # 桌面启动器：起本地服务 + 打开应用窗口（打包入口）
├── build.py               # 构建 Lingtai.exe（PyInstaller）
├── server.py              # 纯服务入口（python server.py，自己开浏览器）
├── HISTORY.md             # 从 lingtai-reader 迁移过来的历史时间线
├── server/                # 后端（Python 标准库）
│   ├── app.py             # 服务装配
│   ├── routes.py          # HTTP 路由与处理器
│   ├── store.py           # 数据层 + 书籍文本提取
│   ├── textcache.py       # 文字抽取缓存
│   ├── library.py         # 书库：读书库目录并导入（默认内置 library/）
│   ├── ai.py              # Agent：记忆 / 工具 / 循环 / 上下文
│   └── constants.py       # 路径常量与沙箱
├── static/
│   ├── index.html         # 单页应用入口
│   ├── css/app.css        # 全局样式
│   ├── img/lingtai.png    # 应用图标（lingtai.ico 是 exe 图标，由它生成）
│   ├── js/
│   │   ├── app.js         # 路由与初始化
│   │   ├── bookshelf.js   # 书架渲染与交互
│   │   ├── reader.js      # 阅读器（PDF/EPUB/TXT/CBZ）
│   │   ├── pdftext.js     # pdf.js 文字抽取（PyMuPDF 不可用时的兜底）
│   │   ├── library.js     # 书库面板
│   │   ├── notes.js       # 笔记面板
│   │   ├── ai.js          # AI 助手面板
│   │   ├── api.js         # 前端 API 封装
│   │   └── store.js       # 状态管理
│   └── vendor/            # 第三方库（本地化）
├── library/               # 内置书库（原 ebook-library：书单卡片、开放获取书源、阅读路线）
│   └── files/             # 开放获取电子书（不进仓库；打包前可自行下载）
├── books/                 # 书籍文件目录（运行时生成；打包版在 exe 同目录）
└── data/                  # 运行时数据（打包版在 exe 同目录）
    ├── library.json       # 书籍元数据、笔记、进度、分类
    ├── ai_config.json     # AI 配置
    ├── library_source.json # 书库路径
    ├── agent_memory.json  # Agent 记忆
    └── text_cache/        # PDF 文字抽取缓存
```

## 历史与贡献

2026-12 从独立仓库 `lingtai-reader`（原 49 个提交，含并入的 `ebook-library`）迁到 `zhaowen-apps/Lingtai/`，
改为桌面软件（`desktop.py` + PyInstaller 打包）。迁移前的历史见 [HISTORY.md](./HISTORY.md)。

## 许可

本项目仅供个人学习使用。


### 书架复测

在 Lingtai 目录执行 `python -m unittest discover -s tests`。测试仅使用临时服务副本及合成书籍，模拟文件删除失败。若提示 `library.json` 损坏，请先备份 `data/` 和 `books/`，再核对历史备份。并发保存冲突时先刷新书架并检查原笔记是否存在。
