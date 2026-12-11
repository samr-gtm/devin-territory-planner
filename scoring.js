/*
 * Account scoring for the territory planner.
 *
 * Every weight and threshold lives in SCORING_CONFIG below; tune it here and reload the page.
 * "points" are the most a signal can add. "fullAt*" is the value that earns those full points;
 * below it, points scale linearly (or logarithmically where noted).
 */
const SCORING_CONFIG = {
  // Fit (0-10): do they look like a Devin buyer?
  fit: {
    scale: {
      maxPoints: 4,
      // Log-scaled so 50 repos already counts for something and 5,000 doesn't dwarf 500.
      repos: { points: 2, fullAt: 500 },
      // If eng_headcount is blank, repos get these points too, so a missing value isn't a penalty.
      engHeadcount: { points: 2, fullAt: 2000 },
    },
    legacy: {
      maxPoints: 4,
      // Share of code bytes in these languages, each multiplied by its weight.
      languages: {
        points: 2.5,
        fullAtWeightedShare: 0.4,
        weights: {
          COBOL: 1, Java: 1, PHP: 1, Perl: 1, 'Visual Basic 6.0': 1, 'Visual Basic .NET': 0.8, Fortran: 1,
          Pascal: 0.8, Groovy: 0.6, 'Objective-C': 0.6, C: 0.4, 'C++': 0.4, Scala: 0.3,
        },
      },
      // Python repos last pushed before Python 2's end of life: likely Python 2 code.
      python2Era: { points: 0.5, fullAtRepos: 5, pushedBefore: '2020-01-01' },
      // AngularJS (1.x) is JavaScript to GitHub, so match repo names, descriptions and topics.
      angularJs: { points: 0.5, fullAtRepos: 3, pattern: 'angularjs|angular\\.js|angular[-_]?1(?!\\d)' },
      // Big repos whose main language has a weight above.
      largeLegacyRepos: { points: 1, fullAtRepos: 3, minSizeMB: 100 },
    },
    techDebt: {
      maxPoints: 2,
      openIssues: { points: 1, fullAtIssuesPerRepo: 15 },
      // Share of declared dependencies at least one major version behind the latest release
      // (sampled from the most recently pushed repos). Below minChecked dependencies, no points.
      outdatedDeps: { points: 1, fullAtShare: 0.5, minChecked: 10 },
    },
  },

  // Timing (0-10): is there a reason to reach out now?
  timing: {
    hiringEngineers: 4,
    recentFunding: 3,
    activity: {
      maxPoints: 3,
      activeRepos: { points: 1.5, fullAt: 100 },
      // Share of public repos pushed in the last 90 days.
      activeShare: { points: 1.5, fullAt: 0.5 },
    },
  },

  tiers: { fitMin: 7, timingMin: 6 },

  plays: {
    // A play needs its signal group to reach this share of its max points; otherwise "Nurture".
    minStrength: 0.4,
    // Used to add secondary drivers (e.g. "high issue backlog") to a pitch.
    secondaryStrength: 0.5,
  },
};

