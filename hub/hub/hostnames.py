"""Canonical hub host keys, pinned to the cross-runtime normalization corpus."""

from urllib.parse import urlsplit


def normalize_host(raw) -> str:
    host = (raw or "").strip().lower()
    if not host:
        return ""
    host = host.split("/")[0].split("?")[0].split("#")[0]
    if "@" in host:
        host = host.rsplit("@", 1)[1]
    if host.startswith("["):
        host = host.split("]")[0].lstrip("[")
    else:
        host = host.split(":")[0]
    host = host.rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    try:
        host = host.encode("idna").decode("ascii")
    except Exception:
        pass
    return host


def host_of(url) -> str:
    try:
        return normalize_host(urlsplit(url).netloc)
    except (TypeError, ValueError):
        return ""
