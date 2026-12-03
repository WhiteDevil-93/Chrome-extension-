"""Standalone media-URL discovery engine.

Finds, digs for, and enumerates the video URLs a target site evidences, then
emits acquisition manifests. Discovery ends at the manifest: acquisition is
widepipe's job, and its contracts (target allowlist, redaction) are reused
rather than restated here.
"""

__version__ = "0.1.0"
