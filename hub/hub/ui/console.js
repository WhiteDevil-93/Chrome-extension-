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

        function saveToken() {
            const value = document.getElementById('tokenInput').value.trim();
            if (!value) return;
            token = value;
            localStorage.setItem('hubToken', value);
            document.getElementById('tokenBar').hidden = true;
            connectEvents();
            refreshJobs();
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

        function updateStats(data) {
            document.getElementById('statQueued').textContent = data.queued || 0;
            document.getElementById('statDownloading').textContent = data.downloading || 0;
            document.getElementById('statComplete').textContent = data.complete || 0;
            document.getElementById('statFailed').textContent = data.failed || 0;
            const stopped = document.getElementById('statStopped');
            if (stopped) {
                stopped.textContent = data.stopped || 0;
            }
        }

        // The statuses a settled row can be in: nothing left to cancel.
        const TERMINAL_STATUSES = ['complete', 'failed', 'cancelled', 'skipped'];
        // The rows a pause verb bites: moving and waiting.
        const PAUSABLE_STATUSES = ['queued', 'downloading'];
        // Held states the Stopped card sums: nothing in flight, nothing settled.
        const STOPPED_STATUSES = ['cancelled', 'skipped', 'paused'];
        let jobLimit = 20;

        function renderJobs(jobs) {
            const list = document.getElementById('jobList');
            if (!jobs || jobs.length === 0) {
                list.innerHTML = '<div class="empty">No downloads</div>';
                return;
            }

            let html = '';
            for (const job of jobs.slice(0, jobLimit)) {
                // M-39: status is server-supplied text interpolated into a class
                // attribute and a text node. escapeHtml covers < & > but not
                // quotes, so the class gets a token-safe strip and the text node
                // gets the escaped form.
                const statusRaw = job.status || 'unknown';
                const statusClass = escapeHtml(statusRaw).replace(/[^a-zA-Z0-9_-]/g, '');
                const statusText = escapeHtml(statusRaw);
                const progress = job.progress || 0;
                // The console can drive, not only watch: a live row carries its
                // cancel, a settled row carries nothing to cancel.
                const cancelBtn = TERMINAL_STATUSES.includes(job.status)
                    ? ''
                    : `<button class="cancel-btn" type="button" `
                      + `data-item="${escapeHtml(job.itemId || '').replace(/"/g, '&quot;')}" aria-label="Cancel ${escapeHtml(job.url || 'download').replace(/"/g, '&quot;')}">Cancel</button>`;
                // A failed row is not a verdict: retry re-enqueues the same URL
                // under a fresh job, because the hub dedupes per (job, item).
                const retryBtn = (job.status === 'failed' || job.status === 'skipped')
                    ? `<button class="retry-btn" type="button" `
                      + `data-retry="${escapeHtml(job.itemId || '').replace(/"/g, '&quot;')}" `
                      + `data-retry-url="${escapeHtml(job.url || '').replace(/"/g, '&quot;')}" aria-label="Retry ${escapeHtml(job.url || 'download').replace(/"/g, '&quot;')}">Retry</button>`
                    : '';
                // The queue breathes from the console too: a running row can be
                // paused, a held one resumed, through /command's item verbs.
                const ctrlVerb = PAUSABLE_STATUSES.includes(job.status) ? 'pause'
                    : (job.status === 'paused' ? 'resume' : '');
                const ctrlBtn = ctrlVerb
                    ? `<button class="ctrl-btn" type="button" data-cmd="${ctrlVerb}" `
                      + `data-item="${escapeHtml(job.itemId || '').replace(/"/g, '&quot;')}" aria-label="${ctrlVerb === 'pause' ? 'Pause' : 'Resume'} ${escapeHtml(job.url || 'download').replace(/"/g, '&quot;')}">`
                      + `${ctrlVerb === 'pause' ? 'Pause' : 'Resume'}</button>`
                    : '';
                html += `
                    <div class="job ${statusClass}">
                        <div class="job-info">
                            <div class="job-url">${escapeHtml(job.url || 'Unknown')}</div>
                            <div class="job-status ${statusClass}">${statusText} ${progress > 0 ? `(${progress}%)` : ''}</div>
                        </div>
                        ${progress > 0 && progress < 100 ? `<div class="progress-bar"><div class="progress-fill" style="width: ${progress}%"></div></div>` : ''}
                        ${retryBtn}
                        ${ctrlBtn}
                        ${cancelBtn}
                    </div>
                `;
            }
            if (jobs.length > jobLimit) {
                html += `<button class="show-more" type="button">Show ${Math.min(20, jobs.length - jobLimit)} more (${jobs.length - jobLimit} remaining)</button>`;
            }
            list.innerHTML = html;
        }

        function escapeHtml(text) {
            const div = document.createElement('div');
            div.textContent = text;
            return div.innerHTML;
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
                        refreshJobs();
                    }
                } catch (e) {
                    console.error('Event parse error:', e);
                }
            };
        }

        async function refreshJobs() {
            try {
                // M-08: the query-string token is the SSE lane's route only; the
                // fetch lane carries the header like every other API caller.
                const response = await fetch(`${HUB_URL}/api/jobs`, {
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
                    let queued = 0, downloading = 0, complete = 0, failed = 0, stopped = 0;
                    for (const job of jobs) {
                        switch (job.status) {
                            case 'queued': queued++; break;
                            case 'downloading': downloading++; break;
                            case 'complete': complete++; break;
                            case 'failed': failed++; break;
                            default:
                                if (STOPPED_STATUSES.includes(job.status)) {
                                    stopped++;
                                }
                                break;
                        }
                    }
                    updateStats({ queued, downloading, complete, failed, stopped });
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
            const retry = target && target.closest ? target.closest('.retry-btn') : null;
            if (retry && retry.dataset && retry.dataset.retryUrl) {
                retry.disabled = true;
                try {
                    const response = await fetch(`${HUB_URL}/enqueue`, {
                        method: 'POST',
                        headers: {
                            'content-type': 'application/json',
                            ...(token ? { authorization: `Bearer ${token}` } : {})
                        },
                        body: JSON.stringify({
                            jobId: `console-retry-${Date.now()}`,
                            items: [{
                                itemId: `retry-${retry.dataset.retry}-${Date.now()}`,
                                url: retry.dataset.retryUrl
                            }],
                            source: 'console'
                        })
                    });
                    if (response.status === 401 || response.status === 403) {
                        showTokenBar('token required');
                    }
                    await refreshJobs();
                } catch (e) {
                    retry.disabled = false;
                }
                return;
            }
            const command = target && target.closest ? target.closest('.ctrl-btn') : null;
            if (command && command.dataset && command.dataset.cmd && command.dataset.item) {
                command.disabled = true;
                try {
                    const response = await fetch(`${HUB_URL}/command`, {
                        method: 'POST',
                        headers: {
                            'content-type': 'application/json',
                            ...(token ? { authorization: `Bearer ${token}` } : {})
                        },
                        body: JSON.stringify({ type: command.dataset.cmd, itemId: command.dataset.item })
                    });
                    if (response.status === 401 || response.status === 403) {
                        showTokenBar('token required');
                    }
                    await refreshJobs();
                } catch (e) {
                    command.disabled = false;
                }
                return;
            }
            const button = target && target.closest ? target.closest('.cancel-btn') : null;
            if (!button || !button.dataset || !button.dataset.item) {
                return;
            }
            button.disabled = true;
            try {
                const response = await fetch(`${HUB_URL}/cancel`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        ...(token ? { authorization: `Bearer ${token}` } : {})
                    },
                    body: JSON.stringify({ itemId: button.dataset.item })
                });
                if (response.status === 401 || response.status === 403) {
                    showTokenBar('token required');
                }
                await refreshJobs();
            } catch (e) {
                button.disabled = false;
            }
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

        if (!token) showTokenBar('paste the token to see the queue');

        // Initial load
        connectEvents();
        refreshJobs();

        // Periodic refresh
        setInterval(refreshJobs, 5000);
