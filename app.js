(function () {
  'use strict';

  const L = window.TerritoryLib;
  const S = window.TerritoryScoring;
  const API = 'https://api.github.com';
  const LANGUAGE_CONCURRENCY = 8;
  // Dependency scan: root files from this many recently pushed and inactive repos, and at most this many package lookups per org.
  const DEPENDENCY_ACTIVE_REPOS = 20;
  const DEPENDENCY_INACTIVE_REPOS = 10;
  const DEPENDENCY_LOOKUPS = 150;
  // Fetched results (never the token) are kept in this browser for this long, so re-runs and reloads skip the API.
  const RESULTS_CACHE_KEY = 'territory-planner:results';
  const RESULTS_CACHE_HOURS = 24;
  // Apollo results from Scan (companies, not the access code) are reused for this long, so a repeat Scan costs no credits.
  const DISCOVERY_CACHE_KEY = 'territory-planner:discovery';
  const DISCOVERY_CACHE_DAYS = 7;
  const WORKER_URL_KEY = 'territory-planner:worker-url';
  const AI_TOOLS = S.SCORING_CONFIG.aiCodingTools;
  const $ = (id) => document.getElementById(id);

  const els = {
    workerUrl: $('worker-url'), accessCode: $('access-code'), scanLimit: $('scan-limit'), minGrowth: $('min-growth'), scan: $('scan'), scanStatus: $('scan-status'),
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
    // True while Scan waits on Apollo, so a second click can't send another paid request.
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
    state.cache.forEach((v, k) => { if (!merged.has(k) || v.fetchedAt >= merged.get(k).fetchedAt) merged.set(k, v); });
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

  // A cached result, unless it has aged past RESULTS_CACHE_HOURS while the tab stayed open.
  function freshCached(key) {
    const hit = state.cache.get(key);
    if (hit && Date.now() - hit.fetchedAt > RESULTS_CACHE_HOURS * 3600e3) { state.cache.delete(key); return null; }
    return hit || null;
  }

  function ago(date) {
    const min = Math.round((Date.now() - date) / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min} min ago`;
    const h = Math.round(min / 60);
    return `${h} hour${h === 1 ? '' : 's'} ago`;
  }

  // ---------- GitHub API ----------

  class ApiError extends Error {
    constructor(kind, message, extra) { super(message); this.kind = kind; Object.assign(this, extra); }
  }

  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  });

  function trackRate(res) {
    const resource = res.headers.get('x-ratelimit-resource');
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (!resource || remaining === null) return;
    state.rate[resource] = {
      remaining: Number(remaining),
      limit: Number(res.headers.get('x-ratelimit-limit')),
      reset: Number(res.headers.get('x-ratelimit-reset')),
    };
    renderRate();
  }

  async function request(url, token, signal) {
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (token) headers.Authorization = `Bearer ${token}`;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, { headers, signal, cache: 'no-store' });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        throw new ApiError('network', 'Could not reach api.github.com. Check your connection or any blocking extension.');
      }
      trackRate(res);
      if (res.ok) return { data: await res.json(), link: res.headers.get('link') };

      const body = await res.json().catch(() => ({}));
      const msg = body.message || res.statusText;
      if (res.status === 404) throw new ApiError('not_found', 'Not found');
      if (res.status === 401) throw new ApiError('auth', 'GitHub rejected the token (401 Bad credentials). Fix it or clear the token field to run unauthenticated.');
      if (res.status === 403 || res.status === 429) {
        const resource = res.headers.get('x-ratelimit-resource') || 'core';
        const retryAfter = Number(res.headers.get('retry-after')) || 0;
        if (res.headers.get('x-ratelimit-remaining') === '0') {
          throw new ApiError('rate_limit', msg, { resource, reset: Number(res.headers.get('x-ratelimit-reset')) });
        }
        // Secondary (abuse) limits send Retry-After; short waits are worth absorbing.
        if (retryAfter && retryAfter <= 60 && attempt < 2) { await sleep(retryAfter * 1000 + 250, signal); continue; }
        if (/rate limit/i.test(msg)) {
          throw new ApiError('rate_limit', msg, { resource, reset: Math.floor(Date.now() / 1000) + (retryAfter || 60) });
        }
      }
      if (res.status >= 500 && attempt < 2) { await sleep(1000 * (attempt + 1), signal); continue; }
      throw new ApiError('http', `GitHub returned ${res.status}: ${msg}`, { status: res.status });
    }
  }

  async function pool(items, size, fn) {
    let i = 0;
    const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length) { const item = items[i++]; await fn(item); }
    });
    await Promise.all(workers);
  }

  async function countOpenIssues(profile, token, signal, progress) {
    const qualifier = profile.type === 'Organization' ? 'org' : 'user';
    const url = `${API}/search/issues?q=${encodeURIComponent(`${qualifier}:${profile.login} is:issue is:open is:public`)}&per_page=1`;
    const data = await search(url, token, signal, progress);
    return { count: data.total_count, incomplete: Boolean(data.incomplete_results) };
  }

  // PRs opened by AI coding agents (SCORING_CONFIG.aiCodingTools bots) in the last 12 months. Repeated author: qualifiers are ORed.
  async function countAgentPrs(profile, token, signal, progress) {
    const bots = AI_TOOLS.flatMap((t) => t.bots || []);
    if (!bots.length) return null;
    const qualifier = profile.type === 'Organization' ? 'org' : 'user';
    const since = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
    const q = `${qualifier}:${profile.login} is:pr is:public created:>=${since} ${bots.map((b) => `author:app/${b}`).join(' ')}`;
    const data = await search(`${API}/search/issues?q=${encodeURIComponent(q)}&per_page=100`, token, signal, progress);
    const counts = L.countBotPrs(data.items, data.total_count, AI_TOOLS);
    // Per-tool counts come from the first 100 PRs; past that, count Devin separately so an existing customer is never missed.
    const devin = AI_TOOLS.find((t) => t.tool === 'Devin');
    if (data.total_count > (data.items || []).length && devin && devin.bots.length && !counts.byTool.Devin) {
      const dq = `${qualifier}:${profile.login} is:pr is:public created:>=${since} ${devin.bots.map((b) => `author:app/${b}`).join(' ')}`;
      const d = await search(`${API}/search/issues?q=${encodeURIComponent(dq)}&per_page=1`, token, signal, progress);
      if (d.total_count) counts.byTool.Devin = d.total_count;
    }
    return counts;
  }

  async function search(url, token, signal, progress) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return (await request(url, token, signal)).data;
      } catch (e) {
        // The search limit (10/min unauthenticated, 30/min with a token) resets every minute, so wait it out.
        const waitMs = e.kind === 'rate_limit' && e.resource === 'search' ? e.reset * 1000 - Date.now() + 1000 : -1;
        if (waitMs < 0 || waitMs > 65000) throw e;
        progress(`Waiting ${Math.ceil(waitMs / 1000)}s for the search rate limit`);
        await sleep(waitMs, signal);
      }
    }
    throw new ApiError('rate_limit', 'Search rate limit', { resource: 'search' });
  }

  // ---------- Dependencies (raw.githubusercontent.com + deps.dev) ----------

  // Plain GET that never carries the GitHub token. 404 -> null.
  async function fetchPublic(url, signal, as) {
    const host = new URL(url).host;
    let res;
    try {
      res = await fetch(url, { signal });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new Error(`could not reach ${host}`);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${host} returned ${res.status}`);
    return as === 'json' ? res.json() : res.text();
  }

  // Latest version per package, shared across orgs and runs.
  const latestCache = new Map();

  function fetchDependencies(repos, signal, progress) {
    return L.scanDependencies(repos, {
      fetchText: (url) => fetchPublic(url, signal, 'text'),
      fetchJson: (url) => fetchPublic(url, signal, 'json'),
      latestCache,
      progress,
      now: Date.now(),
    }, { activeRepos: DEPENDENCY_ACTIVE_REPOS, inactiveRepos: DEPENDENCY_INACTIVE_REPOS, maxLookups: DEPENDENCY_LOOKUPS });
  }

  async function fetchSignals(org, token, signal, progress) {
    progress('Looking up account');
    let profile;
    try {
      profile = (await request(`${API}/users/${encodeURIComponent(org)}`, token, signal)).data;
    } catch (e) {
      if (e.kind === 'not_found') throw new ApiError('not_found', `No GitHub org or user named "${org}"`);
      throw e;
    }

    const base = profile.type === 'Organization'
      ? `${API}/orgs/${encodeURIComponent(profile.login)}/repos?type=public&per_page=100`
      : `${API}/users/${encodeURIComponent(profile.login)}/repos?type=owner&per_page=100`;
    const totalPages = Math.max(1, Math.ceil(profile.public_repos / 100));
    const repos = [];
    let url = base;
    for (let page = 1; url; page++) {
      progress(`Listing repos, page ${page} of ${totalPages}`);
      const r = await request(url, token, signal);
      repos.push(...r.data);
      url = L.nextPageUrl(r.link);
    }

    const summary = L.summarizeRepos(repos, Date.now(), L.ACTIVE_WINDOW_DAYS);

    let languages;
    let languageTotals;
    let languagesExact = false;
    let languageSkipped = 0;
    const langRepos = L.languageRepos(repos);
    if (token) {
      const totals = {};
      let done = 0;
      await pool(langRepos, LANGUAGE_CONCURRENCY, async (repo) => {
        try {
          L.addLanguageBytes(totals, (await request(`${API}/repos/${repo.full_name}/languages`, token, signal)).data);
        } catch (e) {
          if (e.kind === 'rate_limit' || e.kind === 'auth' || e.name === 'AbortError') throw e;
          languageSkipped++;
        }
        done++;
        if (done % 5 === 0 || done === langRepos.length) progress(`Reading languages, ${done} of ${langRepos.length} repos`);
      });
      languageTotals = totals;
      languagesExact = true;
    } else {
      languageTotals = L.approxLanguageBytes(repos);
    }
    languages = L.topLanguages(languageTotals, 5);

    progress('Counting open issues');
    let openIssues;
    let openIssuesIncludePrs = false;
    let openIssuesIncomplete = false;
    try {
      ({ count: openIssues, incomplete: openIssuesIncomplete } = await countOpenIssues(profile, token, signal, progress));
    } catch (e) {
      if (e.kind === 'auth' || e.name === 'AbortError') throw e;
      openIssues = summary.openIssuesAndPrs;
      openIssuesIncludePrs = true;
    }

    progress('Checking dependencies');
    let dependencies;
    try {
      dependencies = await fetchDependencies(langRepos, signal, progress);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      dependencies = { reposSampled: 0, manifests: 0, packages: 0, checked: 0, outdated: 0, share: 0, examples: [], repos: [], error: e.message };
    }

    progress('Checking AI coding tools');
    let aiTools;
    try {
      aiTools = await L.scanAiTools(repos, { fetchText: (u) => fetchPublic(u, signal, 'text'), now: Date.now() }, AI_TOOLS, S.SCORING_CONFIG.fit.aiAdoption.configFiles.maxRepos);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      aiTools = { reposScanned: 0, reposWithTools: 0, share: 0, byTool: {}, examples: [], error: e.message };
    }
    let botPrs;
    try {
      botPrs = await countAgentPrs(profile, token, signal, progress);
    } catch (e) {
      if (e.kind === 'auth' || e.name === 'AbortError') throw e;
      botPrs = { error: e.kind === 'rate_limit' ? 'GitHub search rate limit' : e.message };
    }

    return {
      login: profile.login,
      type: profile.type,
      publicRepos: profile.public_repos,
      activeRepos: summary.activeRepos,
      stars: summary.stars,
      openIssues,
      openIssuesIncludePrs,
      openIssuesIncomplete,
      languages,
      languageTotals,
      languagesExact,
      // Kept for the legacy signals in scoring.js (Python 2-era, AngularJS, large repos).
      repoFacts: langRepos.map((x) => ({
        name: x.name, description: x.description, topics: x.topics, language: x.language, size: x.size, pushed_at: x.pushed_at,
      })),
      dependencies,
      aiTools,
      botPrs,
      languageRepoCount: langRepos.length,
      languageSkipped,
      fetchedAt: new Date(),
    };
  }

  // A company found by Scan: match its GitHub org by website, then add its public job board. CSV rows go straight to fetchSignals.
  async function fetchAccount(input, token, signal, progress) {
    if (!input.domain) return fetchSignals(input.github_org, token, signal, progress);
    let org = input.github_org;
    if (!org) {
      progress('Finding GitHub org');
      org = await findGithubOrg(input, token, signal, progress);
    }
    const result = org ? await fetchSignals(org, token, signal, progress) : noGithubSignals(input);
    progress('Checking job boards');
    try {
      result.jobs = await L.findJobBoard(input.company, input.domain, { fetchJson: (u) => fetchPublic(u, signal, 'json') }, AI_TOOLS);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      result.jobs = { error: e.message };
    }
    return result;
  }

  // GitHub signals for a company with no matching org: all neutral, so it is scored on Apollo and job-board signals alone.
  function noGithubSignals(input) {
    return {
      login: null, noGithub: `No public GitHub org with ${input.domain} as its website`,
      publicRepos: 0, activeRepos: 0, stars: 0, openIssues: 0, languages: [], languageTotals: {}, languagesExact: true,
      repoFacts: [], dependencies: null, aiTools: null, botPrs: null, languageRepoCount: 0, languageSkipped: 0, fetchedAt: new Date(),
    };
  }

  // Tries likely logins, then GitHub's org search by name; only an org whose profile website is on the company's domain counts.
  async function findGithubOrg(input, token, signal, progress) {
    const profiles = [];
    const tried = new Set();
    const check = async (login) => {
      if (tried.has(login.toLowerCase())) return null;
      tried.add(login.toLowerCase());
      try {
        profiles.push((await request(`${API}/users/${encodeURIComponent(login)}`, token, signal)).data);
      } catch (e) {
        if (e.kind !== 'not_found') throw e;
      }
      return L.matchGithubOrg(input.domain, profiles);
    };
    for (const login of L.orgCandidates(input.company, input.domain).slice(0, 3)) {
      const hit = await check(login);
      if (hit) return hit;
    }
    const data = await search(`${API}/search/users?q=${encodeURIComponent(`${input.company} type:org`)}&per_page=5`, token, signal, progress);
    for (const item of (data.items || []).slice(0, 3)) {
      const hit = await check(item.login);
      if (hit) return hit;
    }
    return null;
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
    targets.forEach((r) => {
      if (Array.isArray(only) || (token && r.result && !r.result.languagesExact)) state.cache.delete(rowKey(r.input));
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
            }));
          }
          state.cache.set(key, await inflight.get(key));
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

  function loadDiscovery(params) {
    try {
      const d = JSON.parse(localStorage.getItem(DISCOVERY_CACHE_KEY) || 'null');
      if (!d || d.params.limit !== params.limit || d.params.minGrowthPct !== params.minGrowthPct || d.params.worker !== params.worker) return null;
      if (!(Date.now() - d.fetchedAt < DISCOVERY_CACHE_DAYS * 86400e3) || !Array.isArray(d.companies)) return null;
      return d;
    } catch (e) {
      return null;
    }
  }

  // Scan: Apollo discovery + enrichment through the Worker, then the usual per-account fetch and scoring.
  async function scan() {
    if (state.running || state.discovering) return;
    const worker = els.workerUrl.value.trim().replace(/\/+$/, '');
    if (!/^https:\/\/|^http:\/\/localhost[:/]/.test(worker)) {
      scanStatus('Enter your Cloudflare Worker URL (https://…). The README explains how to deploy it with your Apollo key.', true);
      els.workerUrl.focus();
      return;
    }
    try { localStorage.setItem(WORKER_URL_KEY, worker); } catch (e) { /* storage disabled */ }
    const params = { limit: Number(els.scanLimit.value), minGrowthPct: Number(els.minGrowth.value) || 0, worker };
    let data = loadDiscovery(params);
    const cached = Boolean(data);
    if (!data) {
      state.discovering = true;
      updateControls();
      scanStatus('Searching Apollo for AI companies (1–500 employees, US)…');
      const headers = { 'content-type': 'application/json' };
      const code = els.accessCode.value.trim();
      if (code) headers['x-access-code'] = code;
      try {
        let res;
        try {
          res = await fetch(`${worker}/discover`, { method: 'POST', headers, body: JSON.stringify({ limit: params.limit, minGrowthPct: params.minGrowthPct }) });
        } catch (e) {
          throw new Error(`Could not reach the Worker at ${worker}. Check the URL and that this site's origin is in its ALLOWED_ORIGINS.`);
        }
        const body = await res.json().catch(() => ({}));
        if (res.status === 401) throw new Error('The Worker rejected the access code.');
        if (res.status === 429) throw new Error('Apollo rate limit reached. Wait a minute and Scan again.');
        if (!res.ok) throw new Error(`Worker error (${res.status}): ${body.error || res.statusText}`);
        data = { params, fetchedAt: Date.now(), companies: body.companies || [], credits: body.credits, total: body.pagination ? body.pagination.total_entries : null };
        try { localStorage.setItem(DISCOVERY_CACHE_KEY, JSON.stringify(data)); } catch (e) { /* storage full or disabled */ }
      } catch (e) {
        scanStatus(e.message, true);
        return;
      } finally {
        state.discovering = false;
        updateControls();
      }
    }
    const seen = new Set();
    const companies = data.companies.map(L.companyFromApollo).filter((c) => c.domain && !seen.has(c.domain) && seen.add(c.domain));
    const skipped = data.companies.length - companies.length;
    const n = companies.length;
    scanStatus(`${n} compan${n === 1 ? 'y' : 'ies'} found${data.total ? ` of ${data.total.toLocaleString()} matches` : ''}`
      + `${cached ? `, saved ${ago(data.fetchedAt)} (no Apollo credits used; Clear cache to search again)` : data.credits ? `, about ${data.credits} Apollo credits used` : ''}`
      + `${skipped ? `. ${skipped} without a website or duplicated were skipped` : ''}.`
      + `${n && !els.token.value.trim() ? ' Add a GitHub token below: each company takes about 10 GitHub requests and the free limit is 60 per hour.' : ''}`);
    els.csvFallback.open = false;
    setRows(companies);
    hideBanner();
    updateControls();
    scheduleRender();
    if (n) run();
  }

  els.scan.addEventListener('click', scan);
  try { els.workerUrl.value = localStorage.getItem(WORKER_URL_KEY) || ''; } catch (e) { /* storage disabled */ }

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
      key: 'growth', label: 'Headcount growth (12m)', num: true, value: (row) => growth12(row),
      cell: (row) => {
        const g = growth12(row);
        if (g === null) return text('');
        const s = text(`${g > 0 ? '+' : ''}${Math.round(g)}%`);
        if (row.input.apollo.employees) s.title = `About ${num(row.input.apollo.employees)} employees (Apollo)`;
        return s;
      },
    },
    {
      key: 'engRoles', label: 'Open eng roles', num: true, value: (row) => (r(row).jobs && !r(row).jobs.error ? r(row).jobs.engineering : null),
      cell: (row) => {
        const j = r(row).jobs;
        if (!j) return text(row.input.domain && row.result ? '—' : '');
        if (j.error) return approx('—', `Job board could not be checked: ${j.error}`);
        const s = text(num(j.engineering));
        s.title = `${j.engineering} engineering of ${j.total} open roles on ${j.source} (${j.slug})${j.examples.length ? `: ${j.examples.join('; ')}` : ''}`;
        return s;
      },
    },
    {
      key: 'lastRound', label: 'Last round', value: (row) => (row.input.apollo && Date.parse(row.input.apollo.latestFundingDate)) || null,
      cell: (row) => {
        const a = row.input.apollo;
        const at = a && Date.parse(a.latestFundingDate);
        if (!at) return text('');
        return text(`${a.latestFundingStage || 'Round'} · ${new Date(at).toLocaleDateString([], { month: 'short', year: 'numeric' })}`);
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

  function growth12(row) {
    const a = row.input.apollo;
    if (!a) return null;
    return typeof a.growth12 === 'number' ? a.growth12 : typeof a.growth6 === 'number' ? a.growth6 * 2 : null;
  }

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
    state.rows.forEach((row) => { row.score = row.result ? S.scoreAccount(row.input, row.result) : null; });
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
    els.exportBtn.disabled = state.running || !state.rows.some((r) => r.result);
    els.sample.disabled = state.running;
    els.scan.disabled = state.running || state.discovering;
    els.file.disabled = state.running;
    els.text.readOnly = state.running;
  }

  function exportCSV() {
    updateScores();
    const header = ['company', 'github_org', 'tier', 'fit', 'timing', 'play', 'pitch', 'tech_debt_score', 'outreach_draft',
      'domain', 'employees', 'headcount_growth_12m_pct', 'open_eng_roles', 'job_board', 'latest_funding_stage', 'latest_funding_date', 'ai_coding_tools', 'existing_devin_user',
      'eng_headcount', 'hiring_engineers', 'recent_funding', 'public_repos',
      'active_repos_90d', 'open_issues', 'open_issues_note', 'outdated_deps_share', 'deps_checked', 'eol_findings', 'stars', 'top_languages', 'languages_method', 'status', 'notes'];
    header.push('fit_reasons', 'timing_reasons');
    const byTier = (a, b) => a.score.tier - b.score.tier || b.score.combined - a.score.combined || a.id - b.id;
    const reasons = (score, kind) => score.reasons
      .filter((x) => x.score === kind && x.points)
      .map((x) => `${x.group} +${x.points.toFixed(1)}: ${x.detail}`).join('; ');
    const lines = [header].concat(state.rows.filter((row) => row.score).sort(byTier).map((row) => {
      const res = r(row);
      return [
        row.input.company, res.login || row.input.github_org,
        row.score ? row.score.tier : '', row.score ? row.score.fit : '', row.score ? row.score.timing : '',
        row.score ? row.score.play : '', row.score ? row.score.pitch : '',
        row.score.techDebtScore, row.score.outreachDraft,
        row.input.domain || '', row.input.apollo ? row.input.apollo.employees : '', growth12(row) ?? '',
        res.jobs && !res.jobs.error ? res.jobs.engineering : '', res.jobs && !res.jobs.error ? `${res.jobs.source}:${res.jobs.slug}` : '',
        row.input.apollo ? row.input.apollo.latestFundingStage || '' : '', row.input.apollo && row.input.apollo.latestFundingDate ? row.input.apollo.latestFundingDate.slice(0, 10) : '',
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
  $('hint-tier-1').textContent = `Fit ≥ ${tiers.fitMin} and Timing ≥ ${tiers.timingMin}`;
  $('hint-tier-2').textContent = `Fit ≥ ${tiers.fitMin} or Timing ≥ ${tiers.timingMin}`;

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
