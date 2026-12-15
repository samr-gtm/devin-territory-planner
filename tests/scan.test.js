const test = require('node:test');
const assert = require('node:assert');
const { refreshOrder, choosePool, appendHistory, loadOrgCache } = require('../scripts/scan.js');

const NOW = Date.parse('2026-12-13T12:00:00Z');
const co = (domain, teamSize, batch = 'Fall 2025') => ({
  company: domain, domain, github_org: '', yc: { teamSize, batch, batchDate: '2025-12-01T00:00:00.000Z', isHiring: true },
});

test('refreshOrder fetches missing companies first, then the oldest, and skips fresh ones', () => {
  const pool = [co('a.ai', 20), co('b.ai', 20), co('c.ai', 20), co('d.ai', 20)];
  const results = new Map([
    ['domain:a.ai', { fetchedAt: '2026-12-13T06:00:00Z' }], // 6 h old: fresh
    ['domain:b.ai', { fetchedAt: '2026-12-10T00:00:00Z' }],
    ['domain:c.ai', { fetchedAt: '2026-12-08T00:00:00Z' }],
  ]);
  assert.deepStrictEqual(refreshOrder(pool, results, NOW).map((c) => c.domain), ['d.ai', 'c.ai', 'b.ai']);
});

test('choosePool keeps the top companies by YC score above the minimum team size', () => {
  const all = [co('tiny.ai', 3), co('ok.ai', 12), co('sweet.ai', 40)];
  assert.deepStrictEqual(choosePool(all, 5, 10, NOW).map((c) => c.domain), ['sweet.ai', 'ok.ai']);
  assert.deepStrictEqual(choosePool(all, 5, 1, NOW).map((c) => c.domain), ['sweet.ai']);
});

test('appendHistory records a team size only when it changes', () => {
  const h = appendHistory({}, [co('a.ai', 10)], '2026-12-01');
  appendHistory(h, [co('a.ai', 10)], '2026-12-02');
  appendHistory(h, [co('a.ai', 14), co('b.ai', null)], '2026-12-03');
  assert.deepStrictEqual(h, { 'a.ai': [['2026-12-01', 10], ['2026-12-03', 14]] });
});

test('loadOrgCache drops org matches and misses checked more than 30 days ago, and stamps new ones', () => {
  const now = Date.parse('2026-12-15T00:00:00Z');
  const c = loadOrgCache({ version: 1, orgs: { 'old.ai': null, 'new.ai': 'newai', 'legacy.ai': null }, orgsCheckedAt: { 'old.ai': '2026-11-01T00:00:00Z', 'new.ai': '2026-12-10T00:00:00Z' } }, now);
  assert.deepStrictEqual([...c.keys()].sort(), ['legacy.ai', 'new.ai']);
  c.set('x.ai', null);
  assert.ok(c.checkedAt['x.ai']);
  c.delete('new.ai');
  assert.strictEqual(c.checkedAt['new.ai'], undefined);
});
