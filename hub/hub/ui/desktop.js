(() => {
    const summary = document.getElementById('desktopSummary');
    const jobs = document.getElementById('desktopJobs');
    const updated = document.getElementById('desktopUpdated');

    function line(text) {
        const row = document.createElement('div');
        row.className = 'compact';
        row.textContent = text;
        return row;
    }

    async function loadDesktop() {
        try {
            const endpoint = new URL('/api/desktop', window.location.origin);
            const token = new URLSearchParams(window.location.search).get('token')
                || localStorage.getItem('hubToken') || '';
            const response = await fetch(endpoint, {
                credentials: 'same-origin',
                headers: token ? { authorization: `Bearer ${token}` } : {},
            });
            const body = await response.json();
            if (!response.ok) {
                throw new Error(`HTTP ${response.status} ${body.code || body.error || ''}`.trim());
            }
            if (!body.enabled) {
                summary.textContent = 'Desktop worker is not configured.';
                jobs.replaceChildren();
                return;
            }
            if (!body.online) {
                summary.textContent = `Desktop offline — ${body.error || 'unreachable'}`;
                jobs.replaceChildren();
                return;
            }
            const stats = body.summary || {};
            const counts = stats.statusCounts || {};
            const reserve = stats.resourceReserve || {};
            const parts = [
                `${stats.maxWorkers || 0} worker(s)`,
                `${stats.activeBacklog || 0} active`,
                `${counts.complete || 0} complete`,
                `${counts.failed || 0} failed`,
            ];
            if (reserve.enabled) {
                parts.push(`RAM ${reserve.ramFreeGB}/${reserve.ramRequiredGB} GB`);
                parts.push(`VRAM ${reserve.vramFreeGB}/${reserve.vramRequiredGB} GB`);
                parts.push(reserve.allowed ? 'reserve open' : 'reserve holding');
            }
            summary.textContent = parts.join(' · ');
            jobs.replaceChildren(...(body.jobs || []).map((job) => {
                const name = job.finalName || job.itemId || 'desktop job';
                const error = job.errorClass ? ` · ${job.errorClass}` : '';
                return line(`${job.status || 'unknown'} · ${name}${error}`);
            }));
            updated.textContent = `Updated ${new Date().toLocaleTimeString()}`;
        } catch (error) {
            summary.textContent = `Desktop offline — ${error.message || 'request failed'}`;
            jobs.replaceChildren();
        }
    }

    loadDesktop();
    setInterval(loadDesktop, 10000);
})();
