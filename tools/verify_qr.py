"""Decode a version-3 QR Code PNG independently of the encoder and print its text.

Samples the modules from the image, checks the quiet zone and contrast, reads the format
information, removes the mask, checks the Reed-Solomon syndromes and decodes byte mode.
Usage: python -I verify_qr.py <qr.png> [expected text]
"""
import sys

from PIL import Image

SIZE = 29      # version 3
QUIET = 4
FORMAT_MASK = 0b101010000010010
MASKS = [
    lambda r, c: (r + c) % 2 == 0, lambda r, c: r % 2 == 0, lambda r, c: c % 3 == 0,
    lambda r, c: (r + c) % 3 == 0, lambda r, c: (r // 2 + c // 3) % 2 == 0,
    lambda r, c: (r * c) % 2 + (r * c) % 3 == 0, lambda r, c: ((r * c) % 2 + (r * c) % 3) % 2 == 0,
    lambda r, c: ((r + c) % 2 + (r * c) % 3) % 2 == 0,
]
# total codewords, error-correction codewords for one block, per level bits (version 3)
BLOCKS = {0b01: ("L", 70, 15), 0b00: ("M", 70, 26)}


def luminance(pixel) -> float:
    r, g, b = pixel[:3]
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def is_function(r: int, c: int) -> bool:
    if (r < 9 and c < 9) or (r < 9 and c >= SIZE - 8) or (r >= SIZE - 8 and c < 9):
        return True                      # finders, separators, format information
    if r == 6 or c == 6:
        return True                      # timing patterns
    return 20 <= r <= 24 and 20 <= c <= 24   # alignment pattern centred on (22, 22)


def gf_tables():
    exp, log = [0] * 512, [0] * 256
    x = 1
    for i in range(255):
        exp[i], log[x] = x, i
        x <<= 1
        if x & 0x100:
            x ^= 0x11D
    for i in range(255, 512):
        exp[i] = exp[i - 255]
    return exp, log


def main() -> None:
    image = Image.open(sys.argv[1]).convert("RGB")
    expected = sys.argv[2] if len(sys.argv) > 2 else None
    side = SIZE + 2 * QUIET
    assert image.width == image.height, "image must be square"
    module = image.width / side
    lum = [[luminance(image.getpixel((int((c + 0.5) * module), int((r + 0.5) * module))))
            for c in range(side)] for r in range(side)]
    quiet = [lum[r][c] for r in range(side) for c in range(side)
             if not (QUIET <= r < side - QUIET and QUIET <= c < side - QUIET)]
    assert min(quiet) > 250, "quiet zone is not white"
    grid = [[lum[r + QUIET][c + QUIET] < 128 for c in range(SIZE)] for r in range(SIZE)]
    dark = [lum[r + QUIET][c + QUIET] for r in range(SIZE) for c in range(SIZE) if grid[r][c]]
    contrast = (255 + 12.75) / (max(dark) + 12.75)   # rough ratio against the white background

    # finder patterns: 7x7 dark ring, light ring, 3x3 dark core
    for r0, c0 in ((0, 0), (0, SIZE - 7), (SIZE - 7, 0)):
        for r in range(7):
            for c in range(7):
                ring = max(abs(r - 3), abs(c - 3))
                assert grid[r0 + r][c0 + c] == (ring != 2), "finder pattern damaged"

    cells = [(8, 0), (8, 1), (8, 2), (8, 3), (8, 4), (8, 5), (8, 7), (8, 8),
             (7, 8), (5, 8), (4, 8), (3, 8), (2, 8), (1, 8), (0, 8)]
    bits = 0
    for r, c in cells:
        bits = (bits << 1) | grid[r][c]
    bits ^= FORMAT_MASK
    level_bits, mask_id = bits >> 13, (bits >> 10) & 7
    # BCH(15,5) check of the format word
    remainder = bits
    for shift in range(4, -1, -1):
        if remainder & (1 << (shift + 10)):
            remainder ^= 0b10100110111 << shift
    assert remainder == 0, "format information fails its BCH check"
    level, total, ec = BLOCKS[level_bits]

    stream = []
    c = SIZE - 1
    upward = True
    while c > 0:
        if c == 6:
            c -= 1
        rows = range(SIZE - 1, -1, -1) if upward else range(SIZE)
        for r in rows:
            for cc in (c, c - 1):
                if not is_function(r, cc):
                    stream.append(grid[r][cc] ^ MASKS[mask_id](r, cc))
        upward = not upward
        c -= 2
    codewords = [int("".join("1" if b else "0" for b in stream[i:i + 8]), 2) for i in range(0, total * 8, 8)]

    exp, log = gf_tables()
    syndromes = []
    for i in range(ec):
        value = 0
        for word in codewords:
            value = (exp[log[value] + i] if value else 0) ^ word
        syndromes.append(value)
    assert not any(syndromes), "Reed-Solomon check failed"

    data_bits = "".join(f"{word:08b}" for word in codewords[:total - ec])
    assert data_bits[:4] == "0100", "not byte mode"
    count = int(data_bits[4:12], 2)
    text = bytes(int(data_bits[12 + 8 * i:20 + 8 * i], 2) for i in range(count)).decode("utf-8")
    print(f"{sys.argv[1]}: level {level}, mask {mask_id}, {count} bytes, RS ok, "
          f"quiet zone ok, contrast ~{contrast:.1f}:1")
    print("decoded:", text)
    if expected is not None:
        assert text == expected, f"expected {expected!r}"
        print("MATCH")


if __name__ == "__main__":
    main()
