"""Debug the 400 error on sign-up POST."""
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

# Step 1: GET /sign-up (fresh session)
print("=== GET /sign-up ===")
head, body = http_req("/sign-up")
text = body.decode("utf-8", "replace")
print(head.split("\r\n")[0])
print(f"cookies after GET: {list(cookies.keys())}")

def get_input_value(name):
    m = re.search(r'name=' + name + r'[^>]*value=(\S+?)[\s>]', text)
    if m:
        return m.group(1)
    return None

username = get_input_value("username")
password = get_input_value("password")
print(f"username={username} password={password}")

# Step 2: Fetch captcha (same session)
print("\n=== GET /captcha.png ===")
head, body = http_req("/captcha.png")
print(head.split("\r\n")[0])
path = r"A:\ablierated-media-downloader\hub\hub\captcha_debug.png"
with open(path, "wb") as f:
    f.write(body)

# OCR with majority vote
img = Image.open(path)
results = []
img2x = img.resize((img.width * 2, img.height * 2), Image.LANCZOS)
inv_sharp = ImageOps.invert(img2x).filter(ImageFilter.SHARPEN)
for psm in [7, 8, 13]:
    text = pytesseract.image_to_string(inv_sharp, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789")
    digits = re.sub(r'\D', '', text.strip())
    if digits:
        results.append(digits)

auto = ImageOps.autocontrast(img)
inv_auto = ImageOps.invert(auto)
for psm in [7, 8, 13]:
    text = pytesseract.image_to_string(inv_auto, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789")
    digits = re.sub(r'\D', '', text.strip())
    if digits:
        results.append(digits)

inv2x = ImageOps.invert(img2x)
for psm in [7, 8, 13]:
    text = pytesseract.image_to_string(inv2x, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789")
    digits = re.sub(r'\D', '', text.strip())
    if digits:
        results.append(digits)

three_digit = [r for r in results if len(r) == 3]
if three_digit:
    counter = Counter(three_digit)
    digits = counter.most_common(1)[0][0]
else:
    digits = ""
    for r in results:
        if len(r) >= 3:
            digits = r[:3]
            break

print(f"OCR results: {results}")
print(f"chosen digits: '{digits}'")

# Step 3: POST with captcha — dump FULL response
print("\n=== POST /sign-up ===")
form = f"username={username}&password={password}&captcha={digits}"
print(f"form: {form}")
head, body = http_req("/sign-up", method="POST", body=form)
status = head.split("\r\n")[0]
print(status)
print(f"\nfull headers:\n{head}")
print(f"\nfull body:\n{body.decode('utf-8', 'replace')}")