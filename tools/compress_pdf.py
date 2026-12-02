"""Write a light copy of a PDF: every page is rendered and stored as a row of JPEG strips.

Usage: python -I compress_pdf.py <input.pdf> <output.pdf> [dpi] [jpeg_quality]

Rendering guarantees the copy looks exactly like the original (rewriting the embedded
images in place broke their colours and transparency); the text is no longer selectable.
"""
import io
import os
import sys

import pymupdf
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
STRIP_PX = 4096
OVERLAP_PX = 2   # strips overlap slightly so viewers never show a hairline between them


def main() -> None:
    source, target = sys.argv[1:3]
    dpi = float(sys.argv[3]) if len(sys.argv) > 3 else 150
    quality = int(sys.argv[4]) if len(sys.argv) > 4 else 80
    zoom = dpi / 72
    original = pymupdf.open(source)
    light = pymupdf.open()
    for page in original:
        rect = page.rect
        new_page = light.new_page(width=rect.width, height=rect.height)
        width_px = round(rect.width * zoom)
        for x0 in range(0, width_px, STRIP_PX):
            x1 = min(width_px, x0 + STRIP_PX + OVERLAP_PX)
            area = pymupdf.Rect(x0 / zoom, 0, min(rect.width, x1 / zoom), rect.height)
            pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), clip=area, alpha=False,
                                  colorspace=pymupdf.csRGB)
            buffer = io.BytesIO()
            Image.frombytes("RGB", (pix.width, pix.height), pix.samples).save(
                buffer, "JPEG", quality=quality, optimize=True, subsampling=0)
            placed = pymupdf.Rect(pix.x / zoom, pix.y / zoom,
                                  (pix.x + pix.width) / zoom, (pix.y + pix.height) / zoom)
            new_page.insert_image(placed, stream=buffer.getvalue(), keep_proportion=False)
    light.set_metadata({"title": "Centro Cultural Entre Cenas - Pranchas do TCC",
                        "author": original.metadata.get("author") or ""})
    light.save(target, garbage=3, deflate=True)
    print(f"{os.path.getsize(source) / 1e6:.1f} MB -> {os.path.getsize(target) / 1e6:.1f} MB "
          f"({dpi:.0f} dpi, q{quality})")


if __name__ == "__main__":
    main()
