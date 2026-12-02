"""Build a deep-zoom WebP tile pyramid for every page of a PDF.

Usage:
    python -I build_tiles.py <pdf> <out_dir> [--dpi 240] [--tile 512]
                             [--quality 82] [--workers 6] [--levels 5,4]

Layout:
    <out_dir>/p<page>/<level>/<col>_<row>.webp   level 0 = full resolution
    <out_dir>/p<page>/thumb.webp                 small overview for the minimap
    <out_dir>/manifest.json                      sizes of every board and level
"""
from __future__ import annotations

import argparse
import json
import math
import os
import time
from concurrent.futures import ProcessPoolExecutor, as_completed

import pymupdf
from PIL import Image

Image.MAX_IMAGE_PIXELS = None

STRIP_TILES = 8        # tiles per rendered strip, horizontally
BASE_MAX_SIDE = 1536   # the coarsest level is at most this many pixels on its long side
THUMB_WIDTH = 1000
CLIP_MARGIN = 2        # extra pixels rendered around a strip, cropped away afterwards

_doc = None


def level_sizes(width0: int, height0: int) -> list[tuple[int, int]]:
    """Pixel size of every pyramid level, finest first."""
    sizes = []
    level = 0
    while True:
        width = math.ceil(width0 / 2 ** level)
        height = math.ceil(height0 / 2 ** level)
        sizes.append((width, height))
        if max(width, height) <= BASE_MAX_SIDE:
            return sizes
        level += 1


def _open_document(pdf_path: str) -> None:
    global _doc
    _doc = pymupdf.open(pdf_path)


def render_strip(task: tuple) -> tuple:
    """Render one vertical strip of one level and cut it into tiles."""
    page_index, level, x0, x1, level_w, level_h, tile, quality, out_dir = task
    started = time.time()
    page = _doc[page_index]
    rect = page.rect
    scale_x = level_w / rect.width
    scale_y = level_h / rect.height
    clip = pymupdf.Rect(
        (x0 - CLIP_MARGIN) / scale_x, 0, (x1 + CLIP_MARGIN) / scale_x, rect.height
    ) & rect
    pix = page.get_pixmap(
        matrix=pymupdf.Matrix(scale_x, scale_y), clip=clip, alpha=False, colorspace=pymupdf.csRGB
    )
    rendered = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    strip = Image.new("RGB", (x1 - x0, level_h), "white")
    strip.paste(rendered, (pix.x - x0, pix.y))
    del rendered, pix

    level_dir = os.path.join(out_dir, f"p{page_index + 1}", str(level))
    os.makedirs(level_dir, exist_ok=True)
    count = 0
    total_bytes = 0
    for tile_x in range(x0, x1, tile):
        for tile_y in range(0, level_h, tile):
            box = (tile_x - x0, tile_y, min(tile_x + tile, x1) - x0, min(tile_y + tile, level_h))
            path = os.path.join(level_dir, f"{tile_x // tile}_{tile_y // tile}.webp")
            strip.crop(box).save(path, "WEBP", quality=quality, method=4, use_sharp_yuv=True)
            total_bytes += os.path.getsize(path)
            count += 1
    return page_index, level, x0, count, total_bytes, time.time() - started


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("pdf")
    parser.add_argument("out_dir")
    parser.add_argument("--dpi", type=float, default=240)
    parser.add_argument("--tile", type=int, default=512)
    parser.add_argument("--quality", type=int, default=82)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--levels", default="", help="comma separated subset of levels to build")
    args = parser.parse_args()
    wanted = {int(value) for value in args.levels.split(",") if value != ""}

    os.makedirs(args.out_dir, exist_ok=True)
    doc = pymupdf.open(args.pdf)
    boards = []
    tasks = []
    strip_width = args.tile * STRIP_TILES
    for page_index, page in enumerate(doc):
        rect = page.rect
        width0 = round(rect.width * args.dpi / 72)
        height0 = round(rect.height * args.dpi / 72)
        sizes = level_sizes(width0, height0)
        board_id = f"p{page_index + 1}"
        boards.append({
            "id": board_id,
            "widthMm": round(rect.width / 72 * 25.4),
            "heightMm": round(rect.height / 72 * 25.4),
            "levels": [
                {"width": w, "height": h, "cols": math.ceil(w / args.tile), "rows": math.ceil(h / args.tile)}
                for w, h in sizes
            ],
        })
        for level, (level_w, level_h) in enumerate(sizes):
            if wanted and level not in wanted:
                continue
            for x0 in range(0, level_w, strip_width):
                x1 = min(x0 + strip_width, level_w)
                tasks.append((page_index, level, x0, x1, level_w, level_h, args.tile, args.quality, args.out_dir))

        board_dir = os.path.join(args.out_dir, board_id)
        os.makedirs(board_dir, exist_ok=True)
        thumb_scale = THUMB_WIDTH / rect.width
        thumb = page.get_pixmap(matrix=pymupdf.Matrix(thumb_scale, thumb_scale), alpha=False)
        Image.frombytes("RGB", (thumb.width, thumb.height), thumb.samples).save(
            os.path.join(board_dir, "thumb.webp"), "WEBP", quality=80, method=6
        )
        print(f"{board_id}: level 0 = {width0}x{height0}px, {len(sizes)} levels, thumb {thumb.width}x{thumb.height}",
              flush=True)
    doc.close()

    manifest = {"tileSize": args.tile, "format": "webp", "dpi": args.dpi, "boards": boards}
    with open(os.path.join(args.out_dir, "manifest.json"), "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, separators=(",", ":"))

    started = time.time()
    done_tiles = 0
    done_bytes = 0
    print(f"{len(tasks)} strips, {args.workers} workers", flush=True)
    with ProcessPoolExecutor(max_workers=args.workers, initializer=_open_document, initargs=(args.pdf,)) as pool:
        futures = [pool.submit(render_strip, task) for task in tasks]
        for number, future in enumerate(as_completed(futures), 1):
            page_index, level, x0, count, total_bytes, seconds = future.result()
            done_tiles += count
            done_bytes += total_bytes
            print(f"[{number}/{len(tasks)}] p{page_index + 1} L{level} x={x0}: {count} tiles, "
                  f"{total_bytes / 1e6:.2f} MB, {seconds:.1f}s | total {done_tiles} tiles "
                  f"{done_bytes / 1e6:.1f} MB, {time.time() - started:.0f}s elapsed", flush=True)
    print(f"DONE {done_tiles} tiles, {done_bytes / 1e6:.1f} MB in {time.time() - started:.0f}s", flush=True)


if __name__ == "__main__":
    main()
