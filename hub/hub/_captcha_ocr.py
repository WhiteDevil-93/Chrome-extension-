"""Try multiple OCR strategies on the captcha."""
import socks
import socket
import re
import pytesseract
from PIL import Image, ImageOps, ImageFilter
import numpy as np

pytesseract.pytesseract.tesseract_cmd = r"C:\Program Files\Tesseract-OCR\tesseract.exe"

PROXY = ("127.0.0.1", 9050)
ONION = "pedohub3cpqjaav3a5mmje3uweoavma3k4ye5rl4ar72yyz6z3ozrvqd.onion"

cookies = {}

def http_req(path, method="GET", body=None, timeout=60, max_bytes=300000):
    s = socks.socksocket(socket.AF_INET, socket.SOCK_STREAM)
    s.set_proxy(socks.SOCKS5, *PROXY)
    s.settimeout(timeout)
    s.connect((ONION, 80))
    cookie_hdr = ""
    if cookies:
        cookie_hdr = "Cookie: " + "; ".join(f"{k}={v}" for k, v in cookies.items()) + "\r\n"
    req = f"{method} {path} HTTP/1.1\r\nHost: {ONION}\r\nUser-Agent: Mozilla/5.0\r\nAccept: */*\r\n"
    if cookie_hdr:
        req += cookie_hdr
    if body:
        req += f"Content-Type: application/x-www-form-urlencoded\r\nContent-Length: {len(body)}\r\n"
    req += "Connection: close\r\n\r\n"
    if body:
        req += body
    s.sendall(req.encode())
    chunks = []
    total = 0
    while True:
        try:
            data = s.recv(65536)
        except socket.timeout:
            break
        if not data:
            break
        chunks.append(data)
        total += len(data)
        if total > max_bytes:
            break
    s.close()
    raw = b"".join(chunks)
    head, _, resp_body = raw.partition(b"\r\n\r\n")
    head_str = head.decode("utf-8", "replace")
    for line in head_str.split("\r\n"):
        if line.lower().startswith("set-cookie:"):
            parts = line.split(":", 1)[1].strip().split(";")[0]
            if "=" in parts:
                k, v = parts.split("=", 1)
                cookies[k.strip()] = v.strip()
    return head_str, resp_body

# Fetch captcha
print("=== GET /captcha.png ===")
head, body = http_req("/captcha.png")
print(head.split("\r\n")[0])
path = r"A:\ablierated-media-downloader\hub\hub\captcha_test.png"
with open(path, "wb") as f:
    f.write(body)

img = Image.open(path)
print(f"size: {img.size}, mode: {img.mode}")

# Analyze pixels
arr = np.array(img.convert("L"))
print(f"grayscale range: {arr.min()}-{arr.max()}, mean: {arr.mean():.1f}")

# The digits are likely light on dark. Let's try several approaches:
configs = [
    ("raw psm7", img, "--psm 7 -c tessedit_char_whitelist=0123456789"),
    ("raw psm8", img, "--psm 8 -c tessedit_char_whitelist=0123456789"),
    ("raw psm13", img, "--psm 13 -c tessedit_char_whitelist=0123456789"),
    ("inverted psm7", ImageOps.invert(img), "--psm 7 -c tessedit_char_whitelist=0123456789"),
    ("inverted psm8", ImageOps.invert(img), "--psm 8 -c tessedit_char_whitelist=0123456789"),
    ("inverted psm13", ImageOps.invert(img), "--psm 13 -c tessedit_char_whitelist=0123456789"),
    ("inverted+sharp psm7", ImageOps.invert(img).filter(ImageFilter.SHARPEN), "--psm 7 -c tessedit_char_whitelist=0123456789"),
    ("inverted+sharp psm8", ImageOps.invert(img).filter(ImageFilter.SHARPEN), "--psm 8 -c tessedit_char_whitelist=0123456789"),
]

# Also try thresholded versions
arr_inv = 255 - arr
# Otsu-like threshold
thresh = arr_inv.mean()
binary = Image.fromarray(np.where(arr_inv > thresh, 255, 0).astype(np.uint8))
configs.append(("binary psm7", binary, "--psm 7 -c tessedit_char_whitelist=0123456789"))
configs.append(("binary psm8", binary, "--psm 8 -c tessedit_char_whitelist=0123456789"))

# Try with padding
padded = ImageOps.expand(img, border=20, fill=0)
configs.append(("padded inverted psm7", ImageOps.invert(padded), "--psm 7 -c tessedit_char_whitelist=0123456789"))

for name, im, cfg in configs:
    try:
        text = pytesseract.image_to_string(im, config=cfg)
        digits = re.sub(r'\D', '', text.strip())
        print(f"  {name}: raw='{text.strip()}' digits='{digits}'")
    except Exception as e:
        print(f"  {name}: ERROR {e}")