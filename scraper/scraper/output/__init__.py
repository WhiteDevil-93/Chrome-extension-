"""Output: the acquisition manifest, in widepipe's own dialect.

This is where discovery stops. The scraper finds, digs and enumerates; the
acquisition pipeline is widepipe's, and the boundary between them is a manifest
file widepipe's own parser accepts plus a sidecar that says how to fetch each
item under the session it was found with.
"""

from .manifest_writer import (
    AcquisitionItem,
    Handoff,
    ManifestWriter,
    render_hls,
    render_mpd,
    sidecar,
    write_pair,
)

__all__ = [
    "AcquisitionItem",
    "Handoff",
    "ManifestWriter",
    "render_hls",
    "render_mpd",
    "sidecar",
    "write_pair",
]
