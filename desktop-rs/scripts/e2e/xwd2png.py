"""Convert a 24/32-bit ZPixmap XWD (what `xwd` writes on a TrueColor display) to PNG."""
import struct, sys
from PIL import Image
data = open(sys.argv[1], "rb").read()
h = struct.unpack(">25I", data[:100])
header_size, version, fmt, depth, width, height = h[0], h[1], h[2], h[3], h[4], h[5]
byte_order, bits_per_pixel, bytes_per_line, ncolors = h[7], h[11], h[12], h[19]
offset = header_size + ncolors * 12
raw = data[offset:offset + bytes_per_line * height]
lsb = byte_order == 0
mode = {32: "BGRX" if lsb else "XRGB", 24: "BGR" if lsb else "RGB"}[bits_per_pixel]
Image.frombuffer("RGB", (width, height), raw, "raw", mode, bytes_per_line, 1).save(sys.argv[2])
print(f"{width}x{height} -> {sys.argv[2]}")
