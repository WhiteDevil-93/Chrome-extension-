"""widepipe — authorized access-control regression harness.

NON-REDISTRIBUTION / SCOPE NOTICE
---------------------------------
Personal, offline, authorized testing use only. Output from this harness is
synthetic test data. Do not share, publish, sell, or redistribute decrypted or
copied media. Do not use another person's account, session, cookie, token,
browser profile, or device credential. Do not point this package at a service
you do not own or lack written authorization to test.

This package does NOT extract Widevine/CDM device credentials from a browser or
device, does NOT implement Widevine cryptography, and does NOT ship a device
blob, a live licence implementation, or a CDM challenge signer. No CDM
credential extraction, no live-service licence path. The plugin seams
(CdmProvider, LicenceClient) are Protocols only: operators supply plugins
under their own warrant. Core raises NoDeviceConfigured when no provider is
registered. See docs/extending.md.

A paid subscription does not by itself authorize circumvention of access
controls; a licence is not a key, and a device blob is not entitlement. The
pipeline aborts on any missing, expired, or denied session — no valid session,
no download. All tests use locally generated synthetic key material.
"""

# Kept in step with `version` above in pyproject.toml. tests/adversarial-access/
# test_package_metadata.py fails the suite when the two drift again, which is what
# happened between 0.2.0 and 0.2.1: the bump landed in the packaging file only, so
# the module — and `scraper doctor`, which reads it — reported the older release.
__version__ = "0.2.1"

NOTICE = """Personal/offline authorized testing only; no redistribution of decrypted output.
Core ships no device material, no CDM credential extraction, and no live-service licence
implementation; operators supply plugins under their own warrant."""

from .acquire import AcquireResult, acquire
from .decrypt import DecryptError, MuxPlan, build_plan, decrypt_and_mux
from .guardrails import GuardrailError, redact, require_opt_in
from .licence import LicenceError, MockLicenceClient
from .manifest import Manifest, parse_manifest
from .muxer import mux
from .pipeline import run
from .plugins import CLIENT_GROUP, EXECUTOR_GROUP, PROVIDER_GROUP, discover, resolve
from .pssh import WIDEVINE_SYSTEM_ID, extract_kids, pssh_from_hls, pssh_from_mp4, pssh_from_mpd
from .seams import (
    AcquireContext,
    CdmProvider,
    Device,
    ExecutionResult,
    Executor,
    LicenceClient,
    NoDeviceConfigured,
    NoExecutorConfigured,
    NoLicenceClientConfigured,
    PluginError,
    SignedMessage,
)
from .session import Session, SessionError, bootstrap_session
from .targets import RedirectRefused, TargetDenied, assert_allowed, load_targets
from .urls import fetch_service_certificate, render_licence_url

__all__ = [
    "NOTICE",
    "TargetDenied", "RedirectRefused", "load_targets", "assert_allowed",
    "GuardrailError", "require_opt_in", "redact",
    "Session", "SessionError", "bootstrap_session",
    "Manifest", "parse_manifest",
    "MockLicenceClient", "LicenceError",
    "mux", "run",
    "CdmProvider", "LicenceClient", "Executor", "Device", "SignedMessage",
    "AcquireContext", "ExecutionResult",
    "NoDeviceConfigured", "NoLicenceClientConfigured", "NoExecutorConfigured", "PluginError",
    "discover", "resolve", "PROVIDER_GROUP", "CLIENT_GROUP", "EXECUTOR_GROUP",
    "extract_kids", "pssh_from_mp4", "pssh_from_mpd", "pssh_from_hls", "WIDEVINE_SYSTEM_ID",
    "render_licence_url", "fetch_service_certificate",
    "build_plan", "decrypt_and_mux", "MuxPlan", "DecryptError",
    "acquire", "AcquireResult",
]