(function (root, factory) {
  const api = factory(SCORING_CONFIG);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TerritoryScoring = api;
})(typeof self !== 'undefined' ? self : this, function (DEFAULT_CONFIG) {
  'use strict';

  const round1 = (n) => Math.round(n * 10) / 10;
  const clamp01 = (n) => Math.max(0, Math.min(1, n));
  const linear = (value, fullAt) => (fullAt > 0 ? clamp01(value / fullAt) : 0);
  const logScale = (value, fullAt) => (fullAt > 0 ? clamp01(Math.log1p(Math.max(0, value)) / Math.log1p(fullAt)) : 0);
  const fmt = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 });
  const pct = (share) => `${Math.round(share * 100)}%`;

  function languageShares(totals) {
    const sum = Object.values(totals || {}).reduce((s, b) => s + b, 0);
    const shares = {};
    if (!sum) return shares;
    for (const [lang, bytes] of Object.entries(totals)) shares[lang] = bytes / sum;
    return shares;
  }

  function scoreFit(input, result, cfg, reasons) {
    const fit = cfg.fit;
    const add = (group, points, max, detail) => { reasons.push({ score: 'Fit', group, points: round1(points), max, detail }); return points; };

    // Scale
    const headcount = input.eng_headcount;
    const hasHeadcount = headcount !== null && headcount !== undefined;
    const repoMax = fit.scale.repos.points + (hasHeadcount ? 0 : fit.scale.engHeadcount.points);
    let scale = add('Scale', repoMax * logScale(result.publicRepos, fit.scale.repos.fullAt), repoMax,
      `${fmt(result.publicRepos)} public repos (full at ${fmt(fit.scale.repos.fullAt)})`);
    if (hasHeadcount) {
      scale += add('Scale', fit.scale.engHeadcount.points * logScale(headcount, fit.scale.engHeadcount.fullAt), fit.scale.engHeadcount.points,
        `${fmt(headcount)} engineers (full at ${fmt(fit.scale.engHeadcount.fullAt)})`);
    } else {
      reasons.push({ score: 'Fit', group: 'Scale', points: null, max: null, detail: 'eng_headcount blank, so repo count carries all scale points' });
    }
    scale = Math.min(scale, fit.scale.maxPoints);

    // Legacy and migration
    const L = fit.legacy;
    const shares = languageShares(result.languageTotals);
    const weights = L.languages.weights;
    const legacyLangs = Object.entries(shares)
      .filter(([lang]) => weights[lang])
      .map(([lang, share]) => ({ lang, share, weighted: share * weights[lang] }))
      .sort((a, b) => b.weighted - a.weighted);
    const weightedShare = legacyLangs.reduce((s, l) => s + l.weighted, 0);
    const langDetail = legacyLangs.length
      ? `${legacyLangs.slice(0, 3).map((l) => `${l.lang} ${pct(l.share)}`).join(', ')} of code${result.languagesExact ? '' : ' (estimated)'}`
      : `no ${Object.keys(weights).slice(0, 4).join('/')}-style languages detected`;
    let legacy = add('Legacy', L.languages.points * linear(weightedShare, L.languages.fullAtWeightedShare), L.languages.points, langDetail);

    const repos = result.repoFacts || [];
    const py2Cutoff = Date.parse(L.python2Era.pushedBefore);
    const py2 = repos.filter((r) => r.language === 'Python' && r.pushed_at && Date.parse(r.pushed_at) < py2Cutoff).length;
    if (py2) legacy += add('Legacy', L.python2Era.points * linear(py2, L.python2Era.fullAtRepos), L.python2Era.points,
      `${py2} Python repo${py2 === 1 ? '' : 's'} last pushed before ${L.python2Era.pushedBefore} (likely Python 2)`);

    const ngPattern = new RegExp(L.angularJs.pattern, 'i');
    const ng = repos.filter((r) => ngPattern.test([r.name, r.description || '', (r.topics || []).join(' ')].join(' '))).length;
    if (ng) legacy += add('Legacy', L.angularJs.points * linear(ng, L.angularJs.fullAtRepos), L.angularJs.points,
      `${ng} AngularJS repo${ng === 1 ? '' : 's'}`);

    const large = repos.filter((r) => weights[r.language] && (r.size || 0) >= L.largeLegacyRepos.minSizeMB * 1024);
    if (large.length) {
      const langs = [...new Set(large.map((r) => r.language))].slice(0, 3).join('/');
      legacy += add('Legacy', L.largeLegacyRepos.points * linear(large.length, L.largeLegacyRepos.fullAtRepos), L.largeLegacyRepos.points,
        `${large.length} ${langs} repo${large.length === 1 ? '' : 's'} over ${L.largeLegacyRepos.minSizeMB} MB`);
    }
    legacy = Math.min(legacy, L.maxPoints);

    // Tech debt
    const T = fit.techDebt;
    const perRepo = result.publicRepos ? result.openIssues / result.publicRepos : 0;
    const issuesDebt = add('Tech debt', T.openIssues.points * linear(perRepo, T.openIssues.fullAtIssuesPerRepo), T.openIssues.points,
      `${fmt(perRepo)} open issues per repo (full at ${fmt(T.openIssues.fullAtIssuesPerRepo)})`);
    const deps = result.dependencies;
    let depsDebt = 0;
    if (deps && deps.checked >= T.outdatedDeps.minChecked) {
      const eg = deps.examples.length ? `; e.g. ${deps.examples.map((e) => `${e.name} ${e.current} → ${e.latest}`).join(', ')}` : '';
      depsDebt = add('Tech debt', T.outdatedDeps.points * linear(deps.share, T.outdatedDeps.fullAtShare), T.outdatedDeps.points,
        `${pct(deps.share)} of ${fmt(deps.checked)} dependencies ≥1 major version behind across ${deps.reposSampled} recent repo${deps.reposSampled === 1 ? '' : 's'} (full at ${pct(T.outdatedDeps.fullAtShare)})${eg}`);
    } else {
      const repos = deps ? `${deps.reposSampled} recent repo${deps.reposSampled === 1 ? '' : 's'}` : '';
      const why = !deps ? 'not checked'
        : deps.error ? `could not be checked (${deps.error})`
          : !deps.reposSampled ? 'not checked: no recent JavaScript, Python, Go or Java repos'
            : !deps.manifests ? `not checked: no root manifests in ${repos}`
              : `only ${deps.checked} could be checked in ${repos}, below ${T.outdatedDeps.minChecked}`;
      reasons.push({ score: 'Fit', group: 'Tech debt', points: null, max: null, detail: `Outdated dependencies ${why}` });
    }
    const debt = Math.min(issuesDebt + depsDebt, T.maxPoints);

    return {
      total: Math.min(10, scale + legacy + debt),
      parts: { scale, legacy, debt, issuesDebt, depsDebt },
      facts: { perRepo, outdatedShare: depsDebt ? deps.share : null, topLegacy: legacyLangs[0] || null, py2, ng, large: large.length },
    };
  }

  function scoreTiming(input, result, cfg, reasons) {
    const t = cfg.timing;
    const add = (group, points, max, detail) => { reasons.push({ score: 'Timing', group, points: round1(points), max, detail }); return points; };

    const hiring = add('Hiring', input.hiring_engineers === 'Y' ? t.hiringEngineers : 0, t.hiringEngineers,
      input.hiring_engineers === 'Y' ? 'hiring_engineers = Y' : `hiring_engineers ${input.hiring_engineers ? '= N' : 'blank'}`);
    const funding = add('Funding', input.recent_funding === 'Y' ? t.recentFunding : 0, t.recentFunding,
      input.recent_funding === 'Y' ? 'recent_funding = Y' : `recent_funding ${input.recent_funding ? '= N' : 'blank'}`);

    const share = result.publicRepos ? result.activeRepos / result.publicRepos : 0;
    let activity = add('Activity', t.activity.activeRepos.points * linear(result.activeRepos, t.activity.activeRepos.fullAt), t.activity.activeRepos.points,
      `${fmt(result.activeRepos)} repos pushed in the last 90 days (full at ${fmt(t.activity.activeRepos.fullAt)})`);
    activity += add('Activity', t.activity.activeShare.points * linear(share, t.activity.activeShare.fullAt), t.activity.activeShare.points,
      `${pct(share)} of public repos active (full at ${pct(t.activity.activeShare.fullAt)})`);
    activity = Math.min(activity, t.activity.maxPoints);

    return { total: Math.min(10, hiring + funding + activity), parts: { hiring, funding, activity }, facts: { share } };
  }

  function choosePlay(input, result, fit, timing, cfg) {
    const f = cfg.fit;
    const t = cfg.timing;
    const second = cfg.plays.secondaryStrength;
    const debtStrength = fit.parts.debt / f.techDebt.maxPoints;
    const candidates = [
      {
        name: 'Migration play',
        strength: fit.parts.legacy / f.legacy.maxPoints,
        pitch: () => {
          const d = [];
          if (fit.facts.topLegacy) d.push(`${fit.facts.topLegacy.lang}-heavy`);
          if (fit.facts.py2) d.push('Python 2-era repos');
          if (fit.facts.ng) d.push('AngularJS apps');
          if (fit.facts.large && !d.length) d.push('large legacy codebases');
          if (fit.parts.issuesDebt / f.techDebt.openIssues.points >= second) d.push('high issue backlog');
          return `${d.join(', ') || 'legacy languages'} → lead with Devin for version upgrades and migrations.`;
        },
      },
      {
        name: 'Capacity play',
        strength: (timing.parts.hiring + timing.parts.funding) / (t.hiringEngineers + t.recentFunding),
        pitch: () => {
          const d = [];
          if (input.hiring_engineers === 'Y') d.push('hiring engineers');
          if (input.recent_funding === 'Y') d.push('recent funding');
          return `${d.join(' + ')} → lead with Devin as added engineering capacity.`;
        },
      },
      {
        name: 'Tech debt play',
        strength: debtStrength,
        pitch: () => {
          const T = f.techDebt;
          const issues = fit.parts.issuesDebt >= second * T.openIssues.points;
          const deps = fit.parts.depsDebt >= second * T.outdatedDeps.points;
          const d = [];
          if (issues || !deps) d.push(`high open issues (${fmt(fit.facts.perRepo)} per repo)`);
          if (deps) d.push(`${pct(fit.facts.outdatedShare)} of dependencies a major version behind`);
          const lead = deps && !issues ? 'Devin for dependency upgrades' : deps ? 'dependency upgrades and backlog burn-down' : 'backlog burn-down';
          return `${d.join(', ')} → lead with ${lead}.`;
        },
      },
      {
        name: 'Velocity play',
        strength: timing.parts.activity / t.activity.maxPoints,
        pitch: () => `${fmt(result.activeRepos)} repos pushed in 90 days → lead with Devin to keep many active codebases moving.`,
      },
    ];
    // Highest strength wins; ties keep the order above.
    const best = candidates.reduce((a, c) => (c.strength > a.strength ? c : a));
    if (best.strength < cfg.plays.minStrength) {
      return { name: 'Nurture', pitch: 'no strong signal yet → monitor; revisit when hiring or funding changes.', strength: best.strength };
    }
    return { name: best.name, pitch: best.pitch(), strength: best.strength };
  }

  function tierFor(fit, timing, cfg) {
    const fitOk = fit >= cfg.tiers.fitMin;
    const timingOk = timing >= cfg.tiers.timingMin;
    if (fitOk && timingOk) return 1;
    if (fitOk || timingOk) return 2;
    return 3;
  }

  // input: a parsed CSV row; result: the GitHub signals for its org. Returns null until signals exist.
  function scoreAccount(input, result, config) {
    if (!result) return null;
    const cfg = config || DEFAULT_CONFIG;
    const reasons = [];
    const fit = scoreFit(input, result, cfg, reasons);
    const timing = scoreTiming(input, result, cfg, reasons);
    const fitScore = round1(fit.total);
    const timingScore = round1(timing.total);
    const tier = tierFor(fitScore, timingScore, cfg);
    const play = choosePlay(input, result, fit, timing, cfg);
    const cmp = (v, min) => `${v} ${v >= min ? '≥' : '<'} ${min}`;
    return {
      fit: fitScore,
      timing: timingScore,
      combined: round1(fitScore + timingScore),
      tier,
      tierReason: `Fit ${cmp(fitScore, cfg.tiers.fitMin)}, Timing ${cmp(timingScore, cfg.tiers.timingMin)}`,
      play: play.name,
      pitch: play.pitch,
      reasons,
    };
  }

  return { SCORING_CONFIG: DEFAULT_CONFIG, scoreAccount, tierFor, languageShares };
});
