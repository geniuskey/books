#!/usr/bin/env python3
"""표지 그림이 실제로 차지하는 범위를 재어 js/covers.js의 FRAME 표에 적는다.

그림마다 200×130 틀 안의 자리가 달라 그대로 표지에 넣으면 한쪽으로 치우친다.
움직이는 동안 그려지는 범위까지 합쳐 재므로 애니메이션이 잘리지 않는다.
틀 밖으로 조금 나가 잘리던 부분도 절반 넘는 시간 동안 그려지면 넣는다. 화면 밖에서 잠깐
드나드는 것과 끝없이 이어지는 격자는 원래대로 틀에서 자른다.
그림을 추가하거나 고친 뒤 실행한다. 표에 없는 그림은 200×130 틀 전체로 보인다.

필요: pip install playwright && playwright install chromium
실행: python3 tools/build-cover-frames.py          # 재서 js/covers.js에 적는다
      python3 tools/build-cover-frames.py --check  # 표에 빠진 그림만 알린다 (브라우저 불필요)
"""
import base64
import json
import math
import re
import sys
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parent.parent
COVERS = ROOT / "js" / "covers.js"
BLOCK = re.compile(r"(  const FRAME = \{\n)(.*?)(  \};\n)", re.S)
BOX = (0, 0, 200, 130)       # 모든 그림의 원래 틀(왼쪽, 위, 오른쪽, 아래)
AROUND = 30                  # 틀 밖으로 더 재는 폭
OUTSIDE = 25                 # 이만큼까지 나간 부분을 살린다. 더 나가면 끝없는 그림으로 본다.
MARGIN = 3                   # 선 끝이 가장자리에 닿지 않게 두는 여백
SCALE = 1.5                  # 재는 배율
COLUMNS = 10
SECONDS, STEP = 12, 0.3      # 가장 긴 애니메이션 한 바퀴를 훑는 간격
VISIBLE = 26                 # 이보다 옅은 점(불투명도 10%)은 세지 않는다

# 그림마다 [틀 안에서 그려진 범위, 틀 밖까지 그려진 범위]를 픽셀로 돌려준다.
SCAN = """async ([png, columns, w, h, around, visible]) => {
  const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
  const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d", { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0);
  const grow = (box, x, y) => { box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x + 1); box[3] = Math.max(box[3], y + 1); };
  return [...document.querySelectorAll(".cover-art")].map((_, i) => {
    const data = context.getImageData((i % columns) * w, Math.floor(i / columns) * h, w, h).data;
    const inside = [w, h, 0, 0], all = [w, h, 0, 0];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3] > visible) {
      grow(all, x, y);
      if (x >= around && x < w - around && y >= around && y < h - around) grow(inside, x, y);
    }
    return [inside, all];
  });
}"""


def measure(motifs):
    from playwright.sync_api import sync_playwright

    left, top, right, bottom = (v + d for v, d in zip(BOX, (-AROUND, -AROUND, AROUND, AROUND)))
    w, h = int((right - left) * SCALE), int((bottom - top) * SCALE)
    seen = []                # 장면마다 [그림마다 [틀 안 범위, 전체 범위]]
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": COLUMNS * w, "height": math.ceil(len(motifs) / COLUMNS) * h})
        page.set_content(f"""<style>{(ROOT / 'css' / 'cover-animations.css').read_text(encoding='utf-8')}</style>
          <style>html, body {{ margin: 0; background: transparent; color: #fff; }}
          body {{ display: grid; grid-template-columns: repeat({COLUMNS}, {w}px); grid-auto-rows: {h}px; }}
          .cover-art {{ display: block; width: {w}px; height: {h}px; }}</style>""")
        page.add_script_tag(path=str(COVERS))
        page.evaluate("""([motifs, box]) => {
          document.body.innerHTML = motifs.map((motif) => window.coverArt(motif)).join("");
          document.querySelectorAll(".cover-art").forEach((art) => art.setAttribute("viewBox", box));
        }""", [motifs, f"{left} {top} {right - left} {bottom - top}"])
        for i in range(round(SECONDS / STEP) + 1):
            page.evaluate("(ms) => document.getAnimations().forEach((a) => { a.pause(); a.currentTime = ms; })", i * STEP * 1000)
            png = base64.b64encode(page.screenshot(omit_background=True)).decode()
            seen.append(page.evaluate(SCAN, [png, COLUMNS, w, h, AROUND * SCALE, VISIBLE]))
        browser.close()

    frames = {}
    for k, motif in enumerate(motifs):
        if all(inside[2] <= inside[0] for inside, _ in (scene[k] for scene in seen)):
            sys.exit(f"빈 그림: {motif}")
        # 왼쪽·위는 부호를 뒤집어 네 변 모두 "클수록 바깥"으로 다룬다.
        sides = []
        for side, sign in enumerate((-1, -1, 1, 1)):
            edge = sign * BOX[side]
            inner = max(sign * (scene[k][0][side] / SCALE - AROUND) for scene in seen)
            outer = median(sign * (scene[k][1][side] / SCALE - AROUND) for scene in seen)
            value = outer + MARGIN if edge < outer <= edge + OUTSIDE else min(edge, inner + MARGIN)
            sides.append(sign * math.ceil(value))
        frames[motif] = f"{sides[0]} {sides[1]} {sides[2] - sides[0]} {sides[3] - sides[1]}"
    return frames


def main():
    books = json.loads((ROOT / "data" / "books.json").read_text(encoding="utf-8"))["books"]
    motifs = sorted({book["motif"] for book in books})
    source = COVERS.read_text(encoding="utf-8")
    block = BLOCK.search(source) or sys.exit("js/covers.js에서 FRAME 표를 찾지 못했습니다.")
    if "--check" in sys.argv:
        known = set(re.findall(r'^    "?([\w-]+)"?:', block[2], re.M))
        missing = [motif for motif in motifs if motif not in known]
        print("표에 빠진 그림: " + ", ".join(missing) if missing else f"FRAME OK: {len(motifs)} motifs")
        sys.exit(bool(missing))
    frames = measure(motifs)
    lines = "".join(f'    {json.dumps(motif)}: {json.dumps(frames[motif])},\n' for motif in motifs)
    COVERS.write_text(source[:block.start(2)] + lines + source[block.end(2):], encoding="utf-8")
    print(f"{len(frames)}개 그림의 범위를 js/covers.js에 적었습니다.")


if __name__ == "__main__":
    main()
