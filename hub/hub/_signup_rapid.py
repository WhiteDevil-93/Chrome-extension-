"""Rapid captcha fetch + POST, dump full error."""
import socks
import socket
import re
import pytesseract
from PIL import Image, ImageOps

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
captcha_path = r"A:\ablierated-media-downloader\hub\hub\captcha_rapid.png"
with open(captcha_path, "wb") as f:
    f.write(body)

# Step 3: OCR
img = Image.open(captcha_path)
inv = ImageOps.invert(img)
text = pytesseract.image_to_string(inv, config="--psm 8 -c tessedit_char_whitelist=0123456789")
digits = re.sub(r'\D', '', text.strip())
print(f"OCR: '{digits}'")

# Step 4: POST immediately
print("\n=== POST /sign-up ===")
form = f"username={username}&password={password}&captcha={digits}"
print(f"form: {form}")
head, body = http_req("/sign-up", method="POST", body=form)
status = head.split("\r\n")[0]
print(status)
text = body.decode("utf-8", "replace")

# Dump FULL error page
print("\n=== FULL ERROR PAGE ===")
print(text)

# Step 5: Check if there's a 'new-picture' button we need to click first
print("\n=== Checking for new-picture flow ===")
# Maybe we need to POST action=new-picture to get a fresh captcha
head, body = http_req("/sign-up", method="POST", body="action=new-picture")
print(f"new-picture POST: {head.split(chr(13)+chr(10))[0]}")
text = body.decode("utf-8", "replace")

# Now fetch the NEW captcha
print("\n=== GET /captcha.png (after new-picture) ===")
head, body = http_req("/captcha.png")
print(head.split("\r\n")[0])
captcha_path2 = r"A:\ablierated-media-downloader\hub\hub\captcha_rapid2.png"
with open(captcha_path2, "wb") as f:
    f.write(body)

# OCR the new captcha
img2 = Image.open(captcha_path2)
inv2 = ImageOps.invert(img2)
text2 = pytesseract.image_to_string(inv2, config="--psm 8 -c tessedit_char_whitelist=0123456789")
digits2 = re.sub(r'\D', '', text2.strip())
print(f"OCR new: '{digits2}'")

# POST with new captcha
print("\n=== POST /sign-up (new captcha) ===")
form2 = f"username={username}&password={password}&captcha={digits2}"
head, body = http_req("/sign-up", method="POST", body=form2)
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