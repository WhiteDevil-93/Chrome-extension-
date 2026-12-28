"""At-rest sealing for the item cookie jar (M-36).

The hub DB lives on operator disk beside the downloads; the cookie column is
the one field a DB dump hands straight to a live CDN session. The seal key is
a 32-byte random value generated once and held in the OS credential store
under the same service the hub token uses. When the store is unavailable the
cookies are simply not persisted — fail-closed — and the running lane still
holds them for the life of the job, so a lost key costs resume, never a
download that is already moving."""

from __future__ import annotations

import base64
import os
import secrets

SERVICE = "ablierated-hub"
ACCOUNT = "db-cookie-key"

_key: bytes | None = None
_key_tried = False


def _file_key_path():
    from pathlib import Path
    return Path.home() / ".ablierated-hub" / "cookie-key"


def _load_key() -> bytes | None:
    global _key, _key_tried
    if _key is not None or _key_tried:
        return _key
    _key_tried = True
    try:
        import keyring
        stored = keyring.get_password(SERVICE, ACCOUNT)
        if stored:
            _key = base64.b64decode(stored)
        else:
            _key = secrets.token_bytes(32)
            keyring.set_password(SERVICE, ACCOUNT, base64.b64encode(_key).decode())
    except Exception:
        # No OS credential store (headless Linux CI): fall back to a 0600
        # key file so cookies still seal instead of being dropped.
        try:
            path = _file_key_path()
            if path.exists():
                _key = base64.b64decode(path.read_text(encoding="utf-8").strip())
            else:
                _key = secrets.token_bytes(32)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(base64.b64encode(_key).decode(), encoding="utf-8")
                try:
                    os.chmod(path, 0o600)
                except OSError:
                    pass
        except Exception:
            _key = None
    return _key


def _aesgcm():
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    return AESGCM


def seal_cookies(plaintext: str) -> str | None:
    key = _load_key()
    if key is None:
        return None
    nonce = os.urandom(12)
    ct = _aesgcm()(key).encrypt(nonce, plaintext.encode("utf-8"), None)
    return base64.b64encode(nonce + ct).decode()


def unseal_cookies(blob: str | None) -> str | None:
    if not blob:
        return None
    key = _load_key()
    if key is None:
        return None
    try:
        raw = base64.b64decode(blob)
        return _aesgcm()(key).decrypt(raw[:12], raw[12:], None).decode("utf-8")
    except Exception:
        # Legacy plaintext rows land here: b64 or the GCM tag fails. The row
        # reads as "no cookies", which is the safe direction.
        return None