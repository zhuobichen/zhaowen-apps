"""生成应用图标与托盘图标（纯 PIL 绘制，4x 超采样）。"""
from PIL import Image, ImageDraw
import os

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS = os.path.join(BASE, "assets")
os.makedirs(ASSETS, exist_ok=True)

INK = (35, 29, 21, 255)
PAPER = (246, 241, 231, 255)
ACCENT = (194, 94, 58, 255)
ACCENT_LIGHT = (224, 138, 92, 255)


def draw_mark(draw, size, fill_bg, fg, border=None, dot=None):
    pad = size * 0.06
    radius = size * 0.24
    draw.rounded_rectangle(
        [pad, pad, size - pad, size - pad],
        radius,
        fill=fill_bg,
        outline=border,
        width=max(1, int(size * 0.035)) if border else 0,
    )
    # prompt chevron
    w = int(size * 0.085)
    pts1 = [(size * 0.30, size * 0.39), (size * 0.46, size * 0.52), (size * 0.30, size * 0.65)]
    draw.line(pts1, fill=fg, width=w, joint="curve")
    # underscore
    draw.line(
        [(size * 0.52, size * 0.65), (size * 0.71, size * 0.65)],
        fill=fg,
        width=w,
    )
    # endpoint caps
    r = w / 2
    for x, y in [pts1[0], pts1[1], pts1[2], (size * 0.52, size * 0.65), (size * 0.71, size * 0.65)]:
        draw.ellipse([x - r, y - r, x + r, y + r], fill=fg)
    if dot:
        cx, cy, rr = size * 0.72, size * 0.27, size * 0.06
        draw.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], fill=dot)


def render(size, bg, fg, border=None, dot=None, out=None):
    scale = 4
    big = size * scale
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw_mark(ImageDraw.Draw(img), big, bg, fg, border, dot)
    img = img.resize((size, size), Image.LANCZOS)
    path = os.path.join(ASSETS, out)
    img.save(path)
    print("wrote", path, img.size)


# 应用图标：墨色圆角方块 + 纸色提示符 + 赤陶橙小点
render(256, INK, PAPER, None, ACCENT_LIGHT, "icon.png")
render(64, INK, PAPER, None, ACCENT_LIGHT, "icon-64.png")

# 与窗口、快捷方式共用的 Windows 多尺寸图标
with Image.open(os.path.join(ASSETS, "icon.png")) as mark:
    sizes = [(n, n) for n in (16, 20, 24, 32, 48, 64, 128, 256)]
    mark.save(os.path.join(ASSETS, "favicon.ico"), format="ICO", sizes=sizes)

# 托盘空闲：纸色圆角方块 + 墨色提示符（浅色/深色任务栏都能看清）
render(32, PAPER, INK, INK, None, "tray-idle.png")
render(64, PAPER, INK, INK, None, "tray-idle@2x.png")

# 托盘运行中：赤陶橙圆角方块 + 纸色提示符
render(32, ACCENT, PAPER, None, None, "tray-running.png")
render(64, ACCENT, PAPER, None, None, "tray-running@2x.png")
