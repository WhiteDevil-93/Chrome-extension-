"""Check for hidden captcha data and try manual decoding."""
import socks
import socket
import re
from PIL import Image
import numpy as np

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

# Get sign-up page
print("=== GET /sign-up ===")
head, body = http_req("/sign-up")
text = body.decode("utf-8", "replace")
print(head.split("\r\n")[0])
print(f"cookies: {cookies}")

# Check if captcha digits are in the HTML anywhere
print("\n=== Checking for hidden captcha data ===")
# Look for data attributes, comments, or hidden fields
if "captcha" in text.lower():
    # Find all captcha-related elements
    captcha_matches = re.findall(r'captcha[^>]*', text, re.IGNORECASE)
    for m in captcha_matches[:5]:
        print(f"  {m[:100]}")

# Check response headers
print("\n=== Response headers ===")
for line in head.split("\r\n"):
    print(f"  {line}")

# Get the captcha image and analyze it more carefully
print("\n=== Captcha image analysis ===")
head, body = http_req("/captcha.png")
path = r"A:\ablierated-media-downloader\hub\hub\captcha_final.png"
with open(path, "wb") as f:
    f.write(body)

img = Image.open(path)
gray = np.array(img.convert("L"))

# The text is light on dark. Let's try to find connected components
from scipy import ndimage

# Threshold
binary = gray > 100

# Label connected components
labeled, num_features = ndimage.label(binary)
print(f"number of connected components: {num_features}")

# Get bounding boxes
slices = ndimage.find_objects(labeled)
for i, sl in enumerate(slices[:10]):
    if sl:
        height = sl[0].stop - sl[0].start
        width = sl[1].stop - sl[1].start
        print(f"  component {i}: rows {sl[0].start}-{sl[0].stop}, cols {sl[1].start}-{sl[1].stop}, size {width}x{height}")

# Maybe the digits are actually 3 separate components that are close together
# Let's check the column distribution
col_sums = binary.sum(axis=0)
print(f"\ncolumn sums (first 50): {col_sums[:50]}")
print(f"column sums (last 50): {col_sums[-50:]}")

# Find peaks (digit centers)
from scipy.signal import find_peaks
peaks, _ = find_peaks(col_sums, height=10, distance=20)
print(f"\npeaks at columns: {peaks}")