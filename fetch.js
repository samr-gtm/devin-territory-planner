/* GitHub, job-board and dependency fetching shared by the browser app and the nightly scan (scripts/scan.js). No DOM access. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./lib.js'), require('./scoring.js'));
  else root.TerritoryFetch = factory(root.TerritoryLib, root.TerritoryScoring);
})(typeof self !== 'undefined' ? self : this, function (L, S) {
  'use strict';

  const API = 'https://api.github.com';
  const LANGUAGE_CONCURRENCY = 8;
  // Dependency scan: root files from this many recently pushed and inactive repos, and at most this many package lookups per org.
  const DEPENDENCY_ACTIVE_REPOS = 20;
  const DEPENDENCY_INACTIVE_REPOS = 10;
  const DEPENDENCY_LOOKUPS = 150;
  // Login guesses tried per company when looking for its GitHub org.
  const ORG_GUESSES = 3;
  const AI_TOOLS = S.SCORING_CONFIG.aiCodingTools;

  /*
   * opts.onRate(resource, { remaining, limit, reset }): called with GitHub's rate-limit headers.
   * opts.requestInit: extra fetch() options for GitHub calls (the browser passes { cache: 'no-store' }).
   * opts.exactLanguages: false skips the per-repo languages call even with a token (the nightly scan saves quota this way).
   * opts.orgCache: Map-like domain -> GitHub login, or null for "no org"; filled as orgs are looked up.
   * opts.fetch: fetch implementation (tests pass a stub).
   * opts.funding: { userAgent, formDMonths, newsMonths } turns on the funding check (SEC Form D + news). Node only.
   */
  function createFetcher(opts = {}) {
    const orgCache = opts.orgCache || new Map();
    const fetch = opts.fetch || ((...args) => globalThis.fetch(...args));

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
      if (!resource || remaining === null || !opts.onRate) return;
      opts.onRate(resource, {
        remaining: Number(remaining),
        limit: Number(res.headers.get('x-ratelimit-limit')),
        reset: Number(res.headers.get('x-ratelimit-reset')),
      });
    }

    async function request(url, token, signal) {
      const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
      if (token) headers.Authorization = `Bearer ${token}`;
      for (let attempt = 0; ; attempt++) {
        let res;
        try {
          res = await fetch(url, { ...opts.requestInit, headers, signal });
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
      if (token && opts.exactLanguages !== false) {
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
    // Every company also gets its public job board (Greenhouse, Lever, Ashby), tried by slug; jobs stays null when none is found.
    async function addJobs(result, input, signal, progress, login) {
      progress('Checking job boards');
      try {
        result.jobs = await L.findJobBoard(input.company, input.domain, { fetchJson: (u) => fetchPublic(u, signal, 'json') }, AI_TOOLS,
          { focus: S.SCORING_CONFIG.hiringFocus, newRoleDays: S.SCORING_CONFIG.newRoleDays, now: Date.now(), slugs: [input.github_org || login] });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        result.jobs = { error: e.message };
      }
      return result;
    }


    // ---------- Funding (nightly scan only: SEC's API has no CORS and requires a User-Agent with a contact email) ----------

    // SEC fair access: at most 10 requests a second. Spaced at 5 a second.
    let secNext = 0;
    async function fetchSec(url, as, signal) {
      const wait = secNext - Date.now();
      secNext = Math.max(Date.now(), secNext) + 200;
      if (wait > 0) await sleep(wait, signal);
      const res = await fetch(url, { signal, headers: { 'User-Agent': opts.funding.userAgent, Accept: as === 'json' ? 'application/json' : 'application/xml' } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`sec.gov returned ${res.status}`);
      return as === 'json' ? res.json() : res.text();
    }

    const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

    // Form D filings in the last formDMonths whose issuer is the company (see L.matchFormD for confidence).
    async function formDFilings(input, signal) {
      const now = Date.now();
      const q = new URLSearchParams({ forms: 'D', dateRange: 'custom', startdt: isoDay(now - opts.funding.formDMonths * 30.44 * 864e5), enddt: isoDay(now), entityName: input.company });
      const d = await fetchSec(`https://efts.sec.gov/LATEST/search-index?${q}`, 'json', signal);
      const hits = (d && d.hits && d.hits.hits) || [];
      const events = [];
      for (const h of hits.slice(0, 10)) {
        const src = h._source || {};
        const m = L.matchFormD(src, input.company, input.yc && input.yc.location);
        if (!m || events.length >= 3) continue;
        const adsh = src.adsh || String(h._id || '').split(':')[0];
        const cik = String((src.ciks || [])[0] || '').replace(/^0+/, '');
        const folder = `https://www.sec.gov/Archives/edgar/data/${cik}/${adsh.replace(/-/g, '')}`;
        let doc = {};
        try { doc = L.parseFormD(await fetchSec(`${folder}/primary_doc.xml`, 'text', signal)); } catch (e) { if (e.name === 'AbortError') throw e; }
        events.push({
          source: 'SEC Form D', date: doc.firstSale || src.file_date, filed: src.file_date,
          amount: doc.amountSold || doc.amountOffered || null, amountKind: doc.amountSold ? 'sold' : doc.amountOffered ? 'offered' : null,
          title: m.issuer, url: `${folder}/${adsh}-index.htm`, confidence: m.confidence, why: m.why,
        });
      }
      return events;
    }

    // Hacker News stories (Algolia's public API) in the last newsMonths whose title names the company with a funding word.
    // Google News RSS is not used: news.google.com's robots.txt disallows /rss.
    async function newsStories(input, signal) {
      const since = Math.floor((Date.now() - opts.funding.newsMonths * 30.44 * 864e5) / 1000);
      const q = new URLSearchParams({ query: input.company, tags: 'story', restrictSearchableAttributes: 'title', typoTolerance: 'false', hitsPerPage: '50', numericFilters: `created_at_i>${since}` });
      const d = await fetchPublic(`https://hn.algolia.com/api/v1/search?${q}`, signal, 'json');
      const events = [];
      const seen = new Set();
      for (const h of (d && d.hits) || []) {
        const m = L.matchNewsStory(h, input.company, input.domain);
        const url = h.url || `https://news.ycombinator.com/item?id=${h.objectID}`;
        if (!m || seen.has(url) || events.length >= 3) continue;
        seen.add(url);
        events.push({ source: 'News (via Hacker News)', date: String(h.created_at || '').slice(0, 10), amount: L.parseAmount(h.title), title: h.title, url, confidence: m.confidence, why: m.why });
      }
      return events;
    }

    async function addFunding(result, input, signal, progress) {
      if (!opts.funding || !input.company) return result;
      progress('Checking funding');
      const funding = { events: [], checked: [], errors: [], fetchedAt: new Date().toISOString() };
      for (const [label, fn] of [['SEC Form D', formDFilings], ['Hacker News', newsStories]]) {
        try {
          funding.events.push(...await fn(input, signal));
          funding.checked.push(label);
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          funding.errors.push(`${label}: ${e.message}`);
        }
      }
      funding.events.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      result.funding = funding;
      return result;
    }

    async function fetchAccount(input, token, signal, progress) {
      if (!input.domain) return addJobs(await fetchSignals(input.github_org, token, signal, progress), input, signal, progress);
      let org = input.github_org;
      const known = orgCache.get(input.domain);
      if (!org && known !== undefined) org = known;
      else if (!org) {
        progress('Finding GitHub org');
        org = await findGithubOrg(input, token, signal);
        orgCache.set(input.domain, org);
      }
      const result = org ? await fetchSignals(org, token, signal, progress) : noGithubSignals(input);
      return addFunding(await addJobs(result, input, signal, progress, org), input, signal, progress);
    }

    // GitHub signals for a company with no matching org: all neutral, so it is scored on YC and job-board signals alone.
    function noGithubSignals(input) {
      return {
        login: null, noGithub: `No public GitHub org with ${input.domain} as its website`,
        publicRepos: 0, activeRepos: 0, stars: 0, openIssues: 0, languages: [], languageTotals: {}, languagesExact: true,
        repoFacts: [], dependencies: null, aiTools: null, botPrs: null, languageRepoCount: 0, languageSkipped: 0, fetchedAt: new Date(),
      };
    }

    // Tries the likeliest logins (domain label, company name); only an org whose profile website is on the company's domain counts.
    // GitHub's org search by name is skipped: it rarely finds an org the guesses miss and costs a search plus up to 3 lookups.
    async function findGithubOrg(input, token, signal) {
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
      for (const login of L.orgCandidates(input.company, input.domain).slice(0, ORG_GUESSES)) {
        const hit = await check(login);
        if (hit) return hit;
      }
      return null;
    }

    const fetchFunding = (input, signal) => addFunding({}, input, signal, () => {}).then((r) => r.funding || null);
    return { request, fetchSignals, fetchAccount, findGithubOrg, noGithubSignals, fetchFunding, orgCache };
  }

  return { createFetcher };
});
