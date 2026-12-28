# Tor sweep safety record

Measured during the 2026-12-24/25 sweep.

## Proxy and ownership

- Sweep traffic used the repo-owned Tor daemon on `127.0.0.1:9056`, pid `39228`.
- Port `9055` was held by GoonVault's Tor, pid `20088`; it was not killed or reconfigured.
- Hermes Tor was on `9050`/`9051`, pid `10156`; Tor Browser also had its own process. Neither was touched.
- `hub/config.json` still says `socks_proxy = 127.0.0.1:9055`; the hub was not switched to the sweep daemon.
- The repo daemon was started only for this sweep and is stopped after the final checks.

## IP / DNS observations

- Python crawler used `socks5h://127.0.0.1:9056`, so hostname resolution was delegated to Tor rather than performed by a direct clearnet request.
- `curl --socks5-hostname 127.0.0.1:9056 https://check.torproject.org/api/ip` returned `{"IsTor":true,"IP":"185.220.101.25"}` at the final check.
- The browser control through the same daemon returned `{"IsTor":true,"IP":"171.25.193.39"}`.
- No response contained the machine's clearnet IP. Different exit IPs across checks are normal Tor circuit behavior.
- `.onion` requests stay inside Tor; they do not use a clearnet exit.

## External-threat handling

- Read-only GET probes; no registrations, logins, purchases, DMs, or file downloads.
- Browser checks used a temporary isolated profile and the same Tor proxy; no persistent login was created.
- Recursive discovery followed onion links only, not arbitrary clearnet links.
- JavaScript challenge pages were rendered only where needed; status codes were not treated as proof of content safety.

## Limits / caveats

- Tor hides the destination from your clearnet IP, but the entry guard and ISP can still observe that you are using Tor. No method can prove that nobody is monitoring the network path.
- The automated browser is not a substitute for Tor Browser's fingerprinting protections for interactive use.
- `DOWN` means unreachable during this sweep, not permanently offline. v2 onion services are deprecated by current Tor, so their failures are expected.
- Tor logged `Invalid hostname [scrubbed]` warnings during the sweep; the inventory's v2 probes are the expected source of that class of warning. No v2 service was counted reachable.
