"""Debug sign-up: check session, hidden fields, and error details."""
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
print(f"cookies: {list(cookies.keys())}")

# Check for hidden fields
hidden = re.findall(r'<input[^>]*type=hidden[^>]*name=([^>]+)[^>]*value=([^>]*)>', text)
print(f"hidden fields: {hidden}")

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
print(f"cookies after captcha: {list(cookies.keys())}")
captcha_path = r"A:\ablierated-media-downloader\hub\hub\captcha_debug.png"
with open(captcha_path, "wb") as f:
    f.write(body)

# Step 3: OCR
img = Image.open(captcha_path)
results = []
for scale in [1, 2, 3]:
    scaled = img.resize((img.width * scale, img.height * scale), Image.LANCZOS) if scale > 1 else img
    inv = ImageOps.invert(scaled)
    for psm in [7, 8, 13]:
        text = pytesseract.image_to_string(inv, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789")
        digits = re.sub(r'\D', '', text.strip())
        if digits:
            results.append(digits)
            print(f"  {scale}x psm{psm}: '{digits}'")

three_digit = [d for d in results if len(d) == 3]
if three_digit:
    counter = Counter(three_digit)
    digits = counter.most_common(1)[0][0]
else:
    digits = ""
    for d in results:
        if len(d) >= 3:
            digits = d[:3]
            break

print(f"chosen: '{digits}'")

# Step 4: POST with ALL fields including hidden
print("\n=== POST /sign-up ===")
form_parts = [f"username={username}", f"password={password}", f"captcha={digits}"]
for name, value in hidden:
    form_parts.append(f"{name}={value}")
form = "&".join(form_parts)
print(f"form: {form}")
head, body = http_req("/sign-up", method="POST", body=form)
status = head.split("\r\n")[0]
print(status)
text = body.decode("utf-8", "replace")

# Dump error details
err = re.search(r'class="[^"]*error[^"]*"[^>]*>([^<]+)', text)
if err:
    print(f"error: {err.group(1)}")

# Check if there's a 'ref' field
ref_match = re.search(r'name=ref[^>]*value=([^>]*)>', text)
if ref_match:
    print(f"ref field: {ref_match.group(1)}")

# Step 5: Try with ref field
if ref_match and ref_match.group(1):
    print("\n=== POST with ref field ===")
    form = f"username={username}&password={password}&captcha={digits}&ref={ref_match.group(1)}"
    head, body = http_req("/sign-up", method="POST", body=form)
    status = head.split("\r\n")[0]
    print(status)
    text = body.decode("utf-8", "replace")
    err = re.search(r'class="[^"]*error[^"]*"[^>]*>([^<]+)', text)
    if err:
        print(f"error: {err.group(1)}")