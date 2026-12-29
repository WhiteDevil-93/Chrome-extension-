// lib/chase-scheduler.js -- one-hop chase lifecycle, independent of Chrome.
//
// Exactly one hop: runTab() never calls the classifier for chaseDepth >= 1.
// Claims happen before destination load and are shared by every source tab in
// the run. The pool bounds managed contexts, not user tabs. Every claimed
// context closes in finally, after its yield/drop is emitted; siblings continue
// after load failure or the 90 s timeout.
//
// STARVATION SIGNATURE: scanned/qualified high with chasedYield low means the
// classifier is under-selecting. Investigate the classifier, never the download
// pipeline; onStarvation receives that signature instead of hiding it in a total.

const CHASE_DEFAULTS = Object.freeze({
  capPerTab: 50,
  poolSize: 2,
  loadTimeoutMs: 90000,
  maxDepth: 1
});

const CHASE_DROP = (typeof module !== 'undefined' && module.exports)
  ? require('./drop-classes.js').DROP_CLASSES
  : DROP_CLASSES;
const CHASE_STAGE_VOCAB = (typeof module !== 'undefined' && module.exports)
  ? require('./drop-classes.js').CHASE_FUNNEL_STAGES
  : CHASE_FUNNEL_STAGES;

function chaseClassifier() {
  return (typeof module !== 'undefined' && module.exports)
    ? require('./chase-classifier.js')
    : { classifyChaseLinks };
}

function chasePurity() {
  return (typeof module !== 'undefined' && module.exports)
    ? require('./content-purity.js')
    : { contentIdentityKeys, previewEvidence };
}

// Identity aliases let a listing preview and its destination's full stream
// recognize one another even when their CDN URLs differ. The queue remains the
// final authority for persistent dedupe.
function chaseMediaIdentities(media, pageUrl) {
  return chasePurity().contentIdentityKeys(media, pageUrl);
}

function isChasePreview(media) {
  return chasePurity().previewEvidence(media);
}

function suppressChasePreview(direct, chasedIdentities) {
  if (!isChasePreview(direct)) return false;
  const yielded = chasedIdentities instanceof Set ? chasedIdentities : new Set(chasedIdentities || []);
  return chaseMediaIdentities(direct, direct && direct.pageUrl)
    .some(key => yielded.has(key));
}

function chaseSourceKey(tab) {
  return String((tab && tab.tabId) || (tab && tab.pageUrl) || 'unknown');
}

function addChaseSource(claim, tab) {
  if (!claim || !tab) return;
  claim.sources.set(chaseSourceKey(tab), {
    tabId: Number.isFinite(tab.tabId) ? tab.tabId : null,
    pageUrl: tab.pageUrl || null
  });
}

