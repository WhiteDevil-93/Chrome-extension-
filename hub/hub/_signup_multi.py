"""Try multiple captcha interpretations."""
import socks
import socket
import re
import pytesseract
from PIL import Image, ImageOps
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
    req = f"{method} {path} HTTP/1.1\r\nHost: {ONION}\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0\r\nAccept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8\r\n"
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

# Check ref field
ref_match = re.search(r'<input[^>]*name=ref[^>]*>', text)
if ref_match:
    print(f"ref field HTML: {ref_match.group(0)}")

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
captcha_path = r"A:\ablierated-media-downloader\hub\hub\captcha_multi.png"
with open(captcha_path, "wb") as f:
    f.write(body)

# Step 3: OCR with multiple strategies
print("\n=== OCR ===")
img = Image.open(captcha_path)
all_results = []

for scale in [1, 2, 3, 4, 5]:
    scaled = img.resize((img.width * scale, img.height * scale), Image.LANCZOS) if scale > 1 else img
    inv = ImageOps.invert(scaled)
    for psm in [6, 7, 8, 11, 13]:
        try:
            text = pytesseract.image_to_string(inv, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789")
            digits = re.sub(r'\D', '', text.strip())
            if digits:
                all_results.append(digits)
                print(f"  {scale}x psm{psm}: '{digits}'")
        except:
            pass

# Try all unique results
unique = list(set(all_results))
print(f"\nunique results: {unique}")

# Step 4: Try each interpretation
print("\n=== Trying POST with each interpretation ===")
for digits in unique:
    print(f"\n--- trying '{digits}' ---")
    form = f"username={username}&password={password}&captcha={digits}"
    head, body = http_req("/sign-up", method="POST", body=form)
    status = head.split("\r\n")[0]
    print(f"  {status}")
    text = body.decode("utf-8", "replace")
    
    if "303" in status or "302" in status:
        for line in head.split("\r\n"):
            if line.lower().startswith("location:"):
                print(f"  redirect: {line}")
        print("  SUCCESS!")
        break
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