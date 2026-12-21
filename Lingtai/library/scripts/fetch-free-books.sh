#!/usr/bin/env bash
# 拉取 / 更新开放获取的电子书到 files/
#
# 只拉作者以开放许可发布的整本书。付费书不在这个脚本里。
# 已存在的文件会跳过；删掉对应文件即可重新拉取。
#
#   bash scripts/fetch-free-books.sh              只拉核心两本（约 26 MB）
#   WITH_D2L=1 bash scripts/fetch-free-books.sh   连 d2l 一起拉（+27 MB，按需）

set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p files
cd files

fetch() {
  local url="$1" out="$2"
  if [ -f "$out" ]; then
    echo "跳过（已存在）  $out"
    return
  fi
  echo "下载中…        $out"
  curl -fL --retry 3 --progress-bar -o "$out.part" "$url"
  mv "$out.part" "$out"
  echo "完成           $out  ($(du -h "$out" | cut -f1))"
}

# ---- 核心：大模型基础 ----
# 《大语言模型》赵鑫、李军毅、周昆、唐天一、文继荣（中国人民大学）—— 开放获取
fetch "https://LLMBook-zh.github.io/LLMBook.pdf" \
      "LLMBook.pdf"

# ---- 核心：智能体 ----
# 《深入理解 AI Agent：设计原理与工程实践》李博杰 —— Apache 2.0，滚动发布
fetch "https://github.com/bojieli/ai-agent-book/releases/download/latest/AI-Agents-in-Depth-zh-CN.pdf" \
      "AI-Agents-in-Depth-zh-CN.pdf"
fetch "https://github.com/bojieli/ai-agent-book/releases/download/latest/AI-Agents-in-Depth-zh-CN.epub" \
      "AI-Agents-in-Depth-zh-CN.epub"

# ---- 可选：深度学习地基 ----
# 《动手学深度学习》d2l-zh 2.0.0（PyTorch 版）—— Apache 2.0
if [ "${WITH_D2L:-0}" = "1" ]; then
  fetch "https://github.com/d2l-ai/d2l-zh/releases/download/v2.0.0/d2l-zh-pytorch-2.0.0.pdf" \
        "d2l-zh-pytorch-2.0.0.pdf"
fi

echo
echo "全部完成。"
