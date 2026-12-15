(function () {
  'use strict';

  const L = window.TerritoryLib;
  const S = window.TerritoryScoring;
  // Fetched results (never the token) are kept in this browser for this long, so re-runs and reloads skip the API.
  const RESULTS_CACHE_KEY = 'territory-planner:results';
  const RESULTS_CACHE_HOURS = 24;
  // The YC directory lists from Scan are reused for this long (the mirror refreshes daily).
  const DISCOVERY_CACHE_KEY = 'territory-planner:discovery';
  const DISCOVERY_CACHE_HOURS = 24;
  const API = 'https://api.github.com';
  // A company's matched GitHub org (or "none") is reused for this long, so a re-run skips the lookups.
  const ORGS_CACHE_KEY = 'territory-planner:orgs';
  const ORGS_CACHE_DAYS = 30;
  // Results published by the nightly scan (scripts/scan.js) and how old they may be before Scan ignores them.
  const PRECOMPUTED_URL = 'data/scan.json';
  const PRECOMPUTED_MAX_DAYS = 7;
  // Hiring snapshots per company (one a day), so a later scan can show hiring speeding up or slowing down. Seeded from data/hiring-history.json.
  const HIRING_HISTORY_KEY = 'territory-planner:hiring';
  const $ = (id) => document.getElementById(id);

  const els = {
    scanLimit: $('scan-limit'), minTeam: $('min-team'), scan: $('scan'), scanStatus: $('scan-status'),
    csvFallback: $('csv-fallback'), file: $('csv-file'), text: $('csv-text'), sample: $('load-sample'), parse: $('parse-status'),
    token: $('token'), rate: $('rate-status'), fetch: $('fetch'), stop: $('stop'), clearCache: $('clear-cache'), exportBtn: $('export'),
    banner: $('banner'), summary: $('summary'), table: $('results'),
    tierCounts: [1, 2, 3].map((t) => $(`count-tier-${t}`)), scoredCount: $('count-scored'), totalCount: $('count-total'),
  };

  const state = {
    rows: [],
    // Default: Tier 1 first, then highest combined Fit + Timing.
    sort: { key: 'tier', dir: 'asc' },
    expanded: new Set(),
    running: false,
    // True while Scan downloads the YC directory, so a second click doesn't start another Scan.
    discovering: false,
    controller: null,
    rate: {},
    // Results keyed by rowKey (lowercase org, or domain for Scan rows), so re-runs and duplicate rows don't spend API calls. Mirrored to localStorage.
    cache: loadStoredResults(),
  };

  const STATUS = {
    pending: { label: 'Not fetched', order: 5 },
    queued: { label: 'Queued', order: 4 },
    loading: { label: 'Fetching', order: 3 },
    done: { label: 'Done', order: 0 },
    not_found: { label: 'Not found', order: 1 },
    rate_limited: { label: 'Rate limited', order: 2 },
    error: { label: 'Error', order: 2 },
    stopped: { label: 'Stopped', order: 4 },
  };

  // Domain -> GitHub login, or null when no org matched. Saved in localStorage with the time it was found.
  function storedOrgCache() {
    let entries = {};
    try { entries = JSON.parse(localStorage.getItem(ORGS_CACHE_KEY) || '{}') || {}; } catch (e) { /* unreadable: start empty */ }
    const fresh = (v) => v && Date.now() - v.at < ORGS_CACHE_DAYS * 864e5;
    const save = () => { try { localStorage.setItem(ORGS_CACHE_KEY, JSON.stringify(entries)); } catch (e) { /* storage full or disabled */ } };
    return {
      get: (domain) => (fresh(entries[domain]) ? entries[domain].login : undefined),
      set: (domain, login) => { entries[domain] = { login, at: Date.now() }; save(); },
      // The nightly match wins over an expired entry, and over a local "no org" when it found one.
      seed: (map) => { Object.entries(map).forEach(([d, login]) => { if (!fresh(entries[d]) || (login && !entries[d].login)) entries[d] = { login, at: Date.now() }; }); save(); },
      clear: () => { entries = {}; try { localStorage.removeItem(ORGS_CACHE_KEY); } catch (e) { /* storage disabled */ } },
    };
  }

  function loadHiring() {
    try { return JSON.parse(localStorage.getItem(HIRING_HISTORY_KEY) || '{}') || {}; } catch (e) { return {}; }
  }

  function saveHiring(history) {
    try { localStorage.setItem(HIRING_HISTORY_KEY, JSON.stringify(history)); } catch (e) { /* storage full or disabled */ }
  }

  // Records today's job-board snapshot for a freshly fetched result and attaches the trend against earlier snapshots.
  function recordHiring(key, result) {
    if (!result || !result.jobs || result.jobs.error) return result;
    const history = loadHiring();
    result.jobs.trend = L.recordHiringSnapshot(history, key, result.jobs, Date.now());
    saveHiring(history);
    return result;
  }

  // Adds the nightly scan's snapshots for days this browser doesn't have.
  function seedHiring(nightly) {
    const history = loadHiring();
    Object.entries(nightly || {}).forEach(([key, rows]) => {
      const mine = history[key] || [];
      const days = new Set(mine.map((x) => x[0]));
      history[key] = mine.concat(rows.filter((x) => !days.has(x[0]))).sort((a, b) => a[0].localeCompare(b[0]));
    });
    saveHiring(history);
  }

  const orgCache = storedOrgCache();
  const { request, fetchAccount, noGithubSignals } = window.TerritoryFetch.createFetcher({
    onRate: (resource, info) => { state.rate[resource] = info; renderRate(); },
    requestInit: { cache: 'no-store' },
    orgCache,
  });

  // Scan rows are keyed by company domain (their GitHub org is looked up later); CSV rows by GitHub org.
  const rowKey = (input) => (input.domain ? `domain:${input.domain}` : input.github_org.toLowerCase());

  function loadStoredResults() {
    try {
      return L.restoreResults(localStorage.getItem(RESULTS_CACHE_KEY), Date.now(), RESULTS_CACHE_HOURS * 3600e3);
    } catch (e) {
      return new Map();
    }
  }

  // Merged with what other tabs saved (newest result per org wins), minus forget. Newest first; if storage is full, drop the oldest orgs.
  function saveStoredResults(forget = []) {
    const merged = loadStoredResults();
    state.cache.forEach((v, k) => { if (!v.precomputed && (!merged.has(k) || v.fetchedAt >= merged.get(k).fetchedAt)) merged.set(k, v); });
    forget.forEach((k) => merged.delete(k));
    const entries = [...merged.entries()].sort((a, b) => b[1].fetchedAt - a[1].fetchedAt);
    for (let n = entries.length; n > 0; n--) {
      try {
        localStorage.setItem(RESULTS_CACHE_KEY, L.storeResults(new Map(entries.slice(0, n))));
        return;
      } catch (e) { /* quota exceeded or storage disabled: try fewer */ }
    }
    try { localStorage.removeItem(RESULTS_CACHE_KEY); } catch (e) { /* storage disabled */ }
  }

  // A cached result, unless it has aged past RESULTS_CACHE_HOURS (PRECOMPUTED_MAX_DAYS for nightly results) while the tab stayed open.
  function freshCached(key) {
    const hit = state.cache.get(key);
    const maxAge = hit && hit.precomputed ? PRECOMPUTED_MAX_DAYS * 864e5 : RESULTS_CACHE_HOURS * 3600e3;
    if (hit && Date.now() - hit.fetchedAt > maxAge) { state.cache.delete(key); return null; }
    return hit || null;
  }

  function ago(date) {
    const min = Math.round((Date.now() - date) / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min} min ago`;
    const h = Math.round(min / 60);
    return `${h} hour${h === 1 ? '' : 's'} ago`;
  }

  // ---------- Running ----------

  function resetTime(epochSec) {
    return new Date(epochSec * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function showBanner(html, isError) {
    els.banner.hidden = false;
    els.banner.className = `banner${isError ? ' error' : ''}`;
    els.banner.textContent = '';
    els.banner.append(...html);
  }

  function hideBanner() { els.banner.hidden = true; els.banner.textContent = ''; }

  // A finished row is fetched again once a token is available, to replace estimated languages with exact bytes.
  function needsFetch(row, token) {
    if (row.status !== 'done' && row.status !== 'not_found') return true;
    return Boolean(token && row.result && !row.result.languagesExact);
  }

  // only: rows to scan now, skipping the cache (the per-row Scan / Rescan button). Default: every row still needing data.
  async function run(only) {
    if (state.running) return;
    const token = els.token.value.trim();
    const targets = Array.isArray(only) ? only : state.rows.filter((r) => needsFetch(r, token));
    if (!targets.length) return;
    // Funding comes only from the nightly scan (SEC blocks browser calls), so a live Rescan keeps the last funding check.
    const priorFunding = new Map();
    targets.forEach((r) => {
      const key = rowKey(r.input);
      const prior = (state.cache.get(key) || r.result || {}).funding;
      if (prior) priorFunding.set(key, prior);
      if (Array.isArray(only) || (token && r.result && !r.result.languagesExact)) state.cache.delete(key);
    });

    state.running = true;
    state.controller = new AbortController();
    const { signal } = state.controller;
    hideBanner();
    targets.forEach((r) => { r.status = 'queued'; r.message = ''; });
    updateControls();
    scheduleRender();

    let halt = null;
    const inflight = new Map();
    const queue = targets.slice();

    async function processRow(row) {
      const key = rowKey(row.input);
      row.status = 'loading';
      scheduleRender();
      try {
        if (!freshCached(key)) {
          if (!inflight.has(key)) {
            inflight.set(key, fetchAccount(row.input, token, signal, (msg) => {
              state.rows.filter((r) => rowKey(r.input) === key && r.status === 'loading').forEach((r) => { r.message = msg; });
              scheduleRender();
            }).then((res) => recordHiring(key, res)));
          }
          const fresh = await inflight.get(key);
          if (fresh && !fresh.funding && priorFunding.has(key)) fresh.funding = priorFunding.get(key);
          state.cache.set(key, fresh);
          saveStoredResults();
        }
        row.result = state.cache.get(key);
        row.status = 'done';
        row.message = '';
        state.rows.forEach((r) => { if (r.status === 'done' && rowKey(r.input) === key) r.result = row.result; });
      } catch (e) {
        if (e.name === 'AbortError') { row.status = 'stopped'; row.message = ''; }
        else if (e.kind === 'not_found') { row.status = 'not_found'; row.message = e.message; row.result = null; saveStoredResults([key]); }
        else if (e.kind === 'rate_limit') {
          row.status = 'rate_limited';
          row.message = e.reset ? `Resets at ${resetTime(e.reset)}` : '';
          if (!halt) halt = e;
        } else if (e.kind === 'auth') {
          row.status = 'error'; row.message = 'Token rejected';
          if (!halt) halt = e;
        } else { row.status = 'error'; row.message = e.message; }
        if (halt && !signal.aborted) state.controller.abort();
      } finally {
        scheduleRender();
      }
    }

    const workerCount = token ? 3 : 2;
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (queue.length && !signal.aborted) await processRow(queue.shift());
    }));

    queue.forEach((r) => {
      if (halt && halt.kind === 'rate_limit') { r.status = 'rate_limited'; r.message = halt.reset ? `Resets at ${resetTime(halt.reset)}` : ''; }
      else { r.status = 'stopped'; r.message = ''; }
    });
    state.rows.forEach((r) => {
      if (r.status === 'stopped' && halt && halt.kind === 'rate_limit') { r.status = 'rate_limited'; r.message = halt.reset ? `Resets at ${resetTime(halt.reset)}` : ''; }
    });

    if (halt && halt.kind === 'rate_limit') {
      const when = halt.reset ? `It resets at ${resetTime(halt.reset)}.` : 'Try again in a few minutes.';
      const left = state.rows.filter((r) => r.status === 'rate_limited').length;
      showBanner([
        document.createTextNode(`GitHub's ${halt.resource === 'search' ? 'search' : 'API'} rate limit was reached with ${left} compan${left === 1 ? 'y' : 'ies'} left. ${when} `),
        document.createTextNode(token
          ? 'Finished rows are kept; click "Fetch remaining" after the reset to continue.'
          : 'Finished rows are kept. Add a personal access token above (5,000 requests per hour) and click "Fetch remaining" to continue.'),
      ]);
    } else if (halt && halt.kind === 'auth') {
      showBanner([document.createTextNode(halt.message)], true);
    }

    state.running = false;
    state.controller = null;
    updateControls();
    scheduleRender();
  }

  // ---------- Input ----------

  function setRows(companies) {
    state.expanded.clear();
    state.rows = companies.map((input, id) => {
      const cached = freshCached(rowKey(input));
      return { id, input, status: cached ? 'done' : 'pending', message: '', result: cached || null };
    });
  }

  function scanStatus(msg, isError) {
    els.scanStatus.textContent = '';
    if (!msg) return;
    const p = document.createElement('div');
    if (isError) p.className = 'err';
    p.textContent = msg;
    els.scanStatus.append(p);
  }

  function hasDiscovery() {
    try { return Boolean(localStorage.getItem(DISCOVERY_CACHE_KEY)); } catch (e) { return false; }
  }

  // The YC companies kept by Scan, saved compactly so a repeat Scan within a day downloads nothing.
  function loadDiscovery() {
    try {
      const d = JSON.parse(localStorage.getItem(DISCOVERY_CACHE_KEY) || 'null');
      if (!d || !(Date.now() - d.fetchedAt < DISCOVERY_CACHE_HOURS * 3600e3) || !Array.isArray(d.companies)) return null;
      return d;
    } catch (e) {
      return null;
    }
  }

  async function downloadYc() {
    const lists = await Promise.all(L.YC_TAGS.map(async (tag) => {
      let res;
      try { res = await fetch(`${L.YC_API}${tag}.json`); } catch (e) { throw new Error('Could not reach the YC directory (yc-oss.github.io). Check your connection and Scan again.'); }
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`YC directory error (${res.status}) for tag "${tag}". Try again later.`);
      return res.json();
    }));
    return { fetchedAt: Date.now(), companies: L.ycDirectory(lists) };
  }

  // The nightly scan's output, or null when the site has none yet (or it is older than PRECOMPUTED_MAX_DAYS).
  async function loadPrecomputed() {
    try {
      const res = await fetch(PRECOMPUTED_URL, { cache: 'no-store' });
      if (!res.ok) return null;
      const d = await res.json();
      const at = Date.parse(d.generatedAt);
      if (d.version !== 1 || !Array.isArray(d.companies) || !(Date.now() - at < PRECOMPUTED_MAX_DAYS * 864e5)) return null;
      try {
        const h = await fetch('data/hiring-history.json', { cache: 'no-store' });
        if (h.ok) d.hiring = await h.json();
      } catch (e) { /* history is optional */ }
      return d;
    } catch (e) {
      return null;
    }
  }

  // Nightly results go into the in-memory cache (never localStorage) unless this browser has a newer live result.
  function usePrecomputed(d) {
    Object.entries(d.results || {}).forEach(([key, result]) => {
      const fetchedAt = new Date(result.fetchedAt);
      const mine = state.cache.get(key);
      if (!mine || mine.fetchedAt < fetchedAt) state.cache.set(key, { ...result, fetchedAt, precomputed: true });
    });
    orgCache.seed(d.orgs || {});
    if (d.hiring) seedHiring(d.hiring);
  }

  /*
   * Scan: YC directory -> active US AI companies -> ranked by score -> the top N.
   * With the nightly scan's data/scan.json, rows come pre-scored and nothing is fetched live (Scan / Rescan on a row still does).
   * Without it, the top N by score on YC data alone get the full GitHub and job-board fetch here.
   */
  async function scan() {
    if (state.running || state.discovering) return;
    const limit = Number(els.scanLimit.value);
    const minTeam = Number(els.minTeam.value) || 1;
    state.discovering = true;
    updateControls();
    scanStatus('Loading the nightly scan…');
    const nightly = await loadPrecomputed();
    state.discovering = false;
    let data = nightly ? { fetchedAt: Date.parse(nightly.ycFetchedAt), companies: nightly.companies } : loadDiscovery();
    const cached = Boolean(data);
    if (nightly) usePrecomputed(nightly);
    if (!data) {
      state.discovering = true;
      updateControls();
      scanStatus('Downloading the YC directory…');
      try {
        data = await downloadYc();
        try { localStorage.setItem(DISCOVERY_CACHE_KEY, JSON.stringify(data)); } catch (e) { /* storage full or disabled */ }
      } catch (e) {
        scanStatus(e.message, true);
        return;
      } finally {
        state.discovering = false;
        updateControls();
      }
    }
    const matches = L.ycCandidates([data.companies], { minTeam });
    const now = Date.now();
    const pre = (c) => S.scoreAccount(c, freshCached(rowKey(c)) || noGithubSignals(c), undefined, now);
    const ranked = matches.map((c) => ({ c, s: pre(c) }))
      .sort((a, b) => a.s.tier - b.s.tier || b.s.combined - a.s.combined || (b.c.yc.teamSize || 0) - (a.c.yc.teamSize || 0));
    const companies = ranked.slice(0, limit).map((x) => x.c);
    const n = companies.length;
    const scored = companies.filter((c) => freshCached(rowKey(c))).length;
    const where = `${num(matches.length)} active US AI companies in the YC directory with ${minTeam}–500 people`;
    scanStatus(nightly
      ? `${where}. Showing the top ${n} from the nightly scan (${ago(Date.parse(nightly.generatedAt))}): ${num(scored)} have GitHub and job-board results, the rest are ranked on YC data. Click Scan on a row to check it live.`
      : `${where}${cached ? ` (downloaded ${ago(data.fetchedAt)})` : ''}. `
        + `Checking GitHub and job boards for the top ${n} by score on YC data.`
        + `${n && !els.token.value.trim() ? ' Add a GitHub token below: each company takes about 6 GitHub requests and the free limit is 60 per hour.' : ''}`);
    els.csvFallback.open = false;
    setRows(companies);
    hideBanner();
    updateControls();
    scheduleRender();
    if (n && !nightly) run();
  }

  els.scan.addEventListener('click', scan);

  function setRowsFromText(text) {
    const parsed = L.parseCompanies(text);
    els.parse.textContent = '';
    if (!text.trim()) { state.rows = []; updateControls(); scheduleRender(); return; }
    if (parsed.errors.length) {
      const p = document.createElement('div');
      p.className = 'err';
      p.textContent = parsed.errors.join(' ');
      els.parse.append(p);
      state.rows = [];
    } else {
      const p = document.createElement('div');
      const n = parsed.companies.length;
      p.textContent = `${n} compan${n === 1 ? 'y' : 'ies'} loaded${parsed.warnings.length ? `, ${parsed.warnings.length} warning${parsed.warnings.length === 1 ? '' : 's'}:` : '.'}`;
      els.parse.append(p);
      setRows(parsed.companies);
    }
    if (parsed.warnings.length) {
      const ul = document.createElement('ul');
      parsed.warnings.forEach((w) => { const li = document.createElement('li'); li.textContent = w; ul.append(li); });
      els.parse.append(ul);
    }
    hideBanner();
    updateControls();
    scheduleRender();
  }

  let parseTimer = null;
  els.text.addEventListener('input', () => {
    clearTimeout(parseTimer);
    parseTimer = setTimeout(() => setRowsFromText(els.text.value), 300);
  });

  els.file.addEventListener('change', async () => {
    const f = els.file.files && els.file.files[0];
    if (!f) return;
    els.text.value = await f.text();
    setRowsFromText(els.text.value);
  });

  els.sample.addEventListener('click', async () => {
    try {
      const res = await fetch('sample-companies.csv', { cache: 'no-store' });
      if (!res.ok) throw new Error(res.statusText);
      els.text.value = await res.text();
      setRowsFromText(els.text.value);
    } catch (e) {
      els.parse.textContent = 'Could not load sample-companies.csv. Serve this folder over HTTP (see README) instead of opening index.html directly.';
    }
  });

  let tokenTimer = null;
  els.token.addEventListener('input', () => {
    clearTimeout(tokenTimer);
    tokenTimer = setTimeout(refreshRateLimit, 600);
    updateControls();
  });

  async function refreshRateLimit() {
    const token = els.token.value.trim();
    try {
      const { data } = await request(`${API}/rate_limit`, token);
      state.rate = {
        core: data.resources.core,
        search: data.resources.search,
      };
      state.rateError = '';
    } catch (e) {
      state.rateError = e.kind === 'auth' ? 'Token rejected by GitHub (401). Check it or clear the field.' : '';
    }
    renderRate();
  }

  els.fetch.addEventListener('click', () => run());
  els.clearCache.addEventListener('click', () => {
    state.cache.clear();
    orgCache.clear();
    try { localStorage.removeItem(RESULTS_CACHE_KEY); localStorage.removeItem(DISCOVERY_CACHE_KEY); } catch (e) { /* storage disabled */ }
    state.rows.forEach((r) => { if (r.status === 'done') { r.status = 'pending'; r.result = null; r.message = ''; } });
    state.expanded.clear();
    updateControls();
    scheduleRender();
  });
  els.stop.addEventListener('click', () => { if (state.controller) state.controller.abort(); });
  els.exportBtn.addEventListener('click', exportCSV);

  // ---------- Rendering ----------

  const num = (v) => (v === null || v === undefined ? '' : Number(v).toLocaleString());
  const r = (row) => row.result || {};

  const sc = (row) => row.score || {};

  const COLUMNS = [
    {
      key: 'why', label: 'Why', sortable: false, cls: 'why-toggle',
      cell: (row) => {
        if (!row.score) return text('');
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'disclosure';
        const open = state.expanded.has(row.id);
        b.setAttribute('aria-expanded', String(open));
        b.setAttribute('aria-label', `Why this score: ${row.input.company}`);
        b.title = 'Why this score';
        b.dataset.rowId = String(row.id);
        b.textContent = open ? '▾' : '▸';
        b.addEventListener('click', () => {
          if (state.expanded.has(row.id)) state.expanded.delete(row.id); else state.expanded.add(row.id);
          render();
          const next = els.table.querySelector(`.disclosure[data-row-id="${row.id}"]`);
          if (next) next.focus();
        });
        return b;
      },
    },
    {
      key: 'company', label: 'Company', cls: 'company', value: (row) => row.input.company,
      cell: (row) => {
        const wrap = document.createElement('span');
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-xs';
        b.textContent = row.result ? 'Rescan' : 'Scan';
        b.title = row.result ? 'Fetch fresh GitHub data for this account, skipping the cache' : 'Scan this account now';
        b.setAttribute('aria-label', `${b.textContent} ${row.input.company}`);
        b.disabled = state.running;
        b.addEventListener('click', () => run([row]));
        wrap.append(text(row.input.company), b);
        return wrap;
      },
    },
    {
      key: 'github_org', label: 'GitHub org', cls: 'org', value: (row) => r(row).login || row.input.github_org,
      cell: (row) => {
        if (!r(row).login && !row.input.github_org) return row.result ? approx('none found', r(row).noGithub || '') : muted(row.input.domain || '');
        const a = document.createElement('a');
        a.href = `https://github.com/${encodeURIComponent(r(row).login || row.input.github_org)}`;
        a.target = '_blank'; a.rel = 'noopener noreferrer';
        a.textContent = r(row).login || row.input.github_org;
        return a;
      },
    },
    {
      key: 'tier', label: 'Tier', value: (row) => (row.score ? row.score.tier * 100 - row.score.combined : null),
      cell: (row) => {
        if (!row.score) return text('');
        const s = text(`Tier ${row.score.tier}`);
        s.className = `tier tier-${row.score.tier}`;
        s.title = row.score.tierReason;
        return s;
      },
    },
    { key: 'fit', label: 'Fit', num: true, value: (row) => sc(row).fit, cell: (row) => text(row.score ? row.score.fit.toFixed(1) : '') },
    { key: 'timing', label: 'Timing', num: true, value: (row) => sc(row).timing, cell: (row) => text(row.score ? row.score.timing.toFixed(1) : '') },
    {
      key: 'play', label: 'Play', cls: 'play', value: (row) => sc(row).play,
      cell: (row) => {
        if (!row.score) return text('');
        const wrap = document.createElement('span');
        const name = document.createElement('strong');
        name.textContent = row.score.play;
        const pitch = document.createElement('small');
        pitch.textContent = row.score.pitch;
        wrap.append(name, pitch);
        return wrap;
      },
    },
    {
      key: 'outreach', label: 'Outreach draft', cls: 'draft', value: (row) => sc(row).techDebtScore,
      cell: (row) => {
        if (!row.score) return text('');
        const wrap = document.createElement('span');
        const head = document.createElement('strong');
        head.textContent = `Tech debt ${row.score.techDebtScore}/100`;
        const body = document.createElement('small');
        body.textContent = row.score.outreachDraft || `No draft: at or below ${S.SCORING_CONFIG.outreach.minTechDebtScore}`;
        if (!row.score.outreachDraft) body.className = 'muted';
        wrap.append(head, body);
        return wrap;
      },
    },
    {
      key: 'teamSize', label: 'Team size', num: true, value: (row) => (row.input.yc ? row.input.yc.teamSize : null),
      cell: (row) => {
        const y = row.input.yc;
        if (!y) return text('');
        const s = text(num(y.teamSize));
        s.title = [y.stage && `${y.stage} stage`, y.location, y.isHiring && 'Hiring on YC'].filter(Boolean).join(' · ');
        return s;
      },
    },
    {
      key: 'engRoles', label: 'Open eng roles', num: true, value: (row) => (r(row).jobs && !r(row).jobs.error ? r(row).jobs.engineering : null),
      cell: (row) => {
        const j = r(row).jobs;
        if (!j) return text(row.input.domain && row.result ? '—' : '');
        if (j.error) return approx('—', `Job board could not be checked: ${j.error}`);
        const s = text(`${num(j.engineering)}${j.datedEngineering ? ` (${num(j.recentEngineering)} new)` : ''}`);
        s.title = `${j.engineering} engineering of ${j.total} open roles on ${j.source} (${j.slug})`
          + `${j.datedEngineering ? `, ${j.recentEngineering} posted in the last ${j.newRoleDays || 30} days` : ''}${j.examples.length ? `: ${j.examples.join('; ')}` : ''}`;
        return s;
      },
    },
    {
      key: 'ycBatch', label: 'YC batch', value: (row) => (row.input.yc && Date.parse(row.input.yc.batchDate)) || null,
      cell: (row) => {
        const y = row.input.yc;
        if (!y || !y.batch) return text('');
        if (!y.url) return text(y.batch);
        const a = document.createElement('a');
        a.href = y.url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = y.batch;
        return a;
      },
    },
    {
      key: 'aiTools', label: 'AI coding tools', cls: 'langs', value: (row) => (row.score ? row.score.aiTools.length : null),
      cell: (row) => (row.score && row.score.aiTools.length ? text(row.score.aiTools.join(', ')) : text('')),
    },
    { key: 'eng_headcount', label: 'Eng headcount', num: true, value: (row) => row.input.eng_headcount, cell: (row) => text(num(row.input.eng_headcount)) },
    { key: 'hiring_engineers', label: 'Hiring eng', value: (row) => row.input.hiring_engineers, cell: (row) => text(row.input.hiring_engineers) },
    { key: 'recent_funding', label: 'Recent funding', value: (row) => row.input.recent_funding, cell: (row) => text(row.input.recent_funding) },
    { key: 'publicRepos', label: 'Public repos', num: true, value: (row) => r(row).publicRepos, cell: (row) => text(num(r(row).publicRepos)) },
    { key: 'activeRepos', label: 'Active repos (90d)', num: true, value: (row) => r(row).activeRepos, cell: (row) => text(num(r(row).activeRepos)) },
    {
      key: 'openIssues', label: 'Open issues', num: true, value: (row) => r(row).openIssues,
      cell: (row) => {
        if (!row.result) return text('');
        if (r(row).openIssuesIncomplete) return approx(`≥ ${num(r(row).openIssues)}`, 'GitHub search timed out and returned a partial count, so the real number may be higher.');
        if (!r(row).openIssuesIncludePrs) return text(num(r(row).openIssues));
        return approx(`${num(r(row).openIssues)}*`, 'Search API unavailable, so this is the repos\' open_issues_count, which includes open pull requests.');
      },
    },
    {
      key: 'outdatedDeps', label: 'Outdated deps', num: true,
      value: (row) => (r(row).dependencies && r(row).dependencies.checked ? r(row).dependencies.share : null),
      cell: (row) => {
        const d = r(row).dependencies;
        if (!d) return text('');
        if (d.error) return approx('—', `Dependencies could not be checked: ${d.error}`);
        if (!d.checked) return approx('—', `No checkable dependencies in ${d.activeSampled} active JavaScript/Python/Go/Java/Ruby repos.`);
        const span = text(`${Math.round(d.share * 100)}%`);
        span.title = `${d.outdated} of ${d.checked} declared dependencies are at least one major version behind, in ${d.activeSampled} recently pushed repos.`;
        return span;
      },
    },
    { key: 'stars', label: 'Stars', num: true, value: (row) => r(row).stars, cell: (row) => text(num(r(row).stars)) },
    {
      key: 'languages', label: 'Top languages', cls: 'langs',
      value: (row) => (r(row).languages && r(row).languages[0] ? r(row).languages[0].name : null),
      cell: (row) => {
        const res = r(row);
        if (!res.languages) return text('');
        if (!res.languages.length) return muted('None detected');
        const label = L.formatLanguages(res.languages);
        if (res.languagesExact) {
          const skipped = res.languageSkipped ? ` (${res.languageSkipped} repos could not be read)` : '';
          const span = text(label);
          span.title = `Exact bytes across ${res.languageRepoCount} non-fork repos${skipped}.`;
          return span;
        }
        return approx(`≈ ${label}`, `Estimated from each non-fork repo's primary language weighted by repo size (${res.languageRepoCount} repos). Add a token for exact byte counts.`);
      },
    },
    {
      key: 'status', label: 'Status', value: (row) => STATUS[row.status].order,
      cell: (row) => {
        const s = document.createElement('span');
        s.className = `status ${row.status}`;
        const wrap = document.createElement('span');
        wrap.textContent = STATUS[row.status].label;
        const note = row.message || (row.status === 'done' && row.result && row.result.fetchedAt ? `Scanned ${ago(row.result.fetchedAt)}` : '');
        if (note) { const sm = document.createElement('small'); sm.textContent = note; wrap.append(sm); }
        s.append(wrap);
        return s;
      },
    },
    { key: 'notes', label: 'Notes', cls: 'notes', value: (row) => row.input.notes, cell: (row) => text(row.input.notes) },
  ];

  function text(v) { const s = document.createElement('span'); s.textContent = v === null || v === undefined ? '' : String(v); return s; }
  function muted(v) { const s = text(v); s.className = 'muted'; return s; }
  function approx(v, title) { const s = text(v); s.className = 'approx'; s.title = title; return s; }

  function renderHead() {
    const tr = els.table.tHead.rows[0];
    tr.textContent = '';
    COLUMNS.forEach((c) => {
      const th = document.createElement('th');
      th.scope = 'col';
      if (c.num) th.className = 'num';
      if (c.sortable === false) {
        const label = document.createElement('span');
        label.className = 'visually-hidden';
        label.textContent = c.label;
        th.append(label);
        tr.append(th);
        return;
      }
      const active = state.sort.key === c.key;
      th.setAttribute('aria-sort', active ? (state.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      const b = document.createElement('button');
      b.type = 'button';
      b.append(document.createTextNode(c.label));
      const arrow = document.createElement('span');
      arrow.className = 'arrow';
      arrow.setAttribute('aria-hidden', 'true');
      arrow.textContent = active ? (state.sort.dir === 'asc' ? '▲' : '▼') : '';
      b.append(arrow);
      b.addEventListener('click', () => {
        if (state.sort.key === c.key) state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
        else { state.sort.key = c.key; state.sort.dir = c.num ? 'desc' : 'asc'; }
        render();
      });
      th.append(b);
      tr.append(th);
    });
  }

  function sortedRows() {
    const col = COLUMNS.find((c) => c.key === state.sort.key);
    if (!col || !col.value) return state.rows;
    return state.rows.slice().sort((a, b) => L.compareValues(col.value(a), col.value(b), state.sort.dir) || a.id - b.id);
  }

  function updateScores() {
    // A Scan row not checked yet keeps its score on YC data alone, so it still ranks and exports next to checked rows.
    state.rows.forEach((row) => {
      row.score = row.result ? S.scoreAccount(row.input, row.result)
        : row.input.yc ? S.scoreAccount(row.input, { ...noGithubSignals(row.input), noGithub: 'Not checked yet: scored on YC data only' }) : null;
    });
  }

  // "Label: Title (note), Title (note)." with each title linking to its posting.
  function jobLinks(label, items, note) {
    const p = document.createElement('p');
    p.append(`${label}: `);
    items.forEach((x, i) => {
      if (i) p.append('; ');
      if (x.url) {
        const a = document.createElement('a');
        a.href = x.url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = x.title;
        p.append(a);
      } else p.append(x.title);
      const n = note(x);
      if (n) p.append(` (${n})`);
    });
    p.append('.');
    return p;
  }

  function whyRow(row) {
    const tr = document.createElement('tr');
    tr.className = 'why-row';
    const td = document.createElement('td');
    td.colSpan = COLUMNS.length;
    const inner = document.createElement('div');
    inner.className = 'why-inner';
    const head = document.createElement('p');
    head.textContent = `Tier ${row.score.tier}: ${row.score.tierReason}. ${row.score.play}: ${row.score.pitch}`;
    inner.append(head);
    if (row.score.eolFindings.length) {
      const eol = document.createElement('p');
      eol.textContent = `End-of-life findings: ${row.score.eolFindings.join('; ')}.`;
      inner.append(eol);
    }
    const jobs = r(row).jobs;
    if (jobs && !jobs.error) {
      [
        ['Hiring for developer productivity, platform, DevEx or AI enablement', jobs.focusRoles, (x) => x.focus],
        ['Job posts naming AI coding tools', jobs.aiPosts, (x) => x.tools.join(', ')],
        ['Newest engineering roles', (jobs.roles || []).slice(0, 5), (x) => (x.postedAt ? `posted ${String(x.postedAt).slice(0, 10)}` : '')],
      ].forEach(([label, items, note]) => { if (items && items.length) inner.append(jobLinks(`${label} (${jobs.source})`, items, note)); });
    }
    const funding = r(row).funding;
    if (funding && funding.events.length) {
      inner.append(jobLinks('Funding found (SEC Form D, last 12 months; news, last 6 months)', funding.events,
        (x) => [x.date, x.amount ? `${x.amountKind ? `${x.amountKind} ` : ''}$${x.amount.toLocaleString('en-US')}` : '', x.source, `${x.confidence} confidence${x.confidence === 'low' ? ', not scored' : ''}`].filter(Boolean).join(', ')));
    }
    const grid = document.createElement('div');
    grid.className = 'why-grid';
    ['Fit', 'Timing'].forEach((kind) => {
      const box = document.createElement('div');
      const h = document.createElement('h3');
      h.textContent = `${kind} ${(kind === 'Fit' ? row.score.fit : row.score.timing).toFixed(1)} / 10`;
      const ul = document.createElement('ul');
      row.score.reasons.filter((x) => x.score === kind).forEach((x) => {
        const li = document.createElement('li');
        const pts = document.createElement('span');
        pts.className = 'pts';
        pts.textContent = x.points === null ? '·' : `+${x.points.toFixed(1)}`;
        if (x.points === 0) li.className = 'zero';
        li.append(pts, document.createTextNode(` ${x.group}: ${x.detail}${x.max !== null ? ` (max ${x.max})` : ''}`));
        ul.append(li);
      });
      box.append(h, ul);
      grid.append(box);
    });
    inner.append(grid);
    td.append(inner);
    tr.append(td);
    return tr;
  }

  function render() {
    updateScores();
    renderHead();
    const tbody = els.table.tBodies[0];
    tbody.textContent = '';
    if (!state.rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = COLUMNS.length;
      td.className = 'empty-row';
      td.textContent = 'Click Scan above to find companies, or load a CSV.';
      tr.append(td);
      tbody.append(tr);
    }
    for (const row of sortedRows()) {
      const tr = document.createElement('tr');
      COLUMNS.forEach((c) => {
        const td = document.createElement('td');
        if (c.num) td.className = 'num';
        else if (c.cls) td.className = c.cls;
        td.append(c.cell(row));
        tr.append(td);
      });
      tbody.append(tr);
      if (row.score && state.expanded.has(row.id)) tbody.append(whyRow(row));
    }
    renderSummary();
  }

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }

  function renderTierSummary() {
    const scored = state.rows.filter((row) => row.score);
    els.tierCounts.forEach((el, i) => { el.textContent = String(scored.filter((row) => row.score.tier === i + 1).length); });
    els.scoredCount.textContent = String(scored.length);
    els.totalCount.textContent = state.rows.length ? `of ${state.rows.length} account${state.rows.length === 1 ? '' : 's'}` : 'No accounts loaded';
  }

  function renderSummary() {
    renderTierSummary();
    if (!state.rows.length) { els.summary.textContent = ''; return; }
    const counts = {};
    state.rows.forEach((row) => { counts[row.status] = (counts[row.status] || 0) + 1; });
    els.summary.textContent = Object.keys(STATUS)
      .filter((k) => counts[k])
      .map((k) => `${counts[k]} ${STATUS[k].label.toLowerCase()}`)
      .join(' · ');
  }

  function renderRate() {
    els.rate.textContent = '';
    if (state.rateError) {
      const s = document.createElement('span');
      s.className = 'bad';
      s.textContent = state.rateError;
      els.rate.append(s);
      return;
    }
    const parts = [];
    const fmt = (name, x) => {
      if (!x) return;
      const s = document.createElement('span');
      s.textContent = `${name}: ${x.remaining.toLocaleString()} of ${x.limit.toLocaleString()} requests left, resets ${resetTime(x.reset)}`;
      if (x.remaining === 0) s.className = 'bad';
      parts.push(s);
    };
    fmt('Core API', state.rate.core);
    fmt('Search', state.rate.search);
    parts.forEach((p, i) => { if (i) els.rate.append(document.createTextNode(' · ')); els.rate.append(p); });
  }

  function updateControls() {
    const token = els.token.value.trim();
    const pending = state.rows.some((r) => needsFetch(r, token));
    els.fetch.disabled = state.running || !pending;
    if (state.rows.some((r) => r.status === 'rate_limited' || r.status === 'stopped' || r.status === 'error')) els.fetch.textContent = 'Fetch remaining';
    else if (pending && state.rows.every((r) => !needsFetch(r, token) || r.status === 'done')) els.fetch.textContent = 'Fetch exact languages';
    else els.fetch.textContent = 'Fetch GitHub signals';
    els.stop.hidden = !state.running;
    els.clearCache.disabled = state.running || (!state.cache.size && !hasDiscovery());
    els.exportBtn.disabled = state.running || !state.rows.some((r) => r.result || r.input.yc);
    els.sample.disabled = state.running;
    els.scan.disabled = state.running || state.discovering;
    els.file.disabled = state.running;
    els.text.readOnly = state.running;
  }

  function exportCSV() {
    updateScores();
    const header = ['company', 'github_org', 'tier', 'fit', 'timing', 'play', 'pitch', 'tech_debt_score', 'outreach_draft',
      'domain', 'team_size', 'yc_batch', 'yc_stage', 'yc_hiring', 'funding_events', 'open_eng_roles', 'new_eng_roles_30d', 'hiring_trend', 'hiring_focus_roles', 'ai_tool_job_posts', 'job_board', 'ai_coding_tools', 'existing_devin_user',
      'eng_headcount', 'hiring_engineers', 'recent_funding', 'public_repos',
      'active_repos_90d', 'open_issues', 'open_issues_note', 'outdated_deps_share', 'deps_checked', 'eol_findings', 'stars', 'top_languages', 'languages_method', 'status', 'notes'];
    header.push('fit_reasons', 'timing_reasons');
    const byTier = (a, b) => a.score.tier - b.score.tier || b.score.combined - a.score.combined || a.id - b.id;
    const reasons = (score, kind) => score.reasons
      .filter((x) => x.score === kind && x.points)
      .map((x) => `${x.group} +${x.points.toFixed(1)}: ${x.detail}`).join('; ');
    const lines = [header].concat(state.rows.filter((row) => row.score).sort(byTier).map((row) => {
      const res = r(row);
      const y = row.input.yc || {};
      const jobsOk = Boolean(res.jobs && !res.jobs.error);
      return [
        row.input.company, res.login || row.input.github_org,
        row.score ? row.score.tier : '', row.score ? row.score.fit : '', row.score ? row.score.timing : '',
        row.score ? row.score.play : '', row.score ? row.score.pitch : '',
        row.score.techDebtScore, row.score.outreachDraft,
        row.input.domain || '', y.teamSize ?? '', y.batch || '', y.stage || '', row.input.yc ? (y.isHiring ? 'Y' : 'N') : '',
        (res.funding ? res.funding.events : []).map((x) => `${x.date} ${x.amount ? `$${x.amount} ` : ''}${x.source} (${x.confidence}): ${x.title} ${x.url}`).join('; '),
        jobsOk ? res.jobs.engineering : '', jobsOk && res.jobs.datedEngineering ? res.jobs.recentEngineering : '',
        jobsOk && res.jobs.trend ? `${res.jobs.trend.from} -> ${res.jobs.trend.to} since ${res.jobs.trend.since}` : '',
        jobsOk ? (res.jobs.focusRoles || []).map((x) => `${x.focus}: ${x.title} ${x.url}`.trim()).join('; ') : '',
        jobsOk ? (res.jobs.aiPosts || []).map((x) => `${x.tools.join('/')}: ${x.title} ${x.url}`.trim()).join('; ') : '',
        jobsOk ? `${res.jobs.source}:${res.jobs.slug}` : '',
        row.score.aiTools.join('; '), row.score.existingDevinUser ? 'Y' : '',
        row.input.eng_headcount, row.input.hiring_engineers, row.input.recent_funding,
        res.publicRepos, res.activeRepos, res.openIssues, res.openIssuesIncomplete ? 'partial_search_result' : res.openIssuesIncludePrs ? 'includes_prs' : '',
        res.dependencies && res.dependencies.checked ? Math.round(res.dependencies.share * 100) / 100 : '', res.dependencies ? res.dependencies.checked : '',
        (row.score.eolFindings || []).join('; '),
        res.stars, res.languages ? L.formatLanguages(res.languages) : '',
        row.result ? (res.languagesExact ? 'exact_bytes' : 'estimated_by_repo_size') : '',
        STATUS[row.status].label, row.input.notes,
        reasons(row.score, 'Fit'), reasons(row.score, 'Timing'),
      ];
    }));
    const blob = new Blob([L.toCSV(lines)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `territory-scored-accounts-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  const tiers = S.SCORING_CONFIG.tiers;
  const scanFit = tiers.scan && tiers.scan.fitMin !== tiers.fitMin ? ` (Scan: ${tiers.scan.fitMin})` : '';
  $('hint-tier-1').textContent = `Fit ≥ ${tiers.fitMin}${scanFit} and Timing ≥ ${tiers.timingMin}`;
  $('hint-tier-2').textContent = `Fit ≥ ${tiers.fitMin}${scanFit} or Timing ≥ ${tiers.timingMin}`;

  render();
  updateControls();
  refreshRateLimit();

  // ?scan=<github_org>[&company=Name&headcount=N&hiring=Y&funding=Y] loads that one account and scans it (cached if recent).
  const params = new URLSearchParams(location.search);
  if (params.get('scan')) {
    const org = params.get('scan');
    els.text.value = L.toCSV([
      ['company', 'github_org', 'eng_headcount', 'hiring_engineers', 'recent_funding'],
      [params.get('company') || L.normalizeOrg(org), L.normalizeOrg(org), params.get('headcount') || '', params.get('hiring') || '', params.get('funding') || ''],
    ]);
    setRowsFromText(els.text.value);
    run();
  }
})();
