const test = require('node:test');
const assert = require('node:assert');
const { createFetcher } = require('../fetch.js');

const json = (status, body) => ({
  ok: status < 400, status, statusText: String(status),
  headers: { get: (h) => ({ 'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '50', 'x-ratelimit-limit': '60', 'x-ratelimit-reset': '0' }[h.toLowerCase()] || null) },
  json: async () => body, text: async () => JSON.stringify(body),
});

function stub(routes) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    for (const [re, res] of routes) if (re.test(url)) return res(url);
    return json(404, { message: 'Not Found' });
  };
  return { fetch, calls, github: () => calls.filter((u) => u.startsWith('https://api.github.com')) };
}

const input = { company: 'Acme AI', domain: 'acme.ai', github_org: '', yc: { teamSize: 20 } };

test('a company with no matching org costs 3 GitHub lookups once, then none', async () => {
  const s = stub([]);
  const F = createFetcher({ fetch: s.fetch });
  const r1 = await F.fetchAccount(input, '', undefined, () => {});
  assert.match(r1.noGithub, /acme\.ai/);
  assert.deepStrictEqual(s.github().map((u) => u.split('/users/')[1]), ['acme', 'acmeai', 'acme-ai']);
  assert.ok(!s.github().some((u) => u.includes('/search/')), 'no org name search');
  assert.strictEqual(F.orgCache.get('acme.ai'), null);
  const before = s.github().length;
  await F.fetchAccount(input, '', undefined, () => {});
  assert.strictEqual(s.github().length, before, 'second run reuses the "no org" match');
});

test('a known org from the cache skips the lookup and goes straight to its signals', async () => {
  const s = stub([
    [/\/users\/acme-hq$/, () => json(200, { login: 'acme-hq', type: 'Organization', public_repos: 0 })],
    [/\/orgs\/acme-hq\/repos/, () => json(200, [])],
    [/\/search\/issues/, () => json(200, { total_count: 0, items: [] })],
  ]);
  const F = createFetcher({ fetch: s.fetch, orgCache: new Map([['acme.ai', 'acme-hq']]) });
  const r = await F.fetchAccount(input, '', undefined, () => {});
  assert.strictEqual(r.login, 'acme-hq');
  assert.ok(!s.github().some((u) => /\/users\/acme(ai|-ai)?$/.test(u)), 'no login guesses');
});

test('rate-limit headers reach onRate', async () => {
  const seen = [];
  const s = stub([[/\/rate_limit$/, () => json(200, {})]]);
  const F = createFetcher({ fetch: s.fetch, onRate: (resource, info) => seen.push([resource, info.remaining]) });
  await F.request('https://api.github.com/rate_limit', '');
  assert.deepStrictEqual(seen, [['core', 50]]);
});