class ChaseScheduler {
  constructor(options = {}) {
    this.capPerTab = Number.isFinite(options.capPerTab)
      ? Math.max(0, Math.floor(options.capPerTab)) : CHASE_DEFAULTS.capPerTab;
    this.poolSize = Number.isFinite(options.poolSize)
      ? Math.max(1, Math.floor(options.poolSize)) : CHASE_DEFAULTS.poolSize;
    this.loadTimeoutMs = Number.isFinite(options.loadTimeoutMs) && options.loadTimeoutMs > 0
      ? options.loadTimeoutMs : CHASE_DEFAULTS.loadTimeoutMs;
    this.hooks = options.hooks || {};
    this.claims = new Map();
    this.active = 0;
    this.waiters = [];
    this.runId = options.runId || `chase-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  claim(key, tab) {
    const existing = this.claims.get(key);
    if (existing) {
      addChaseSource(existing, tab);
      return { claimed: false, claim: existing };
    }
    const claim = {
      key,
      sources: new Map(),
      aliases: new Set(),
      state: 'claimed',
      managedTabId: null,
      downloadId: null
    };
    addChaseSource(claim, tab);
    this.claims.set(key, claim);
    return { claimed: true, claim };
  }

  claimAlias(claim, alias, tab) {
    const existing = this.claims.get(alias);
    if (existing && existing !== claim) {
      addChaseSource(existing, tab);
      return { claimed: false, claim: existing };
    }
    if (!existing) this.claims.set(alias, claim);
    claim.aliases.add(alias);
    addChaseSource(claim, tab);
    return { claimed: true, claim };
  }

  sourcesFor(key) {
    const claim = this.claims.get(key);
    return claim ? Array.from(claim.sources.values()) : [];
  }

  async schedule(task) {
    if (this.active >= this.poolSize) {
      await new Promise(resolve => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  async mapPool(entries, worker) {
    return Promise.all((entries || []).map(entry => this.schedule(() => worker(entry))));
  }

  drop(summary, tab, entry, dropClass, error, count = 1, claim = null) {
    summary.drops[dropClass] = (summary.drops[dropClass] || 0) + count;
    if (this.hooks.drop) {
      return this.hooks.drop({ tab, entry, dropClass, error: error || null, count, claim, runId: this.runId });
    }
    return null;
  }

  progress(tab, summary) {
    if (this.hooks.progress) {
      return this.hooks.progress({
        runId: this.runId,
        tabId: tab.tabId,
        pageUrl: tab.pageUrl,
        done: summary.done,
        total: summary.selected,
        qualified: summary.qualified,
        chasedYield: summary.yield,
        deduped: summary.deduped,
        drops: { ...summary.drops }
      });
    }
    return null;
  }

  async probeWeak(weak, tab, summary) {
    const confirmed = new Array(weak.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < weak.length) {
        const index = cursor++;
        const entry = weak[index];
        let proof = null;
        try {
          proof = this.hooks.probe ? await this.hooks.probe(entry, tab) : null;
        } catch (error) {
          proof = null;
        }
        const ogType = typeof proof === 'string' ? proof : proof && proof.ogType;
        if (proof === true || /^video(?:\.|$)/i.test(String(ogType || ''))) {
          confirmed[index] = {
            ...entry,
            confidence: 'probed',
            needsProbe: false,
            metadata: { ...(entry.metadata || {}), ...(proof && proof.metadata ? proof.metadata : {}) },
            title: entry.title || (proof && proof.title) || null
          };
        } else {
          summary.probeRejected += 1;
        }
      }
    };
    const width = Math.max(1, Math.min(this.poolSize, weak.length));
    await Promise.all(Array.from({ length: width }, () => worker()));
    return confirmed.filter(Boolean);
  }

  async runTab(tab) {
    const summary = {
      tabId: tab.tabId,
      pageUrl: tab.pageUrl,
      chaseDepth: Number(tab.chaseDepth) || 0,
      scanned: Array.isArray(tab.links) ? tab.links.length : 0,
      qualified: 0,
      selected: 0,
      done: 0,
      yield: 0,
      deduped: 0,
      probeRejected: 0,
      suppressed: false,
      drops: {}
    };
    // Binding depth rule: no classifier call, no probe, no second hop.
    if (summary.chaseDepth >= CHASE_DEFAULTS.maxDepth) {
      summary.suppressed = true;
      await this.progress(tab, summary);
      return summary;
    }

    const classify = this.hooks.classify || (links => chaseClassifier().classifyChaseLinks(links, tab.pageUrl, tab.classifierOptions));
    const classified = await classify(tab.links || [], tab.pageUrl, tab.classifierOptions || {});
    const candidates = [...(classified.qualified || [])];
    candidates.push(...await this.probeWeak(classified.weak || [], tab, summary));
    summary.qualified = candidates.length;
    if (this.hooks.qualified) {
      await this.hooks.qualified({ tab, classified, candidates, count: candidates.length, runId: this.runId });
    }

    const excess = Math.max(0, candidates.length - this.capPerTab);
    if (excess > 0) {
      const entries = candidates.slice(this.capPerTab);
      await this.drop(summary, tab, { entries, url: tab.pageUrl }, CHASE_DROP.CHASE_BUDGET_EXCEEDED, null, excess);
    }
    const selected = candidates.slice(0, this.capPerTab);
    summary.selected = selected.length;
    await this.progress(tab, summary);
    await this.mapPool(selected, entry => this.process(entry, tab, summary));

    if (summary.qualified >= 10 && summary.yield / Math.max(1, summary.qualified) < 0.2 && this.hooks.starvation) {
      await this.hooks.starvation({
        runId: this.runId,
        tab,
        scanned: summary.scanned,
        qualified: summary.qualified,
        chasedYield: summary.yield,
        signature: 'classifier-under-selecting'
      });
    }
    return summary;
  }

  async process(entry, tab, summary) {
    const key = entry.canonicalKey || entry.url;
    const claimed = this.claim(key, tab); // BEFORE destination load, binding.
    if (!claimed.claimed) {
      summary.deduped += 1;
      if (this.hooks.duplicate) {
        await this.hooks.duplicate({ tab, entry, claim: claimed.claim, runId: this.runId });
      }
      summary.done += 1;
      await this.progress(tab, summary);
      return { deduped: true, claim: claimed.claim };
    }

    const claim = claimed.claim;
    let result = null;
    try {
      const loading = Promise.resolve(this.hooks.load ? this.hooks.load(entry, tab, claim) : null);
      let timer = null;
      const expiry = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Chase load timed out after ${this.loadTimeoutMs}ms`)), this.loadTimeoutMs);
        timer.unref?.();
      });
      try {
        result = await Promise.race([loading, expiry]);
      } finally {
        clearTimeout(timer);
      }
      const media = result && result.media ? result.media : result;
      if (!media || !media.url) {
        await this.drop(summary, tab, entry, CHASE_DROP.CHASE_NO_VIDEO_FOUND, null, 1, claim);
      } else {
        const pageUrl = (result && result.pageUrl) || entry.url;
        const identities = chaseMediaIdentities(media, pageUrl);
        let aliased = true;
        for (const alias of identities) {
          const answer = this.claimAlias(claim, alias, tab);
          if (!answer.claimed) {
            aliased = false;
            summary.deduped += 1;
            if (this.hooks.duplicate) {
              await this.hooks.duplicate({ tab, entry, claim: answer.claim, alias, runId: this.runId });
            }
            break;
          }
        }
        if (aliased) {
          claim.state = 'yielded';
          summary.yield += 1;
          if (this.hooks.yield) {
            await this.hooks.yield({
              media,
              pageUrl,
              entry,
              tab,
              claim,
              result,
              pageData: result && result.pageData,
              identities,
              sourceTabs: this.sourcesFor(key),
              chaseDepth: 1,
              runId: this.runId
            });
          }
        }
      }
    } catch (error) {
      await this.drop(summary, tab, entry, CHASE_DROP.CHASE_LOAD_FAILED, error, 1, claim);
    } finally {
      // Close/discard immediately after emit. Only the managed id is supplied;
      // the user-opened source tab is never a close candidate.
      if (this.hooks.close) {
        try {
          await this.hooks.close({ entry, tab, claim, result, runId: this.runId });
        } catch (error) {
          if (this.hooks.closeError) await this.hooks.closeError({ entry, tab, claim, error });
        }
      }
      claim.state = claim.state === 'yielded' ? 'closed' : 'closed-failed';
      summary.done += 1;
      await this.progress(tab, summary);
    }
    return { claim, result };
  }

  async run(tabs) {
    const summaries = [];
    // Source tabs are harvested in order for deterministic attribution. The
    // managed destination contexts inside each tab still use the bounded pool.
    for (const tab of tabs || []) summaries.push(await this.runTab(tab));
    return summaries;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CHASE_DEFAULTS,
    CHASE_FUNNEL_STAGES: CHASE_STAGE_VOCAB,
    ChaseScheduler,
    chaseMediaIdentities,
    isChasePreview,
    suppressChasePreview
  };
}
