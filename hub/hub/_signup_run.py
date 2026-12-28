"""Full sign-up flow with tesseract OCR."""
import socks
import socket
import re
import pytesseract
from PIL import Image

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

def ocr_captcha():
    head, body = http_req("/captcha.png")
    path = r"A:\ablierated-media-downloader\hub\hub\captcha_ocr.png"
    with open(path, "wb") as f:
        f.write(body)
    img = Image.open(path)
    # Invert if dark background (light text on dark)
    from PIL import ImageOps
    img_inv = ImageOps.invert(img.convert("L"))
    text = pytesseract.image_to_string(
        img_inv, config="--psm 7 -c tessedit_char_whitelist=0123456789"
    )
    digits = re.sub(r'\D', '', text.strip())
    return digits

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

# Step 2: OCR the captcha
print("\n=== OCR captcha ===")
digits = ocr_captcha()
print(f"captcha digits: '{digits}'")

if not digits or len(digits) < 3:
    print("OCR failed to get 3 digits, retrying...")
    digits = ocr_captcha()
    print(f"retry: '{digits}'")

# Step 3: POST with captcha
print("\n=== POST /sign-up ===")
form = f"username={username}&password={password}&captcha={digits}"
head, body = http_req("/sign-up", method="POST", body=form)
status = head.split("\r\n")[0]
print(status)
text = body.decode("utf-8", "replace")

if "303" in status or "302" in status:
    for line in head.split("\r\n"):
        if line.lower().startswith("location:"):
            print(f"  redirect: {line}")
    print("  SUCCESS - account created!")
elif "error" in text.lower():
    err = re.search(r'class="[^"]*error[^"]*"[^>]*>([^<]+)', text)
    print(f"  error: {err.group(1) if err else 'unknown'}")
else:
    print(f"  body[:300]: {text[:300]}")

# Step 4: Test stream access with session
print("\n=== GET / with session ===")
head, body = http_req("/")
status = head.split("\r\n")[0]
print(status)
text = body.decode("utf-8", "replace")
links = re.findall(r'href="(/video/[^"]+)"', text)
print(f"video links: {len(links)}")
for l in links[:5]:
    print(f"  {l}")

# Step 5: Try a stream
print("\n=== GET /stream/2s645r97yw83/80p ===")
head, body = http_req("/stream/2s645r97yw83/80p", max_bytes=10000)
status = head.split("\r\n")[0]
print(status)
for line in head.split("\r\n"):
    if line.lower().startswith(("content-type", "content-length", "location")):
        print(f"  {line}")
print(f"  body bytes: {len(body)}")