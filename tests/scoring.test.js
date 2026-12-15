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
  // Scan (YC) rows use the lower Fit bar.
  assert.strictEqual(S.tierFor(4, 6, S.SCORING_CONFIG, true), 1);
  assert.strictEqual(S.tierFor(3.9, 6, S.SCORING_CONFIG, true), 2);
  assert.strictEqual(S.tierFor(4, 5.9, S.SCORING_CONFIG, true), 2);
});

test('large legacy-heavy CSV org with backlog, hiring and a recent round keeps repo/headcount Scale', () => {
  const old = '2018-06-01T00:00:00Z';
  const s = S.scoreAccount(
    input({ eng_headcount: 3000, hiring_engineers: 'Y', recent_funding: 'Y' }),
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
    undefined,
    Date.parse('2026-12-01'),
  );
  assert.strictEqual(s.fit, 6.1);
  assert.strictEqual(s.timing, 7.4);
  assert.strictEqual(s.tier, 2);
  assert.strictEqual(s.play, 'Migration play');
  assert.match(s.pitch, /^Java-heavy, Python 2-era repos, AngularJS apps, high issue backlog → lead with Devin for version upgrades/);
  assert.ok(s.reasons.some((r) => r.group === 'Legacy' && /Java 70%/.test(r.detail)));
});

test('blank headcount moves its points to repo count instead of penalizing', () => {
  const r = result({ publicRepos: 500 });
  const blank = S.scoreAccount(input({}), r);
  const full = S.scoreAccount(input({ eng_headcount: 2000 }), r);
  assert.strictEqual(blank.reasons.find((x) => x.group === 'Scale').points, 3);
  assert.strictEqual(blank.fit, full.fit);
});

test('hiring + funding without legacy signals is a capacity play', () => {
  const s = S.scoreAccount(input({ hiring_engineers: 'Y', recent_funding: 'Y' }), result({ publicRepos: 10, languageTotals: { Go: 1 } }));
  assert.strictEqual(s.timing, 6);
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
  assert.match(reason.detail, /^25% of 40 dependencies ≥1 major version behind across 4 active repos .*lodash 3\.10\.1 → 4\.17\.21$/);
});

