"""Sign-up with robust OCR: multiple passes, majority vote, retry."""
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

def ocr_captcha_robust():
    """Fetch captcha and try multiple OCR strategies, return best 3-digit guess."""
    head, body = http_req("/captcha.png")
    path = r"A:\ablierated-media-downloader\hub\hub\captcha_v3.png"
    with open(path, "wb") as f:
        f.write(body)
    
    img = Image.open(path)
    results = []
    
    # Strategy 1: 2x inverted sharp
    img2x = img.resize((img.width * 2, img.height * 2), Image.LANCZOS)
    inv_sharp = ImageOps.invert(img2x).filter(ImageFilter.SHARPEN)
    for psm in [7, 8, 13]:
        text = pytesseract.image_to_string(inv_sharp, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789")
        digits = re.sub(r'\D', '', text.strip())
        if digits:
            results.append(digits)
    
    # Strategy 2: autocontrast inverted
    auto = ImageOps.autocontrast(img)
    inv_auto = ImageOps.invert(auto)
    for psm in [7, 8, 13]:
        text = pytesseract.image_to_string(inv_auto, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789")
        digits = re.sub(r'\D', '', text.strip())
        if digits:
            results.append(digits)
    
    # Strategy 3: 2x inverted
    inv2x = ImageOps.invert(img2x)
    for psm in [7, 8, 13]:
        text = pytesseract.image_to_string(inv2x, config=f"--psm {psm} -c tessedit_char_whitelist=0123456789")
        digits = re.sub(r'\D', '', text.strip())
        if digits:
            results.append(digits)
    
    # Filter to 3-digit results and take majority
    three_digit = [r for r in results if len(r) == 3]
    if three_digit:
        counter = Counter(three_digit)
        best = counter.most_common(1)[0][0]
        print(f"  OCR results: {results}")
        print(f"  3-digit candidates: {three_digit}")
        print(f"  majority vote: {best}")
        return best
    
    # If no 3-digit result, try to extract 3 from longer strings
    for r in results:
        if len(r) >= 3:
            # Take first 3 digits
            print(f"  OCR results: {results}")
            print(f"  extracting first 3 from '{r}'")
            return r[:3]
    
    print(f"  OCR results: {results}")
    print(f"  no 3-digit result")
    return ""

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

# Step 2: OCR captcha with retries
print("\n=== OCR captcha ===")
digits = ""
for attempt in range(8):
    digits = ocr_captcha_robust()
    if digits and len(digits) == 3:
        print(f"  SUCCESS: got 3 digits '{digits}'")
        break
    print(f"  attempt {attempt+1}: got '{digits}', retrying...")
    # Request new picture
    head, body = http_req("/sign-up", method="POST", body="action=new-picture")

# Step 3: POST with captcha
print("\n=== POST /sign-up ===")
form = f"username={username}&password={password}&captcha={digits}"
head, body = http_req("/sign-up", method="POST", body=form)
status = head.split("\r\n")[0]
print(status)
text = body.decode("utf-8", "replace")

success = False
if "303" in status or "302" in status:
    for line in head.split("\r\n"):
        if line.lower().startswith("location:"):
            print(f"  redirect: {line}")
    print("  SUCCESS - account created!")
    success = True
else:
    err = re.search(r'class="[^"]*error[^"]*"[^>]*>([^<]+)', text)
    if err:
        print(f"  error: {err.group(1)}")
    else:
        print(f"  body[:200]: {text[:200]}")

# Step 4: Test stream access
print("\n=== GET / (homepage) ===")
head, body = http_req("/")
status = head.split("\r\n")[0]
print(status)
text = body.decode("utf-8", "replace")
links = re.findall(r'href="(/video/[^"]+)"', text)
print(f"video links: {len(links)}")
for l in links[:5]:
    print(f"  {l}")

# Step 5: Try a stream from the log
print("\n=== GET /stream/2s645r97yw83/80p ===")
head, body = http_req("/stream/2s645r97yw83/80p", max_bytes=10000)
status = head.split("\r\n")[0]
print(status)
for line in head.split("\r\n"):
    if line.lower().startswith(("content-type", "content-length", "location")):
        print(f"  {line}")
print(f"  body bytes: {len(body)}")

# Step 6: If we have a video link, try its stream
if links:
    vid = links[0].split("/video/")[1].split("/")[0]
    print(f"\n=== GET /stream/{vid}/80p ===")
    head, body = http_req(f"/stream/{vid}/80p", max_bytes=10000)
    status = head.split("\r\n")[0]
    print(status)
    for line in head.split("\r\n"):
        if line.lower().startswith(("content-type", "content-length", "location")):
            print(f"  {line}")
    print(f"  body bytes: {len(body)}")

print(f"\n=== Cookies ===")
for k, v in cookies.items():
    print(f"  {k}={v[:60]}...")

if success:
    print(f"\n=== CREDENTIALS ===")
    print(f"username: {username}")
    print(f"password: {password}")
    print(f"session: {cookies.get('hork_session', 'none')[:80]}")