"""Final attempt: fetch captcha, OCR, POST immediately."""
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
captcha_path = r"A:\ablierated-media-downloader\hub\hub\captcha_final2.png"
with open(captcha_path, "wb") as f:
    f.write(body)

# Step 3: Brute-force OCR
print("\n=== Brute-force OCR ===")
img = Image.open(captcha_path)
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
                    results.append(digits)
            except:
                pass

# Majority vote
three_digit = [d for d in results if len(d) == 3]
if three_digit:
    counter = Counter(three_digit)
    best = counter.most_common(1)[0]
    digits = best[0]
    print(f"  {len(three_digit)} 3-digit results, best: '{digits}' ({best[1]} votes)")
else:
    digits = ""
    for d in results:
        if len(d) >= 3:
            digits = d[:3]
            break
    print(f"  no 3-digit majority, using '{digits}'")

# Step 4: POST
print("\n=== POST /sign-up ===")
form = f"username={username}&password={password}&captcha={digits}"
print(f"form: {form}")
head, body = http_req("/sign-up", method="POST", body=form)
status = head.split("\r\n")[0]
print(status)
text = body.decode("utf-8", "replace")

if "303" in status or "302" in status:
    for line in head.split("\r\n"):
        if line.lower().startswith("location:"):
            print(f"  redirect: {line}")
    print("  SUCCESS!")
else:
    err = re.search(r'class="[^"]*error[^"]*"[^>]*>([^<]+)', text)
    if err:
        print(f"  error: {err.group(1)}")

# Step 5: Test stream
print("\n=== GET /stream/2s645r97yw83/80p ===")
head, body = http_req("/stream/2s645r97yw83/80p", max_bytes=10000)
status = head.split("\r\n")[0]
print(status)
for line in head.split("\r\n"):
    if line.lower().startswith(("content-type", "content-length", "location")):
        print(f"  {line}")
print(f"  body bytes: {len(body)}")

print(f"\n=== Cookies ===")
for k, v in cookies.items():
    print(f"  {k}={v[:80]}...")