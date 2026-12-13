/*
 * Cloudflare Worker that holds the Apollo API key for the territory planner's Scan button.
 * The static site can't call Apollo itself: Apollo doesn't allow browser (CORS) calls, and a key in page code is public.
 *
 * Secrets (wrangler secret put): APOLLO_API_KEY and ACCESS_CODE (both required; callers send the code as x-access-code).
 * The origin check only stops other websites; the access code is what stops direct callers from spending Apollo credits.
 * Vars (wrangler.toml): ALLOWED_ORIGINS, comma-separated.
 *
 * POST /discover { limit, page, keywords, employees, locations, minGrowthPct } -> { companies, pagination, credits }
 *   Company Search (1 credit per page) + Bulk Company Enrichment (1 credit per company).
 * POST /jobs { organization_id } -> { jobs }   Company Job Postings (1 credit).
 */
const APOLLO = 'https://api.apollo.io/api/v1';
const DEFAULTS = {
  keywords: ['artificial intelligence', 'machine learning', 'llm', 'ai-native', 'generative ai'],
  employees: ['1,500'],
  locations: ['united states'],
};
const FIELDS = [
  'id', 'name', 'website_url', 'primary_domain', 'linkedin_url', 'estimated_num_employees', 'departmental_head_count',
  'organization_headcount_six_month_growth', 'organization_headcount_twelve_month_growth',
  'latest_funding_round_date', 'latest_funding_stage', 'total_funding', 'keywords', 'industry', 'city', 'state', 'country', 'founded_year',
];

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || 'https://samr-gtm.github.io').split(',').map((s) => s.trim()).filter(Boolean);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, x-access-code',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (origin && !allowed.includes(origin)) return json(403, { error: `Origin ${origin} is not in ALLOWED_ORIGINS` });
    if (request.method !== 'POST') return json(405, { error: 'Use POST' });
    if (!env.APOLLO_API_KEY) return json(500, { error: 'APOLLO_API_KEY is not set on the Worker' });
    if (!env.ACCESS_CODE) return json(500, { error: 'ACCESS_CODE is not set on the Worker' });
    if (request.headers.get('x-access-code') !== env.ACCESS_CODE) return json(401, { error: 'Wrong or missing access code' });

    let body = {};
    try { body = await request.json(); } catch (e) { /* empty body: use defaults */ }
    const path = new URL(request.url).pathname;
    try {
      if (path === '/discover') return json(200, await discover(body || {}, env));
      if (path === '/jobs') return json(200, await jobs(body || {}, env));
      return json(404, { error: 'Unknown path; use /discover or /jobs' });
    } catch (e) {
      return json(e.status || 502, { error: e.message });
    }
  },
};

async function apollo(env, method, path, params) {
  const url = new URL(APOLLO + path);
  for (const [k, v] of Object.entries(params || {})) {
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(`${k}[]`, x));
    else if (v !== undefined && v !== null) url.searchParams.set(k, v);
  }
  const res = await fetch(url, {
    method,
    headers: { 'x-api-key': env.APOLLO_API_KEY, 'content-type': 'application/json', accept: 'application/json', 'cache-control': 'no-cache' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Apollo returned ${res.status}${data.error || data.message ? `: ${data.error || data.message}` : ''}`);
    // A rejected Apollo key is a Worker setup problem, not the caller's access code.
    err.status = res.status === 429 ? 429 : 502;
    throw err;
  }
  return data;
}

const strings = (v, fallback) => (Array.isArray(v) && v.length ? v.filter((s) => typeof s === 'string' && s.trim()).slice(0, 20) : fallback);
const pick = (o) => Object.fromEntries(FIELDS.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

async function discover(body, env) {
  const limit = Math.max(1, Math.min(100, Math.floor(Number(body.limit) || 10)));
  const page = Math.max(1, Math.floor(Number(body.page) || 1));
  const params = {
    q_organization_keyword_tags: strings(body.keywords, DEFAULTS.keywords),
    organization_num_employees_ranges: strings(body.employees, DEFAULTS.employees),
    organization_locations: strings(body.locations, DEFAULTS.locations),
    page,
    per_page: limit,
  };
  if (Number(body.minGrowthPct) > 0) {
    params.organization_headcount_growth_past_n_months = 12;
    params['organization_headcount_growth_range[min]'] = Math.floor(Number(body.minGrowthPct));
  }
  const found = await apollo(env, 'POST', '/mixed_companies/search', params);
  const orgs = (found.organizations || found.accounts || []).slice(0, limit);

  const domains = [...new Set(orgs.map((o) => o.primary_domain).filter(Boolean))];
  const enriched = new Map();
  for (let i = 0; i < domains.length; i += 10) {
    const r = await apollo(env, 'POST', '/organizations/bulk_enrich', { domains: domains.slice(i, i + 10) });
    for (const o of r.organizations || []) if (o && o.primary_domain) enriched.set(o.primary_domain, o);
  }

  const companies = orgs.map((o) => {
    const e = enriched.get(o.primary_domain) || {};
    const merged = { ...pick(o), ...pick(e) };
    merged.funding_events = (e.funding_events || []).slice(0, 5).map((f) => ({ date: f.date, type: f.type, amount: f.amount }));
    merged.enriched = enriched.has(o.primary_domain);
    return merged;
  });
  const p = found.pagination || {};
  return {
    companies,
    pagination: { page: p.page || page, total_entries: p.total_entries ?? null, total_pages: p.total_pages ?? null },
    credits: 1 + enriched.size,
  };
}

async function jobs(body, env) {
  const id = String(body.organization_id || '');
  if (!/^[a-f0-9]{24}$/.test(id)) { const e = new Error('organization_id must be an Apollo organization id'); e.status = 400; throw e; }
  const r = await apollo(env, 'GET', `/organizations/${id}/job_postings`, { per_page: 100 });
  return { jobs: (r.organization_job_postings || []).map((j) => ({ title: j.title, url: j.url, posted_at: j.posted_at })) };
}
