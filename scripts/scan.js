#!/usr/bin/env node
/*
 * Nightly scan: the same discovery, enrichment and scoring code as the Scan button, run in Node by .github/workflows/scan.yml.
 * Writes data/scan.json (loaded by Scan on the site), appends team sizes to data/team-history.json and
 * job-board snapshots (engineering roles, new roles, total) to data/hiring-history.json.
 *
 * Each run refreshes the pool companies with no result or the oldest one, until the GitHub rate limit or time budget runs out.
 * Each company also gets a funding check: SEC Form D filings (last 12 months) and Hacker News funding stories (last 6 months).
 * Env: GITHUB_TOKEN (optional; Actions' token allows 1,000 requests/hour), SCAN_POOL, SCAN_MIN_TEAM, SCAN_MAX_MINUTES,
 * SEC_USER_AGENT (SEC fair access requires a User-Agent with a contact email).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const L = require('../lib.js');
const S = require('../scoring.js');
const { createFetcher } = require('../fetch.js');

const DATA_DIR = path.join(__dirname, '..', 'data');
const OUT = path.join(DATA_DIR, 'scan.json');
const HISTORY = path.join(DATA_DIR, 'team-history.json');
const HIRING = path.join(DATA_DIR, 'hiring-history.json');
// Companies kept enriched: the top SCAN_POOL by score on YC data among those with at least SCAN_MIN_TEAM people.
const POOL = Number(process.env.SCAN_POOL) || 400;
const MIN_TEAM = Number(process.env.SCAN_MIN_TEAM) || 5;
const MAX_MINUTES = Number(process.env.SCAN_MAX_MINUTES) || 50;
// A result younger than this is left alone.
const REFRESH_HOURS = 20;
// GitHub org matches (and misses) are looked up again after this many days, so a company that creates an org is found.
const ORG_CACHE_DAYS = 30;
// Stop starting companies when fewer GitHub core requests than this are left.
const RESERVE = 15;
const WORKERS = 3;
const SEC_USER_AGENT = process.env.SEC_USER_AGENT || 'devin-territory-planner sam.rechner00@gmail.com';
const FUNDING = { userAgent: SEC_USER_AGENT, formDMonths: 12, newsMonths: 6 };

const key = (c) => `domain:${c.domain}`;
const { noGithubSignals } = createFetcher();

// Pool companies to fetch this run: never fetched first, then oldest, skipping anything fetched within REFRESH_HOURS.
function refreshOrder(pool, results, now) {
  const age = (c) => {
    const r = results.get(key(c));
    return r ? now - Date.parse(r.fetchedAt) : Infinity;
  };
  return pool.filter((c) => age(c) > REFRESH_HOURS * 3600e3).sort((a, b) => age(b) - age(a));
}

// The top `size` companies with at least minTeam people, by score on YC data alone (stable from night to night).
function choosePool(candidates, minTeam, size, now) {
  return candidates
    .filter((c) => (c.yc.teamSize || 0) >= minTeam)
    .map((c) => ({ c, s: S.scoreAccount(c, noGithubSignals(c), undefined, now) }))
    .sort((a, b) => a.s.tier - b.s.tier || b.s.combined - a.s.combined || (b.c.yc.teamSize || 0) - (a.c.yc.teamSize || 0) || a.c.domain.localeCompare(b.c.domain))
    .slice(0, size)
    .map((x) => x.c);
}

// Appends today's team size per domain when it changed, so growth can later be measured instead of estimated.
function appendHistory(history, candidates, day) {
  for (const c of candidates) {
    if (!c.yc.teamSize) continue;
    const rows = history[c.domain] || (history[c.domain] = []);
    const last = rows[rows.length - 1];
    if (!last || last[1] !== c.yc.teamSize) rows.push([day, c.yc.teamSize]);
  }
  return history;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

async function downloadYc() {
  return Promise.all(L.YC_TAGS.map(async (tag) => {
    const res = await fetch(`${L.YC_API}${tag}.json`);
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`YC directory returned ${res.status} for tag "${tag}"`);
    return res.json();
  }));
}

// domain -> GitHub login (null = no org), dropping entries checked more than ORG_CACHE_DAYS ago. set() records the check time.
function loadOrgCache(prev, now) {
  const orgs = (prev.version === 1 && prev.orgs) || {};
  const at = (prev.version === 1 && prev.orgsCheckedAt) || {};
  const cache = new Map();
  cache.checkedAt = {};
  for (const [domain, login] of Object.entries(orgs)) {
    const t = Date.parse(at[domain]);
    const checked = Number.isFinite(t) ? t : now;
    if (now - checked > ORG_CACHE_DAYS * 864e5) continue;
    cache.set(domain, login);
    cache.checkedAt[domain] = new Date(checked).toISOString();
  }
  const set = cache.set.bind(cache);
  cache.set = (domain, login) => { cache.checkedAt[domain] = new Date().toISOString(); return set(domain, login); };
  const del = cache.delete.bind(cache);
  cache.delete = (domain) => { delete cache.checkedAt[domain]; return del(domain); };
  return cache;
}

async function main() {
  const started = Date.now();
  const token = process.env.GITHUB_TOKEN || '';
  const prev = readJson(OUT, {});
  const results = new Map(Object.entries((prev.version === 1 && prev.results) || {}));
  const orgCache = loadOrgCache(prev, started);
  const hiring = readJson(HIRING, {});
  const rate = {};
  const F = createFetcher({ onRate: (resource, info) => { rate[resource] = info; }, exactLanguages: false, orgCache, funding: FUNDING });

  const companies = L.ycDirectory(await downloadYc());
  const ycFetchedAt = new Date().toISOString();
  const candidates = L.ycCandidates([companies], { minTeam: 1 });
  const pool = choosePool(candidates, MIN_TEAM, POOL, started);
  const inPool = new Set(pool.map(key));
  for (const k of results.keys()) if (!inPool.has(k)) results.delete(k);
  const todo = refreshOrder(pool, results, started);
  console.log(`${candidates.length} candidates, pool of ${pool.length}, ${todo.length} to refresh${token ? '' : ' (no token: 60 requests/hour)'}`);

  let done = 0;
  let failed = 0;
  let stopReason = todo.length ? '' : 'nothing to refresh';
  const out = () => !stopReason && todo.length;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (out()) {
      if (rate.core && rate.core.remaining < RESERVE) { stopReason = `${rate.core.remaining} GitHub requests left`; break; }
      if (Date.now() - started > MAX_MINUTES * 60e3) { stopReason = `${MAX_MINUTES}-minute budget used`; break; }
      const c = todo.shift();
      try {
        const result = await F.fetchAccount(c, token, undefined, () => {});
        if (result.jobs && !result.jobs.error) result.jobs.trend = L.recordHiringSnapshot(hiring, key(c), result.jobs, Date.now());
        results.set(key(c), result);
        done++;
      } catch (e) {
        if (e.kind === 'rate_limit') { stopReason = 'GitHub rate limit'; todo.unshift(c); break; }
        if (e.kind === 'auth') { stopReason = e.message; break; }
        if (e.kind === 'not_found') { orgCache.delete(c.domain); results.delete(key(c)); }
        failed++;
        console.log(`  ${c.company}: ${e.message}`);
      }
    }
  }));
  if (!stopReason) stopReason = 'all refreshed';

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify({
    version: 1,
    generatedAt: new Date().toISOString(),
    ycFetchedAt,
    pool: { size: POOL, minTeam: MIN_TEAM },
    companies,
    results: Object.fromEntries(results),
    orgs: Object.fromEntries(orgCache),
    orgsCheckedAt: orgCache.checkedAt,
  })}\n`);
  fs.writeFileSync(HIRING, `${JSON.stringify(hiring)}\n`);
  fs.writeFileSync(HISTORY, `${JSON.stringify(appendHistory(readJson(HISTORY, {}), candidates, ycFetchedAt.slice(0, 10)))}\n`);
  console.log(`Refreshed ${done}, failed ${failed}, ${results.size} of ${pool.length} pool companies have results. Stopped: ${stopReason}.`);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { refreshOrder, choosePool, appendHistory, loadOrgCache };
