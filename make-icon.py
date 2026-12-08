"""从 LanguageCCPP_color_128x.png 生成扩展图标 extension/icon.png。

在原始徽标（圆形、上下紫色块、中间白色 "C/C++" 横带）的基础上，于下方紫色块里
加一把白色开锁图形，表示"解锁"，不改变原图的其余部分。

    python make-icon.py                  # 生成 extension/icon.png + icon-preview.png
    python make-icon.py --debug          # 额外输出锁区域放大图，便于检查

依赖：Pillow。所有绘制在 8 倍画布上完成，最后 LANCZOS 缩小，保证边缘平滑。
"""
import os
import sys

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "LanguageCCPP_color_128x.png")
OUT_ICON = os.path.join(HERE, "extension", "icon.png")
OUT_PREVIEW = os.path.join(HERE, "icon-preview.png")
OUT_DEBUG = os.path.join(HERE, "_lock-debug.png")

SRC_SIZE = 128
OUT_SIZE = 256
SS = 8                      # 超采样倍数
WHITE = (255, 255, 255, 255)
DARK = (43, 43, 43, 255)    # 与徽标外环/文字同色


def _px(v):
    """128 坐标系 → 超采样画布坐标。"""
    return v * SS


def draw_open_lock(canvas):
    """在下方紫色块内画一把白色开锁（锁梁右侧留缺口 = 已打开）。"""
    d = ImageDraw.Draw(canvas)

    # ---- 几何参数（128 坐标系）----
    body_x0, body_y0 = 56.5, 105.5
    body_x1, body_y1 = 71.5, 118.0
    body_r = 2.6

    shackle_cx = 64.0
    shackle_cy = 103.2
    mid_r = 4.6
    stroke = 2.1

    # ---- 锁体 ----
    d.rounded_rectangle(
        (_px(body_x0), _px(body_y0), _px(body_x1), _px(body_y1)),
        radius=_px(body_r), fill=WHITE,
    )

    # ---- 锁梁：上半弧，右侧不落回锁体，形成缺口 ----
    half = stroke / 2
    outer = mid_r + half
    d.arc(
        (_px(shackle_cx - outer), _px(shackle_cy - outer),
         _px(shackle_cx + outer), _px(shackle_cy + outer)),
        start=180, end=352, fill=WHITE, width=int(round(_px(stroke))),
    )
    # 左立柱接进锁体
    d.rectangle(
        (_px(shackle_cx - mid_r - half), _px(shackle_cy - half),
         _px(shackle_cx - mid_r + half), _px(body_y0 + 1.0)),
        fill=WHITE,
    )

    # ---- 锁孔 ----
    hole_r = 1.35
    d.ellipse(
        (_px(64 - hole_r), _px(110.2 - hole_r), _px(64 + hole_r), _px(110.2 + hole_r)),
        fill=DARK,
    )
    d.rectangle(
        (_px(64 - 0.55), _px(110.2), _px(64 + 0.55), _px(113.6)),
        fill=DARK,
    )


def build_icon():
    if not os.path.exists(SRC):
        raise SystemExit(f"缺少素材 {SRC}")
    base = Image.open(SRC).convert("RGBA")
    big = base.resize((SRC_SIZE * SS, SRC_SIZE * SS), Image.LANCZOS)
    draw_open_lock(big)
    return big.resize((OUT_SIZE, OUT_SIZE), Image.LANCZOS)


def build_preview(icon):
    sizes = (256, 128, 64, 48, 32, 16)
    pad, gap = 12, 16
    width = sum(sizes) + gap * (len(sizes) - 1) + pad * 2
    height = max(sizes) + pad * 2
    sheet = Image.new("RGBA", (width, height), (250, 250, 252, 255))
    x = pad
    for s in sizes:
        sheet.alpha_composite(icon.resize((s, s), Image.LANCZOS), (x, (height - s) // 2))
        x += s + gap
    return sheet


def main():
    icon = build_icon()
    os.makedirs(os.path.dirname(OUT_ICON), exist_ok=True)
    icon.save(OUT_ICON, "PNG")
    build_preview(icon).save(OUT_PREVIEW, "PNG")
    print("wrote", OUT_ICON, icon.size)
    print("wrote", OUT_PREVIEW)

    if "--debug" in sys.argv:
        icon.crop((88, 176, 168, 256)).resize((320, 320), Image.NEAREST).save(OUT_DEBUG)
        print("wrote", OUT_DEBUG)
    return 0


if __name__ == "__main__":
    sys.exit(main())
