"""生成多尺寸预览图 icon-preview.png（README 用）。

注意：这个脚本不会覆盖 extension/icon.png —— 仓库里的正式图标是手绘的
高精度版本，本脚本生成的替代版（Pillow 绘制）质量更低，仅用于预览排版。

    python make-icon.py                  # 只生成 icon-preview.png
    python make-icon.py --rebuild-icon   # 连 extension/icon.png 一起重新生成（会覆盖）

依赖：Pillow。
"""
import os
import sys

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ICON = os.path.join(HERE, "extension", "icon.png")
OUT_PREVIEW = os.path.join(HERE, "icon-preview.png")

SIZE = 256
SS = 4  # 超采样倍数


def rounded_rect_mask(size, radius):
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def vertical_gradient(size, top, bottom):
    img = Image.new("RGB", (size, size), top)
    draw = ImageDraw.Draw(img)
    for y in range(size):
        t = y / max(1, size - 1)
        color = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        draw.line((0, y, size, y), fill=color)
    return img


def load_font(px):
    for name in ("arialbd.ttf", "Arial Bold.ttf", "segoeuib.ttf", "DejaVuSans-Bold.ttf"):
        try:
            return ImageFont.truetype(name, px)
        except OSError:
            continue
    return ImageFont.load_default()


def draw_lock_badge(base, cx, cy, r):
    draw = ImageDraw.Draw(base)
    draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 255, 255))
    draw.ellipse((cx - r + 4, cy - r + 4, cx + r - 4, cy + r - 4), fill=(46, 184, 92))

    bw, bh = int(r * 0.92), int(r * 0.72)
    bx0, by1 = cx - bw // 2, cy + int(r * 0.52)
    by0 = by1 - bh
    draw.rounded_rectangle((bx0, by0, bx0 + bw, by1), radius=max(3, bw // 7), fill=(255, 255, 255))

    w = max(3, bw // 7)
    arc_r = bw // 3
    acx = cx - arc_r // 2
    acy = by0 - arc_r // 2
    draw.arc((acx - arc_r, acy - arc_r, acx + arc_r, acy + arc_r), start=180, end=360,
             fill=(255, 255, 255), width=w)
    draw.line((acx - arc_r, acy, acx - arc_r, by0), fill=(255, 255, 255), width=w)
    draw.line((acx + arc_r, acy, acx + arc_r, acy + arc_r // 2), fill=(255, 255, 255), width=w)

    hole = max(3, bw // 6)
    draw.ellipse((cx - hole, by0 + bh // 3 - hole, cx + hole, by0 + bh // 3 + hole), fill=(46, 184, 92))


def build_fallback_icon():
    """Pillow 版图标，仅在 --rebuild-icon 时使用。"""
    big = SIZE * SS
    mask = rounded_rect_mask(big, radius=big // 6)

    bg = vertical_gradient(big, (46, 108, 196), (26, 62, 130)).convert("RGBA")
    canvas = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    canvas.paste(bg, (0, 0), mask)

    draw = ImageDraw.Draw(canvas)
    font = load_font(int(big * 0.42))
    box = draw.textbbox((0, 0), "C++", font=font)
    tw = box[2] - box[0]
    draw.text(((big - tw) / 2 - box[0], big * 0.30 - box[1]), "C++",
              font=font, fill=(255, 255, 255, 235))

    draw_lock_badge(canvas, cx=int(big * 0.72), cy=int(big * 0.71), r=int(big * 0.145))
    return canvas.resize((SIZE, SIZE), Image.LANCZOS)


def build_preview(icon):
    sizes = (256, 128, 64, 48, 32, 16)
    pad = 12
    gap = 16
    width = sum(sizes) + gap * (len(sizes) - 1) + pad * 2
    height = max(sizes) + pad * 2
    sheet = Image.new("RGBA", (width, height), (250, 250, 252, 255))
    x = pad
    for s in sizes:
        sheet.alpha_composite(icon.resize((s, s), Image.LANCZOS), (x, (height - s) // 2))
        x += s + gap
    return sheet


def main():
    if "--rebuild-icon" in sys.argv:
        icon = build_fallback_icon()
        os.makedirs(os.path.dirname(ICON), exist_ok=True)
        icon.save(ICON, "PNG")
        print("wrote", ICON, icon.size, "(Pillow 重建版)")
    else:
        icon = Image.open(ICON).convert("RGBA")
        print("using", ICON, icon.size)

    build_preview(icon).save(OUT_PREVIEW, "PNG")
    print("wrote", OUT_PREVIEW)
    return 0


if __name__ == "__main__":
    sys.exit(main())
