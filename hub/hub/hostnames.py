"""Canonical hub host keys, pinned to the cross-runtime normalization corpus."""

import ipaddress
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


def is_loopback_host(raw) -> bool:
    """Whether a host names this machine rather than a remote site."""
    text = str(raw or "").strip()
    # normalize_host intentionally follows the URL corpus, where IPv6 literals
    # are bracketed. Accept a bare IPv6 literal here before that normalization.
    for host in (text, normalize_host(text)):
        if host == "localhost" or host.endswith(".localhost"):
            return True
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            continue
        if address.version == 6 and address.ipv4_mapped:
            address = address.ipv4_mapped
        if address.is_loopback:
            return True
    return False
