"""Keep-alive connection: fetch captcha and POST in same TCP connection."""
import socks
import socket
import re
import pytesseract
from PIL import Image, ImageOps

pytesseract.pytesseract.tesseract_cmd = r"C:\Program Files\Tesseract-OCR\tesseract.exe"

PROXY = ("127.0.0.1", 9050)
ONION = "pedohub3cpqjaav3a5mmje3uweoavma3k4ye5rl4ar72yyz6z3ozrvqd.onion"

cookies = {}

def http_req_keepalive(path, method="GET", body=None, timeout=60, max_bytes=300000, sock=None):
    """Make request, optionally reusing a socket."""
    own_socket = sock is None
    if own_socket:
        s = socks.socksocket(socket.AF_INET, socket.SOCK_STREAM)
        s.set_proxy(socks.SOCKS5, *PROXY)
        s.settimeout(timeout)
        s.connect((ONION, 80))
    else:
        s = sock
    
    cookie_hdr = ""
    if cookies:
        cookie_hdr = "Cookie: " + "; ".join(f"{k}={v}" for k, v in cookies.items()) + "\r\n"
    req = f"{method} {path} HTTP/1.1\r\nHost: {ONION}\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0\r\nAccept: */*\r\n"
    if cookie_hdr:
        req += cookie_hdr
    if body:
        req += f"Content-Type: application/x-www-form-urlencoded\r\nContent-Length: {len(body)}\r\n"
    req += "Connection: keep-alive\r\n\r\n"
    if body:
        req += body
    s.sendall(req.encode())
    
    # Read response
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
        # Check if we have the full response (look for end of headers + content-length)
        raw = b"".join(chunks)
        if b"\r\n\r\n" in raw:
            head, _, resp_body = raw.partition(b"\r\n\r\n")
            # Check content-length
            cl_match = re.search(rb"Content-Length:\s*(\d+)", head, re.IGNORECASE)
            if cl_match:
                cl = int(cl_match.group(1))
                if len(resp_body) >= cl:
                    break
    
    raw = b"".join(chunks)
    head, _, resp_body = raw.partition(b"\r\n\r\n")
    head_str = head.decode("utf-8", "replace")
    for line in head_str.split("\r\n"):
        if line.lower().startswith("set-cookie:"):
            parts = line.split(":", 1)[1].strip().split(";")[0]
            if "=" in parts:
                k, v = parts.split("=", 1)
                cookies[k.strip()] = v.strip()
    
    if own_socket:
        s.close()
    
    return head_str, resp_body, s

# Step 1: GET /sign-up
print("=== GET /sign-up ===")
head, body, sock = http_req_keepalive("/sign-up")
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

# Step 2: Fetch captcha (same connection)
print("\n=== GET /captcha.png (keep-alive) ===")
head, body, sock = http_req_keepalive("/captcha.png", sock=sock)
print(head.split("\r\n")[0])
captcha_path = r"A:\ablierated-media-downloader\hub\hub\captcha_keepalive.png"
with open(captcha_path, "wb") as f:
    f.write(body)

# Step 3: OCR
img = Image.open(captcha_path)
inv = ImageOps.invert(img)
text = pytesseract.image_to_string(inv, config="--psm 8 -c tessedit_char_whitelist=0123456789")
digits = re.sub(r'\D', '', text.strip())
print(f"OCR: '{digits}'")

# Step 4: POST (same connection)
print("\n=== POST /sign-up (keep-alive) ===")
form = f"username={username}&password={password}&captcha={digits}"
print(f"form: {form}")
head, body, sock = http_req_keepalive("/sign-up", method="POST", body=form, sock=sock)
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

sock.close()

# Step 5: Test stream
print("\n=== GET /stream/2s645r97yw83/80p ===")
head, body, _ = http_req_keepalive("/stream/2s645r97yw83/80p", max_bytes=10000)
status = head.split("\r\n")[0]
print(status)
for line in head.split("\r\n"):
    if line.lower().startswith(("content-type", "content-length", "location")):
        print(f"  {line}")
print(f"  body bytes: {len(body)}")