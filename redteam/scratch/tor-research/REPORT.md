# Tor darknet hacking-forum survey — 2026-12-24

Lane: `scripts/tor-daemon.mjs` (ours, pid 47312, SOCKS5 127.0.0.1:9055).
Control: `check.torproject.org/api/ip` → `{"IsTor":true,"IP":"171.25.193.78"}`.
Driver for JS-gated sites: `scripts/tor-browse.mjs` (headless Edge over CDP,
`--proxy-server=socks5://127.0.0.1:9055`). Evidence: `redteam/scratch/tor-research/`.

## 1. Dread — the hub (migrated)

- Old onion `dreadytofatroptsdj6io7l3xptbet6onoyno2yv7jicoxknyazubrad.onion`
  serves a PGP-signed "Dread has moved" notice, dated **October 7th, 2026**:
  onion private key exposed via a third-party software vulnerability; other
  hidden services affected too. Signed by Hug.
- New home: `dreadohblesmagfagqup24vw7catlvmqhhce5itz7wxr4vffgemjzaad.onion`
- Front page is behind a JS **access queue** (`dcap` cookie). curl and
  requests get the queue page or a dropped connection; the CDP browser
  (`tor-browse.mjs`) clears it.
- Boards seen (sidebar + direct): hacking, hackingNoobs, Carding, OpSec,
  OpSecNoobs, Recon, BlackOps, DarkNetMarkets (254,131 subs),
  DarknetMarketsNoobs (144,505), Daunt, HarmReduction, HiddenService,
  Monero, DNMSourcing, DNMTurkey, DarknetMarketsIndia, DrugHub, GlobalSynthetic,
  LSD, Xanax, Test4Pay, TradeGuard, WarpZoneMarket, autorizeis, ezfakeids,
  marketannouncements, marketplace, CafeDread, Dread.
- /d/hacking live threads: "Hacking forums and their links (V2)",
  "PSA: How to avoid feds and retards", "Bug Bounty Hunting is dead? damn KYC
  forced", "How to find sites to pentest for a bounty without KYC",
  "How do i jailbreak CHATGPT...", "Carding Revenue Figures?".

## 2. Community catalog — "Hacking forums and their links (V2)"

Thread `/post/b2a0fc81f18dbd6f2068` on /d/hacking. Icon legend:
🦠 malware, 💧 leaks, 💰 fraud, 🔐 hacking/cracking, ⚠️ caution, 🤝 escrow.

Tier 1 (onion + clearnet):
| Forum | URL | Status observed |
|---|---|---|
| Exploit.in | exploit.in / exploitivzcm5dawzhe6c32bbylyggbjvh5dyvsvb5lkuz5ptmunkmqd.onion | UP — "Verify Humanity" challenge |
| BHF | bhf.pro / bhf2b5nb3lb2kxpaoyqz7cuk2dkgej5n2refuffxzyhldwt4d7de4zqd.onion | DOWN (probe fail) |
| Lolz Forum | lolz.live | UP (200) |
| BDF | bdfclub.com | not probed |
| DarkForums | darkforums.su / darkfoxaqhfpxkrbt7vxns2z2u2k72sgmqbzeorupaiottw3ecm2wgyd.onion | UP — MyBB; thread notes 2023 compromise, original admins identified |
| DamageLib | damaga377vyvydeqeuigxvl6g5sbmipoxb5nne6gpj3sisbnslbhvrqd.onion/forum/ | XSS.seizure successor community |
| DarkForest | dkforestseeaaq2dqz2uflmlsybvnq2irzn4ygyvu53oazyorednviid.onion | listed |
| HackTown | hacktowns3sba2xavxecm23aoocvzciaxirh3vekg2ovzdjgjxedfvqd.onion | UP — see §3 |

Clearnet list (42 entries) includes: BlackHatWorld, Crackia, CrackingX,
Cyberarsenal, Cyberforum RU, Cyber Nulled, DarkStash, Enclave, ExeTools,
EZ Carder, Go4Expert, Indetectables, LeakZone, LeakedBB, Legit Carder,
Memory Hackers, Niflheim, Noirth, Nsane Forums, Patched, Voided, Piratehub,
PwnForums, RST Forums, Sinisterly, SoldierX, SzeneBox, TurkHacks, Underc0de,
Valid Market, VeryLeak's, Wilders Security, YouHack.

