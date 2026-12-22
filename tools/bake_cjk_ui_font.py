#!/usr/bin/env python3
"""Rebake kit/runtime/fonts/cjk.json (centre-display UI Chinese).

The first bake rendered Noto Sans CJK at its full metrics (ascent 1.17em)
into a cell only ~1.17em tall starting at the glyph top, so ink touched
both cell edges and the bottom of every glyph was clipped - on the car
the Chinese status/settings lines looked sliced top and bottom.

This bake uses the font's real ascent/descent: cell height is
ascent+descent (+2px padding), oy = -ascent-1, so the whole glyph sits
inside the cell with the baseline where canvas.text() expects it.
Charset and sizes are preserved from the existing cjk.json.
"""
import base64
import json
import math
import os
import zlib

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PATH = os.path.join(ROOT, "kit/runtime/fonts/cjk.json")
FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
SC_INDEX = 2
ATLAS_W = 1024
PAD = 1


def bake_size(size, codepoints):
    font = ImageFont.truetype(FONT, size, index=SC_INDEX)
    ascent, descent = font.getmetrics()
    cell_h = ascent + descent + 2 * PAD
    glyphs = {}
    x = y = 0
    placements = []
    for cp in codepoints:
        ch = chr(cp)
        adv = font.getlength(ch)
        w = max(1, math.ceil(adv)) + 2 * PAD
        if x + w > ATLAS_W:
            x = 0
            y += cell_h
        glyphs[str(cp)] = [x, y, w, cell_h, -PAD, -ascent - PAD, round(adv, 2)]
        placements.append((ch, x, y))
        x += w
    atlas_h = y + cell_h
    img = Image.new("L", (ATLAS_W, atlas_h), 0)
    draw = ImageDraw.Draw(img)
    for ch, gx, gy in placements:
        # anchor 'la': left-ascender; baseline lands at gy+PAD+ascent.
        draw.text((gx + PAD, gy + PAD), ch, font=font, fill=255, anchor="la")
    alpha = base64.b64encode(zlib.compress(img.tobytes(), 9)).decode()
    return {"size": size, "ascent": ascent, "descent": descent,
            "atlasW": ATLAS_W, "atlasH": atlas_h, "glyphs": glyphs,
            "alpha": alpha}


def ui_codepoints(old):
    """Existing charset plus every CJK char used by the app's UI strings
    (settings labels like 左右位置 were missing and rendered as ??)."""
    cps = {int(k) for k in old["sizes"][0]["glyphs"]}
    for rel in ("apps/cluster_lyrics/app.json", "apps/cluster_lyrics/main.js",
                "apps/cluster_lyrics/car_nowplaying.js", "kit/runtime/sheet.js",
                "apps/active_sound/app.json", "apps/active_sound/ui.js",
                "apps/active_sound/engines.js", "apps/active_sound/main.js",
                "apps/active_sound/vehicle.js", "apps/active_sound/player.js",
                "apps/active_sound/overlay.js", "apps/active_sound/hu_route.js",
                "apps/active_sound/carplay_mix.js",
                "apps/g21_ambient/app.json", "apps/g21_ambient/main.js",
                "apps/g21_ambient/hmi.js", "apps/g21_ambient/diag_view.js",
                "apps/g21_ambient/logic.js", "apps/g21_ambient/safe_diag.js",
                "apps/g21_ambient/bmw_colors.js"):
        text = open(os.path.join(ROOT, rel), encoding="utf8").read()
        cps.update(ord(c) for c in text if ord(c) >= 0x3000)
    return sorted(cps)


def main():
    old = json.load(open(PATH))
    codepoints = ui_codepoints(old)
    sizes = []
    for s in old["sizes"]:
        baked = bake_size(s["size"], codepoints)
        # sanity: no glyph ink may touch the cell's top/bottom edge
        raw = zlib.decompress(base64.b64decode(baked["alpha"]))
        for cp, (gx, gy, gw, gh, ox, oy, adv) in baked["glyphs"].items():
            if int(cp) < 0x3000:
                continue
            rows = [r for r in range(gh)
                    if any(raw[(gy + r) * ATLAS_W + gx + c] > 10 for c in range(gw))]
            assert rows and rows[0] > 0 and rows[-1] < gh - 1, (s["size"], cp, rows[:1], rows[-1:])
        sizes.append(baked)
        print(s["size"], "ascent", baked["ascent"], "descent", baked["descent"],
              "atlas", baked["atlasW"], "x", baked["atlasH"], "glyphs", len(codepoints))
    out = {"family": "cjk", "source": old.get("source", "Noto Sans CJK SC subset"),
           "sizes": sizes}
    with open(PATH, "w") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print("wrote", PATH, os.path.getsize(PATH), "bytes")


if __name__ == "__main__":
    main()
