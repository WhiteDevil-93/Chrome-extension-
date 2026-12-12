# Gecko run log — parity plan Phase 7 / P8 anti-req

The old repo shipped release claims a real browser never verified. This log is
where a real-Gecko (Tor Browser) run for the parity set gets recorded, or
where its absence gets recorded honestly.

## Status 2026-12-12: PENDING — no Tor Browser on this box

`C:\Program Files\Tor Browser` does not exist on this machine, and Chrome was
closed for the run window, so no real-Gecko verification happened today. The
CI half of Phase 7 (`.github/workflows/gecko-matrix.yml`) proves the Gecko
manifest builds from the one source and the staged artifacts match; that is a
build proof, not a run proof, and is not claimed as one.

## Procedure when a Tor Browser install exists

1. Load `dist/firefox` (or the gecko zip) unpacked in Tor Browser, developer
   mode, and confirm the worker starts with the probe's gecko profile:
   offscreen and sidePanel absent, nativeMessaging present (SOCKS-routed
   host), identity absent.
2. Run the parity set that does not need a session: the pmvhaven watch page
   (plaintext HLS master), the sex.com gifs listing, the redgifs watch page.
   For each: detect, queue, complete, receipt reads back.
3. Record per site: lane used, bytes, container, duration, and any degradation
   the matrix chose (in-page lane for onion, native host over SOCKS for
   extractor). A site that degrades is recorded with its word, not retried
   into silence.
4. Append the run here with date, build digest (dist/BUILD_INFO.json), and the
   per-site lines. A claim without such a log does not ship.