Probed 2026-12-24: Niflheim UP (497 KB, self-titles "BHF forum"),
Patched UP (162 KB); PwnForums/Wilders/SoldierX/Crackia/Underc0de 403
(Cloudflare blocking Tor exits); Sinisterly down.

Dead/seized list (thread's own annotations):
- Leakbase, RAMP — seized.
- Nulled.to — owner arrested, seized.
- Cracked.io/.sh — owner arrested; "live again but no effort to protect users".
- XSS.is — owner arrested; staff spun up DamageLib.
- Breach Forums (.rs/.st/.hn) — owners arrested; ShinyHunters PGP-verified the
  forum was turned into a **French-authorities honeypot**.
- Breach Forums "current" (.bf / breachedmw4otc2lhx7nqe4wyxfhpvy32ooz26opvqkmmrbg73c7ooad.onion) —
  2025 user data leaked, PGP key leaked, all former admins arrested.
- Altenens.is — staff scam their own users.
- HackForums.net — **honeypot**: blocks VPN/Tor, forces personal IP; owner
  nearly sold it to the FBI, then helped run carderprofit honeypot → arrests.
- CryptBB — spammers/scammers, admin scams.

## 3. HackTown (ex-HeLL Forum)

`hell2ker5i3xsy6szrl2pulaqo3jhcz6pt7ffdxtuqjqiycvmlkcddqd.onion` 302-redirects
to `hacktowncsq6tszgk452y6mmnrr7jsgfi6qozaq4arwl3oial3irzkid.onion` —
"Cyber Criminal University", phpBB-style, self-described ex-cybercriminal
running courses (carding, fraud, malware) with a login-gated course list
("courses in GREEN"), Armory/Vault sections, resource pages ACT0D…ACTVIID.
UP, 200.

## 4. Ransomware Group Sites (Hidden Wiki directory)

`ransomwr3tsydeii4q43vazm7wofla5ujdajquitomtd47cxjtfgwyyd.onion` lists ~50
group leak sites. Probes 2026-12-24: LockBit, BlackTor, Cuba, Hive, Lorenz,
Alphv, plus 4 directory entries — all SOCKS5 error 4 (hidden service down).
Clop (`clopofffr7tth6hsvxx3cys4qkshrbbiitnxfwts6hj64mtnaovjieyd.onion`, via
santat7kpll redirect) UP but behind its own "Access Queue". Directory is
stale relative to reality — consistent with post-Operation-Endgame takedowns.

## 5. Bashe

`basheqtvzqwz4vp6ks5lm2ocq7i6tozqgf6vjcasj4ezmsy4bkpshhyd.onion` — UP (188 KB).
Leak/forum site with prices, affiliate program, mirrors, and a
"Web Security & Bug Bounty" section.

## 6. Defensive intel harvested

- **PSA: How to avoid feds and retards** (/d/hacking,
  /post/c1d14d11ed79fd2dd00d): LE honeypot/recruit detection — fresh
  accounts pushing DMs, forced off-platform moves, slang that reads like
  street-cop roleplay, refusal of XMR/escrow as paper-trail tells; rules:
  metadata-free platforms, XMR-only, escrow-or-walk, never hand over PII.
- **/d/OpSec** live threads: image-metadata leaks on darknet, "One and Only
  One Rule In OpSec", disk encryption outside Qubes/Whonix, password math,
  case study "Reading Opsec Fails: Matthew Graham aka LUX Admin of
  PedoEmpire", antidetect-browser usage, PGP session-key sharing,
  "Lab raided by police" post-mortem.
- **Dread's own migration notice** is an opsec lesson: onion private key
  exposure via third-party software forced a permanent move — key custody
  and software supply chain are the failure mode, not Tor itself.

## Coverage / what was not run

- No registrations, no logins, no purchases, no DMs anywhere. Read-only.
- BDF, Enclave, Nulled-successors, TurkHacks, SzeneBox, YouHack, Valid
  Market, leakzone/leakedbb/veryleaks not probed (timebox).
- Ransomware directory: 10 of ~50 probed; the rest assumed stale from the
  same pattern.
- dark.fail full lists are captcha-gated (`/captcha/dread`); only the
  32-site status page was read.
- onion.link and the wiki6pxy hidden-wiki mirror were unreachable.

## Re-run

```
node scripts/tor-daemon.mjs status
node scripts/tor-browse.mjs "https://dreadohblesmagfagqup24vw7catlvmqhhce5itz7wxr4vffgemjzaad.onion/d/hacking" out.html --wait 15000
```