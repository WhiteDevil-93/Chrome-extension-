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
            const received = document.getElementById('statBytes');
            if (received) received.textContent = formatBytes(data.received || 0);
        }

        // The statuses a settled row can be in: nothing left to cancel.
        const TERMINAL_STATUSES = ['complete', 'failed', 'cancelled', 'skipped'];
        // The rows a pause verb bites: moving and waiting.
        const PAUSABLE_STATUSES = ['queued', 'downloading'];
        // Held states the Stopped card sums: nothing in flight, nothing settled.
        const STOPPED_STATUSES = ['cancelled', 'skipped', 'paused'];
        let jobLimit = 20;
        let allJobs = [];
        let laneCacheKey = '';
        let laneCacheAt = 0;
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

        function hostOf(url) {
            try {
                return new URL(String(url || '')).hostname.replace(/^www\./i, '').replace(/\.$/, '');
            } catch (error) {
                return '';
            }
        }

        function statusMatches(job, filter) {
            if (filter === 'live') return ['queued', 'downloading'].includes(job.status);
            if (filter === 'stopped') return STOPPED_STATUSES.includes(job.status);
            return filter === 'all' || job.status === filter;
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
                document.getElementById('healthLegacyTokens').textContent = String(health.deprecatedEventTokenUses || 0);
                document.getElementById('healthUpdated').textContent = 'Health details refreshed with the queue.';
            } catch (error) {
                // SSE owns the live/offline pill; health details keep their last good value.
            }
        }

        async function refreshLaneLearning(jobs) {
            const hosts = [...new Set((jobs || []).map(job => hostOf(job.url)).filter(Boolean))].slice(0, 8);
            const key = hosts.slice().sort().join('|');
            if (key === laneCacheKey && Date.now() - laneCacheAt < 30000) return;
            laneCacheKey = key;
            laneCacheAt = Date.now();
            const list = document.getElementById('laneList');
            if (!hosts.length) {
                list.innerHTML = '<div class="empty compact">No hosts in the current queue</div>';
                document.getElementById('laneUpdated').textContent = 'No host history';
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
                    const entries = Object.entries(lanes);
                    sections.push(`<div class="lane-host"><div class="lane-host-name">${escapeHtml(host)}</div>` +
                        (entries.length ? entries.map(([lane, record]) => {
                            const safe = record || {};
                            const reason = safe.status ? `<div class="lane-reason">${escapeHtml(safe.status)} · ${escapeHtml(laneAge(safe.ts))}</div>` : '';
                            return `<div class="lane-row"><span>${escapeHtml(LANE_LABELS[lane] || lane)}</span>` +
                                `<span class="lane-outcome">${Number(safe.ok) || 0} ok / ${Number(safe.fail) || 0} failed</span></div>${reason}`;
                        }).join('') : '<div class="help">No recorded outcomes yet</div>') + '</div>');
                } catch (error) {
                    // One unreadable host does not blank the other hosts.
                }
            }
            list.innerHTML = sections.join('') || '<div class="empty compact">No lane history available</div>';
            document.getElementById('laneUpdated').textContent = `${hosts.length} host${hosts.length === 1 ? '' : 's'}`;
        }

        function renderJobs(jobs) {
            allJobs = Array.isArray(jobs) ? jobs : [];
            const list = document.getElementById('jobList');
            const filter = document.getElementById('statusFilter').value || 'all';
            const query = (document.getElementById('jobSearch').value || '').trim().toLowerCase();
            const filtered = allJobs.filter(job => statusMatches(job, filter) && (!query ||
                [job.finalName, job.url, hostOf(job.url), job.errorClass, job.errorCode]
                    .some(value => String(value || '').toLowerCase().includes(query))));
            document.getElementById('queueCount').textContent =
                `${filtered.length} of ${allJobs.length} item${allJobs.length === 1 ? '' : 's'}`;
            if (!filtered.length) {
                list.innerHTML = `<div class="empty">${allJobs.length ? 'No downloads match these filters' : 'No downloads'}</div>`;
                return;
            }

            let html = '';
            for (const job of filtered.slice(0, jobLimit)) {
                const statusRaw = job.status || 'unknown';
                const statusClass = escapeHtml(statusRaw).replace(/[^a-zA-Z0-9_-]/g, '');
                const statusText = escapeHtml(statusRaw);
                const progress = Math.max(0, Math.min(100, Number(job.progress) || 0));
                const title = job.finalName || job.url || 'Unknown download';
                const url = job.url || '';
                const urlAttr = escapeHtml(url).replace(/"/g, '&quot;');
                const itemAttr = escapeHtml(job.itemId || '').replace(/"/g, '&quot;');
                const cancelBtn = TERMINAL_STATUSES.includes(job.status)
                    ? ''
                    : `<button class="cancel-btn" type="button" data-item="${itemAttr}" aria-label="Cancel ${urlAttr}">Cancel</button>`;
                const retryBtn = (job.status === 'failed' || job.status === 'skipped')
                    ? `<button class="retry-btn" type="button" data-retry="${itemAttr}" data-retry-url="${urlAttr}" aria-label="Retry ${urlAttr}">Retry</button>`
                    : '';
                const ctrlVerb = PAUSABLE_STATUSES.includes(job.status) ? 'pause'
                    : (job.status === 'paused' ? 'resume' : '');
                const ctrlBtn = ctrlVerb
                    ? `<button class="ctrl-btn" type="button" data-cmd="${ctrlVerb}" data-item="${itemAttr}" aria-label="${ctrlVerb === 'pause' ? 'Pause' : 'Resume'} ${urlAttr}">${ctrlVerb === 'pause' ? 'Pause' : 'Resume'}</button>`
                    : '';
                const details = [];
                if (job.lane) details.push(`Lane ${job.lane}`);
                if (job.bytesTotal || job.bytesDone) {
                    details.push(`${formatBytes(job.bytesDone)} / ${formatBytes(job.bytesTotal || 0)}`);
                }
                if (job.engine) details.push(String(job.engine));
                if (job.retryAttempt) details.push(`Retry ${job.retryAttempt}`);
                if (job.keyCount) details.push(`${job.keyCount} key${job.keyCount === 1 ? '' : 's'}`);
                if (job.segmentsFetched) details.push(`${job.segmentsFetched} segments${job.segmentsSource ? ` (${job.segmentsSource})` : ''}`);
                const error = [job.errorClass, job.errorCode].filter(Boolean).join(': ');
                const output = job.output || '';
                html += `
                    <article class="job ${statusClass}">
                        <div class="job-info">
                            <div class="job-title" title="${escapeHtml(title).replace(/"/g, '&quot;')}">${escapeHtml(title)}</div>
                            <div class="job-url" title="${urlAttr}">${escapeHtml(url || hostOf(title))}</div>
                            <div class="job-status ${statusClass}">${statusText} ${progress > 0 ? `(${progress}%)` : ''}</div>
                            ${details.length ? `<div class="job-meta">${escapeHtml(details.join(' · '))}</div>` : ''}
                            ${error ? `<div class="job-error">${escapeHtml(error)}</div>` : ''}
                            ${output ? `<div class="job-path">${escapeHtml(output)}</div>` : ''}
                        </div>
                        <div class="job-actions">${retryBtn}${ctrlBtn}${cancelBtn}</div>
                        ${progress > 0 && progress < 100 ? `<div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><div class="progress-fill" style="width: ${progress}%"></div></div>` : ''}
                    </article>
                `;
            }
            if (filtered.length > jobLimit) {
                html += `<button class="show-more" type="button">Show ${Math.min(20, filtered.length - jobLimit)} more (${filtered.length - jobLimit} remaining)</button>`;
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
                    let queued = 0, downloading = 0, complete = 0, failed = 0, stopped = 0, received = 0;
                    for (const job of jobs) {
                        received += Math.max(0, Number(job.bytesDone) || 0);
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
                    updateStats({ queued, downloading, complete, failed, stopped, received });
                    document.getElementById('lastUpdated').textContent =
                        `Updated ${new Date().toLocaleTimeString()}`;
                    await Promise.allSettled([refreshHealth(), refreshLaneLearning(jobs)]);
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
        jobSearch.addEventListener('input', () => { jobLimit = 20; renderJobs(allJobs); });
        statusFilter.addEventListener('change', () => { jobLimit = 20; renderJobs(allJobs); });
        document.getElementById('refreshNow').addEventListener('click', () => { refreshJobs(); refreshPlans(); });

        if (!token) showTokenBar('paste the token to see the queue');

        // Initial load
        connectEvents();
        refreshJobs();
        refreshPlans();

        // Periodic refresh
        setInterval(() => { refreshJobs(); refreshPlans(); }, 5000);
