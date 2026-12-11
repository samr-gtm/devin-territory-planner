const test = require('node:test');
const assert = require('node:assert');
const S = require('../scoring.js');

const input = (o) => ({ company: 'Co', github_org: 'co', eng_headcount: null, hiring_engineers: '', recent_funding: '', notes: '', ...o });
const result = (o) => ({
  publicRepos: 0, activeRepos: 0, openIssues: 0, stars: 0, languagesExact: true, languageTotals: {}, repoFacts: [], ...o,
});

test('returns null until GitHub signals exist', () => {
  assert.strictEqual(S.scoreAccount(input({}), null), null);
});

test('tiers follow the Fit/Timing thresholds', () => {
  assert.strictEqual(S.tierFor(7, 6, S.SCORING_CONFIG), 1);
  assert.strictEqual(S.tierFor(7, 5.9, S.SCORING_CONFIG), 2);
  assert.strictEqual(S.tierFor(6.9, 6, S.SCORING_CONFIG), 2);
  assert.strictEqual(S.tierFor(6.9, 5.9, S.SCORING_CONFIG), 3);
});

test('large legacy-heavy org with backlog and hiring is Tier 1 migration play', () => {
  const old = '2018-06-01T00:00:00Z';
  const s = S.scoreAccount(
    input({ eng_headcount: 3000, hiring_engineers: 'Y' }),
    result({
      publicRepos: 600, activeRepos: 120, openIssues: 5400,
      languageTotals: { Java: 700, JavaScript: 300 },
      repoFacts: [
        { name: 'legacy-api', language: 'Python', size: 10, pushed_at: old },
        { name: 'admin-ui', description: 'AngularJS admin console', language: 'JavaScript', size: 10, pushed_at: old },
        { name: 'monolith', language: 'Java', size: 200 * 1024, pushed_at: old },
      ],
      dependencies: { reposSampled: 10, checked: 120, outdated: 30, share: 0.25, examples: [] },
    }),
  );
  assert.ok(s.fit >= 8, `fit ${s.fit}`);
  assert.strictEqual(s.timing, 6.1);
  assert.strictEqual(s.tier, 1);
  assert.strictEqual(s.play, 'Migration play');
  assert.match(s.pitch, /^Java-heavy, Python 2-era repos, AngularJS apps, high issue backlog → lead with Devin for version upgrades/);
  assert.ok(s.reasons.some((r) => r.group === 'Legacy' && /Java 70%/.test(r.detail)));
});

test('blank headcount moves its points to repo count instead of penalizing', () => {
  const r = result({ publicRepos: 500 });
  const blank = S.scoreAccount(input({}), r);
  const full = S.scoreAccount(input({ eng_headcount: 2000 }), r);
  assert.strictEqual(blank.reasons.find((x) => x.group === 'Scale').points, 4);
  assert.strictEqual(blank.fit, full.fit);
});

test('hiring + funding without legacy signals is a capacity play', () => {
  const s = S.scoreAccount(input({ hiring_engineers: 'Y', recent_funding: 'Y' }), result({ publicRepos: 10, languageTotals: { Go: 1 } }));
  assert.strictEqual(s.timing, 7);
  assert.strictEqual(s.play, 'Capacity play');
  assert.strictEqual(s.pitch, 'hiring engineers + recent funding → lead with Devin as added engineering capacity.');
});

test('high issues per repo is a tech debt play; no signals is nurture', () => {
  const debt = S.scoreAccount(input({}), result({ publicRepos: 10, openIssues: 200, languageTotals: { Go: 1 } }));
  assert.strictEqual(debt.play, 'Tech debt play');
  assert.match(debt.pitch, /20 per repo/);
  const none = S.scoreAccount(input({}), result({ publicRepos: 10, languageTotals: { Go: 1 } }));
  assert.strictEqual(none.play, 'Nurture');
  assert.strictEqual(none.tier, 3);
});

test('custom config changes the result', () => {
  const cfg = JSON.parse(JSON.stringify(S.SCORING_CONFIG));
  cfg.tiers.timingMin = 3;
  cfg.tiers.fitMin = 0;
  const s = S.scoreAccount(input({ hiring_engineers: 'Y' }), result({ publicRepos: 10 }), cfg);
  assert.strictEqual(s.tier, 1);
});

test('AngularJS matching skips modern Angular versions', () => {
  const ng = (names) => S.scoreAccount(input({}), result({ publicRepos: 10, repoFacts: names.map((name) => ({ name, language: 'TypeScript', size: 1 })) }))
    .reasons.find((r) => /AngularJS/.test(r.detail));
  assert.strictEqual(ng(['angular-17-components', 'angular16-app', 'angular-12']), undefined);
  assert.match(ng(['angular-1.5-admin', 'legacy-angularjs', 'angular1-shell']).detail, /^3 AngularJS repos/);
});

test('outdated dependencies earn up to 1 tech debt point, with examples in the reason', () => {
  const deps = { reposSampled: 4, checked: 40, outdated: 10, share: 0.25, examples: [{ name: 'lodash', current: '3.10.1', latest: '4.17.21' }] };
  const s = S.scoreAccount(input({}), result({ publicRepos: 10, languageTotals: { Go: 1 }, dependencies: deps }));
  const reason = s.reasons.find((r) => /dependencies/.test(r.detail));
  assert.strictEqual(reason.points, 0.5);
  assert.strictEqual(reason.max, 1);
  assert.match(reason.detail, /^25% of 40 dependencies ≥1 major version behind across 4 recent repos .*lodash 3\.10\.1 → 4\.17\.21$/);
});

test('missing or thin dependency data scores no points and says why', () => {
  const why = (dependencies) => {
    const s = S.scoreAccount(input({}), result({ publicRepos: 10, dependencies }));
    const r = s.reasons.find((x) => /Outdated dependencies/.test(x.detail));
    assert.strictEqual(r.points, null);
    return r.detail;
  };
  assert.match(why(undefined), /not checked/);
  assert.match(why({ reposSampled: 2, manifests: 2, checked: 3, outdated: 3, share: 1, examples: [] }), /only 3 could be checked in 2 recent repos, below 10/);
  assert.match(why({ reposSampled: 0, manifests: 0, checked: 0, outdated: 0, share: 0, examples: [] }), /no recent JavaScript, Python, Go or Java repos/);
  assert.match(why({ reposSampled: 3, manifests: 0, checked: 0, outdated: 0, share: 0, examples: [] }), /no root manifests in 3 recent repos/);
  assert.match(why({ reposSampled: 0, checked: 0, outdated: 0, share: 0, examples: [], error: 'deps.dev unreachable' }), /deps\.dev unreachable/);
});

test('mostly outdated dependencies drive a dependency-upgrade tech debt play', () => {
  const s = S.scoreAccount(input({}), result({
    publicRepos: 10, openIssues: 5, languageTotals: { Go: 1 },
    dependencies: { reposSampled: 10, checked: 80, outdated: 48, share: 0.6, examples: [] },
  }));
  assert.strictEqual(s.play, 'Tech debt play');
  assert.strictEqual(s.pitch, '60% of dependencies a major version behind → lead with Devin for dependency upgrades.');
});
