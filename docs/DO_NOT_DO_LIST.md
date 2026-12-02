# Do not do — from the paid-media access audit

Source: `PAID_MEDIA_ACCESS_REPORT.md` ("Things you should not do"). Reproduced verbatim; nothing added or softened.

- **Do not bypass subscriptions, pay-per-view purchases, or account permissions.** Public previews and a visible player do not establish permission to obtain the full paid work.
- **Do not use stolen, leaked, borrowed-without-permission, or purchased account sessions.** This includes passwords, cookies, API tokens, and browser profiles.
- **Do not extract, obtain, or share someone else's Widevine device credentials or content keys.** A device identity is sensitive credential material, not a universal access token.
- **Do not manipulate or replay licence requests to impersonate another subscriber or defeat entitlement checks.** A licence endpoint must independently authorize the requesting account.
- **Do not enumerate private media identifiers, probe other users' signed URLs, or alter authorization parameters to reach unpaid assets.** The existence or guessability of a CDN address is not permission.
- **Do not defeat download restrictions or DRM without explicit authorization and a lawful basis.** Viewing permission does not automatically include copying permission; applicable rules vary by jurisdiction.
- **Do not run automated scraping against restricted accounts or work around rate limits, bans, or access denials.** Stop on an authorization denial rather than treating it as a challenge to escalate.
- **Do not send session cookies, authorization headers, device files, or licence requests to untrusted endpoints.** Do not paste secrets into issue trackers, public reports, or chat logs.
- **Do not redistribute, sell, or publish paid or intimate media without the rights holder's permission and the subjects' consent where applicable.** Payment or lawful access alone does not confer redistribution rights.
- **Do not claim that Tor makes unauthorized activity permissible or that DRM challenges are anonymous.** Routing protection and entitlement are separate concerns; device identity and account sessions can identify requests.
- **Do not treat a missing paywall marker as proof that content is free.** Detection is heuristic and can produce false negatives and false positives.
- **Do not test a third-party service's security without authorization.** For an accidental exposure, stop access, retain only minimal non-sensitive evidence, and use the operator's disclosure channel.