test('missing or thin dependency data scores no points and says why', () => {
  const why = (dependencies) => {
    const s = S.scoreAccount(input({}), result({ publicRepos: 10, dependencies }));
    const r = s.reasons.find((x) => /Outdated dependencies/.test(x.detail));
    assert.strictEqual(r.points, null);
    return r.detail;
  };
  assert.match(why(undefined), /not checked/);
  assert.match(why({ reposSampled: 2, manifests: 2, checked: 3, outdated: 3, share: 1, examples: [] }), /only 3 could be checked in 2 active repos, below 10/);
  assert.match(why({ reposSampled: 0, manifests: 0, checked: 0, outdated: 0, share: 0, examples: [] }), /no active JavaScript, Python, Go, Java or Ruby repos/);
  assert.match(why({ reposSampled: 3, manifests: 0, checked: 0, outdated: 0, share: 0, examples: [] }), /no root manifests in 3 active repos/);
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

const scanned = (list) => ({
  reposSampled: list.length, activeSampled: list.filter((r) => r.active).length, manifests: list.length, packages: 0, checked: 0, outdated: 0, share: 0, examples: [],
  repos: list.map((r, i) => ({ name: `r${i}`, files: 1, versions: {}, ...r })),
});
const many = (n, repo) => Array.from({ length: n }, () => ({ ...repo }));

test('end-of-life versions score a weighted share and produce top 3 plain-English findings', () => {
  const deps = scanned([
    ...many(4, { active: true, versions: { node: '14.17' } }),
    ...many(2, { active: false, versions: { java: '8', 'spring-boot': '2.7' } }),
    { active: true, versions: { python: '3.7', django: '2.2' } },
    { active: true, versions: { node: '20', react: '18' } },
    ...many(2, { active: true, versions: {} }),
  ]);
  const s = S.scoreAccount(input({}), result({ publicRepos: 10, dependencies: deps }));
  assert.deepStrictEqual(s.eolFindings, ['4 active repos still on Node 14', '1 active repo still on Django 2.2', '1 active repo still on Python 3.7']);
  const reason = s.reasons.find((r) => /end-of-life versions in/.test(r.detail));
  // 5 active flagged repos count 1, 2 inactive count 0.25: 5.5 / 10 scanned = 55%, full at 30%.
  assert.strictEqual(reason.points, 1);
  assert.match(reason.detail, /^end-of-life versions in 7 of 10 scanned repos \(5 active\), 55% weighted/);
});

test('inactive repos on end-of-life versions count less than active ones', () => {
  const at = (active) => S.scoreAccount(input({}), result({
    publicRepos: 10, dependencies: scanned([...many(2, { active, versions: { node: '12' } }), ...many(8, { active: true, versions: {} })]),
  })).reasons.find((r) => /end-of-life versions in/.test(r.detail));
  assert.strictEqual(at(true).points, 0.7);
  assert.strictEqual(at(false).points, 0.2);
  assert.match(at(false).detail, /2 inactive repos on Node 12/);
  const both = S.scoreAccount(input({}), result({ publicRepos: 4, dependencies: scanned([{ active: true, versions: { rails: '5.2' } }, { active: false, versions: { rails: '5.2.1' } }, { active: true, versions: {} }]) }));
  assert.deepStrictEqual(both.eolFindings, ['2 repos on Rails 5.2 (1 active)']);
  const zero = S.scoreAccount(input({}), result({ publicRepos: 3, dependencies: scanned(many(3, { active: true, versions: { react: '0.14.9' } })) }));
  assert.deepStrictEqual(zero.eolFindings, ['3 active repos still on React 0.14']);
});

test('accounts with no public repos or too few scanned repos are unaffected by end-of-life scoring', () => {
  const base = S.scoreAccount(input({}), result({ publicRepos: 0, openIssues: 0 }));
  const empty = S.scoreAccount(input({}), result({ publicRepos: 0, openIssues: 0, dependencies: scanned([]) }));
  assert.strictEqual(empty.fit, base.fit);
  assert.deepStrictEqual(empty.eolFindings, []);
  assert.match(empty.reasons.find((r) => /End-of-life/.test(r.detail)).detail, /no public JavaScript, Python, Go, Java or Ruby repos/);
  const few = S.scoreAccount(input({}), result({ publicRepos: 2, dependencies: scanned(many(2, { active: true, versions: { node: '10' } })) }));
  assert.match(few.reasons.find((r) => /End-of-life/.test(r.detail)).detail, /version files found in 2 of 2 repos, below 3/);
  assert.deepStrictEqual(few.eolFindings, []);
});

test('tech debt pitch names the strongest moderate driver, not an empty backlog', () => {
  const s = S.scoreAccount(input({}), result({
    publicRepos: 10, openIssues: 0, languageTotals: { Go: 1 },
    dependencies: { ...scanned([...many(1, { active: true, versions: { node: '14' } }), ...many(9, { active: true, versions: {} })]), checked: 50, outdated: 12, share: 0.24 },
  }));
  assert.strictEqual(s.play, 'Tech debt play');
  assert.strictEqual(s.pitch, '24% of dependencies a major version behind → lead with Devin for dependency upgrades.');
});

test('end-of-life thresholds come from SCORING_CONFIG.endOfLife and tech debt stays capped', () => {
  const deps = scanned(many(5, { active: true, versions: { node: '18' } }));
  const res = result({ publicRepos: 5, openIssues: 100, dependencies: deps });
  assert.deepStrictEqual(S.scoreAccount(input({}), res).eolFindings, []);
  const cfg = { ...S.SCORING_CONFIG, endOfLife: [{ tech: 'node', label: 'Node', below: '20', precision: 1 }] };
  const s = S.scoreAccount(input({}), res, cfg);
  assert.deepStrictEqual(s.eolFindings, ['5 active repos still on Node 18']);
  const debt = s.reasons.filter((r) => r.group === 'Tech debt' && r.points).reduce((t, r) => t + r.points, 0);
  assert.strictEqual(debt, 2);
  assert.strictEqual(s.play, 'Tech debt play');
  assert.strictEqual(s.pitch, '5 active repos still on Node 18, high open issues (20 per repo) → lead with Devin for version upgrades and backlog burn-down.');
});

const HYPE = /\b(revolutionary|game[- ]chang|cutting[- ]edge|supercharg|seamless|unlock|leverage|transform|amazing|incredible|excited|powerful|best[- ]in[- ]class|world[- ]class|skyrocket|10x)/i;
const sentences = (t) => t.split(/(?<=[.?])\s+(?=[A-Z])/);

test('accounts above the tech debt threshold get a 3-sentence outreach draft from their strongest finding', () => {
  const s = S.scoreAccount(input({ company: 'Acme' }), result({
    publicRepos: 40, openIssues: 400, languageTotals: { JavaScript: 1 },
    dependencies: scanned([...many(4, { active: true, versions: { node: '14' } }), ...many(6, { active: true, versions: {} })]),
  }));
  assert.ok(s.techDebtScore > 60, `score ${s.techDebtScore}`);
  const parts = sentences(s.outreachDraft);
  assert.strictEqual(parts.length, 3, s.outreachDraft);
  assert.strictEqual(parts[0], "Looking at Acme's public GitHub repos, I noticed 4 active repos still on Node 14.");
  assert.match(parts[1], /security patches/);
  assert.match(parts[2], /\?$/);
  assert.doesNotMatch(s.outreachDraft, /!/);
  assert.doesNotMatch(s.outreachDraft, HYPE);
});

test('outreach drafts cover outdated dependencies and issue backlogs too', () => {
  const deps = S.scoreAccount(input({ company: 'Beta' }), result({
    publicRepos: 10, openIssues: 0,
    dependencies: { reposSampled: 10, checked: 200, outdated: 120, share: 0.6, examples: [{ name: 'django', current: '2.2.28', latest: '6.0' }] },
  }));
  assert.strictEqual(deps.techDebtScore, 50);
  assert.strictEqual(deps.outreachDraft, '');
  const cfg = { ...S.SCORING_CONFIG, outreach: { minTechDebtScore: 40 } };
  const lowered = S.scoreAccount(input({ company: 'Beta' }), result({
    publicRepos: 10, openIssues: 0,
    dependencies: { reposSampled: 10, checked: 200, outdated: 120, share: 0.6, examples: [{ name: 'django', current: '2.2.28', latest: '6.0' }] },
  }), cfg);
  assert.strictEqual(sentences(lowered.outreachDraft)[0],
    "Looking at Beta's public GitHub repos, about 60% of the 200 dependencies I could check in recently active repos are at least one major version behind, including django 2.2.28 (latest is 6.0).");
  const issues = S.scoreAccount(input({ company: 'Gamma' }), result({ publicRepos: 20, openIssues: 400 }), cfg);
  assert.strictEqual(issues.techDebtScore, 50);
  const parts = sentences(issues.outreachDraft);
  assert.strictEqual(parts.length, 3);
  assert.strictEqual(parts[0], "Looking at Gamma's public GitHub repos, I counted 400 open issues across 20 public repos, about 20 per repo.");
  const partial = S.scoreAccount(input({ company: 'Gamma' }), result({ publicRepos: 20, openIssues: 400, openIssuesIncomplete: true }), cfg);
  assert.match(partial.outreachDraft, /I counted at least 400 open issues across/);
  const withPrs = S.scoreAccount(input({ company: 'Gamma' }), result({ publicRepos: 20, openIssues: 400, openIssuesIncludePrs: true }), cfg);
  assert.match(withPrs.outreachDraft, /I counted 400 open issues and pull requests across/);
  for (const d of [lowered.outreachDraft, issues.outreachDraft]) {
    assert.doesNotMatch(d, /!/);
    assert.doesNotMatch(d, HYPE);
  }
});

test('accounts at or below the threshold, or with no public repos, get no draft', () => {
  const none = S.scoreAccount(input({}), result({ publicRepos: 0, openIssues: 0, dependencies: scanned([]) }));
  assert.strictEqual(none.techDebtScore, 0);
  assert.strictEqual(none.outreachDraft, '');
  const at = S.scoreAccount(input({}), result({ publicRepos: 10, openIssues: 150 }), { ...S.SCORING_CONFIG, outreach: { minTechDebtScore: 50 } });
  assert.strictEqual(at.techDebtScore, 50);
  assert.strictEqual(at.outreachDraft, '');
});

const NOW = Date.parse('2026-12-01T00:00:00Z');
const ycInput = (yc, o) => input({ company: 'Acme AI', github_org: '', domain: 'acme.ai', yc: { teamSize: 40, batch: 'Summer 2024', batchDate: '2024-09-01T00:00:00.000Z', isHiring: false, ...yc }, ...o });

test('YC team size scores Scale with a sweet spot instead of repos and engineers', () => {
  const scale = (n) => S.scoreAccount(ycInput({ teamSize: n }), result({ publicRepos: 500 }), undefined, NOW).reasons.find((r) => r.group === 'Scale' && r.points !== null).points;
  assert.deepStrictEqual([4, 10, 15, 150, 325, 500, 900].map(scale), [0, 1.5, 3, 3, 2.3, 1.5, 1.5]);
  // CSV rows keep the repo/headcount rule.
  assert.strictEqual(S.scoreAccount(input({}), result({ publicRepos: 500 })).reasons.find((r) => r.group === 'Scale').points, 3);
});

test('YC batch scores Funding and team size per year scores Headcount growth', () => {
  const s = S.scoreAccount(ycInput({ batch: 'Winter 2026', batchDate: '2026-03-01T00:00:00.000Z', teamSize: 20 }), result({}), undefined, NOW);
  const f = s.reasons.find((r) => r.group === 'Funding');
  assert.strictEqual(f.points, 3);
  assert.match(f.detail, /^YC Winter 2026 Demo Day 9 months ago, treated as the seed round/);
  const g = s.reasons.find((r) => r.group === 'Headcount growth');
  assert.strictEqual(g.points, 2);
  assert.match(g.detail, /^about 26\.6 people a year: 20 people 0\.8 years after YC Winter 2026 \(estimate/);
  assert.match(S.scoreAccount(ycInput({ batch: 'Fall 2026', batchDate: '2026-10-01T00:00:00.000Z' }), result({}), undefined, NOW).reasons.find((r) => r.group === 'Headcount growth').detail, /40 people 0\.2 years after YC Fall 2026, counted over at least 0\.5 years/);
  // 24 months after Demo Day, funding has faded halfway to 0 at 36 months; 40 people in 2.2 years is 18/year.
  const older = S.scoreAccount(ycInput({ batch: 'Fall 2024', batchDate: '2024-12-01T00:00:00.000Z' }), result({}), undefined, NOW);
  assert.strictEqual(older.reasons.find((r) => r.group === 'Funding').points, 1.5);
  assert.strictEqual(older.reasons.find((r) => r.group === 'Headcount growth').points, 1.6);
  // The current batch hasn't had Demo Day yet: full funding points, growth over the 0.5-year floor.
  const current = S.scoreAccount(ycInput({ batch: 'Winter 2027', batchDate: '2027-03-01T00:00:00.000Z', teamSize: 5 }), result({}), undefined, NOW);
  assert.match(current.reasons.find((r) => r.group === 'Funding').detail, /current batch/);
  assert.match(current.reasons.find((r) => r.group === 'Headcount growth').detail, /5 people before YC Winter 2027 Demo Day, counted over at least 0\.5 years/);
  assert.strictEqual(current.reasons.find((r) => r.group === 'Headcount growth').points, 0.8);
});

test('YC hiring flag plus open engineering roles per person grade Hiring', () => {
  const jobs = { source: 'Ashby', slug: 'acme', total: 20, engineering: 6, examples: ['Backend Engineer'], aiMentions: [] };
  const s = S.scoreAccount(ycInput({ isHiring: true }), result({ jobs }), undefined, NOW);
  const h = s.reasons.filter((r) => r.group === 'Hiring');
  assert.deepStrictEqual(h.map((r) => r.points), [1, 2]);
  assert.match(h[1].detail, /^6 open engineering roles on Ashby for a team of 40, 15 per 100 people/);
  const flagOnly = S.scoreAccount(ycInput({ isHiring: true }), result({}), undefined, NOW);
  assert.deepStrictEqual(flagOnly.reasons.filter((r) => r.group === 'Hiring').map((r) => r.points), [1, 0]);
  // CSV Y still earns full points.
  assert.strictEqual(S.scoreAccount(input({ hiring_engineers: 'Y' }), result({})).reasons.find((r) => r.group === 'Hiring').points, 3);
});

test('AI coding tool adoption adds Fit next to Tech debt, and Devin PRs flag an existing user', () => {
  const aiTools = { reposScanned: 10, reposWithTools: 3, share: 0.3, byTool: { 'Claude Code': 2, Cursor: 1 }, examples: ['api/CLAUDE.md'] };
  const botPrs = { total: 12, byTool: { Devin: 4, 'GitHub Copilot': 8 } };
  const jobs = { source: 'Greenhouse', slug: 'acme', total: 5, engineering: 2, examples: [], aiMentions: [{ tool: 'Cursor', posts: 2 }] };
  const base = S.scoreAccount(ycInput({}), result({ publicRepos: 10 }), undefined, NOW);
  const s = S.scoreAccount(ycInput({ batch: 'Winter 2026', batchDate: '2026-03-01T00:00:00.000Z' }), result({ publicRepos: 10, aiTools, botPrs, jobs }), undefined, NOW);
  const ai = s.reasons.filter((r) => r.group === 'AI adoption' && r.points !== null);
  assert.deepStrictEqual(ai.map((r) => r.points), [1.5, 0.8, 0.8]);
  assert.ok(Math.abs(s.fit - base.fit - 3) < 0.11, `${base.fit} -> ${s.fit}`);
  assert.strictEqual(s.existingDevinUser, true);
  assert.deepStrictEqual(s.aiTools.sort(), ['Claude Code', 'Cursor', 'Devin', 'GitHub Copilot']);
  assert.strictEqual(s.play, 'Leverage play');
  assert.match(s.pitch, /^Existing Devin user .*40 people, about 53\.1 added a year since YC, 2 open engineering roles, already using Claude Code and Cursor → lead with Devin as capacity/);
});

test('missing YC, job and AI data is neutral, never a penalty', () => {
  const csv = S.scoreAccount(input({}), result({ publicRepos: 10 }), undefined, NOW);
  const bare = S.scoreAccount(input({ domain: 'acme.ai', yc: {} }), result({ publicRepos: 10 }), undefined, NOW);
  assert.strictEqual(csv.fit, bare.fit);
  assert.strictEqual(csv.timing, bare.timing);
  assert.ok(bare.reasons.some((r) => r.group === 'Headcount growth' && r.points === null));
  assert.ok(csv.reasons.some((r) => r.group === 'AI adoption' && r.points === null && /not checked/.test(r.detail)));
  assert.ok(!csv.reasons.some((r) => r.group === 'Hiring' && r.points === null), 'CSV rows have no job board note');
});

test('every AI coding tool pattern is a valid regex', () => {
  S.SCORING_CONFIG.aiCodingTools.forEach((t) => assert.doesNotThrow(() => new RegExp(t.pattern), t.tool));
});

test('focus roles add Hiring within its cap, and new roles and the hiring trend show in the reasons', () => {
  const jobs = {
    source: 'Ashby', slug: 'acme', total: 8, engineering: 4, datedEngineering: 4, recentEngineering: 3, newRoleDays: 30, examples: [], aiMentions: [], aiPosts: [],
    focusRoles: [{ focus: 'DevEx', title: 'DevEx Engineer', url: 'https://jobs.ashbyhq.com/acme/1' }],
    trend: { since: '2026-11-20', from: 2, to: 4, change: 2 },
  };
  const s = S.scoreAccount(ycInput({ isHiring: false }), result({ jobs }), undefined, NOW);
  const h = s.reasons.filter((r) => r.group === 'Hiring');
  assert.match(h[1].detail, /^4 open engineering roles, 3 posted in the last 30 days on Ashby/);
  assert.deepStrictEqual([h[2].points, h[2].detail], [0.5, 'hiring for devex: DevEx Engineer']);
  assert.ok(h.some((r) => r.points === null && r.detail === 'hiring speeding up: 2 → 4 open engineering roles since 2026-11-20'));
  const capped = S.scoreAccount(input({ hiring_engineers: 'Y' }), result({ jobs }));
  assert.strictEqual(capped.reasons.filter((r) => r.group === 'Hiring' && r.points !== null).reduce((n, r) => n + r.points, 0), 3);
});

test('funding events: recent high-confidence rounds score highest, medium counts half, low is shown only', () => {
  const ev = (days, confidence, extra = {}) => ({ source: 'SEC Form D', date: new Date(NOW - days * 864e5).toISOString().slice(0, 10), amount: 4.2e6, amountKind: 'sold', title: 'Acme AI, Inc.', url: 'https://www.sec.gov/x', confidence, why: 'test', ...extra });
  const old = { batch: 'Winter 2022', batchDate: '2022-03-22' };
  const pts = (events) => S.scoreAccount(ycInput(old), result({ funding: { events, checked: [], errors: [] } }), undefined, NOW).reasons.find((r) => r.group === 'Funding' && r.points !== null);
  assert.strictEqual(pts([ev(30, 'high')]).points, 3);
  assert.match(pts([ev(30, 'high')]).detail, /^SEC Form D: Acme AI, Inc\. sold \$4\.2M, .* \(high confidence: test\), 30 days ago/);
  assert.ok(Math.abs(pts([ev(227.5, 'high')]).points - 1.5) < 0.01);
  assert.strictEqual(pts([ev(30, 'medium')]).points, 1.5);
  assert.strictEqual(pts([ev(400, 'high')]).points, 0);
  const low = S.scoreAccount(ycInput(old), result({ funding: { events: [ev(10, 'low')], checked: [], errors: [] } }), undefined, NOW);
  assert.ok(low.reasons.some((r) => r.group === 'Funding' && r.points === null && /^possible match, not scored/.test(r.detail)));
  assert.strictEqual(low.reasons.find((r) => r.group === 'Funding' && r.points !== null).points, 0);
});
