# 电子书库

**聚焦：智能体（Agent）+ 大模型，优先最新的。**

建立时间：2026-09-20 ｜ 最近更新：2026-09-20

只收合法可得的内容：开放获取的整本放进 `files/`，付费的只记录信息和购买入口。

---

## 怎么用

| 我想…… | 去哪儿 |
|---|---|
| 知道该按什么顺序读 | [`阅读路线.md`](阅读路线.md) |
| 找书 | 下面的核心书单 |
| 看书 | `files/` 目录，或书单里的链接 |
| 加一本新书 | 复制 `books/` 下的卡片模板，再在表格加一行 |
| 重新拉取免费书 | `bash scripts/fetch-free-books.sh` |

**状态**：📥 已下载到 `files/` ｜ 🔗 免费在线 ｜ 💰 付费

---

# 核心书单

## 一、补基础 · 大模型

| 状态 | 书名 | 作者 / 出版 | 更新 | 为什么读它 |
|---|---|---|---|---|
| 📥 | **《大语言模型》** | 赵鑫、李军毅、周昆、唐天一、文继荣（中国人民大学） | **持续更新至 2026** | **中文补基础的第一选择。**12 章从 Transformer 讲到 RAG 和 Agent，配 23 个可运行 Python 实现（RMSNorm / RoPE / MoE / LoRA / DPO / vLLM）。你缺的概念框架，这本一次补齐 |
| 💰 | 《艾博士：深入浅出大语言模型》 | 马少平，清华大学出版社 | **2026-05** | 教材向，专讲概念：神经网络基础 → Transformer → GPT/BERT → 强化学习 → RLHF。比上面那本更浅、更适合零散时间补 |
| 💰 | 《大模型前沿与实践》 | 郭涛 译，清华大学出版社 | **2026-06** | 译自 *Large Language Models: A Deep Dive*。预训练 / 微调 / RLHF / RAG / 多模态全覆盖，是当前最新的系统性中文书 |

## 二、智能体 · 对口你手上的项目

| 状态 | 书名 | 作者 / 出版 | 更新 | 为什么读它 |
|---|---|---|---|---|
| 📥 | **《深入理解 AI Agent：设计原理与工程实践》** | 李博杰 | **滚动更新** | **这本是你的主线。**中文原创、全书开源（Apache 2.0）、48.8k ⭐。讲的就是你 GitHub 上在做的事——`dsh-team`、`MathModeling-Agent`、`agent-dialog_management` 全在这个方向 |
| 💰 | *An Illustrated Guide to AI Agents* | Grootendorst & Alammar | **2026-09-30 出版** | 主题：LLM + 工具 + 记忆构建自治系统。就是这两位作者写了 *The Illustrated Transformer*，图解质量有保证。本月刚出 |
| 💰 | 《大型语言模型应用实战：从 Prompt Engineering 到 Agentic RAG 与 MCP》 | 陈仁政（台版） | **2026-03** | 主题最新：Agentic RAG + MCP 协议。如果你的项目要接 MCP，值得翻 |
| 💰 | *AI Engineering* | Chip Huyen, O'Reilly | 2025 | 讲"怎么把模型做成产品"：评估、RAG、Agent 可靠性、成本、监控。岗位 JD 里出现"落地/交付/工程化"就买它 |

---

# 加餐（2026 中文新书）

| 书名 | 作者 / 出版 | 出版时间 | 说明 |
|---|---|---|---|
| 《大语言模型全链路解析：从架构设计、训练优化到应用开发》 | 袁从德，机械工业出版社 | 2026-03 | 全链路，偏工程 |
| 《从零开始构建大模型：架构设计、模型训练与高效部署》 | 睿思科技，化学工业出版社 | 2026 | 12 章，从零构建 + 智能体编排 + 部署 |
| 《大语言模型：技术实践与场景应用》 | 黄河燕，电子工业出版社 | 2026-01 | 技术 + 场景应用 |

> 新书信息来自图书馆 OPAC 与书店收录数据。ISBN、定价以实际购买页为准。

---

# 参考书（按需查，不必通读）

| 状态 | 书名 | 作者 / 出版 | 年 | 什么时候翻它 |
|---|---|---|---|---|
| 🔗 | 《动手学深度学习》(d2l) | 李沐等，2.0.0 | 2023 | 读注意力机制觉得抽象时，翻它的对应章节从头推导 |
| 💰 | *Build a Large Language Model (From Scratch)* | Sebastian Raschka, Manning | 2024 | 想手搓一遍 GPT 时。**代码免费**：`rasbt/LLMs-from-scratch` |
| 💰 | *Hands-On Large Language Models* | Alammar & Grootendorst, O'Reilly | 2024 | 英文图解入门，275+ 手绘插图 |
| 🔗 | *Foundations of Large Language Models* | Tong Xiao & Jingbo Zhu | 2025 | 偏理论，arXiv:2501.09223 免费 |
| 🔗 | *Speech and Language Processing* (3rd ed.) | Jurafsky & Martin | 草稿 | NLP 经典教材，作者持续免费放草稿 |

---

## 关于版权

这个库只做两件事：

- **收录开放获取的整本书**（`files/`）——人大那本《大语言模型》和《深入理解 AI Agent》，作者主动以开放许可发布。
- **记录付费书的信息**（书名、作者、出版社、购买入口），不存文件。

GitHub 上有仓库在传 *Build a Large Language Model* 这类书的盗版 PDF，那些不在这个库里。

---

## 目录结构

```
ebook-library/
├── README.md              # 本文件：总索引
├── 阅读路线.md             # 按你的背景和缺口排的阅读顺序
├── books/                 # 每本书一张卡片：讲什么、适合谁、我的笔记
├── files/                 # 开放获取的电子书本体
└── scripts/
    └── fetch-free-books.sh
```
