"""Inspect the captcha image and try harder OCR."""
import socks
import socket
import re
import pytesseract
from PIL import Image, ImageOps, ImageFilter
import numpy as np
from collections import Counter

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

# Step 1: GET /sign-up
print("=== GET /sign-up ===")
head, body = http_req("/sign-up")
text = body.decode("utf-8", "replace")
print(head.split("\r\n")[0])

def get_input_value(name):
    m = re.search(r'name=' + name + r'[^>]*value=(\S+?)[\s>]', text)
    if m:
        return m.group(1)
    return None

username = get_input_value("username")
password = get_input_value("password")
print(f"username={username} password={password}")

# Step 2: Fetch captcha
print("\n=== GET /captcha.png ===")
head, body = http_req("/captcha.png")
print(head.split("\r\n")[0])
path = r"A:\ablierated-media-downloader\hub\hub\captcha_inspect.png"
with open(path, "wb") as f:
    f.write(body)

img = Image.open(path)
print(f"size: {img.size}, mode: {img.mode}")

# Analyze pixel patterns
arr = np.array(img.convert("L"))
print(f"range: {arr.min()}-{arr.max()}, mean: {arr.mean():.1f}")

# Find the digit region (columns with bright pixels)
col_max = arr.max(axis=0)
bright_cols = np.where(col_max > 100)[0]
if len(bright_cols) > 0:
    print(f"bright columns: {bright_cols[0]}-{bright_cols[-1]}")
    # Crop to digit region
    left = max(0, bright_cols[0] - 10)
    right = min(img.width, bright_cols[-1] + 10)
    cropped = img.crop((left, 0, right, img.height))
    print(f"cropped to: {cropped.size}")
else:
    cropped = img
    print("no bright columns found")

# Try many OCR strategies on the cropped image
strategies = []

# Various scales
for scale in [1, 2, 3, 4]:
    scaled = cropped.resize((cropped.width * scale, cropped.height * scale), Image.LANCZOS)
    
    # Inverted
    inv = ImageOps.invert(scaled)
    strategies.append((f"{scale}x inv", inv))
    
    # Inverted + sharpen
    strategies.append((f"{scale}x inv sharp", inv.filter(ImageFilter.SHARPEN)))
    
    # Autocontrast + inverted
    auto = ImageOps.autocontrast(scaled)
    strategies.append((f"{scale}x auto inv", ImageOps.invert(auto)))
    
    # Thresholded
    arr_s = np.array(inv.convert("L"))
    thresh = arr_s.mean()
    binary = Image.fromarray(np.where(arr_s > thresh, 255, 0).astype(np.uint8))
    strategies.append((f"{scale}x inv binary", binary))

# Try all strategies with multiple PSM modes
all_results = []
for name, im in strategies:
    for psm in [6, 7, 8, 11, 13]:
        try:
            text = pytesseract.image_to_string(
                im, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789"
            )
            digits = re.sub(r'\D', '', text.strip())
            if digits:
                all_results.append((name, psm, digits))
                if len(digits) == 3:
                    print(f"  {name} psm{psm}: '{digits}' *** 3 DIGITS ***")
        except:
            pass

# Show all results
print(f"\n=== All OCR results ({len(all_results)} total) ===")
for name, psm, digits in all_results:
    marker = " ***" if len(digits) == 3 else ""
    print(f"  {name} psm{psm}: '{digits}'{marker}")

# Majority vote on 3-digit results
three_digit = [d for _, _, d in all_results if len(d) == 3]
if three_digit:
    counter = Counter(three_digit)
    print(f"\n3-digit candidates: {counter.most_common(5)}")
    best = counter.most_common(1)[0][0]
    print(f"majority vote: {best}")