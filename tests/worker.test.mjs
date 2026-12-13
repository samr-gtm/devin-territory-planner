import test from 'node:test';
import assert from 'node:assert';
import worker from '../worker/worker.js';

const ORIGIN = 'https://samr-gtm.github.io';
const env = { APOLLO_API_KEY: 'test-key', ACCESS_CODE: 'letmein', ALLOWED_ORIGINS: `${ORIGIN},http://localhost:8080` };
const call = (path, { origin = ORIGIN, body = {}, headers = {}, method = 'POST' } = {}, e = env) => worker.fetch(new Request(`https://w.example${path}`, {
  method, headers: { origin, 'content-type': 'application/json', 'x-access-code': 'letmein', ...headers }, body: method === 'POST' ? JSON.stringify(body) : undefined,
}), e);

function mockApollo(handler) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url: new URL(url), init }); return new Response(JSON.stringify(handler(new URL(url))), { status: 200 }); };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

test('worker rejects other origins and answers CORS preflight for allowed ones', async () => {
  const bad = await call('/discover', { origin: 'https://evil.example' });
  assert.strictEqual(bad.status, 403);
  const pre = await call('/discover', { method: 'OPTIONS' });
  assert.strictEqual(pre.status, 204);
  assert.strictEqual(pre.headers.get('access-control-allow-origin'), ORIGIN);
});

test('worker requires the access code and never echoes the key', async () => {
  const res = await call('/discover', { headers: { 'x-access-code': 'wrong' } });
  assert.strictEqual(res.status, 401);
  assert.ok(!(await res.text()).includes('test-key'));
  // Without ACCESS_CODE configured the Worker refuses to run rather than serving anyone who finds the URL.
  assert.strictEqual((await call('/discover', {}, { ...env, ACCESS_CODE: '' })).status, 500);
  assert.strictEqual((await call('/discover', {}, { ALLOWED_ORIGINS: ORIGIN })).status, 500);
});

test('discover sends the AI / 1-500 / US filters, enriches by domain and counts credits', async () => {
  const m = mockApollo((url) => (url.pathname.endsWith('/mixed_companies/search')
    ? { pagination: { page: 1, total_entries: 2, total_pages: 1 }, organizations: [{ id: 'a', name: 'Acme AI', primary_domain: 'acme.ai' }, { id: 'b', name: 'NoSite' }] }
    : { organizations: [{ primary_domain: 'acme.ai', organization_headcount_twelve_month_growth: 30, funding_events: [{ date: '2026-01-01', type: 'Seed', investors: 'x' }], account: { secret: 1 } }] }));
  try {
    const res = await call('/discover', { body: { limit: 5 } });
    const data = await res.json();
    assert.strictEqual(res.status, 200);
    const search = m.calls[0].url.searchParams;
    assert.deepStrictEqual(search.getAll('q_organization_keyword_tags[]'), ['artificial intelligence', 'machine learning', 'llm', 'ai-native', 'generative ai']);
    assert.deepStrictEqual(search.getAll('organization_num_employees_ranges[]'), ['1,500']);
    assert.deepStrictEqual(search.getAll('organization_locations[]'), ['united states']);
    assert.strictEqual(search.get('per_page'), '5');
    assert.strictEqual(m.calls[0].init.headers['x-api-key'], 'test-key');
    assert.deepStrictEqual(m.calls[1].url.searchParams.getAll('domains[]'), ['acme.ai']);
    assert.strictEqual(data.companies[0].organization_headcount_twelve_month_growth, 30);
    assert.deepStrictEqual(data.companies[0].funding_events, [{ date: '2026-01-01', type: 'Seed' }]);
    assert.strictEqual(data.companies[0].account, undefined);
    assert.strictEqual(data.companies[1].enriched, false);
    assert.strictEqual(data.credits, 2);
  } finally { m.restore(); }
});

test('Apollo rate limits pass through as 429', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 });
  try {
    const res = await call('/discover');
    assert.strictEqual(res.status, 429);
    assert.match((await res.json()).error, /429/);
  } finally { globalThis.fetch = real; }
});
