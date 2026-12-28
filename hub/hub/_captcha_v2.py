"""Better captcha OCR with preprocessing."""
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
path = r"A:\ablierated-media-downloader\hub\hub\captcha_v2.png"
with open(path, "wb") as f:
    f.write(body)

img = Image.open(path)
print(f"size: {img.size}, mode: {img.mode}")

# Analyze
arr = np.array(img.convert("L"))
print(f"range: {arr.min()}-{arr.max()}, mean: {arr.mean():.1f}")

# Try many preprocessing strategies
strategies = []

# 1. Upscale 2x + invert
img2x = img.resize((img.width * 2, img.height * 2), Image.LANCZOS)
strategies.append(("2x inverted", ImageOps.invert(img2x)))

# 2. Upscale 3x + invert
img3x = img.resize((img.width * 3, img.height * 3), Image.LANCZOS)
strategies.append(("3x inverted", ImageOps.invert(img3x)))

# 3. Upscale 2x + invert + threshold
arr2x = np.array(ImageOps.invert(img2x).convert("L"))
thresh = arr2x.mean()
binary = Image.fromarray(np.where(arr2x > thresh, 255, 0).astype(np.uint8))
strategies.append(("2x inverted binary", binary))

# 4. Upscale 2x + invert + sharpen
strategies.append(("2x inverted sharp", ImageOps.invert(img2x).filter(ImageFilter.SHARPEN)))

# 5. Original + padding + invert
padded = ImageOps.expand(img, border=30, fill=0)
strategies.append(("padded inverted", ImageOps.invert(padded)))

# 6. Original + padding + invert + 2x
padded2x = padded.resize((padded.width * 2, padded.height * 2), Image.LANCZOS)
strategies.append(("padded 2x inverted", ImageOps.invert(padded2x)))

# 7. Autocontrast + invert
auto = ImageOps.autocontrast(img)
strategies.append(("autocontrast inverted", ImageOps.invert(auto)))

# 8. Autocontrast + invert + 2x
auto2x = auto.resize((auto.width * 2, auto.height * 2), Image.LANCZOS)
strategies.append(("autocontrast 2x inverted", ImageOps.invert(auto2x)))

psm_modes = [6, 7, 8, 11, 13]

for name, im in strategies:
    for psm in psm_modes:
        try:
            text = pytesseract.image_to_string(
                im, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789"
            )
            digits = re.sub(r'\D', '', text.strip())
            if digits and len(digits) >= 3:
                print(f"  {name} psm{psm}: '{text.strip()}' -> '{digits}' *** 3+ DIGITS ***")
            elif digits:
                print(f"  {name} psm{psm}: '{text.strip()}' -> '{digits}'")
        except Exception as e:
            pass