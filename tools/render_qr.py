"""Render a QR module matrix (JSON from make_qr.js) as PNG and SVG files.

Usage: python -I render_qr.py <matrix.json> <out_prefix> [#rrggbb]
"""
import json
import sys

from PIL import Image

QUIET = 4      # quiet zone, in modules (the standard minimum)
MODULE = 40    # pixels per module in the PNG


def main() -> None:
    matrix_path, prefix = sys.argv[1:3]
    colour = sys.argv[3] if len(sys.argv) > 3 else "#000000"
    with open(matrix_path, encoding="utf-8") as handle:
        data = json.load(handle)
    rows, size = data["rows"], data["size"]
    side = size + 2 * QUIET

    small = Image.new("RGB", (side, side), "#ffffff")
    rgb = tuple(int(colour[i:i + 2], 16) for i in (1, 3, 5))
    for r, row in enumerate(rows):
        for c, dark in enumerate(row):
            if dark:
                small.putpixel((c + QUIET, r + QUIET), rgb)
    small.resize((side * MODULE, side * MODULE), Image.NEAREST).save(f"{prefix}.png", optimize=True)

    parts = []
    for r, row in enumerate(rows):
        c = 0
        while c < size:
            if row[c]:
                start = c
                while c < size and row[c]:
                    c += 1
                parts.append(f"M{start + QUIET} {r + QUIET}h{c - start}v1h-{c - start}z")
            else:
                c += 1
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {side} {side}" width="{side * 10}" '
           f'height="{side * 10}" shape-rendering="crispEdges"><rect width="{side}" height="{side}" fill="#fff"/>'
           f'<path fill="{colour}" d="{"".join(parts)}"/></svg>')
    with open(f"{prefix}.svg", "w", encoding="utf-8") as handle:
        handle.write(svg)
    print(f"{prefix}: version {data['version']} ({size}x{size}), level {data['level']}, "
          f"PNG {side * MODULE}px, text {data['text']}")


if __name__ == "__main__":
    main()
