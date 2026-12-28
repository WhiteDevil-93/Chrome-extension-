"""Brute-force OCR on a single captcha image."""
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

# Fetch captcha
print("=== GET /captcha.png ===")
head, body = http_req("/captcha.png")
print(head.split("\r\n")[0])
path = r"A:\ablierated-media-downloader\hub\hub\captcha_brute.png"
with open(path, "wb") as f:
    f.write(body)

img = Image.open(path)
print(f"size: {img.size}, mode: {img.mode}")

# Try EVERY combination
results = []
for scale in [1, 2, 3, 4, 5]:
    scaled = img.resize((img.width * scale, img.height * scale), Image.LANCZOS) if scale > 1 else img
    
    variants = [
        ("raw", scaled),
        ("inv", ImageOps.invert(scaled)),
        ("inv sharp", ImageOps.invert(scaled).filter(ImageFilter.SHARPEN)),
        ("inv smooth", ImageOps.invert(scaled).filter(ImageFilter.SMOOTH)),
        ("auto inv", ImageOps.invert(ImageOps.autocontrast(scaled))),
        ("auto inv sharp", ImageOps.invert(ImageOps.autocontrast(scaled)).filter(ImageFilter.SHARPEN)),
    ]
    
    # Thresholded variants
    arr = np.array(ImageOps.invert(scaled).convert("L"))
    for thresh_pct in [0.3, 0.4, 0.5, 0.6, 0.7]:
        thresh = arr.mean() * thresh_pct
        binary = Image.fromarray(np.where(arr > thresh, 255, 0).astype(np.uint8))
        variants.append((f"inv thresh{thresh_pct}", binary))
    
    for vname, vim in variants:
        for psm in [6, 7, 8, 11, 13]:
            try:
                text = pytesseract.image_to_string(
                    vim, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789"
                )
                digits = re.sub(r'\D', '', text.strip())
                if digits:
                    results.append((f"{scale}x {vname} psm{psm}", digits))
            except:
                pass

# Show all 3-digit results
three_digit = [(name, d) for name, d in results if len(d) == 3]
print(f"\n=== 3-digit results ({len(three_digit)} of {len(results)} total) ===")
counter = Counter(d for _, d in three_digit)
for digits, count in counter.most_common(10):
    print(f"  '{digits}': {count} votes")

if three_digit:
    best = counter.most_common(1)[0][0]
    print(f"\nBEST: '{best}' ({counter.most_common(1)[0][1]} votes)")
else:
    print("\nNo 3-digit results found")
    # Show all results
    for name, d in results[:20]:
        print(f"  {name}: '{d}'")