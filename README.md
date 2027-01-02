# App 与软件

自用的 App 与桌面软件合集。每个作品一个子目录，各自独立构建——不限平台，Android、桌面、Web 都可以放这里。包括 MapMate、卷灵、灵台和会话监视器。

| App | 说明 | 技术栈 | 状态 |
|---|---|---|---|
| [MapMate](MapMate/) | 会说话的手机地图：高德地图 + DeepSeek Agent，主打骑行导航与记录 | Java · Material3 · 高德 SDK 10.0 · DeepSeek API | 自用可用 |
| [卷灵 / JuanLing](VideoQuiz/) | 拍试卷录像或照片 → 交给自己的电脑识别解题 → 答案直接回传手机（默认 txt） | Java · Material3 · 本地 DSH 桥接 · CUDA OCR · 判定模型 | v4.5 |
| [灵台 / Lingtai](Lingtai/) | 本地书架与电子书阅读器：书架 · 阅读 · 笔记 · AI 助手，内置书库，中文 PDF 全文提取 | Python 标准库 · 原生 JS · PyMuPDF · PyInstaller | 桌面版 v1.0 |
| [会话监视器](dsh-session-monitor/) | 观察 DSH 与 Codex 会话：运行中 / 最近完成，完成时手机通知；多电脑同时连接与切换、DeepSeek 余额、每秒刷新、模型切换、手机一次传多张图片/多个附件、文字选择复制、下载预检与速度、可靠发送 | Java · Material3 · Node 本地服务 · 局域网/Tailscale | v0.8.0 |

## 下载

APK 与 Windows 桌面版 `Lingtai.exe` 都在 [Releases](https://github.com/zhuobichen/zhaowen-apps/releases) 页面。

> **灵台 `Lingtai.exe`**：Windows 单文件、绿色免安装。双击即开应用窗口（Edge/Chrome 的 app 模式，关窗即退出）；
> 书架数据在 exe 同目录的 `data/`、书在 `books/`、内置书库在 `library/`，拷走目录就是搬家。
> 源码与构建方式见 [Lingtai/README.md](Lingtai/README.md)。

> **卷灵只装 APK 不能用**：真正读题、解题都在你自己的电脑上跑，手机只是遥控器。
> 电脑端需要 Node.js + DSH + supervisor 插件 + 桥接服务（含常驻 CUDA OCR）。
> 完整部署步骤与自检脚本见 [VideoQuiz/bridge/README.md](VideoQuiz/bridge/README.md)。
>
> v4.5 起界面按「原生精修（Things 3 式）」重做：纯白 + 近黑 + 一个蓝、圆形勾选框、
> 缩进发丝线、浮起任务卡。结果默认只出 `answers.txt`，PDF 改为按需。
>
> MapMate 则需要在 App 内填 DeepSeek Key（或自建小智服务端），以及高德 Key。

## MapMate 与卷灵的运行条件

| | MapMate | 卷灵 |
| --- | --- | --- |
| 算力在哪 | 手机 + 云端 API（或自建语音服务端） | **电脑本地**，手机只是遥控器 |
| 联网要求 | 需要外网访问模型 API | 手机与电脑同网即可；视频整段上传、不分片，不出本地 |
| 首次准备 | 填高德 Key + DeepSeek Key | 电脑端装 5 件套（见部署指南），手机填电脑地址 + 配对令牌 |
| 典型耗时 | 秒级对话 | 整卷十几分钟（分段模式约 5 分钟），判定模型覆盖客观题 |

## 结构

```
zhaowen-apps/
├── MapMate/                  # 会说话的手机地图
│   ├── app/                  # 应用模块
│   ├── docs/                 # 截图
│   └── README.md             # 架构、坑、版本记录
├── VideoQuiz/                # 卷灵（原 VideoQuiz）
│   ├── app/                  # 应用模块
│   ├── bridge/               # 电脑端桥接服务 + 部署指南 + 自检脚本
│   │   ├── pipeline.py       # 固化读卷流水线（抽帧/去重/校正/OCR/结构化）
│   │   ├── skills/           # 内置 videoquiz-paper 技能（派发时自动安装）
│   │   └── tests/            # units / paper 测试
│   ├── 局部资料/             # 本机试题与作答整理（不进版本库）
│   ├── dist/                 # 构建产物（不进版本库）
│   └── README.md             # 架构、流程、版本记录
├── Lingtai/                  # 灵台：本地书架与电子书阅读器（桌面版）
│   ├── desktop.py            # 桌面启动器：起本地服务 + 打开应用窗口
│   ├── build.py              # 构建 Lingtai.exe（PyInstaller）
│   ├── server/  static/      # 后端（Python 标准库）+ 前端（原生 JS）
│   ├── library/              # 内置书库（cards；files/ 电子书不进仓库）
│   ├── dist/                 # 构建产物（不进版本库）
│   ├── HISTORY.md            # 原 lingtai-reader 仓库的历史时间线
│   └── README.md             # 功能、运行、构建
├── dsh-session-monitor/      # DSH、Codex 会话监视与手机消息
├── emuhome/                  # 模拟器工作目录
└── README.md                 # 本文件
```

## 构建

下列 MapMate 和卷灵的构建示例使用 JDK 21 + Android SDK 35 + Gradle 8.9：

```bat
set JAVA_HOME=D:\Tools\jdk-21.0.12.1+1
set ANDROID_SDK_ROOT=D:\Android\MapMate\MapMate\sdk

cd MapMate
D:\Android\MapMate\MapMate\tools\gradle-8.9\bin\gradle.bat assembleDebug

cd ..\VideoQuiz
D:\Android\MapMate\MapMate\tools\gradle-8.9\bin\gradle.bat assembleDebug
```

产物在各自的 `app/build/outputs/apk/debug/`。

灵台（Windows 桌面版）用 PyInstaller 单文件打包：

```bat
cd Lingtai
pip install pyinstaller pymupdf
python build.py
```

产物是 `Lingtai/dist/Lingtai.exe`。

## 发布

APK 与 exe 不进版本库（`.gitignore` 排除 `dist/`），走 GitHub Releases：

```bash
# 卷灵 APK
gh release create v4.5 VideoQuiz/dist/juanling-v4.5-debug.apk \
  --title "卷灵 v4.5" --notes-file notes.md

# 灵台桌面版
gh release create lingtai-v1.0 Lingtai/dist/Lingtai.exe \
  --title "灵台 v1.0（Windows 桌面版）" --notes-file notes.md
```

APK 目前是 **debug 签名**：能装、能覆盖升级，但不能上架商店。
要正式分发需要单独生成 release keystore。

## 新增一个 App

1. 在本目录下新建子目录（如 `Foo/`），用 Android Studio 新建工程或直接放 Gradle 项目
2. 项目自己的 `.gitignore` 写好（`build/`、`local.properties`、`*.keystore`、`dist/`）
3. 更新上面的表格

## 约定

- **密钥不进仓库**：高德 Key、DeepSeek Key、桥接配对令牌都在本地配置或 App 设置里填
- **截图**放各 App 的 `docs/` 下
- **构建产物**放 `dist/`，不提交
- 每个 App 的 `README.md` 记录它自己的架构、踩过的坑和版本变更
