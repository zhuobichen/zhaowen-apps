"""生成 Android 启动图标（与桌面图标同一套：墨色圆角方块 + 纸色 ›_ + 赤陶橙点）。"""
from PIL import Image, ImageDraw
import os

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(BASE, "android", "app", "src", "main", "res")

INK = (35, 29, 21, 255)
PAPER = (246, 241, 231, 255)
ACCENT = (224, 138, 92, 255)

SIZES = {
    "mipmap-mdpi": 48,
    "mipmap-hdpi": 72,
    "mipmap-xhdpi": 96,
    "mipmap-xxhdpi": 144,
    "mipmap-xxxhdpi": 192,
}


def draw_icon(size):
    scale = 4
    big = size * scale
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    pad = big * 0.05
    radius = big * 0.24
    draw.rounded_rectangle([pad, pad, big - pad, big - pad], radius, fill=INK)
    w = int(big * 0.085)
    pts = [(big * 0.30, big * 0.39), (big * 0.46, big * 0.52), (big * 0.30, big * 0.65)]
    draw.line(pts, fill=PAPER, width=w, joint="curve")
    draw.line([(big * 0.52, big * 0.65), (big * 0.71, big * 0.65)], fill=PAPER, width=w)
    r = w / 2
    for x, y in pts + [(big * 0.52, big * 0.65), (big * 0.71, big * 0.65)]:
        draw.ellipse([x - r, y - r, x + r, y + r], fill=PAPER)
    cx, cy, rr = big * 0.72, big * 0.27, big * 0.06
    draw.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], fill=ACCENT)
    return img.resize((size, size), Image.LANCZOS)


for folder, size in SIZES.items():
    d = os.path.join(RES, folder)
    os.makedirs(d, exist_ok=True)
    out = os.path.join(d, "ic_launcher.png")
    draw_icon(size).save(out)
    print("wrote", out, size)
