"""Generate simple PNG icons for the Ablierated Media Downloader extension.
Creates 16x16, 48x48, and 128x128 solid-color square PNGs with a white down-arrow glyph.
Uses only the standard library (struct + zlib) — no Pillow needed.
"""
import os
import struct
import zlib


def make_png(path, size, bg_rgb=(102, 126, 234)):
    """Write a solid-color square PNG with a simple white down-arrow drawn on top."""
    # Build pixel buffer
    pixels = []
    # Draw a simple down-arrow: vertical bar + triangle
    cx = size // 2
    # Vertical bar from 30% to 60% of height, width 15% of size
    bar_w = max(1, int(size * 0.12))
    bar_top = int(size * 0.25)
    bar_bot = int(size * 0.55)
    # Triangle from 55% to 80%
    tri_top = int(size * 0.55)
    tri_bot = int(size * 0.78)
    tri_half = int(size * 0.22)

    for y in range(size):
        row = bytearray()
        for x in range(size):
            r, g, b = bg_rgb
            # White arrow pixels
            in_bar = (abs(x - cx) <= bar_w and bar_top <= y < bar_bot)
            in_tri = (y >= tri_top and y < tri_bot and abs(x - cx) <= tri_half * (y - tri_top) / max(1, (tri_bot - tri_top)))
            if in_bar or in_tri:
                r, g, b = 255, 255, 255
            row += bytes((r, g, b))
        # Each row: filter byte 0 + RGB pixels
        row = b'\x00' + bytes(row)
        pixels.append(row)

    raw = b''.join(pixels)
    compressed = zlib.compress(raw, 9)

    def chunk(ctype, data):
        c = ctype + data
        return struct.pack('>I', len(data)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0)
    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', ihdr)
    png += chunk(b'IDAT', compressed)
    png += chunk(b'IEND', b'')

    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(png)
    print(f"  wrote {path} ({os.path.getsize(path)} bytes)")

if __name__ == '__main__':
    base = os.path.join(os.path.dirname(__file__), '..', 'icons')
    for size in (16, 48, 128):
        make_png(os.path.join(base, f'icon{size}.png'), size)
    print("done")
