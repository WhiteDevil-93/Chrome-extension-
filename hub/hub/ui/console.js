        const HUB_URL = window.location.origin;
        let eventSource = null;
        let retryTimer = null;
        // The shell is public, the data is not: /api/jobs and /events need the
        // token. It arrives in the page URL once, after that from localStorage.
        let token = new URLSearchParams(window.location.search).get('token')
            || localStorage.getItem('hubToken') || '';

        function authQuery() {
            return token ? `?token=${encodeURIComponent(token)}` : '';
        }

        function showTokenBar(message) {
            document.getElementById('tokenBar').hidden = false;
            document.getElementById('tokenState').textContent = message || '';
        }

        // RT-RETRY: every verb the console posts is the same shape — JSON body,
        // bearer token when there is one, and a token bar when the hub says the
        // token is wrong. Four copies of that block had already drifted once (the
        // cancel branch forgot to re-enable its button on success). Returning the
        // Response — not the parsed body — keeps each caller's own status handling,
        // and null means the fetch itself failed: the hub is not listening, which
        // is a different fact from "the hub refused", and the caller must not
        // read it as a refusal.
        async function hubPost(path, body) {
            try {
                const response = await fetch(`${HUB_URL}${path}`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        ...(token ? { authorization: `Bearer ${token}` } : {})
                    },
                    body: JSON.stringify(body)
                });
                if (response.status === 401 || response.status === 403) {
                    showTokenBar('token required');
                }
                return response;
            } catch (e) {
                return null;
            }
        }

        // RT-TRIES: the read twin of hubPost. Same token bar on a wrong token,
        // same null-for-nothing-listening rule.
        async function hubGet(path) {
            try {
                const response = await fetch(`${HUB_URL}${path}`, {
                    headers: token ? { authorization: `Bearer ${token}` } : {}
                });
                if (response.status === 401 || response.status === 403) {
                    showTokenBar('token required');
                }
                return response;
            } catch (e) {
                return null;
            }
        }

        // RT-TRIES: the attempt trail is opened per row and must survive the 5 s
        // repaint. renderJobs rewrites the whole list from the row data, so an
        // open panel held in the DOM would vanish on the next poll; the open set
        // and the fetched lines live outside it and are re-rendered into the row.
        const historyOpen = new Set();
        const historyLines = new Map();     // itemId -> array of display strings

        function formatAttempt(row) {
            // RT-TRYWORD: one dialect with `hub attempts` and `hub replay`. Every
            // human surface is 1-based; the /attempts column stays 0-based. Before
            // this the console called the row the CLI called "try 1" a "try 0",
            // and the bytes a try moved — the number RT-ATTEMPTBYTES rescued from
            // the teardown zero — were not on the line at all. The clock is UTC:
            // finishedAt is the epoch time.time() wrote and items.startedAt is an
            // ISO Z string on the same clock, and spacing between tries is the
            // fact the trail exists for.
            const attempt = Number(row.attempt) || 0;
            const bits = [`try ${attempt + 1}`];
            const stamp = Number(row.finishedAt);
            if (Number.isFinite(stamp) && stamp > 0) {
                bits.push(new Date(stamp * 1000).toISOString().slice(11, 19));
            }
            bits.push(row.lane || 'no lane', row.outcome || '?');
            const duration = formatDuration(row.ms);
            if (duration) bits.push(duration);
            if (Number(row.bytesDone) > 0) bits.push(formatBytes(row.bytesDone));
            if (row.errorClass || row.errorCode) {
                bits.push([row.errorClass, row.errorCode].filter(Boolean).join(': '));
            }
            if (row.proxy) bits.push(`via ${row.proxy}`);
            return bits.join(' · ');
        }

        async function showAttempts(itemId) {
            if (!itemId) return;
            if (historyOpen.has(itemId)) {
                // Second click closes it; the lines stay cached for the next open,
                // which is the difference between a read and a poll.
                historyOpen.delete(itemId);
                renderJobs(allJobs);
                return;
            }
            historyOpen.add(itemId);
            if (!historyLines.has(itemId)) {
                historyLines.set(itemId, ['asking the hub…']);
                const response = await hubGet(`/attempts?itemId=${encodeURIComponent(itemId)}`);
                if (response === null) {
                    historyLines.set(itemId, ['hub not listening']);
                } else if (response.status === 404 || response.status === 405) {
                    // The running hub predates the attempts table (and an
                    // unrouted path answers 405 here, not 404 — see RT-BULK).
                    historyLines.set(itemId, ['this hub predates /attempts - restart it']);
                } else if (!response.ok) {
                    historyLines.set(itemId, [`refused (${response.status})`]);
                } else {
                    let body = {};
                    try { body = await response.json(); } catch (e) { body = {}; }
                    const rows = Array.isArray(body.attempts) ? body.attempts : [];
                    historyLines.set(itemId, rows.length
                        ? rows.map(formatAttempt)
                        : ['no try recorded yet - the hub records a try only from the build that added /attempts']);
                }
            }
            renderJobs(allJobs);
        }

        function saveToken() {
            const value = document.getElementById('tokenInput').value.trim();
            if (!value) return;
            token = value;
            localStorage.setItem('hubToken', value);
            document.getElementById('tokenBar').hidden = true;
            connectEvents();
            refreshSummary();
            refreshJobs();
            loadSites();
        }

        // Text size: the extension popup's mechanism (body zoom, clamped) and
        // the popup's clamp, 0.8 to 1.5 in 0.1 steps, so muscle memory carries
        // across surfaces. Body zoom because the console CSS is px-heavy and a
        // root font-size would not move it. The preference persists like the
        // token does.
        const UI_SCALE_MIN = 0.8;
        const UI_SCALE_MAX = 1.5;
        const UI_SCALE_STEP = 0.1;
        const UI_SCALE_KEY = 'consoleUiScale';

        function applyUiScale(scale) {
            const clamped = Math.min(UI_SCALE_MAX,
                Math.max(UI_SCALE_MIN, Number(scale) || 1));
            if (document.body) {
                document.body.style.zoom = String(clamped);
            }
            return clamped;
        }

        function storedUiScale() {
            try {
                return Number(localStorage.getItem(UI_SCALE_KEY)) || 1;
            } catch (error) {
                return 1;
            }
        }

        function shiftUiScale(delta) {
            const raw = storedUiScale() + delta;
            const next = applyUiScale(Math.round(raw * 10) / 10);
            try {
                localStorage.setItem(UI_SCALE_KEY, String(next));
            } catch (error) {
                // Losing the preference costs the setting, not this session.
            }
            return next;
        }

        function updateStatus(online) {
            const el = document.getElementById('hubStatus');
            if (online) {
                el.textContent = 'Live';
                el.className = 'status live';
            } else {
                el.textContent = 'Offline';
                el.className = 'status offline';
            }
        }

        function setNote(id, text) {
            const el = document.getElementById(id);
            if (el) el.textContent = text || '';
        }

        function setMix(id, mix) {
            // RT-MIX: the split, not just the loudest reason. Measured on the live
            // hub 2026-12-15: 47 failed rows across six classes (hub-offline 17,
            // auth-wall 12, expired-url 4, bad-request 3, engine-failed 2,
            // not-found 2) — one reason on the card said "hub-offline" and left the
            // operator with the impression that one fault was the story.
            const el = document.getElementById(id);
            if (!el) return;
            const body = (mix && typeof mix === 'object') ? mix : { line: '', title: '' };
            el.textContent = body.line || '';
            // An empty title attribute draws no tooltip, so there is nothing to
            // remove and no removeAttribute needed in the test harness either.
            el.setAttribute('title', body.title || '');
        }

        // RT-PANELORDER: the cards answer "how many"; this answers "why is nothing
        // moving?". Built only from the /api/summary the page already polls, so
        // the sentence costs no request. It never states a zero, so an idle
        // library reads as idle and not as a fault, and it names the browser pass
        // as the blocker because that is the one thing the hub cannot do itself.
        function whyLine(downloading, toPresent, atBrowser) {
            const pulling = Number(downloading) || 0;
            const waiting = Number(toPresent) || 0;
            const handed = Number(atBrowser) || 0;
            if (pulling > 0) {
                return waiting > 0
                    ? `${pulling} pulling now \u00b7 ${waiting} stored URL(s) still waiting for a browser pass`
                    : `${pulling} pulling now`;
            }
            if (waiting > 0) {
                return `Nothing pulling \u2014 ${waiting} stored URL(s) are waiting for a browser pass; only a browser can mint the signed link`;
            }
            if (handed > 0) {
                return `Nothing pulling \u2014 ${handed} handed to a browser, no mint back yet`;
            }
            return 'Nothing in flight';
        }

        function updateStats(data) {
            // RT-PRESENT: the Queued card answers "how many URLs are still waiting
            // for a browser?", which is the number the operator actually plans
            // against. queued = toPresent + atBrowser, so nothing disappeared.
            document.getElementById('statQueued').textContent = data.toPresent || 0;
            const atBrowser = document.getElementById('statAtBrowser');
            if (atBrowser) atBrowser.textContent = data.atBrowser || 0;
            document.getElementById('statDownloading').textContent = data.downloading || 0;
            document.getElementById('statComplete').textContent = data.complete || 0;
            document.getElementById('statFailed').textContent = data.failed || 0;
            const stopped = document.getElementById('statStopped');
            if (stopped) {
                stopped.textContent = data.stopped || 0;
            }
            const expired = document.getElementById('statExpired');
            if (expired) {
                expired.textContent = data.expired || 0;
            }
            const received = document.getElementById('statBytes');
            if (received) received.textContent = formatBytes(data.received || 0);
            // RT-CARDS: the number alone is what made "why is failures skyrocketing"
            // a database query. Each note answers it from rows already in hand, so
            // no extra request and no second place to look.
            setNote('noteFailed', data.noteFailed ?? topReason(data.failedRows || []));
            setNote('noteExpired', data.noteExpired ?? topReason(data.expiredRows || []));
            setNote('noteToPresent', data.noteToPresent ?? oldestWait(data.waitingRows || []));
            setMix('mixFailed', data.mixFailed);
            setMix('mixExpired', data.mixExpired);
            setNote('queueWhy', data.why || '');
        }

        // The statuses a settled row can be in: nothing left to cancel.
        // `expired` belongs here: the origin said the URL is gone, so the row
        // is settled and the only move left is a fresh mint, not a cancel.
        const TERMINAL_STATUSES = ['complete', 'failed', 'expired', 'cancelled', 'skipped'];
        // The rows a pause verb bites: moving and waiting.
        const PAUSABLE_STATUSES = ['queued', 'downloading'];
        // Held states the Stopped card sums: nothing in flight, nothing settled.
        const STOPPED_STATUSES = ['cancelled', 'skipped', 'paused'];
        // Rows the Retry verb applies to — jobs.retry_item's own gate, mirrored.
        const RETRYABLE_STATUSES = ['failed', 'expired', 'skipped'];
        // RT-CARDS2: the classes where pressing Retry asks for the same answer
        // again. RT-4XX gave the hub an honest vocabulary - a 404 is `not-found`
        // and a refused request shape is `bad-request`, not `hub-offline` - and
        // the row already knows the difference, so the button has no excuse for
        // offering a verb that cannot work. The errorCode test below stays too:
        // every one of the 1235 live rows predates the vocabulary and still
        // carries `hub-offline` beside an `http-410`.
        const DEAD_LINK_CLASSES = ['expired-url', 'signing-expired', 'not-found', 'bad-request'];
        // RT-BULK2: the row and the bulk button ask the same question, so one
        // function answers it. The two HTTP tables in the lanes drifted apart the
        // same way and had to be re-merged by hand; this file is not immune, and
        // the drift here is a button calling a row retryable while the row itself
        // says the link is gone.
        function linkDeadFor(job) {
            const row = job || {};
            return DEAD_LINK_CLASSES.includes(String(row.errorClass || '')) ||
                /410|gone/i.test(String(row.errorCode || '')) ||
                /expired/i.test(String(row.errorClass || ''));
        }
        // RT-CARDS: the cards are the primary filter; #statusFilter stays the
        // single source of truth. Ids instead of querySelectorAll because the
        // card set is fixed, ordered and already in index.html — and the vm test
        // harness answers getElementById while querySelectorAll returns nothing.
        const STAT_CARD_IDS = ['cardQueued', 'cardAtBrowser', 'cardDownloading', 'cardComplete',
                               'cardExpired', 'cardFailed', 'cardStopped'];

        function syncCardStates(filter) {
            for (const id of STAT_CARD_IDS) {
                const card = document.getElementById(id);
                if (card && card.setAttribute) {
                    card.setAttribute('aria-pressed', String(card.dataset && card.dataset.filter === filter));
                }
            }
        }
        let jobLimit = 20;
        // RT-BULK: the ids the current filter selects that the retry verb would
        // accept. Kept beside jobLimit because both are about scope: one caps
        // what is drawn, the other names what a bulk click touches.
        let retryVisibleIds = [];
        // RT-BULK2: rows the filter holds that the button deliberately did not
        // count, so the note after the click can name them.
        let retryDeadLeft = 0;
        let allJobs = [];
        let laneCacheKey = '';
        let laneCacheAt = 0;
        // RT-LANERELEASE: the last jobs the panel was drawn from, kept so a release
        // can redraw the panel without waiting for the next 5 s poll. The per-host
        // fallback branch of the draw needs a host list, and after a release the
        // queue may not have changed at all.
        let laneJobsSeen = [];
        // RT-LANELOOK: the panel ranks hosts and shows eight, which answers "what is
        // the hub working around?" and not "where is my host?" — with 23-28 hosts in
        // the ledger and a release button that only appears below the fold, those are
        // the same question. The draw keeps the blocks it built (ranked, in order)
        // plus the wording its own empty state deserves, so the filter box can repaint
        // from what is already in the page instead of asking the hub again.
        let laneBlocks = [];
        let laneSummary = '';
        let laneEmptyHtml = '<div class="empty compact">Nothing learned yet — outcomes appear as pulls finish</div>';
        let laneEmptyText = 'Empty ledger';
        // RT-LANEPANEL: one draw at a time. refreshJobs is called un-awaited at
        // boot (console.js:1814) and again by whoever asks, so two refreshes can
        // overlap; a cache-key guard alone let the second caller return early
        // while the first was still awaiting, which blanked the panel for a whole
        // cache window. Concurrent callers now await the same draw instead.
        let laneInFlight = null;
        const LANE_LABELS = {
            Lane1Page: 'Page', Lane2Direct: 'Direct',
            Lane3Advanced: 'Advanced', Lane3Widepipe: 'Widepipe'
        };

        function formatBytes(value) {
            const number = Number(value);
            if (!Number.isFinite(number) || number <= 0) return '0 B';
            if (number >= 1024 ** 3) return `${(number / 1024 ** 3).toFixed(1)} GB`;
            if (number >= 1024 ** 2) return `${(number / 1024 ** 2).toFixed(1)} MB`;
            if (number >= 1024) return `${(number / 1024).toFixed(1)} KB`;
            return `${Math.round(number)} B`;
        }

        // RT-DURATION: "how long did that take" was unanswerable from a row --
        // created_at/updated_at are one-second strings and 12 rows of an enqueue
        // burst share a second, so the hub could not tell you whether a pull ran
        // for a third of a second or a full one. durationMs is the RUN clock the
        // worker writes. Absent (a row predating the column, or a run still in
        // flight) prints nothing: a stale number on a downloading row would
        // claim the current try had already finished.
        function formatDuration(ms) {
            const number = Number(ms);
            if (!Number.isFinite(number) || number <= 0) return '';
            if (number < 1000) return `${Math.round(number)} ms`;
            if (number < 60000) return `${(number / 1000).toFixed(1)} s`;
            const minutes = Math.floor(number / 60000);
            const seconds = Math.round((number % 60000) / 1000);
            return `${minutes}m ${seconds}s`;
        }

        // RT-ROUTE: the route badge is the "is my IP hidden?" answer per row.
        // 'home' means the request left through the residential line — the IP
        // the site sees is the operator's; 'direct' is a proxy that was skipped;
        // 'engine' is widepipe's own socket; a socks URL is the Tor exit. NULL
        // (no route recorded) is shown as nothing, never as a false "home".
        // RT-STAMP: the hover text carries the request that produced the bytes,
        // because a stored URL with an unknown User-Agent and Referer is not a
        // replay. /api/jobs answers lean (no decoding), so the stamp arrives as
        // the JSON string it is stored as; parse it here rather than make the
        // hub decode per row for a tooltip.
        function requestHint(raw) {
            if (!raw) return '';
            let parsed = raw;
            if (typeof raw === 'string') {
                try { parsed = JSON.parse(raw); } catch (error) { return ''; }
            }
            if (!parsed || typeof parsed !== 'object') return '';
            const pick = (name) => parsed[name] || parsed[name.toLowerCase()] || '';
            const parts = [];
            const agent = String(pick('User-Agent'));
            if (agent) parts.push(agent.replace(/ *\([^)]*\)/g, '').trim().slice(0, 42));
            const referer = String(pick('Referer'));
            if (referer) {
                let host = '';
                try { host = new URL(referer).hostname.replace(/^www\./i, ''); } catch (error) { host = ''; }
                parts.push(host || referer.slice(0, 28));
            }
            const range = String(pick('Range'));
            if (range) parts.push(`range ${range.replace(/^bytes=/, '')}`);
            return parts.join(' · ');
        }

        function routeBadge(route, hint) {
            const tail = hint ? ` · ${hint}` : '';
            if (!route) return '';
            if (route === 'home') return `<span class="rt rt-home" title="Home line — your IP is exposed${tail}">home</span>`;
            if (route === 'direct') return `<span class="rt rt-direct" title="Proxy offered but skipped — home line${tail}">bypassed</span>`;
            if (route === 'engine') return `<span class="rt rt-engine" title="Widepipe engine opened its own socket${tail}">engine</span>`;
            const port = String(route).match(/:(\d+)\/?$/);
            const label = port ? `tor :${port[1]}` : 'tor';
            return `<span class="rt rt-tor" title="Routed through ${escapeHtml(route)}${escapeHtml(tail)}">${label}</span>`;
        }

        // RT-GENMARK: a retry row names its ancestor by id, and an id here is
        // item-<uuid> — or retry-item-<uuid>-<ts> for a clone of a clone — which
        // is 36+ characters in a details line that already carries lane, page,
        // bytes and duration. The identifying part is the first group after the
        // prefixes; the full chain stays in the hub, where `hub attempts <id>`
        // prints every generation by name.
        function shortId(value) {
            const text = String(value || '').replace(/^(?:retry-)+/, '').replace(/^item-/, '');
            return text ? text.slice(0, 8) : '';
        }

        function hostOf(url) {
            try {
                return new URL(String(url || '')).hostname.replace(/^www\./i, '').replace(/\.$/, '');
            } catch (error) {
                return '';
            }
        }

        // RT-CURL: "so what do I actually run?" was mental arithmetic over a
        // truncated URL and a hover tooltip, on a console whose whole job is
        // handing URLs to a browser. The hub already keeps the request that
        // produced the bytes (RT-STAMP) and the hop it went over (RT-ROUTE), so
        // the row can hand back the command and not just the fact. Same rules as
        // `hub replay`: `-L` because every one of these is a redirect chain, the
        // recorded headers only, never an invented User-Agent — and no cookies,
        // because the jar is sealed for a reason and it expires before the paste
        // lands. A row with no stamp gets the URL instead of a fake curl, which
        // is the honest answer to the same question.
        const CURL_HEADER_KEYS = ['User-Agent', 'Referer', 'Range'];

        function parsedRequest(job) {
            const raw = job && job.request;
            if (!raw) return null;
            let parsed = raw;
            // /api/jobs answers lean, so the stamp arrives as the stored JSON
            // string; a caller that hands over an object still works.
            if (typeof raw === 'string') {
                try { parsed = JSON.parse(raw); } catch (error) { return null; }
            }
            return (parsed && typeof parsed === 'object') ? parsed : null;
        }

        function shQuote(value) {
            const text = String(value === null || value === undefined ? '' : value);
            return "'" + text.replace(/'/g, "'\\''") + "'";
        }

        function curlLine(job) {
            const url = (job && job.url) || '';
            if (!url) return '';
            const request = parsedRequest(job) || {};
            const lowered = {};
            Object.keys(request).forEach((key) => {
                lowered[String(key).toLowerCase()] = request[key];
            });
            const parts = ['curl -L'];
            CURL_HEADER_KEYS.forEach((name) => {
                const value = lowered[name.toLowerCase()];
                if (value) parts.push('-H ' + shQuote(name + ': ' + value));
            });
            parts.push(shQuote(url));
            parts.push('-o');
            parts.push(shQuote((job && (job.finalName || job.output)) || 'out.bin'));
            return parts.join(' ');
        }

        function legacyCopy(text) {
            if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false;
            if (typeof document.execCommand !== 'function') return false;
            const host = document.body || document.documentElement;
            if (!host || typeof host.appendChild !== 'function') return false;
            const area = document.createElement('textarea');
            area.value = String(text);
            // setAttribute, not area.style = {...}: element.style is a live
            // CSSStyleDeclaration in a real DOM and assigning an object over it
            // is at best ignored, at worst a TypeError under 'use strict'.
            area.setAttribute('style', 'position:absolute;left:-9999px;top:0');
            host.appendChild(area);
            let ok = false;
            try {
                if (typeof area.select === 'function') area.select();
                ok = document.execCommand('copy') !== false;
            } catch (error) {
                ok = false;
            }
            if (area.parentNode && typeof area.parentNode.removeChild === 'function') {
                area.parentNode.removeChild(area);
            }
            return ok;
        }

        // Three ways a copy fails and the row has to tell them apart: no
        // navigator.clipboard (non-secure origin), a writeText that rejects
        // because the tab lost focus between the click and the promise, and a
        // missing execCommand fallback. Saying "copied" after a rejection is how
        // you paste last month's clipboard into the hub and blame the hub.
        async function copyToClipboard(text) {
            if (!text) return false;
            const nav = typeof navigator !== 'undefined' ? navigator : null;
            if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
                try {
                    await nav.clipboard.writeText(String(text));
                    return true;
                } catch (error) {
                    return legacyCopy(text);
                }
            }
            return legacyCopy(text);
        }

        function statusMatches(job, filter) {
            if (filter === 'live') return ['queued', 'downloading'].includes(job.status);
            if (filter === 'stopped') return STOPPED_STATUSES.includes(job.status);
            // RT-CARDS: the two halves of the queue wait for different things.
            // A queued URL with no presentedAt is waiting for a browser to open
            // it (only a browser can mint the signed link); one with it is
            // waiting for a mint to come back. Counting them together is why
            // "queued 40" never told you which knob to turn.
            if (filter === 'toPresent') return job.status === 'queued' && !job.presentedAt;
            if (filter === 'atBrowser') return job.status === 'queued' && Boolean(job.presentedAt);
            return filter === 'all' || job.status === filter;
        }

        // The single reason that explains the most rows in a group, with how
        // many. The Failed card was 82% one cause and said nothing about it,
        // which is why "why is failures skyrocketing" needed a database query.
        function topReason(rows) {
            const counts = new Map();
            for (const row of rows) {
                const reason = [row.errorClass, row.errorCode].filter(Boolean).join(': ')
                    || 'no reason recorded';
                counts.set(reason, (counts.get(reason) || 0) + 1);
            }
            let best = '';
            let bestCount = 0;
            for (const [reason, count] of counts) {
                if (count > bestCount) { best = reason; bestCount = count; }
            }
            if (!best) return '';
            const label = best.length > 42 ? `${best.slice(0, 41)}…` : best;
            return `${label} ×${bestCount}`;
        }

        function oldestWait(rows) {
            let oldestMs = 0;
            for (const row of rows) {
                const stamp = Date.parse(row.createdAt || '');
                if (Number.isFinite(stamp)) {
                    oldestMs = Math.max(oldestMs, Date.now() - stamp);
                }
            }
            return oldestMs > 0 ? `oldest ${formatUptime(oldestMs / 1000)}` : '';
        }

        // RT-SUMMARY: the seven cards are table-wide facts, not page facts.
        // /api/summary answers them with SQL aggregates in ~9 ms while /api/jobs
        // spends seconds shipping every row; the cards use the aggregate and the
        // list keeps the rows. If the hub has no such route the flag drops and
        // the numbers fall back to what the loaded rows can honestly say.
        let summaryLive = false;
        let summaryTotal = 0;

        function clip(text) {
            const value = String(text || '');
            return value.length > 42 ? `${value.slice(0, 41)}…` : value;
        }

        function topReasonFrom(reasons, status) {
            for (const reason of reasons || []) {
                if (reason && reason.status === status && reason.count > 0) {
                    const label = [reason.errorClass, reason.errorCode].filter(Boolean).join(': ');
                    if (!label) continue;
                    return { label, count: reason.count };
                }
            }
            return null;
        }

        // The most specific reason that still means something. "missing-file:
        // library cleanup: 720p (13).mp4 absent ×1" is a true sentence and a
        // useless note — 67 expired rows each name their own file, so the top
        // code appears once. When no code repeats, name the class instead:
        // missing-file ×67 is the fact the card is standing for.
        function noteFor(summary, status) {
            const code = topReasonFrom(summary.reasons, status);
            let note = '';
            if (code && code.count > 1) note = `${clip(code.label)} ×${code.count}`;
            else {
                const top = ((summary.classCounts || {})[status] || [])[0];
                if (top && top.count > 0) note = `${clip(top.errorClass)} ×${top.count}`;
                else if (code) note = `${clip(code.label)} ×${code.count}`;
            }
            // RT-HOSTS: the reason says what happened, the host says where, and
            // only one of them is actionable. A hub older than the field sends
            // no `hosts`, so an old hub loses the extra word and not the card.
            const top = ((summary.hosts || {})[status] || [])[0];
            if (top && top.host && top.count > 0) {
                const name = top.host.length > 30 ? `${top.host.slice(0, 29)}…` : top.host;
                note = note ? `${note} · ${name}` : name;
            }
            return note;
        }

        // RT-DEADCARD: the card's number is the `expired` STATUS count because
        // clicking the card filters by that status, and a number that does not
        // match its own filter is worse than a smaller number. The toll the hub
        // measures is wider: RT-DEADTOLL counted 56 rows whose link the origin
        // answered Gone, of which only 45 were filed `expired` — the other 11
        // sit under Failed, and no click on this card finds them. So the number
        // stays 45 and the note says 56, which is the one place on the screen
        // the gap can appear. The clause is dropped when the two agree (nothing
        // to disclose) and when an older hub sends no `expiry` at all.
        function deadLinkNote(summary) {
            const base = noteFor(summary, 'expired');
            const expiry = (summary || {}).expiry;
            if (!expiry || typeof expiry !== 'object') return base;
            const dead = Number(expiry.dead || 0);
            const shown = Number(((summary || {}).statusCounts || {}).expired || 0);
            if (!(dead > shown)) return base;
            const elsewhere = Number(expiry.filedElsewhere || 0);
            let toll = `${dead} dead in all`;
            if (elsewhere > 0) toll += ` (${elsewhere} filed elsewhere)`;
            return base ? `${toll} · ${base}` : toll;
        }

        // The class roll-up the hub already sends — top three classes per status,
        // ordered by count. Three is the hub's SQL limit, not the truth of the
        // table, so the remainder is stated in ROWS (statusCounts minus what the
        // three name) and never as a number of classes the hub did not send.
        function mixFor(summary, status) {
            const classes = ((summary || {}).classCounts || {})[status] || [];
            const rows = classes.filter(entry => entry && entry.errorClass && entry.count > 0);
            if (rows.length < 2) return { line: '', title: '' };
            const total = Number((summary.statusCounts || {})[status] || 0);
            const named = rows.reduce((sum, entry) => sum + entry.count, 0);
            const shown = rows.slice(0, 3);
            // '+N' counts CLASSES the hub named but did not display; the tooltip
            // counts ROWS the payload left unclassified. Two different leftovers,
            // so they get two different words.
            let line = shown.map(entry => `${clip(entry.errorClass)} \u00d7${entry.count}`).join(' \u00b7 ');
            if (rows.length > shown.length) line += ` +${rows.length - shown.length}`;
            const parts = rows.map(entry => {
                const share = total > 0 ? ` (${Math.round((entry.count / total) * 100)}%)` : '';
                return `${entry.errorClass} ${entry.count}${share}`;
            });
            const rest = Math.max(0, total - named);
            const title = parts.join(' \u00b7 ')
                + (rest > 0 ? ` \u00b7 ${rest} further row(s) with no class named` : '');
            return { line, title };
        }

        function applySummary(summary) {
            const counts = summary.statusCounts || {};
            const waiting = Number(summary.oldestUnpresentedAgeSec);
            summaryTotal = Number(summary.total) || 0;
            updateStats({
                queued: summary.toPresent || 0,
                toPresent: summary.toPresent || 0,
                atBrowser: summary.atBrowser || 0,
                downloading: counts.downloading || 0,
                complete: counts.complete || 0,
                failed: counts.failed || 0,
                expired: counts.expired || 0,
                stopped: ['cancelled', 'skipped', 'paused']
                    .reduce((sum, name) => sum + (counts[name] || 0), 0),
                received: summary.bytesDone || 0,
                noteFailed: noteFor(summary, 'failed'),
                noteExpired: deadLinkNote(summary),
                mixFailed: mixFor(summary, 'failed'),
                mixExpired: mixFor(summary, 'expired'),
                noteToPresent: Number.isFinite(waiting) && waiting > 0
                    ? `oldest ${formatUptime(waiting)}` : '',
                why: whyLine(counts.downloading, summary.toPresent, summary.atBrowser)
            });
            renderWire(summary);
        }

        // RT-WIREPANEL: Hub health says what the hub MEANS to do with its IP
        // (Egress: hidden, from config) while the table said the bytes had not
        // gone out an exit at all (measured 2026-12-16 with hidden_pull on:
        // 99.93 % of attributed bytes rode a hop that cannot prove an exit).
        // This is the outcome line. It is drawn from the /api/summary the page
        // already polls, so the panel costs no request and no second round trip
        // on a serial browser. hopWord is _hop_word (cli.py:241) verbatim,
        // fallback included — one vocabulary between the terminal and the page —
        // and every line carries the raw stored value in its title so the
        // shorthand never hides what the hub wrote.
        // RT-HOPWORD: one vocabulary with the CLI, and the same bug fixed on
        // both sides - anything unrecognised used to be answered 'tor', so an
        // HTTP proxy or a unix socket read as a Tor hop, which is the one word
        // an operator reads as "the hub was hidden". Only a socks scheme gets
        // to claim Tor; anything else keeps its own name and its port.
        const HOP_TOR_SCHEMES = ['socks5h', 'socks5', 'socks4a', 'socks4', 'socks'];

        function hopWord(route) {
            const name = String(route || '').trim();
            if (!name) return '?';
            if (name === 'home' || name === 'engine') return name;
            if (name === 'direct') return 'bypassed';
            const at = name.indexOf('://');
            const scheme = at > 0 ? name.slice(0, at).toLowerCase() : '';
            const host = at > 0 ? name.slice(at + 3) : name;
            const port = host.match(/:(\d+)\/?$/);
            if (!scheme) return port ? `proxy:${port[1]}` : name.slice(0, 24);
            if (HOP_TOR_SCHEMES.indexOf(scheme) >= 0) {
                return port ? `tor:${port[1]}` : 'tor';
            }
            return port ? `${scheme.slice(0, 12)}:${port[1]}` : name.slice(0, 24);
        }

        // RT-LEAFMARK: placement is a fact about the landed file, not a restatement
        // of the routing config. jobs._subdir_for puts anything routed through an
        // exit under a `Tor` leaf, but that rule only reached enqueue with
        // RT-PROXYCOL, so the live table reads 473 landed rows and exactly ONE
        // under a Tor leaf (measured 2026-12-16 on hub.db mode=ro:
        // `A:\Downloads\Ablierated\Tor\HERETIC2 h2 via tor.mp4`; the rest sit in the
        // root while `hub status` said `(hidden)`). A row that landed there proves
        // the rule ran; a row that did not says so too, by showing nothing. Only a
        // landed path may claim it — no `output`, no marker.
        function torLanded(output) {
            // Whole path segments, case-insensitive, filename excluded: so a file
            // named `Tor.mp4` in the root does not match, `...\Tor\x.mp4` does, and
            // Windows backslashes, POSIX slashes and a file:// URL split alike.
            const text = String(output || '').trim();
            if (!text) return false;
            return text.split(/[\\/]+/).slice(0, -1).some(
                (segment) => segment.toLowerCase() === 'tor');
        }

        function hopPairs(table, silence) {
            // The silence bucket is pulled out, not rendered as a hop: a missing
            // stamp is evidence of nothing (RT-ROUTE), and folding it into 'home'
            // would print a privacy claim the database cannot support.
            const pairs = [];
            Object.keys(table || {}).forEach((name) => {
                const count = Number(table[name]) || 0;
                if (!count || name === silence) return;
                pairs.push([name, count]);
            });
            pairs.sort((left, right) => right[1] - left[1]);
            return pairs;
        }

        function hopSentence(table, silence, silenceWord) {
            if (!table || typeof table !== 'object') {
                return { text: 'Not reported (restart the hub)', raw: '' };
            }
            const pairs = hopPairs(table, silence);
            const quiet = Number(table[silence] || 0);
            const raw = pairs.map((pair) => `${pair[0]} ${pair[1]}`).join(', ');
            const words = pairs.slice(0, 4)
                .map((pair) => `${hopWord(pair[0])} ${pair[1]}`).join(', ');
            if (!words) {
                return {
                    text: quiet ? `no hop stamped  |  ${quiet} ${silenceWord}`
                                : 'Nothing recorded yet',
                    raw
                };
            }
            return {
                text: quiet ? `${words}  |  ${quiet} ${silenceWord}` : words,
                raw
            };
        }

        // RT-PROBEKEEP: the answer belongs to the ROW, but the 5-second poll
        // rebuilds the row, so the page cannot keep the answer in the element.
        // One map keyed by itemId is the single writer and the renderer's only
        // source; the in-flight note is a value in the same map, which is what
        // lets the double-click guard survive the paint that replaces the button
        // it was sitting on.
        const PROBE_ASKING = 'probing...';
        const probeAnswers = {};

        function probeNote(itemId, text) {
            if (!itemId) return;
            if (text === null || text === undefined) {
                delete probeAnswers[itemId];
                return;
            }
            probeAnswers[itemId] = String(text);
        }

        // RT-PROBE: one request, one line of answer. The hub's own words are
        // used wherever it has them - `hop` goes through hopWord like every
        // other hop in this page, and a size the origin never declared prints
        // as 'size not declared', not '0 B', for the same reason RT-TOTAL gave
        // the progress bar its denominator.
        function probeLine(answer) {
            if (!answer || typeof answer !== 'object') return 'no answer';
            const bits = [];
            if (answer.error) {
                bits.push(`no answer (${answer.code || 'wire failure'})`);
            } else {
                bits.push(String(answer.status || '?'));
                bits.push(answer.bytesTotal
                    ? `${formatBytes(answer.bytesTotal)} declared`
                    : 'size not declared');
            }
            if (answer.hop) bits.push(`via ${hopWord(answer.hop)}`);
            const ms = Number(answer.ms);
            if (Number.isFinite(ms) && ms >= 0) bits.push(`${ms} ms`);
            return bits.join(' \u00b7 ');
        }

        async function probeRow(button) {
            const url = button.dataset.probe;
            if (!url) return;
            const itemId = button.dataset.probeItem || '';
            const out = document.getElementById(`probe-${itemId}`);
            // The map is the guard, not `disabled`: a disabled button is a
            // browser courtesy, and the paint can replace the button while its
            // request is still in flight - so the note has to outlive the element.
            if (probeAnswers[itemId] === PROBE_ASKING) return;
            button.disabled = true;
            const say = (text) => {
                probeNote(itemId, text);
                if (out) out.textContent = text;
            };
            say(PROBE_ASKING);
            try {
                const response = await fetch(
                    `${HUB_URL}/api/probe?url=${encodeURIComponent(url)}`,
                    { headers: token ? { authorization: `Bearer ${token}` } : {} });
                if (response.status === 404 || response.status === 405) {
                    // A hub older than the route answers 405 for an unknown GET,
                    // and blank text would read as 'the URL gave nothing'.
                    say('hub cannot probe (restart it)');
                } else if (!response.ok) {
                    say(`hub answered ${response.status}`);
                } else {
                    say(probeLine(await response.json()));
                }
            } catch (error) {
                say('no hub answer');
            } finally {
                button.disabled = false;
            }
        }


        function wireAuditText(audit) {
            if (!audit || typeof audit !== 'object') return '';
            const stamped = Number(audit.stamped || 0);
            const unstamped = Number(audit.unstamped || 0);
            if (!stamped && !unstamped) return '';
            let text = `${stamped} stamped / ${unstamped} unstamped`;
            const moved = Number(audit.movedUnstamped || 0);
            if (moved) {
                text += `, of which ${moved} pulled bytes `
                    + `(${formatBytes(audit.bytesUnstamped)})`;
            }
            const movedRecent = Number(audit.recentMoved || 0);
            if (movedRecent) {
                const quiet = Math.max(0, movedRecent - Number(audit.recentStamped || 0));
                text += `  |  last ${movedRecent} moving rows: `
                    + (quiet ? `${quiet} unstamped` : 'every one stamped');
            }
            return text;
        }

        function wireProofText(audit) {
            // RT-EGRESS-TRUTH in the page's own words. The lifetime count reads
            // in the present tense over history, which is how the CLI came to
            // accuse a fix that had already landed, so the recent window carries
            // the verdict when it exists and the mechanism is only named when
            // live rows still qualify.
            if (!audit || typeof audit !== 'object') return '';
            const rows = Number(audit.rowsUnproxied || 0);
            if (!rows) {
                return Number(audit.stamped || 0)
                    ? 'Every attributed byte rode a hop that can prove an exit' : '';
            }
            const movedRecent = Number(audit.recentMoved || 0);
            const quietRecent = Number(audit.recentUnproxied || 0);
            let tail = 'the widepipe child gets no WIDEPIPE_SOCKS_PROXY';
            if (movedRecent && !quietRecent) {
                tail = `none of the last ${movedRecent} moving rows`;
            } else if (movedRecent) {
                tail = `${quietRecent} of the last ${movedRecent} moving rows still do`;
            }
            return `${formatBytes(audit.bytesUnproxied)} on ${rows} row(s) rides a hop `
                + `with no exit proof (engine/home/bypassed) - ${tail}`;
        }

        function renderWire(summary) {
            const answer = summary || {};
            const hops = hopSentence(answer.routes, '(unstamped)', 'unstamped');
            const offers = hopSentence(answer.offered, '(unoffered)', 'unoffered');
            const set = (id, text, title) => {
                const element = document.getElementById(id);
                if (!element || !text) return;
                element.textContent = text;
                if (title) element.title = title;
            };
            set('wireHops', hops.text, hops.raw);
            set('wireOffers', offers.text, offers.raw);
            set('wireAudit', wireAuditText(answer.routeAudit)
                || 'No coverage reported (restart the hub)');
            set('wireProof', wireProofText(answer.routeAudit)
                || 'Nothing attributed yet - no hop to prove');
        }

        async function refreshSummary() {
            try {
                const response = await fetch(`${HUB_URL}/api/summary`, {
                    headers: token ? { authorization: `Bearer ${token}` } : {}
                });
                if (!response.ok) { summaryLive = false; return false; }
                const summary = await response.json();
                // An older hub answers 200 with something else entirely; only a
                // real summary is allowed to take the cards over.
                if (!summary || typeof summary.total !== 'number' || !summary.statusCounts) {
                    summaryLive = false;
                    return false;
                }
                summaryLive = true;
                applySummary(summary);
                return true;
            } catch (error) {
                summaryLive = false;
                return false;
            }
        }

        function formatUptime(seconds) {
            const total = Math.max(0, Math.round(Number(seconds) || 0));
            const hours = Math.floor(total / 3600);
            const minutes = Math.floor((total % 3600) / 60);
            return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m ${total % 60}s`;
        }

        function laneAge(ts) {
            const milliseconds = Number(ts) * 1000;
            if (!milliseconds) return '';
            return `last ${formatUptime(Math.max(0, (Date.now() - milliseconds) / 1000))} ago`;
        }

        // RT-THRUCONSOLE: per-host rate, from the pulls the worker timed. The
        // five-second figure in /health says what is happening right now and dies
        // with the process; this is the number that survives a restart and answers
        // "why was that batch slow". The hub already ranked the hosts by bytes, so
        // the panel does not re-rank them — a second opinion in the page is how a
        // card and a table end up disagreeing. Single-flight for the same reason
        // the lane panel is (RT-LANEPANEL): the boot refresh is un-awaited, and a
        // cache-key guard alone lets an awaited caller return before anything has
        // been drawn.
        let rateInFlight = null;
        let rateCacheAt = 0;

        function rateHostBlock(entry) {
            const safe = entry || {};
            const host = escapeHtml(String(safe.host || '?'));
            const timed = Number(safe.timed) || 0;
            const pulls = Number(safe.pulls) || 0;
            const hasRate = safe.mbps !== null && safe.mbps !== undefined
                && Number.isFinite(Number(safe.mbps));
            const mbps = hasRate ? Number(safe.mbps) : null;
            const rate = hasRate ? `${mbps.toFixed(1)} Mbps median` : 'not timed yet';
            const spread = hasRate
                ? `${Number(safe.mbpsLow || 0).toFixed(1)} \u2013 ${Number(safe.mbpsHigh || 0).toFixed(1)} Mbps`
                : '';
            return `<div class="lane-host"><div class="lane-host-name">${host}</div>` +
                `<div class="lane-row"><span>${rate}</span>` +
                `<span class="lane-outcome">${timed} of ${pulls} pull(s) timed</span></div>` +
                `<div class="lane-row"><span>${spread}</span>` +
                `<span class="lane-outcome">${escapeHtml(formatBytes(Number(safe.bytes) || 0))}</span></div>` +
                '</div>';
        }

        function renderHostRates(answer) {
            const list = document.getElementById('rateList');
            const updated = document.getElementById('ratesUpdated');
            const hosts = Array.isArray(answer.hosts) ? answer.hosts : [];
            const rows = Number(answer.windowRows) || 0;
            const timedRows = Number(answer.timedRows) || 0;
            // The denominator first, on purpose: 114 of 650 rows carry a duration,
            // so a median with no tally beside it would read as a table-wide claim.
            updated.textContent = rows ? `${timedRows} of ${rows} row(s) timed` : 'No rows yet';
            if (!hosts.length) {
                list.innerHTML = '<div class="empty compact">Nothing timed yet \u2014 the run clock starts with V19</div>';
                return;
            }
            list.innerHTML = hosts.map(rateHostBlock).join('');
        }

        async function refreshHostRates() {
            if (rateInFlight) return rateInFlight;
            if (rateCacheAt && Date.now() - rateCacheAt < 30000) return;
            const drawing = loadHostRates().finally(() => {
                if (rateInFlight === drawing) rateInFlight = null;
            });
            rateInFlight = drawing;
            return drawing;
        }

        async function loadHostRates() {
            const list = document.getElementById('rateList');
            const updated = document.getElementById('ratesUpdated');
            try {
                const response = await fetch(`${HUB_URL}/api/throughput?window=1500&limit=4`, {
                    headers: token ? { authorization: `Bearer ${token}` } : {}
                });
                if (!response || !response.ok) {
                    // The migration window, said plainly. An older hub answers 405
                    // for a route it has never heard of; drawing an empty list
                    // here would read as "this hub is idle", which is a different
                    // and much less actionable statement.
                    updated.textContent = 'Not reported (restart the hub)';
                    list.innerHTML = '<div class="empty compact">This hub has no /api/throughput</div>';
                    return;
                }
                const answer = await response.json();
                if (!answer || typeof answer !== 'object') {
                    throw new Error('no throughput answer');
                }
                rateCacheAt = Date.now();
                renderHostRates(answer);
            } catch (error) {
                // Not cached, so the next poll tries again: a dropped request is a
                // moment, not a property of the hub.
                updated.textContent = 'Rates unavailable';
                list.innerHTML = '<div class="empty compact">Could not read the host rates</div>';
            }
        }

        async function refreshHealth() {
            try {
                const response = await fetch(`${HUB_URL}/health`, {
                    headers: token ? { authorization: `Bearer ${token}` } : {}
                });
                if (!response.ok) return;
                const health = await response.json();
                document.getElementById('healthVersion').textContent = health.version || 'Unknown';
                document.getElementById('healthUptime').textContent = formatUptime(health.uptime);
                document.getElementById('healthPort').textContent = String(health.port || 'Unknown');
                // RT-INSTANCE: an old field name is kept honest the same way the Wire
                // panel keeps its fallbacks - a hub older than the field says so, rather
                // than leaving the operator with a blank and no idea which is which.
                const instanceEl = document.getElementById('healthInstance');
                if (instanceEl) {
                    instanceEl.textContent = health.instance || 'Not reported (restart the hub)';
                }
                document.getElementById('healthLegacyTokens').textContent = String(health.deprecatedEventTokenUses || 0);
                const retentionEl = document.getElementById('healthRetention');
                if (retentionEl) retentionEl.textContent = retentionText(health.retention);
                const bootlogEl = document.getElementById('healthBootlog');
                if (bootlogEl) bootlogEl.textContent = bootlogText(health.bootlog);
                const egressEl = document.getElementById('healthEgress');
                if (egressEl) egressEl.textContent = egressText(health.egress);
                document.getElementById('healthUpdated').textContent = 'Health details refreshed with the queue.';
            } catch (error) {
                // SSE owns the live/offline pill; health details keep their last good value.
            }
        }

        function retentionText(retention) {
            // RT-RETAIN: "older than 7 days, at boot" is the whole warning. A hub
            // that stays up for a month prunes nothing for that month, then prunes
            // everything, and the operator's only clue was the table getting short.
            if (!retention || typeof retention !== 'object') return 'Not reported (restart the hub)';
            // The failed-part keepage is a separate promise from the row prune, so it
            // has to survive the "nothing is pruned" branch too.
            const kept = retention.keepFailedParts ? ' \u00b7 failed parts kept' : '';
            if (!retention.days) return 'Kept (retention_days 0)' + kept;
            return `${retention.days} days \u00b7 pruned at boot` + kept;
        }

        function bootlogText(bootlog) {
            // RT-BOOTLOG: three answers, three different actions. No field at all
            // means the hub predates the route; captured:false means the running
            // process predates it; both read as "restart the hub" because that is
            // what fixes them. A count means the boot is readable with `hub bootlog`.
            if (!bootlog || typeof bootlog !== 'object') return 'Not reported (restart the hub)';
            if (!bootlog.captured) return 'Not captured (restart the hub)';
            const count = Number(bootlog.count) || 0;
            const dropped = Number(bootlog.dropped) || 0;
            let text = count + ' line(s) \u00b7 hub bootlog';
            if (dropped) text += ` \u00b7 +${dropped} dropped`;
            if (!bootlog.frozen) text += ' \u00b7 boot running';
            return text;
        }

        function egressText(egress) {
            // RT-POSTURE: the operator's rule is that the hub stays hidden, and the
            // knobs are only visible in config.json and in boot output nobody reads.
            // "Not reported" is the migration window, not a claim about the network.
            if (!egress || typeof egress !== 'object') return 'Not reported (restart the hub)';
            const socks = egress.socksProxy || 'no SOCKS set';
            return `clearnet ${egress.clearnet || '?'} \u00b7 onion ${egress.onion || '?'}`
                + ` \u00b7 ${socks} \u00b7 ${egress.ipExposed ? 'IP visible' : 'hidden'}`;
        }

        // RT-LANEPANEL: the panel used to rebuild itself from the loaded rows — it
        // took up to eight hosts out of whatever was queued and asked /lane-stats
        // about each one, so an idle queue answered "No hosts in the current
        // queue" while the ledger held 28 hosts, and eight hosts cost eight
        // requests. `/api/lanes` (RT-LANESCENSUS) answers once for the whole
        // ledger, so the panel now leads with what the hub has learned instead of
        // with what happens to be queued. A hub older than that route answers 405
        // and the per-host path below still draws the panel — the migration
        // window the console always has to survive, because it is served from
        // disk while the hub is a running process.
        function laneHostBlock(host, lanes, states, demotedOnly) {
            const entries = Object.entries(lanes || {});
            return `<div class="lane-host"><div class="lane-host-name">${escapeHtml(host)}</div>` +
                (entries.length ? entries.map(([lane, record]) => {
                    const safe = record || {};
                    const reason = safe.status ? `<div class="lane-reason">${escapeHtml(safe.status)} · ${escapeHtml(laneAge(safe.ts))}</div>` : '';
                    // RT-LANERELEASE: the offer is only on a demoted row. A lane at
                    // fail=1 or 2 has nothing the hub is working around, and a button
                    // that means something only sometimes is a button the operator
                    // stops reading.
                    const release = states[lane] === 'demoted'
                        ? `<button class="lane-release" type="button" ` +
                          `data-host="${escapeHtml(host)}" data-lane="${escapeHtml(lane)}" ` +
                          `title="Clear this lane's fail streak for this host (the streak is what demotes it; ok, status and history stay). The hub's own exit is a successful run on the promoted lane, and the demotion is what blocks that run.">release</button>`
                        : '';
                    return `<div class="lane-row"><span>${escapeHtml(LANE_LABELS[lane] || lane)}</span>` +
                        `<span class="lane-outcome">${Number(safe.ok) || 0} ok / ${Number(safe.fail) || 0} failed` +
                        `${states[lane] ? ` · ${escapeHtml(states[lane])}` : ''}${release}</span></div>${reason}`;
                }).join('') : '<div class="help">No recorded outcomes yet</div>') +
                (demotedOnly ? '<div class="help">Nothing else recorded here — the demotion has nowhere to move the item</div>' : '') +
                '</div>';
        }

        // RT-LANELOOK: the one text box this panel has, and it repaints from
        // laneBlocks without a request. The hub already sent up to 50 hosts
        // (/api/lanes defaults to limit=50); a box that refetched per keystroke
        // would pay for a read of a table the page is holding.
        function laneFilterValue() {
            const box = document.getElementById('laneFilter');
            return String((box && box.value) || '').trim();
        }

        function paintLaneBlocks() {
            const list = document.getElementById('laneList');
            const updated = document.getElementById('laneUpdated');
            const term = laneFilterValue();
            if (!laneBlocks.length) {
                // Each regime brings its own empty sentence, because each one knows a
                // different reason (RT-LANEREGIME): an empty ledger is "not yet", the
                // per-host fallback's empty is "this hub cannot answer the question".
                list.innerHTML = laneEmptyHtml;
                updated.textContent = laneEmptyText;
                return;
            }
            const hits = term
                ? laneBlocks.filter(block => String(block.host || '')
                    .toLowerCase().includes(term.toLowerCase()))
                : laneBlocks;
            if (!hits.length) {
                list.innerHTML = `<div class="empty compact">No host matches "${escapeHtml(term)}"</div>`;
                updated.textContent = `0 of ${laneBlocks.length} host(s) match the filter`;
                return;
            }
            const shown = hits.slice(0, 8);
            list.innerHTML = shown.map(block => block.html).join('')
                + (hits.length > shown.length
                    ? `<div class="help">+${hits.length - shown.length} more host(s) in the ledger</div>`
                    : '');
            updated.textContent = term
                ? `${hits.length} of ${laneBlocks.length} host(s) match "${term}"`
                : laneSummary;
        }

        function renderLaneLedger(ledger) {
            const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
            laneEmptyHtml = '<div class="empty compact">Nothing learned yet — outcomes appear as pulls finish</div>';
            laneEmptyText = 'Empty ledger';
            if (!entries.length) {
                laneBlocks = [];
                laneSummary = '';
                paintLaneBlocks();
                return;
            }
            const census = ledger.census || {};
            const ranked = entries.map((entry) => {
                const lanes = entry.lanes || {};
                const states = entry.states || {};
                let worst = 0;
                let demoted = 0;
                for (const [lane, record] of Object.entries(lanes)) {
                    if (states[lane] === 'demoted') {
                        demoted++;
                        worst = Math.max(worst, Number((record || {}).fail) || 0);
                    }
                }
                return { entry, demoted, worst };
            }).sort((a, b) => (b.demoted - a.demoted) || (b.worst - a.worst)
                || String(a.entry.host || '').localeCompare(String(b.entry.host || '')));
            // Demoted hosts first, worst streak first: they are the ones the hub is
            // working around. Alphabetical only breaks a tie.
            const bits = [`${Number(ledger.records) || entries.length} outcome(s)`,
                `${Number(ledger.hosts) || entries.length} host(s)`];
            if (Number(census.demoted) > 0) bits.push(`${Number(census.demoted)} demoted`);
            if (ledger.truncated) bits.push(`newest of ${Number(ledger.allHosts) || '?'}`);
            laneSummary = bits.join(' · ');
            // Ranked order is decided once, here, and survives the filter: a search box
            // that re-ranked on every keystroke would move rows the operator is
            // already reading.
            laneBlocks = ranked.map(row => ({
                host: row.entry.host || '?',
                html: laneHostBlock(row.entry.host || '?', row.entry.lanes,
                    row.entry.states || {}, row.entry.demotedOnly)
            }));
            paintLaneBlocks();
        }

        // RT-LANERELEASE: the ledger's exit existed in the database
        // (db.reset_lane_fail, RT-PROBE) and had never been reachable from a surface:
        // the only thing that clears the streak is a successful run, and the run is
        // gated behind the promotion rule the demotion itself blocks (RT-LANEDOOR).
        // The answers are the CLI's answers, in the console's voice, because the
        // operator needs to know which of the three things happened — released,
        // nothing to release, or a hub too old to have the route.
        async function releaseLane(button) {
            if (!button || button.disabled) return null;
            const dataset = button.dataset || {};
            if (!dataset.host || !dataset.lane) return null;
            const updated = document.getElementById('laneUpdated');
            button.disabled = true;
            const response = await hubPost('/lane-reset',
                { host: dataset.host, lane: dataset.lane });
            button.disabled = false;
            if (!response) {
                updated.textContent = 'release: hub not listening';
                return null;
            }
            if (response.status === 401 || response.status === 403) {
                updated.textContent = 'release: refused - is this the hub\'s token?';
                return response;
            }
            if (response.status === 404 || response.status === 405) {
                updated.textContent = 'release: this hub has no /lane-reset - restart it';
                return response;
            }
            let body = {};
            try {
                body = (await response.json()) || {};
            } catch (error) {
                body = {};
            }
            const label = LANE_LABELS[body.lane || dataset.lane]
                || body.lane || dataset.lane;
            const host = body.host || dataset.host;
            if (!response.ok) {
                updated.textContent = `release: hub answered ${response.status}`;
                return response;
            }
            let note;
            if (body.cleared) {
                const before = (body.before || {}).fail;
                const kept = (body.after || {}).ok;
                note = `released ${label} on ${host}` +
                    ` (fail ${Number(before) || 0} -> ${Number((body.after || {}).fail) || 0};` +
                    ` ok=${Number(kept) || 0} and its history kept)`;
            } else {
                note = `release: nothing to clear on ${host}` +
                    ` (${label} fail ${((body.before || {}).fail !== undefined)
                        ? Number((body.before || {}).fail) || 0 : '—'})`;
            }
            // The panel caches its ledger draw for 30 s; leaving that in place would
            // show a demotion that no longer exists until the next poll boundary. The
            // redraw has to happen BEFORE the sentence is written, because
            // renderLaneLedger owns the same #laneUpdated line and would otherwise
            // stamp the census over the operator's confirmation on the same tick —
            // the click would look like it did nothing.
            laneCacheKey = '';
            laneCacheAt = 0;
            laneInFlight = null;
            await drawLaneLearning(laneJobsSeen);
            updated.textContent = note;
            return response;
        }

        document.getElementById('laneList').addEventListener('click', async (event) => {
            const target = event.target;
            const button = target && target.closest ? target.closest('.lane-release') : null;
            if (button) await releaseLane(button);
        });

        // RT-LANELOOK: repaint only, and deliberately not through drawLaneLearning —
        // that function owns the 30 s hub cache, and typing is not new information
        // about the hub. A keystroke that refetched would also be a keystroke that
        // could paint a stale census over a host the operator is already looking at.
        document.getElementById('laneFilter').addEventListener('input', () => {
            rememberFilter('laneFilter', document.getElementById('laneFilter').value);
            paintLaneBlocks();
        });

        async function refreshLaneLearning(jobs) {
            if (laneInFlight) return laneInFlight;
            if (laneCacheKey === 'ledger' && Date.now() - laneCacheAt < 30000) return;
            const drawing = drawLaneLearning(jobs).finally(() => {
                if (laneInFlight === drawing) laneInFlight = null;
            });
            laneInFlight = drawing;
            return drawing;
        }

        async function drawLaneLearning(jobs) {
            laneJobsSeen = jobs || laneJobsSeen;
            if (laneCacheKey === 'ledger' && Date.now() - laneCacheAt < 30000) return;
            const ledgerHeaders = token ? { authorization: `Bearer ${token}` } : {};
            try {
                const ledgerResponse = await fetch(`${HUB_URL}/api/lanes`,
                    { headers: ledgerHeaders });
                if (ledgerResponse && ledgerResponse.ok) {
                    const ledger = await ledgerResponse.json();
                    if (ledger && Array.isArray(ledger.entries)) {
                        laneCacheKey = 'ledger';
                        laneCacheAt = Date.now();
                        renderLaneLedger(ledger);
                        return;
                    }
                }
            } catch (error) {
                // No /api/lanes, or nothing listening: the per-host path answers.
            }
            const hosts = [...new Set((jobs || []).map(job => hostOf(job.url)).filter(Boolean))].slice(0, 8);
            const key = hosts.slice().sort().join('|');
            if (key === laneCacheKey && Date.now() - laneCacheAt < 30000) return;
            laneCacheKey = key;
            laneCacheAt = Date.now();
            if (!hosts.length) {
                // RT-LANEREGIME: this is the fallback branch, not the whole story. The
                // ledger still holds records for hosts with nothing queued, so "no host
                // history" here is a claim this panel cannot make - it did not read the
                // ledger, it could not: /api/lanes is the route that can.
                laneBlocks = [];
                laneSummary = '';
                laneEmptyHtml = '<div class="empty compact">Nothing queued, and this hub has no /api/lanes to read the ledger from</div>';
                laneEmptyText = 'Queue hosts only (restart the hub)';
                paintLaneBlocks();
                return;
            }
            const sections = [];
            for (const host of hosts) {
                try {
                    const response = await fetch(`${HUB_URL}/lane-stats?host=${encodeURIComponent(host)}`, {
                        headers: token ? { authorization: `Bearer ${token}` } : {}
                    });
                    if (!response.ok) continue;
                    const data = await response.json();
                    const lanes = data.lanes || {};
                    // RT-LANESTATE: the state word comes from the hub, because the
                    // threshold that produces it (DEMOTE_AFTER) lives there and a
                    // second copy here would be a second opinion.
                    const states = data.states || {};
                    sections.push({ host,
                        html: laneHostBlock(host, lanes, states, data.demotedOnly) });
                } catch (error) {
                    // One unreadable host does not blank the other hosts.
                }
            }
            const summary = `${hosts.length} queued host${hosts.length === 1 ? '' : 's'} (no /api/lanes)`;
            laneBlocks = sections;
            laneSummary = summary;
            laneEmptyHtml = '<div class="empty compact">No lane history available</div>';
            laneEmptyText = summary;
            // RT-LANEREGIME: the number beside the title is a count of QUEUED hosts, so
            // it says so. The heading promises the whole ledger and this path did not
            // read it; a bare "5 hosts" lets the operator keep believing the promise.
            paintLaneBlocks();
        }

        // RT-BULK: one verb, N rows. The label carries the number so the click is
        // informed before it happens — re-arming 269 rows is a queue event, not a
        // click, and the size of it has to be readable first. Disabled at zero
        // rather than answering "re-armed 0", because "nothing here to retry" is
        // a fact about the filter and the operator should not have to probe for it.
        function syncRetryButton(rows) {
            const button = document.getElementById('retryVisible');
            if (!button) return;
            const list = Array.isArray(rows) ? rows : [];
            // RT-BULK2: re-presenting a dead link is a NEW failure, not progress.
            // Measured on the live hub 2026-12-14: 712 of 1243 rows are expired,
            // and a bulk retry over rows like these answered with fresh 410s inside
            // three seconds each — which is how the Failed card grew while nothing
            // downloaded. So the number on the button is the number the click
            // moves, and the dead ones are named on the label instead of quietly
            // included in it.
            const live = list.filter((row) => !linkDeadFor(row));
            retryVisibleIds = live.map((row) => row.itemId);
            retryDeadLeft = list.length - live.length;
            button.disabled = retryVisibleIds.length === 0;
            button.textContent = retryDeadLeft
                ? `Retry these ${retryVisibleIds.length} \u00b7 ${retryDeadLeft} dead left`
                : `Retry these ${retryVisibleIds.length}`;
        }

        // The click says what it left behind, because "re-armed 4" over a filter
        // holding 712 expired rows reads as if the sweep had finished the job.
        function deadNote() {
            return retryDeadLeft ? `, ${retryDeadLeft} dead left alone` : '';
        }

        async function retryVisible() {
            const button = document.getElementById('retryVisible');
            const state = document.getElementById('retryState');
            const ids = retryVisibleIds.slice();
            if (!ids.length) return;
            const say = (text) => { if (state) state.textContent = text; };
            if (button) button.disabled = true;
            say(`re-arming ${ids.length}…`);
            const response = await hubPost('/api/retry', { itemIds: ids });
            if (response === null) {
                // Not a refusal: nothing reached the hub, so nothing was judged.
                say('hub not listening');
                if (button) button.disabled = false;
                return;
            }
            if (response.status === 404 || response.status === 405) {
                // The running hub predates /api/retry — the route is absent, not
                // the verb. Measured 2026-12-14 on the live hub: an unrouted path
                // answers 405 "Method Not Allowed", not 404 (POST /nonsense-xyz and
                // POST /api/retry both do), so a 404-only test here would have read
                // as a refusal in the field. A route that DOES exist answers this
                // POST with 200 or 400, never 405, so the pair is unambiguous.
                // The rows are still re-armable one at a time, so the click works
                // here rather than sitting dead until the hub restarts; it just
                // costs N round trips, which is what the bulk route avoids.
                // Deliberately sequential: the point is to keep the queue moving in
                // order, not to win a race.
                let done = 0;
                let blocked = 0;
                for (const itemId of ids) {
                    say(`re-arming ${done + blocked + 1} of ${ids.length}…`);
                    const one = await hubPost('/command', { type: 'retry', itemId });
                    if (one === null) break;   // the hub went away mid-sweep
                    if (one.ok) { done += 1; } else { blocked += 1; }
                }
                const sweep = [`re-armed ${done}`];
                if (blocked) sweep.push(`${blocked} refused`);
                say(`${sweep.join(', ')} — one call each${deadNote()}`);
                await refreshJobs();
                return;
            }
            if (!response.ok) {
                say(response.status === 401 || response.status === 403 ? 'token required' : 'refused');
                if (button) button.disabled = false;
                return;
            }
            let result = {};
            try {
                result = await response.json();
            } catch (e) {
                result = {};
            }
            const retried = (result.retried || []).length;
            const refused = (result.refused || []).length;
            const missing = (result.missing || []).length;
            const bits = [`re-armed ${retried}`];
            if (refused) bits.push(`${refused} refused`);
            if (missing) bits.push(`${missing} unknown`);
            say(bits.join(', ') + deadNote());
            await refreshJobs();
        }

        // RT-IDLEPAINT: assigning innerHTML throws away every node the operator
        // is looking at, and the poll runs every five seconds whether anything
        // changed or not. At idle - which is where a human actually reads the
        // list, filters it and copies a filename - the markup it rebuilt was
        // byte-identical to what was already there, so each poll destroyed the
        // text selection, the hover and the scroll position inside the list, and
        // restarted the 1.6 s indeterminate sweep on rows that were merely
        // waiting (.progress-track.indeterminate .progress-fill, console.css).
        // Write only when the markup differs. The row buttons keep working
        // because their click listener sits on the list itself, not on the rows,
        // so skipping a write skips nothing about them.
        let jobsPainted = '';

        function paintJobs(list, html) {
            if (jobsPainted === html) return false;
            jobsPainted = html;
            list.innerHTML = html;
            return true;
        }

        function renderJobs(jobs) {
            allJobs = Array.isArray(jobs) ? jobs : [];
            const list = document.getElementById('jobList');
            const filter = document.getElementById('statusFilter').value || 'all';
            const query = (document.getElementById('jobSearch').value || '').trim().toLowerCase();
            syncCardStates(filter);
            const filtered = allJobs.filter(job => statusMatches(job, filter) && (!query ||
                [job.finalName, job.url, hostOf(job.url), job.errorClass, job.errorCode]
                    .some(value => String(value || '').toLowerCase().includes(query))));
            // RT-BULK: count what the filter selects, not what is drawn. The
            // sentence the button answers is "fix the recoverable ones", which is
            // a claim about all 202 failed rows, not the twenty on screen — and
            // jobLimit must not be allowed to make a bulk click quietly mean less
            // than what the operator read.
            syncRetryButton(filtered.filter(job =>
                RETRYABLE_STATUSES.includes(job.status) && job.itemId));
            // RT-SUMMARY: honest about the window. While the loaded rows are the
            // whole table the sentence is plain; once the table outgrows them it
            // says so instead of implying the list is everything.
            const windowed = summaryLive && summaryTotal > allJobs.length;
            document.getElementById('queueCount').textContent = windowed
                ? `${filtered.length} of ${allJobs.length} loaded, ${summaryTotal} in the table`
                : `${filtered.length} of ${allJobs.length} item${allJobs.length === 1 ? '' : 's'}`;
            if (!filtered.length) {
                paintJobs(list, `<div class="empty">${allJobs.length ? 'No downloads match these filters' : 'No downloads'}</div>`);
                return;
            }

            let html = '';
            for (const job of filtered.slice(0, jobLimit)) {
                const statusRaw = job.status || 'unknown';
                const statusClass = escapeHtml(statusRaw).replace(/[^a-zA-Z0-9_-]/g, '');
                const statusText = escapeHtml(statusRaw);
                const progress = job.progress === null || job.progress === undefined
                    ? null
                    : Math.max(0, Math.min(100, Number(job.progress) || 0));
                // RT-UNKNOWNBAR: a chunked origin sends no Content-Length, so a fresh
                // server-safe pull has no denominator at all. Measured 2026-12-16 on
                // the live hub: four rows downloading with bytesTotal NULL while
                // bytesDone was 142,762,124 / 38,126,776 / 24,190,900 / 36,760,016 B.
                // progress was therefore 0, the bar's own render condition failed, and
                // the row sat at "downloading" with 136 MB on the wire and no bar —
                // indistinguishable from a hang. Sweep the fill for a live row of
                // unknown size instead of hiding it; do not invent a percentage, and
                // do not sweep a terminal row (a dead 410 is not moving).
                const unknownTotal = !Number(job.bytesTotal)
                    && !TERMINAL_STATUSES.includes(job.status);
                const title = job.finalName || job.url || 'Unknown download';
                const url = job.url || '';
                const urlAttr = escapeHtml(url).replace(/"/g, '&quot;');
                const itemAttr = escapeHtml(job.itemId || '').replace(/"/g, '&quot;');
                // SMARTNAMING-2: Retry used to post only {itemId,url}, so the hub had
                // no title and named the row from its own itemId ("retry-item-…" on
                // disk, 27 measured rows). Carry the stem of the name it already earned.
                const hintAttr = escapeHtml(String(job.finalName || '').replace(/\.[A-Za-z0-9]{2,5}$/, '')).replace(/"/g, '&quot;');
                const cancelBtn = TERMINAL_STATUSES.includes(job.status)
                    ? ''
                    : `<button class="cancel-btn" type="button" data-item="${itemAttr}" aria-label="Cancel ${urlAttr}">Cancel</button>`;
                // RT-0410-stop-loss: Retry re-presents the URL the hub already
                // stored, so on a dead signed link it can only expire again
                // (measured: 158 items died on http-410, and the latest rows were
                // literally itemId "retry-retry-retry-item-…", each 410 inside 3 s).
                // The button stays — re-enqueue is still a legal move — but it says
                // what actually has to happen: re-open the page and mint a new link.
                const linkDead = linkDeadFor(job);
                // RT-CARDS2: the label has to match the click. With a recorded
                // page the button navigates there (reopenAttr); without one the
                // same click re-presents the dead URL, and "Re-open page" was a
                // promise about a page the row never had.
                const canReopen = Boolean(linkDead && job.pageUrl);
                // RT-EXPIRED: `expired` is retryable in exactly the same sense
                // `failed` is — jobs.retry_item accepts both — and the label
                // below is what makes the row honest about the verb.
                // RT-REOPEN: the label promised "Re-open page" but the click
                // re-presented the dead URL — the button performed the move the
                // label said could not work (measured: each 410 landed inside
                // 3 s of the click). When the row knows the page it came from,
                // the click now goes there. The re-arm stays for rows with no
                // recorded page: 75 of the 536 expired rows had no referer at
                // all before V18, so there is genuinely nothing to open.
                const reopenAttr = linkDead && job.pageUrl
                    ? ` data-reopen="${escapeHtml(String(job.pageUrl)).replace(/"/g, '&quot;')}"`
                    : '';
                // RT-CLONE: the clone path only ever carried url + namingHint,
                // so a re-arm that fell back to a clone dropped the hop. An
                // item that a Tor exit minted then got fetched from the home
                // line — and a CDN that binds the stream URL to the fetcher's
                // IP (Aylo's ev.phncdn hash covers ip=) answers 404 to that.
                const pageAttr = escapeHtml(String(job.pageUrl || '')).replace(/"/g, '&quot;');
                const proxyAttr = escapeHtml(String(job.proxy || '')).replace(/"/g, '&quot;');
                const retryBtn = RETRYABLE_STATUSES.includes(job.status)
                    ? `<button class="retry-btn${linkDead ? ' retry-dead-link' : ''}" type="button" ` +
                      `data-retry="${itemAttr}" data-retry-url="${urlAttr}" ` +
                      `data-retry-hint="${hintAttr}" ` +
                      `data-retry-page="${pageAttr}" data-retry-proxy="${proxyAttr}"` +
                      `${reopenAttr} ` +
                      `title="${linkDead
                          ? (canReopen
                              ? 'This URL is gone or was refused (HTTP 410, 404, 400). Click to open the page it came from and mint a fresh link; re-presenting the stored URL only gets refused again.'
                              : 'This URL is gone or was refused (HTTP 410, 404, 400) and no page was recorded for this row, so the stored URL can only be re-presented — it will be refused again.')
                          : 'Re-present this stored URL to the hub'}" ` +
                      `aria-label="${canReopen ? 'Re-open the page to mint a new link for'
                          : (linkDead ? 'Re-present the dead link for' : 'Retry')} ${urlAttr}">` +
                      `${canReopen ? 'Re-open page' : (linkDead ? 'Retry dead link' : 'Retry')}</button>`
                    : '';
                const ctrlVerb = PAUSABLE_STATUSES.includes(job.status) ? 'pause'
                    : (job.status === 'paused' ? 'resume' : '');
                const ctrlBtn = ctrlVerb
                    ? `<button class="ctrl-btn" type="button" data-cmd="${ctrlVerb}" data-item="${itemAttr}" aria-label="${ctrlVerb === 'pause' ? 'Pause' : 'Resume'} ${urlAttr}">${ctrlVerb === 'pause' ? 'Pause' : 'Resume'}</button>`
                    : '';
                // RT-PROBE: 'is it still dead?' is the question a 410 row asks
                // and the console had no way to ask it. `hub probe` put the
                // answer behind a shell; here it is one click, and the hub does
                // the fetching - so the reading is the hub's exit, not the
                // browser's, which is the only reading worth having. The cohort
                // is the retryable rows with a URL, because that is where the
                // question lives: a complete row is not waiting on a link.
                const probeBtn = (RETRYABLE_STATUSES.includes(job.status) && job.url)
                    ? `<button class="probe-btn" type="button" ` +
                      `data-probe="${urlAttr}" data-probe-item="${itemAttr}" ` +
                      `title="Ask the hub for one request against this URL, from its own exit - no download, no row, no new name" ` +
                      `aria-label="Probe ${urlAttr}">Is it dead?</button>`
                    : '';
                const details = [];

                if (job.lane) details.push(`Lane ${job.lane}`);
                // RT-PAGE: an expired row invites "Re-open page", and until the
                // hub persisted pageUrl that button had no page to name -- the
                // field existed in the protocol and died at enqueue. Showing it
                // makes the promise checkable from the row itself.
                if (job.pageUrl) details.push(`page ${hostOf(job.pageUrl)}`);
                if (job.bytesTotal || job.bytesDone) {
                    // RT-TOTAL: "691.9 MB / 0 B" was a lie of omission — the
                    // server-safe lane stored no total, so an unknown denominator
                    // printed as a zero-byte file. Say unknown, which is what it is.
                    details.push(job.bytesTotal
                        ? `${formatBytes(job.bytesDone)} / ${formatBytes(job.bytesTotal)}`
                        : `${formatBytes(job.bytesDone || 0)} / unknown`);
                }
                if (!Number(job.bytesDone) && Number(job.lastAttemptBytes) > 0) {
                    // RT-MOVED: a terminal row's bytesDone is 0 because the .part left
                    // with the row, so "0 B / 224.8 MB" cannot tell a death at the first
                    // byte from one after the whole file came through the exit. The
                    // attempt trail knows and the hub now answers lastAttemptBytes.
                    details.push(`moved ${formatBytes(job.lastAttemptBytes)}`);
                }
                if (job.engine) details.push(String(job.engine));
                // RT-LEAFMARK: the leaf is the only placement fact the row carries,
                // and the console has never shown it. The hub put 795 files in the
                // library root while routing said `(hidden)`, because the Tor leaf
                // used to depend on the client naming a proxy (jobs.py:_subdir_for,
                // RT-PROXYCOL) — so "did the exit actually change where it landed?"
                // was unreadable per row. Absent means no landed path yet, or one
                // that is not under the leaf; both are honest silences, not failures.
                if (torLanded(job.output)) details.push('Tor leaf');
                if (TERMINAL_STATUSES.includes(job.status) && formatDuration(job.durationMs)) {
                    details.push(`took ${formatDuration(job.durationMs)}`);
                }
                // RT-GENMARK: `Retry 2` below is the hub's re-arm counter (same row,
                // another run). This is the other kind — a clone that is a NEW row
                // whose ancestor is still on the table (measured 2026-12-16: 42 such
                // rows, nested to three, and until parentItem nothing said it). In a
                // twenty-row list this is what answers "did I already pull this?".
                if (job.parentItem) details.push(`retry of ${shortId(job.parentItem)}`);
                if (job.retryAttempt) details.push(`Retry ${job.retryAttempt}`);
                if (job.keyCount) details.push(`${job.keyCount} key${job.keyCount === 1 ? '' : 's'}`);
                if (job.segmentsFetched) details.push(`${job.segmentsFetched} segments${job.segmentsSource ? ` (${job.segmentsSource})` : ''}`);
                const metaText = escapeHtml(details.join(' · '));
                const badge = routeBadge(job.route, requestHint(job.request));
                const metaHtml = [badge, metaText].filter(Boolean).join('');
                // RT-SCAR: on a complete row the error fields are a scar, not a
                // verdict — 35 of 430 live complete rows still carry one from before
                // jobs.complete_item started clearing them (31 bad-request/http-416,
                // 3 engine-missing, 1 hub-offline), which rendered a green row as
                // "no widepipe engine configured for video/*". The trail is where a
                // finished row's history lives; the chip speaks only for a status the
                // error still explains.
                const error = job.status === 'complete' ? ''
                    : [job.errorClass, job.errorCode].filter(Boolean).join(': ');
                const output = job.output || '';
                // RT-TRIES: "Retry 3" on a row says a counter; the trail says what
                // those tries were. The button is on every row with an id — the
                // first try's duration and reason are worth as much as the third's
                // — and it carries no number, because the row cannot know how many
                // tries the hub recorded without asking it.
                const historyBtn = job.itemId
                    ? `<button class="history-btn" type="button" data-history="${itemAttr}" ` +
                      `aria-expanded="${historyOpen.has(job.itemId) ? 'true' : 'false'}" ` +
                      `title="Show every try this download had, with time taken and reason" ` +
                      `aria-label="Show attempts for ${urlAttr}">tries</button>`
                    : '';
                // RT-CURL: cmd when the hub can say what it sent, url when it
                // cannot. The label is the answer to "is this replayable?" before
                // the operator clicks, and it is why the button is not one icon:
                // 1035 of 1037 rows were unstamped when RT-STAMP landed, and a
                // row that offers a curl it cannot build is a lie of affordance.
                // The discriminator is the stamp, not the command — curlLine
                // answers a curl for any URL, so keying the label off it would
                // label every row "copy cmd" and say nothing.
                const replayCmd = curlLine(job);
                const stamped = Boolean(parsedRequest(job));
                const copyText = stamped ? replayCmd : url;
                const copyBtn = copyText
                    ? `<button class="copy-btn" type="button" ` +
                      `data-copy="${escapeHtml(copyText).replace(/"/g, '&quot;')}" ` +
                      `title="${stamped
                          ? 'Copy the curl that repeats this request, with the User-Agent and Referer the hub actually sent'
                          : 'Copy this URL — the hub recorded no request headers for this row, so there is nothing to replay'}" ` +
                      `aria-label="Copy ${stamped ? 'the replay command for' : 'the URL of'} ${urlAttr}">` +
                      `${stamped ? 'copy cmd' : 'copy url'}</button>`
                    : '';
                const historyPanel = job.itemId && historyOpen.has(job.itemId)
                    ? `<div class="job-history"><div class="job-history-title">Attempts</div>` +
                      `${(historyLines.get(job.itemId) || ['asking the hub…'])
                          .map(line => `<div class="job-history-line">${escapeHtml(line)}</div>`)
                          .join('')}</div>`
                    : '';
                html += `
                    <article class="job ${statusClass}">
                        <div class="job-info">
                            <div class="job-title" title="${escapeHtml(title).replace(/"/g, '&quot;')}">${escapeHtml(title)}</div>
                            <div class="job-url" title="${urlAttr}">${escapeHtml(url || hostOf(title))}</div>
                            <div class="job-status ${statusClass}">${statusText} ${progress > 0 ? `(${progress}%)` : ''}</div>
                            ${metaHtml ? `<div class="job-meta">${metaHtml}</div>` : ''}
                            ${error ? `<div class="job-error">${escapeHtml(error)}</div>` : ''}
                            ${output ? `<div class="job-path">${escapeHtml(output)}</div>` : ''}
                            ${historyPanel}
                        </div>
                        <div class="job-actions">${historyBtn}${copyBtn}${retryBtn}${probeBtn}${ctrlBtn}${cancelBtn}
                            <span class="probe-out" id="probe-${itemAttr}">${escapeHtml(probeAnswers[job.itemId] || '')}</span></div>
                        ${progress > 0 && progress < 100 ? `<div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><div class="progress-fill" style="width: ${progress}%"></div></div>` : (unknownTotal ? `<div class="progress-track indeterminate" role="progressbar" aria-label="size unknown"><div class="progress-fill"></div></div>` : '')}
                    </article>
                `;
            }
            if (filtered.length > jobLimit) {
                html += `<button class="show-more" type="button">Show ${Math.min(20, filtered.length - jobLimit)} more (${filtered.length - jobLimit} remaining)</button>`;
            }
            paintJobs(list, html);
        }

        function escapeHtml(text) {
            const div = document.createElement('div');
            div.textContent = text;
            return div.innerHTML;
        }

        // RT-DISPENSE: the button that turns /next from a rumour into a caller.
        // /next answered since RT-PRESENT with exactly zero callers -- presentedAt
        // was NULL in all 1226 live rows -- so the "At browser" card had never
        // read anything but zero and the dispense's whole promise (the next ask
        // moves forward instead of handing out the same stale three) had never
        // been exercised by any client. This is that client, at the size the
        // operator asked for: three URLs per click, because 178 stored links must
        // not become 178 windows, and a browser pass is the only thing in this
        // system that can mint the signed link a queued URL is waiting for.
        //
        // The windows open BEFORE the request. Chrome's user activation is
        // transient and one-shot and an `await fetch` spends it, so the second and
        // third window.open of a loop is exactly what popup blocking eats: blank
        // tabs now, URLs when the hub answers, extras closed again.
        const PRESENT_BATCH = 3;

        function sayPresent(text) {
            const state = document.getElementById('presentState');
            if (state) state.textContent = text;
        }

        async function presentNext() {
            const button = document.getElementById('presentNext');
            const tabs = [];
            let noBrowser = false;
            for (let i = 0; i < PRESENT_BATCH; i += 1) {
                if (typeof window === 'undefined' || !window || typeof window.open !== 'function') {
                    noBrowser = true;
                    break;
                }
                // null is popup blocking, not an error: the count says so later.
                // No 'noopener' here either: it returns null even on success, and
                // these handles are what later point each blank tab at the real
                // URL and close the spares — drop them to null and the tabs open
                // blank and stay blank while every one is counted as blocked.
                tabs.push(window.open('about:blank', '_blank'));
            }
            if (noBrowser) {
                sayPresent('this browser cannot open tabs');
                return;
            }
            const closeFrom = (index) => {
                for (let i = index; i < tabs.length; i += 1) {
                    const tab = tabs[i];
                    if (tab && typeof tab.close === 'function') tab.close();
                }
            };
            if (button) button.disabled = true;
            let response = null;
            try {
                response = await hubPost('/next', { limit: PRESENT_BATCH, browser: 'chrome' });
            } finally {
                if (button) button.disabled = false;
            }
            if (response === null) {
                closeFrom(0);
                sayPresent('hub not listening');
                return;
            }
            if (response.status === 404 || response.status === 405) {
                closeFrom(0);
                sayPresent('this hub has no /next - restart it');
                return;
            }
            if (!response.ok) {
                closeFrom(0);
                sayPresent(`refused (${response.status})`);
                return;
            }
            let reply = {};
            try { reply = await response.json(); } catch (error) { reply = {}; }
            const items = (reply && reply.items) || [];
            if (!items.length) {
                // Nothing waiting is not the same sentence as a dead hub, and the
                // lease count belongs here: "nothing waiting" next to "2 leases
                // expired" means the browser took them and never opened them.
                closeFrom(0);
                sayPresent(reply.reclaimed
                    ? `nothing waiting · ${reply.reclaimed} lease expired`
                    : 'nothing waiting for this browser');
                await refreshJobs();
                return;
            }
            let landed = 0;
            let blocked = 0;
            items.forEach((item, index) => {
                const url = item && item.url;
                if (!url) return;
                const tab = tabs[index];
                if (!tab) { blocked += 1; return; }
                if (tab.location) tab.location.href = url;
                landed += 1;
            });
            closeFrom(items.length);
            const bits = [];
            bits.push(landed ? `opened ${landed}` : 'opened none');
            if (blocked) bits.push(`${blocked} blocked`);
            if (reply.waiting !== null && reply.waiting !== undefined) bits.push(`${reply.waiting} still waiting`);
            if (reply.reclaimed) bits.push(`${reply.reclaimed} lease expired`);
            sayPresent(bits.join(' · '));
            await refreshJobs();
        }

        async function connectEvents() {
            if (eventSource) {
                eventSource.close();
            }

            // RT-008: mint a short-lived single-use ticket so the bearer token
            // stays out of the EventSource URL (and out of logs/history). The
            // POST carries it in the Authorization header, which EventSource
            // cannot do. Fall back to ?token= only if minting fails, so an old
            // hub or a transient error does not cut the stream off.
            let url = `${HUB_URL}/events${authQuery()}`;
            if (token) {
                try {
                    const res = await fetch(`${HUB_URL}/events-ticket`, {
                        method: 'POST',
                        headers: { authorization: `Bearer ${token}` },
                    });
                    if (res.ok) {
                        const body = await res.json();
                        if (body && body.ticket) {
                            url = `${HUB_URL}/events?ticket=${encodeURIComponent(body.ticket)}`;
                        }
                    }
                } catch (e) {
                    // fall through to the ?token= fallback below
                }
            }
            eventSource = new EventSource(url);
            eventSource.onopen = () => updateStatus(true);
            // RT-008: the ticket is single-use, and EventSource's native retry
            // reuses the dead URL. Close and re-mint on a delay instead; the
            // ?token= fallback made native retries harmless, the ticket is not.
            eventSource.onerror = () => {
                updateStatus(false);
                if (retryTimer) clearTimeout(retryTimer);
                retryTimer = setTimeout(() => { retryTimer = null; connectEvents(); }, 3000);
            };
            eventSource.onmessage = (event) => {
                try {
                    const data = JSON.parse(event.data);
                    if (data.type === 'status') {
                        refreshJobs(true);
                    } else if (data.type === 'progress') {
                        scheduleJobsRefresh();
                    }
                } catch (e) {
                    console.error('Event parse error:', e);
                }
            };
        }

        let jobsRefreshInFlight = false;
        let jobsRefreshQueued = false;
        let jobsRefreshPromise = null;
        let jobsProgressTimer = null;

        function refreshJobs(force = false) {
            if (jobsRefreshInFlight) {
                if (force) jobsRefreshQueued = true;
                return jobsRefreshPromise;
            }
            jobsRefreshInFlight = true;
            jobsRefreshPromise = refreshJobsNow().finally(() => {
                jobsRefreshInFlight = false;
                jobsRefreshPromise = null;
                if (jobsRefreshQueued) {
                    jobsRefreshQueued = false;
                    refreshJobs(true);
                }
            });
            return jobsRefreshPromise;
        }

        function scheduleJobsRefresh() {
            if (jobsProgressTimer !== null) return;
            jobsProgressTimer = setTimeout(() => {
                jobsProgressTimer = null;
                refreshJobs(true);
            }, 250);
        }

        async function refreshJobsNow() {
            try {
                // M-08: the query-string token is the SSE lane's route only; the
                // fetch lane carries the header like every other API caller.
                const filterActive = (document.getElementById('statusFilter').value || 'all') !== 'all'
                    || Boolean((document.getElementById('jobSearch').value || '').trim());
                const limit = summaryLive && !filterActive ? Math.max(20, jobLimit) : 0;
                const endpoint = `${HUB_URL}/api/jobs${limit ? `?limit=${limit}` : ''}`;
                const response = await fetch(endpoint, {
                    headers: token ? { authorization: `Bearer ${token}` } : {}
                });
                if (response.status === 401 || response.status === 403) {
                    showTokenBar('token required');
                    updateStatus(false);
                    return;
                }
                if (response.ok) {
                    const jobs = await response.json();
                    renderJobs(jobs);

                    // Calculate stats
                    let queued = 0, toPresent = 0, atBrowser = 0,
                        downloading = 0, complete = 0, failed = 0, stopped = 0,
                        expired = 0, received = 0;
                    // RT-CARDS: the rows behind three of the cards, kept so the
                    // card can name its own biggest cause / oldest waiter.
                    const failedRows = [], expiredRows = [], waitingRows = [];
                    for (const job of jobs) {
                        received += Math.max(0, Number(job.bytesDone) || 0);
                        switch (job.status) {
                            case 'queued':
                                queued++;
                                // RT-PRESENT: a queued URL with no presentedAt has
                                // never been handed to a browser; one with it is out
                                // there waiting for a mint to come back.
                                if (job.presentedAt) { atBrowser++; } else { toPresent++; waitingRows.push(job); }
                                break;
                            case 'downloading': downloading++; break;
                            case 'complete': complete++; break;
                            case 'failed': failed++; failedRows.push(job); break;
                            // RT-EXPIRED: a dead signed link used to land in
                            // `failed`, so the Failed card mixed two different
                            // operator actions — "retry it" and "go get a new
                            // link". It now has its own card.
                            case 'expired': expired++; expiredRows.push(job); break;
                            default:
                                if (STOPPED_STATUSES.includes(job.status)) {
                                    stopped++;
                                }
                                break;
                        }
                    }
                    if (!summaryLive) {
                        // RT-PANELORDER: the why-line is not a summary-only
                        // luxury. This branch is what an older hub with no
                        // /api/summary gets, and it already holds the three
                        // counts the sentence needs, so the line is drawn from
                        // the rows in hand instead of staying blank.
                        updateStats({ queued, toPresent, atBrowser, downloading, complete,
                                      failed, expired, stopped, received,
                                      failedRows, expiredRows, waitingRows,
                                      why: whyLine(downloading, toPresent, atBrowser) });
                    }
                    document.getElementById('lastUpdated').textContent =
                        `Updated ${new Date().toLocaleTimeString()}`;
                    await Promise.allSettled([refreshHealth(), refreshLaneLearning(jobs),
                        refreshHostRates()]);
                }
            } catch (e) {
                console.error('Failed to refresh jobs:', e);
            }
        }

        // Per-row cancel and retry, by delegation so re-renders never orphan
        // a listener.
        document.getElementById('jobList').addEventListener('click', async (event) => {
            const target = event.target;
            if (target && target.classList && target.classList.contains('show-more')) {
                jobLimit += 20;
                refreshJobs();
                return;
            }
            // RT-TRIES: the trail is a read, so it never disables the row's other
            // controls and it never re-renders the whole queue except through
            // showAttempts()'s own repaint.
            const historyBtn = target && target.closest ? target.closest('.history-btn') : null;
            if (historyBtn && historyBtn.dataset) {
                await showAttempts(historyBtn.dataset.history);
                return;
            }
            // RT-CURL: a copy is a read of the row, so it takes no hub call and
            // no repaint. The 5 s poll resets the label back to "copy cmd"/
            // "copy url" on its own, which is why nothing here resets it: a
            // button that stays "copied" forever is a claim about the clipboard
            // that stopped being true the moment the operator copied something
            // else, and the row cannot know about that.
            const copy = target && target.closest ? target.closest('.copy-btn') : null;
            if (copy && copy.dataset && copy.dataset.copy) {
                const copied = await copyToClipboard(copy.dataset.copy);
                copy.textContent = copied ? 'copied' : 'copy failed';
                if (!copied) {
                    copy.title = 'The browser refused the clipboard — select the URL below the title and copy it by hand';
                }
                return;
            }
            const probe = target && target.closest ? target.closest('.probe-btn') : null;
            if (probe && probe.dataset && probe.dataset.probe) {
                await probeRow(probe);
                return;
            }

            const retry = target && target.closest ? target.closest('.retry-btn') : null;
            if (retry && retry.dataset && retry.dataset.retryUrl) {
                retry.disabled = true;
                // RT-REOPEN: a dead signed link with a recorded page opens that
                // page instead of re-presenting a URL that is already gone. No
                // hub call at all: the row stays honestly `expired` and the
                // operator mints a live link from the page. window.open returns
                // null when the popup is blocked, which is worth saying.
                const reopenUrl = retry.dataset.reopen;
                if (reopenUrl) {
                    const canOpen = typeof window !== 'undefined' && window
                        && typeof window.open === 'function';
                    // No 'noopener' in the features string on purpose: it makes
                    // window.open return null even when the tab opened, which is
                    // indistinguishable from popup blocking, and this row's whole
                    // message rests on that return value. The opener link the flag
                    // was here to cut is severed by hand instead.
                    let opened = canOpen ? window.open(reopenUrl, '_blank') : null;
                    if (opened) { try { opened.opener = null; } catch (ignored) { /* cross-origin: fine */ } }
                    retry.textContent = opened ? 'opened' : 'popup blocked';
                    retry.title = opened
                        ? `Opened ${reopenUrl} — mint a fresh link there, then enqueue it`
                        : 'The browser blocked the new tab; copy the page URL from the row details';
                    retry.disabled = false;
                    return;
                }
                // RT-RETRY: the hub has always had a verb that re-arms the row
                // in place; see the comment below for why the clone was wrong.
                const rearm = await hubPost('/command', { type: 'retry', itemId: retry.dataset.retry });
                if (rearm && !rearm.ok && rearm.status !== 401 && rearm.status !== 403) {
                    await hubPost('/enqueue', {
                        jobId: `console-retry-${Date.now()}`,
                        items: [{
                            itemId: `retry-${retry.dataset.retry}-${Date.now()}`,
                            // RT-LINEAGE: the ancestor is in the id string and
                            // nowhere else, which is why `hub attempts` on the
                            // fourth generation could not name the first. Name it
                            // as a field so the trail survives any future change
                            // to how the id is spelled.
                            parentItem: retry.dataset.retry || undefined,
                            url: retry.dataset.retryUrl,
                            namingHint: retry.dataset.retryHint || undefined,
                            // RT-CLONE: the clone inherits the row's context, not
                            // just its name and URL — otherwise the hop flips and
                            // the page identity is lost a second time.
                            referer: retry.dataset.retryPage || undefined,
                            pageUrl: retry.dataset.retryPage || undefined,
                            proxy: retry.dataset.retryProxy || undefined
                        }],
                        source: 'console'
                    });
                }
                if (rearm === null) {
                    // The hub is down: leave the button live, the row is still there.
                    retry.disabled = false;
                }
                await refreshJobs();
                return;
            }
            const command = target && target.closest ? target.closest('.ctrl-btn') : null;
            if (command && command.dataset && command.dataset.cmd && command.dataset.item) {
                command.disabled = true;
                const response = await hubPost('/command', {
                    type: command.dataset.cmd, itemId: command.dataset.item
                });
                if (response === null) {
                    command.disabled = false;
                }
                await refreshJobs();
                return;
            }
            const button = target && target.closest ? target.closest('.cancel-btn') : null;
            if (!button || !button.dataset || !button.dataset.item) {
                return;
            }
            button.disabled = true;
            const response = await hubPost('/cancel', { itemId: button.dataset.item });
            if (response === null) {
                button.disabled = false;
            }
            await refreshJobs();
        });

        // The enqueue box: one URL, one job. The hub owns the lane decision;
        // the console only asks.
        const enqueueInput = document.getElementById('enqueueUrl');
        const enqueueButton = document.getElementById('enqueueGo');
        const enqueueState = document.getElementById('enqueueState');
        async function enqueueFromConsole() {
            const url = (enqueueInput.value || '').trim();
            if (!/^https?:\/\//i.test(url)) {
                enqueueState.textContent = 'needs an http(s) URL';
                return;
            }
            enqueueButton.disabled = true;
            try {
                const jobId = `console-${Date.now()}`;
                const itemId = `item-${Date.now()}`;
                const response = await fetch(`${HUB_URL}/enqueue`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        ...(token ? { authorization: `Bearer ${token}` } : {})
                    },
                    body: JSON.stringify({ jobId, items: [{ itemId, url }], source: 'console' })
                });
                if (response.status === 401 || response.status === 403) {
                    showTokenBar('token required');
                    enqueueState.textContent = 'token required';
                    return;
                }
                enqueueState.textContent = response.ok ? 'accepted' : `refused (${response.status})`;
                await refreshJobs();
            } finally {
                enqueueButton.disabled = false;
            }
        }
        enqueueButton.addEventListener('click', enqueueFromConsole);
        enqueueInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') enqueueFromConsole();
        });

        // Crawl plans: a named batch of targets. Stage creates the items paused
        // (they show in Downloads, spend nothing), Release hands them to the
        // worker pool. Counts read from the items themselves.
        const planName = document.getElementById('planName');
        const planTargets = document.getElementById('planTargets');
        const planCreate = document.getElementById('planCreate');
        const planState = document.getElementById('planState');
        const planList = document.getElementById('planList');

        async function plansApi(path, method = 'GET', body) {
            const response = await fetch(`${HUB_URL}${path}`, {
                method,
                headers: {
                    'content-type': 'application/json',
                    ...(token ? { authorization: `Bearer ${token}` } : {})
                },
                ...(body ? { body: JSON.stringify(body) } : {})
            });
            if (response.status === 401 || response.status === 403) {
                showTokenBar('token required');
                return null;
            }
            return response;
        }

        function planCountsLine(counts) {
            const bits = [`${counts.total || 0} targets`];
            if (counts.paused) bits.push(`${counts.paused} staged`);
            if (counts.queued) bits.push(`${counts.queued} queued`);
            if (counts.active) bits.push(`${counts.active} active`);
            if (counts.complete) bits.push(`${counts.complete} done`);
            if (counts.failed) bits.push(`${counts.failed} failed`);
            if (counts.stopped) bits.push(`${counts.stopped} stopped`);
            return bits.join(' · ');
        }

        async function refreshPlans() {
            const response = await plansApi('/plans');
            if (!response || !response.ok) return;
            const data = await response.json();
            const plans = data.plans || [];
            planList.textContent = '';
            if (!plans.length) {
                const empty = document.createElement('div');
                empty.className = 'empty compact';
                empty.textContent = 'No plans yet';
                planList.append(empty);
                return;
            }
            for (const plan of plans) {
                const row = document.createElement('div');
                row.className = 'plan';
                const info = document.createElement('div');
                info.className = 'plan-info';
                const title = document.createElement('div');
                title.className = 'plan-title';
                title.textContent = plan.name;
                const meta = document.createElement('div');
                meta.className = 'plan-meta';
                meta.textContent = planCountsLine(plan.counts || {});
                info.append(title, meta);
                const badge = document.createElement('span');
                badge.className = `plan-badge ${plan.status}`;
                badge.textContent = plan.status;
                row.append(info, badge);
                const actions = document.createElement('div');
                actions.className = 'plan-actions';
                const buttonFor = (label, className, action) => {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = className;
                    button.textContent = label;
                    button.addEventListener('click', () => planAction(plan.planId, action));
                    return button;
                };
                if (plan.status === 'draft') actions.append(buttonFor('Stage', 'retry-btn', 'stage'));
                if (plan.status === 'staged') actions.append(buttonFor('Release', 'ctrl-btn', 'release'));
                if (plan.status !== 'cancelled') actions.append(buttonFor('Cancel', 'cancel-btn', 'cancel'));
                row.append(actions);
                planList.append(row);
            }
        }

        async function planAction(planId, action) {
            planState.textContent = `${action}…`;
            const response = await plansApi(`/plans/${encodeURIComponent(planId)}/${action}`, 'POST');
            planState.textContent = response && response.ok ? `${action} done` : 'refused';
            await refreshPlans();
        }

        async function createPlan() {
            const name = (planName.value || '').trim();
            const targets = (planTargets.value || '')
                .split('\n')
                .map((line) => line.split('|')[0].trim())
                .filter(Boolean);
            if (!name || !targets.length) {
                planState.textContent = 'needs a name and at least one URL';
                return;
            }
            planCreate.disabled = true;
            try {
                const response = await plansApi('/plans', 'POST', { name, targets });
                if (response && response.ok) {
                    planState.textContent = `plan created (${targets.length} targets)`;
                    planName.value = '';
                    planTargets.value = '';
                    await refreshPlans();
                } else {
                    planState.textContent = response ? `refused (${response.status})` : 'token required';
                }
            } finally {
                planCreate.disabled = false;
            }
        }

        planCreate.addEventListener('click', createPlan);

        // Pre-verified sites: the catalog comes from the hub (adapters.json +
        // the mass-gif-pull methods). Click a site, fill its parameters, and
        // discovery turns what the adapter finds into a draft plan — review it,
        // Stage holds the items paused, Release hands them to the worker pool.
        const siteChips = document.getElementById('siteChips');
        const siteForm = document.getElementById('siteForm');
        const surveyedList = document.getElementById('surveyedList');
        let siteCatalogLoaded = false;

        async function loadSites() {
            if (siteCatalogLoaded) return;
            const response = await plansApi('/sites');
            if (!response || !response.ok) return;
            const data = await response.json();
            const sites = data.sites || [];
            if (!sites.length) return;
            siteCatalogLoaded = true;
            siteChips.textContent = '';
            for (const site of sites) {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'site-chip';
                chip.textContent = site.name;
                chip.title = site.yields;
                chip.addEventListener('click', () => openSiteForm(site));
                siteChips.append(chip);
            }
            for (const row of data.surveyed || []) {
                const div = document.createElement('div');
                div.className = 'surveyed-row';
                const strong = document.createElement('strong');
                strong.textContent = `${row.name} (${row.tier})`;
                div.append(strong, document.createTextNode(` — ${row.yields}`));
                surveyedList.append(div);
            }
        }

        function openSiteForm(site) {
            siteForm.textContent = '';
            siteForm.classList.remove('hidden');
            const intro = document.createElement('div');
            intro.className = 'site-form-intro muted';
            intro.textContent = `${site.name}: ${site.yields}`;
            siteForm.append(intro);
            const fields = {};
            for (const [key, spec] of Object.entries(site.params || {})) {
                const row = document.createElement('label');
                row.className = 'site-field';
                const label = document.createElement('span');
                label.textContent = spec.label || key;
                row.append(label);
                let input;
                if (spec.type === 'int') {
                    input = document.createElement('input');
                    input.type = 'number';
                    input.min = String(spec.min);
                    input.max = String(spec.max);
                    input.value = String(spec.default !== undefined ? spec.default : spec.min);
                } else if (spec.type === 'bool') {
                    input = document.createElement('input');
                    input.type = 'checkbox';
                    input.checked = !!spec.default;
                } else if (spec.type === 'choice') {
                    input = document.createElement('select');
                    for (const choice of spec.choices || []) {
                        const option = document.createElement('option');
                        option.value = choice;
                        option.textContent = choice;
                        if (choice === (spec.default !== undefined ? spec.default : '')) option.selected = true;
                        input.append(option);
                    }
                } else {
                    input = document.createElement('textarea');
                    input.rows = 2;
                    input.placeholder = 'One per line';
                    if (Array.isArray(spec.default) && spec.default.length) input.value = spec.default.join('\n');
                }
                row.append(input);
                if (spec.hint) {
                    const hint = document.createElement('small');
                    hint.className = 'muted';
                    hint.textContent = spec.hint;
                    row.append(hint);
                }
                siteForm.append(row);
                fields[key] = { spec, input };
            }
            const actions = document.createElement('div');
            actions.className = 'site-form-actions';
            const go = document.createElement('button');
            go.type = 'button';
            go.className = 'retry-btn';
            go.textContent = 'Discover & create plan';
            go.addEventListener('click', () => createSitePlan(site, fields, go));
            const close = document.createElement('button');
            close.type = 'button';
            close.textContent = 'Close';
            close.addEventListener('click', () => { siteForm.classList.add('hidden'); siteForm.textContent = ''; });
            actions.append(go, close);
            siteForm.append(actions);
        }

        async function createSitePlan(site, fields, button) {
            const params = {};
            for (const [key, entry] of Object.entries(fields)) {
                const spec = entry.spec;
                const input = entry.input;
                if (spec.type === 'int') params[key] = Number(input.value) || Number(spec.default) || Number(spec.min);
                else if (spec.type === 'bool') params[key] = input.checked;
                else if (spec.type === 'choice') params[key] = input.value;
                else params[key] = input.value.split('\n').map((line) => line.trim()).filter(Boolean);
            }
            button.disabled = true;
            planState.textContent = `Discovering ${site.name}… this can take a minute`;
            try {
                const response = await plansApi('/plans/site', 'POST', { site: site.id, params });
                if (response && response.ok) {
                    const data = await response.json();
                    planState.textContent = `plan created — ${data.discovered} items discovered. Review it below, then Stage.`;
                    siteForm.classList.add('hidden');
                    siteForm.textContent = '';
                    await refreshPlans();
                } else {
                    let detail = response ? `refused (${response.status})` : 'token required';
                    if (response && !response.ok) {
                        try {
                            const body = await response.json();
                            if (body && body.code) detail = `${body.code}`;
                        } catch { /* keep the status line */ }
                    }
                    planState.textContent = detail;
                }
            } finally {
                button.disabled = false;
            }
        }

        document.getElementById('tokenSave').addEventListener('click', saveToken);
        document.getElementById('tokenInput').addEventListener('keydown', (event) => {
            if (event.key === 'Enter') saveToken();
        });

        const fontSmallerButton = document.getElementById('fontSmaller');
        const fontLargerButton = document.getElementById('fontLarger');
        if (fontSmallerButton) {
            fontSmallerButton.addEventListener('click', () => shiftUiScale(-UI_SCALE_STEP));
        }
        if (fontLargerButton) {
            fontLargerButton.addEventListener('click', () => shiftUiScale(UI_SCALE_STEP));
        }
        applyUiScale(storedUiScale());

        const jobSearch = document.getElementById('jobSearch');
        const statusFilter = document.getElementById('statusFilter');
        // RT-FILTERMEM: a reload is not a reason to forget the question. The default
        // view is "everything, newest 20", so an operator who has narrowed 650 rows to
        // Failed and presses F5 was landing back on the wide view with an empty search
        // box — three controls, all three forgotten, on the one page where the operator
        // spends every minute. The token already lives in localStorage for the same
        // reason; so does the UI scale.
        const FILTER_KEYS = {
            jobSearch: 'hubFilterJobSearch',
            statusFilter: 'hubFilterStatus',
            laneFilter: 'hubFilterLane'
        };
        function storedFilter(key) {
            try {
                return localStorage.getItem(key) || '';
            } catch (error) {
                return '';
            }
        }
        function rememberFilter(id, value) {
            const key = FILTER_KEYS[id];
            if (!key) return;
            try {
                const text = String(value || '').trim();
                if (text) localStorage.setItem(key, text);
                else if (localStorage.removeItem) localStorage.removeItem(key);
            } catch (error) {
                // Storage unavailable (private mode, quota): the filter still works for
                // this visit, which is the honest degraded case, not an error to show.
            }
        }
        function restoreFilters() {
            const search = storedFilter(FILTER_KEYS.jobSearch);
            if (search) jobSearch.value = search;
            const laneBox = document.getElementById('laneFilter');
            const lane = storedFilter(FILTER_KEYS.laneFilter);
            if (laneBox && lane) laneBox.value = lane;
            const status = storedFilter(FILTER_KEYS.statusFilter);
            // A <select> silently keeps `value === ''` when it is handed a word it does
            // not carry, which would render an empty list and read as "the hub has
            // nothing". Only restore an option the shell still offers.
            if (status && status !== 'all'
                && Array.prototype.some.call(statusFilter.options || [],
                    (option) => option.value === status)) {
                statusFilter.value = status;
            }
        }
        restoreFilters();
        jobSearch.addEventListener('input', () => {
            rememberFilter('jobSearch', jobSearch.value);
            jobLimit = 20;
            renderJobs(allJobs);
        });
        statusFilter.addEventListener('change', () => {
            rememberFilter('statusFilter', statusFilter.value);
            jobLimit = 20;
            renderJobs(allJobs);
        });
        // RT-BULK: the bulk verb follows the filter, so it needs no refresh of its
        // own — renderJobs re-labels and re-arms the button on every search
        // keystroke and every stat-card click, from the same filtered set.
        const retryVisibleButton = document.getElementById('retryVisible');
        if (retryVisibleButton && retryVisibleButton.addEventListener) {
            retryVisibleButton.addEventListener('click', retryVisible);
        }
        // RT-CARDS: pressing a card IS choosing its value in the dropdown, not a
        // second filter that has to be reconciled with the first. Bound once, on
        // the container, so re-renders never orphan it. Pressing the already-
        // pressed card returns to All statuses — the operator needs an undo that
        // does not require finding the select in the header.
        const statCards = document.getElementById('statCards');
        if (statCards && statCards.addEventListener) {
            statCards.addEventListener('click', (event) => {
                const target = event && event.target;
                const card = target && target.closest ? target.closest('.stat-card') : null;
                if (!card || !card.dataset || !card.dataset.filter) return;
                statusFilter.value = (card.dataset.filter === statusFilter.value)
                    ? 'all' : card.dataset.filter;
                rememberFilter('statusFilter', statusFilter.value);
                jobLimit = 20;
                renderJobs(allJobs);
            });
        }
        const presentButton = document.getElementById('presentNext');
        if (presentButton && presentButton.addEventListener) {
            presentButton.addEventListener('click', presentNext);
        }

        document.getElementById('refreshNow').addEventListener('click', () => {
            refreshSummary(); refreshJobs(); refreshPlans();
        });

        if (!token) showTokenBar('paste the token to see the queue');

        // Initial load
        connectEvents();
        refreshSummary();
        refreshJobs();
        refreshPlans();
        loadSites();

        // Periodic refresh
        setInterval(() => { refreshSummary(); refreshJobs(); refreshPlans(); }, 5000);
