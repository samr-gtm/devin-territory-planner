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
      maxPoints: 3,
      // Log-scaled so 50 repos already counts for something and 5,000 doesn't dwarf 500.
      repos: { points: 1.5, fullAt: 500 },
      // If eng_headcount is blank, repos get these points too, so a missing value isn't a penalty.
      engHeadcount: { points: 1.5, fullAt: 2000 },
      // Scan (YC) rows score team size instead of repos and engineers: 0 at rampFrom people, full from fullFrom to fullTo,
      // then tapering to taperFloor × points at taperTo. CSV rows keep the repo/headcount rule above.
      teamSize: { points: 3, rampFrom: 5, fullFrom: 15, fullTo: 150, taperTo: 500, taperFloor: 0.5 },
    },
    legacy: {
      maxPoints: 2,
      // Share of code bytes in these languages, each multiplied by its weight.
      languages: {
        points: 2,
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
      // Scanned repos on a version listed in endOfLife below. Each flagged active repo counts 1 and each flagged
      // inactive repo (no push in 90 days) counts inactiveWeight; the sum is divided by repos scanned.
      // Below minRepos scanned repos (e.g. no public repos), no points.
      eolVersions: { points: 1, fullAtShare: 0.3, inactiveWeight: 0.25, minRepos: 3 },
    },
    // AI coding tool adoption: the team already ships with AI help, so an autonomous agent is the next step.
    // Missing data scores 0, never a penalty.
    aiAdoption: {
      maxPoints: 3,
      // Share of recently pushed repos with a tool config file (CLAUDE.md, .cursorrules, ...). Needs this many repos scanned.
      configFiles: { points: 1.5, fullAtShare: 0.3, minRepos: 2, maxRepos: 10 },
      // PRs opened by AI coding agents (Copilot agent, Devin, Claude, Cursor, Jules) in the last 12 months.
      botPrs: { points: 0.75, fullAt: 10 },
      // Public job posts that name an AI coding tool.
      jobMentions: { points: 0.75, fullAtPosts: 2 },
    },
  },

  // End-of-life or long-outdated runtimes and frameworks. A scanned repo is flagged when the lowest version it
  // declares is below `below`. `precision` is how many version parts findings show (Node 14, Python 3.7).
  // `tech` must match a key the scanner detects: node, python, java, angularjs, react, django, rails, spring-boot.
  endOfLife: [
    { tech: 'node', label: 'Node', below: '18', precision: 1 },
    { tech: 'python', label: 'Python', below: '3.9', precision: 2 },
    { tech: 'java', label: 'Java', below: '11', precision: 1 },
    { tech: 'angularjs', label: 'AngularJS', below: '2', precision: 2 },
    { tech: 'react', label: 'React', below: '16', precision: 1 },
    { tech: 'django', label: 'Django', below: '3.2', precision: 2 },
    { tech: 'rails', label: 'Rails', below: '6', precision: 2 },
    { tech: 'spring-boot', label: 'Spring Boot', below: '3', precision: 1 },
  ],

  // AI coding tools detected by their repo files, bot accounts and names in job posts. Edit to add tools.
  // files: repo-root paths; bots: GitHub App slugs (PR authors are "<slug>[bot]"); pattern: case-sensitive regex for job text.
  aiCodingTools: [
    { tool: 'Claude Code', files: ['CLAUDE.md', '.claude/settings.json'], bots: ['claude'], pattern: '\\bClaude Code\\b' },
    { tool: 'Cursor', files: ['.cursorrules', '.cursor/mcp.json'], bots: ['cursor'], pattern: '\\bCursor\\b' },
    // "Copilot" alone would match the many startups selling an "AI copilot", so job posts must say GitHub Copilot.
    { tool: 'GitHub Copilot', files: ['.github/copilot-instructions.md'], bots: ['copilot-swe-agent'], pattern: '\\bGitHub Copilot\\b' },
    { tool: 'Codex', files: ['AGENTS.md'], bots: ['chatgpt-codex-connector'], pattern: '\\bCodex\\b' },
    { tool: 'Windsurf', files: ['.windsurfrules'], bots: [], pattern: '\\bWindsurf\\b' },
    { tool: 'Gemini', files: ['GEMINI.md'], bots: ['google-labs-jules'], pattern: '\\bGemini CLI\\b|\\bJules\\b' },
    { tool: 'Aider', files: ['.aider.conf.yml'], bots: [], pattern: '\\bAider\\b' },
    // Accounts with Devin PRs are flagged as existing Devin users (expansion, not net-new).
    // Devin is also a first name, so a job post counts only when it says Devin AI / by Cognition or lists Devin next to another tool.
    { tool: 'Devin', files: [], bots: ['devin-ai-integration'], pattern: '\\bDevin (?:AI|by Cognition)\\b|(?:Cursor|Copilot|Claude Code|Windsurf|Codex)[^.]{0,40}\\bDevin\\b|\\bDevin\\b[^.]{0,40}(?:Cursor|Copilot|Claude Code|Windsurf|Codex)' },
    // Job posts that ask for AI coding tools without naming one.
    { tool: 'AI coding tools', files: [], bots: [], pattern: '\\bAI(?:-powered)? (?:coding|code|pair[- ]programming|developer) (?:tools?|assistants?|agents?)\\b' },
  ],

  // Engineering job titles that show a team investing in how it builds software. Matched against the title only.
  hiringFocus: [
    { focus: 'Developer productivity', pattern: '\\b(?:developer|engineering) (?:productivity|efficiency|velocity|tools|tooling)\\b' },
    { focus: 'Platform engineering', pattern: '\\bplatform\\b' },
    { focus: 'DevEx', pattern: '\\bDevEx\\b|\\bdeveloper experience\\b' },
    { focus: 'AI enablement', pattern: '\\bAI (?:enablement|adoption|transformation|productivity)\\b' },
  ],
  // Job posts count as "new" when posted within this many days.
  newRoleDays: 30,

  // Timing (0-10): is there a reason to reach out now?
  timing: {
    // hiring_engineers = Y in the CSV earns full points. Otherwise, open engineering roles on the company's public job board
    // (Greenhouse, Lever, Ashby): for Scan (YC) rows, YC's hiring flag earns ycHiringFlag and roles ÷ team size earn the rest
    // (full at fullAtRolesPerPerson); for CSV rows, roles ÷ eng_headcount (full at fullAtRolesPerEngineer), or the count when headcount is blank.
    // focusRoles: added (within the 3) when an engineering role matches hiringFocus (developer productivity, platform, DevEx, AI enablement).
    hiring: { points: 3, ycHiringFlag: 1, fullAtRolesPerPerson: 0.15, fullAtRolesPerEngineer: 0.15, fullAtRoles: 10, focusRoles: 0.5 },
    // Scan (YC) rows: the batch's Demo Day stands in for the seed round. Full points within fullWithinMonths, fading to 0 at zeroAfterMonths.
    // recent_funding = Y earns full points.
    // events: funding found by the nightly scan (SEC Form D filings, last 12 months; news stories, last 6 months). Full points
    // within fullWithinDays of the round, fading to 0 at zeroAfterDays, times the match confidence (low-confidence matches are shown, not scored).
    // The higher of the YC batch and the best event counts.
    funding: { points: 3, fullWithinMonths: 12, zeroAfterMonths: 36, events: { fullWithinDays: 90, zeroAfterDays: 365, confidence: { high: 1, medium: 0.5, low: 0 } } },
    // Scan (YC) rows: an estimate of growth, team size ÷ years since the batch (at least minYears), full at fullAtPeoplePerYear.
    headcountGrowth: { points: 2, fullAtPeoplePerYear: 25, minYears: 0.5 },
    activity: {
      maxPoints: 2,
      activeRepos: { points: 1, fullAt: 100 },
      // Share of public repos pushed in the last 90 days.
      activeShare: { points: 1, fullAt: 0.5 },
    },
  },

  // Scan (YC) rows use the scan bar: young startups rarely have legacy code, tech debt or public repos to earn Fit.
  tiers: { fitMin: 7, timingMin: 6, scan: { fitMin: 4, timingMin: 6 } },

  plays: {
    // A play needs its signal group to reach this share of its max points; otherwise "Nurture".
    minStrength: 0.4,
    // Used to add secondary drivers (e.g. "high issue backlog") to a pitch.
    secondaryStrength: 0.5,
  },

  outreach: {
    // Draft a CTO/VP Engineering note when the Tech debt score (Tech debt points ÷ techDebt.maxPoints × 100) is above this.
    minTechDebtScore: 60,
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

  const versionParts = (v) => { const m = /^v?(\d+)(?:\.(\d+))?/.exec(String(v || '')); return m ? [Number(m[1]), Number(m[2] || 0)] : null; };
  const versionBelow = (v, below) => {
    const a = versionParts(v);
    const b = versionParts(below);
    return !!a && !!b && (a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]));
  };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // Repos on end-of-life versions, from the dependency scan. findings: top 3 plain-English lines.
  function endOfLifeSignal(deps, cfg) {
    const E = cfg.fit.techDebt.eolVersions;
    const scanned = ((deps && deps.repos) || []).filter((r) => r.files > 0);
    const groups = new Map();
    let weighted = 0;
    let flagged = 0;
    let flaggedActive = 0;
    for (const repo of scanned) {
      let hit = false;
      for (const rule of cfg.endOfLife || []) {
        const v = repo.versions && repo.versions[rule.tech];
        if (!v || !versionBelow(v, rule.below)) continue;
        hit = true;
        const parts = versionParts(v);
        // 0.x releases are distinct lines (React 0.14), so always show their minor.
        const shown = parts.slice(0, parts[0] === 0 ? 2 : rule.precision || 1).join('.');
        const key = `${rule.label} ${shown}`;
        const g = groups.get(key) || { key, active: 0, inactive: 0 };
        g[repo.active ? 'active' : 'inactive']++;
        groups.set(key, g);
      }
      if (hit) {
        flagged++;
        if (repo.active) flaggedActive++;
        weighted += repo.active ? 1 : E.inactiveWeight;
      }
    }
    const findings = [...groups.values()]
      .sort((a, b) => (b.active + b.inactive * E.inactiveWeight) - (a.active + a.inactive * E.inactiveWeight) || a.key.localeCompare(b.key))
      .slice(0, 3)
      .map((g) => (!g.inactive ? `${plural(g.active, 'active repo')} still on ${g.key}`
        : !g.active ? `${plural(g.inactive, 'inactive repo')} on ${g.key}`
          : `${g.active + g.inactive} repos on ${g.key} (${g.active} active)`));
    return { scanned: scanned.length, flagged, flaggedActive, share: scanned.length ? weighted / scanned.length : 0, findings };
  }

  // CSV rows: public repos plus engineering headcount, log-scaled.
  function scaleFromRepos(input, result, fit, add, reasons) {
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
    return Math.min(scale, fit.scale.maxPoints);
  }

  function scoreFit(input, result, cfg, reasons) {
    const fit = cfg.fit;
    const add = (group, points, max, detail) => { reasons.push({ score: 'Fit', group, points: round1(points), max, detail }); return points; };

    if (result.noGithub) reasons.push({ score: 'Fit', group: 'Scale', points: null, max: null, detail: `${result.noGithub}, so GitHub signals score 0` });

    // Scale
    const team = input.yc ? input.yc.teamSize : null;
    let scale;
    if (team) {
      const Z = fit.scale.teamSize;
      const value = team < Z.fullFrom ? clamp01((team - Z.rampFrom) / (Z.fullFrom - Z.rampFrom))
        : team <= Z.fullTo ? 1 : 1 - (1 - Z.taperFloor) * clamp01((team - Z.fullTo) / (Z.taperTo - Z.fullTo));
      scale = add('Scale', Z.points * value, Z.points, `${fmt(team)} people on YC (full at ${fmt(Z.fullFrom)}–${fmt(Z.fullTo)}, half at ${fmt(Z.taperTo)})`);
    } else {
      scale = scaleFromRepos(input, result, fit, add, reasons);
    }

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
        `${pct(deps.share)} of ${fmt(deps.checked)} dependencies ≥1 major version behind across ${plural(deps.activeSampled ?? deps.reposSampled, 'active repo')} (full at ${pct(T.outdatedDeps.fullAtShare)})${eg}`);
    } else {
      const active = deps ? deps.activeSampled ?? deps.reposSampled : 0;
      const repos = plural(active, 'active repo');
      const why = !deps ? 'not checked'
        : deps.error ? `could not be checked (${deps.error})`
          : !active ? 'not checked: no active JavaScript, Python, Go, Java or Ruby repos'
            : !deps.manifests ? `not checked: no root manifests in ${repos}`
              : `only ${deps.checked} could be checked in ${repos}, below ${T.outdatedDeps.minChecked}`;
      reasons.push({ score: 'Fit', group: 'Tech debt', points: null, max: null, detail: `Outdated dependencies ${why}` });
    }
    const E = T.eolVersions;
    const eol = endOfLifeSignal(deps, cfg);
    let eolDebt = 0;
    if (deps && !deps.error && eol.scanned >= E.minRepos) {
      eolDebt = add('Tech debt', E.points * linear(eol.share, E.fullAtShare), E.points,
        `end-of-life versions in ${eol.flagged} of ${plural(eol.scanned, 'scanned repo')} (${eol.flaggedActive} active), ${pct(eol.share)} weighted with inactive repos at ${E.inactiveWeight} (full at ${pct(E.fullAtShare)})${eol.findings.length ? `: ${eol.findings.join('; ')}` : ''}`);
    } else {
      const why = !deps ? 'not checked'
        : deps.error ? `could not be checked (${deps.error})`
          : !deps.reposSampled ? 'not checked: no public JavaScript, Python, Go, Java or Ruby repos'
            : `not checked: version files found in ${eol.scanned} of ${plural(deps.reposSampled, 'repo')}, below ${E.minRepos}`;
      reasons.push({ score: 'Fit', group: 'Tech debt', points: null, max: null, detail: `End-of-life versions ${why}` });
    }
    const debt = Math.min(issuesDebt + depsDebt + eolDebt, T.maxPoints);

    const ai = aiAdoption(result, cfg, add, reasons);

    return {
      total: Math.min(10, scale + legacy + debt + ai.points),
      parts: { scale, legacy, debt, issuesDebt, depsDebt, eolDebt, ai: ai.points },
      facts: {
        perRepo,
        outdatedShare: depsDebt ? deps.share : null,
        depsChecked: depsDebt ? deps.checked : 0,
        depsExample: depsDebt && deps.examples && deps.examples.length ? deps.examples[0] : null,
        openIssues: result.openIssues || 0,
        openIssuesIncomplete: !!result.openIssuesIncomplete,
        openIssuesIncludePrs: !!result.openIssuesIncludePrs,
        publicRepos: result.publicRepos || 0,
        eolFindings: eolDebt ? eol.findings : [],
        topLegacy: legacyLangs[0] || null,
        py2,
        ng,
        large: large.length,
        aiTools: ai.tools,
        existingDevin: ai.existingDevin,
      },
    };
  }

  const toolList = (names) => (names.length > 2 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join(' and '));

  function aiAdoption(result, cfg, add, reasons) {
    const A = cfg.fit.aiAdoption;
    const note = (detail) => reasons.push({ score: 'Fit', group: 'AI adoption', points: null, max: null, detail });
    const tools = new Set();
    const s = result.aiTools;
    let files = 0;
    if (s && !s.error && s.reposScanned >= A.configFiles.minRepos) {
      const names = Object.keys(s.byTool).sort((a, b) => s.byTool[b] - s.byTool[a]);
      names.forEach((t) => tools.add(t));
      files = add('AI adoption', A.configFiles.points * linear(s.share, A.configFiles.fullAtShare), A.configFiles.points,
        names.length ? `${s.reposWithTools} of ${plural(s.reposScanned, 'active repo')} have AI coding tool files (${names.map((t) => `${t} ${s.byTool[t]}`).join(', ')}; full at ${pct(A.configFiles.fullAtShare)})${s.examples.length ? `, e.g. ${s.examples[0]}` : ''}`
          : `no AI coding tool files in ${plural(s.reposScanned, 'active repo')}`);
    } else {
      note(`AI coding tool files ${!s ? 'not checked' : s.error ? `could not be checked (${s.error})` : `not checked: ${plural(s.reposScanned, 'active repo')}, below ${A.configFiles.minRepos}`}`);
    }
    const b = result.botPrs;
    let bots = 0;
    if (b && !b.error) {
      const names = Object.keys(b.byTool).sort((x, y) => b.byTool[y] - b.byTool[x]);
      names.forEach((t) => tools.add(t));
      bots = add('AI adoption', A.botPrs.points * linear(b.total, A.botPrs.fullAt), A.botPrs.points,
        b.total ? `${fmt(b.total)} PRs by AI coding agents in the last 12 months (${names.map((t) => `${t} ${b.byTool[t]}`).join(', ') || 'agent bots'}; full at ${fmt(A.botPrs.fullAt)})`
          : 'no PRs by AI coding agents in the last 12 months');
    } else if (b && b.error) note(`AI agent PRs could not be checked (${b.error})`);
    const j = result.jobs;
    let jobs = 0;
    if (j && !j.error) {
      const posts = j.aiMentions.reduce((n, m) => n + m.posts, 0);
      j.aiMentions.forEach((m) => tools.add(m.tool));
      jobs = add('AI adoption', A.jobMentions.points * linear(posts, A.jobMentions.fullAtPosts), A.jobMentions.points,
        posts ? `${plural(posts, 'job post')} on ${j.source} name ${toolList(j.aiMentions.map((m) => m.tool))}` : `no AI coding tools named in ${plural(j.total, 'job post')} on ${j.source}`);
    }
    const existingDevin = !!((b && b.byTool && b.byTool.Devin) || (s && s.byTool && s.byTool.Devin));
    return { points: Math.min(files + bots + jobs, A.maxPoints), tools: [...tools], existingDevin };
  }

  const MONTH_MS = 30.44 * 86400000;

  // "$4.2M"
  function money(n) {
    return n >= 1e9 ? `$${fmt(n / 1e9)}B` : n >= 1e6 ? `$${fmt(n / 1e6)}M` : `$${fmt(n / 1e3)}K`;
  }

  // "SEC Form D: Acme, Inc. sold $4.2M, 2026-11-10 (medium confidence: name matches; ...)"
  function fundingEvent(e) {
    const amount = e.amount ? ` ${e.amountKind ? `${e.amountKind} ` : ''}${money(e.amount)}` : '';
    return `${e.source}: ${e.title}${amount}, ${e.date} (${e.confidence} confidence: ${e.why})`;
  }

  // ", 3 posted in the last 30 days" when the board gives posting dates.
  function newRoles(jobs) {
    return jobs.datedEngineering ? `, ${fmt(jobs.recentEngineering)} posted in the last ${jobs.newRoleDays || 30} days` : '';
  }

  function scoreTiming(input, result, cfg, reasons, now) {
    const t = cfg.timing;
    const yc = input.yc || {};
    const add = (group, points, max, detail) => { reasons.push({ score: 'Timing', group, points: round1(points), max, detail }); return points; };
    const note = (group, detail) => reasons.push({ score: 'Timing', group, points: null, max: null, detail });
    const facts = {};

    // Hiring
    const H = t.hiring;
    const jobs = result.jobs;
    let hiring = 0;
    if (input.hiring_engineers === 'Y') {
      hiring = add('Hiring', H.points, H.points, 'hiring_engineers = Y');
    } else if (input.yc) {
      hiring = add('Hiring', yc.isHiring ? H.ycHiringFlag : 0, H.ycHiringFlag, yc.isHiring ? 'hiring on YC' : 'not marked as hiring on YC');
      const rolesMax = H.points - H.ycHiringFlag;
      if (jobs && !jobs.error && yc.teamSize) {
        facts.engRoles = jobs.engineering;
        const eg = jobs.examples.length ? `, e.g. ${jobs.examples.slice(0, 2).join('; ')}` : '';
        hiring += add('Hiring', rolesMax * linear(jobs.engineering / yc.teamSize, H.fullAtRolesPerPerson), rolesMax,
          `${plural(jobs.engineering, 'open engineering role')}${newRoles(jobs)} on ${jobs.source} for a team of ${fmt(yc.teamSize)}, ${fmt((jobs.engineering / yc.teamSize) * 100)} per 100 people (full at ${fmt(H.fullAtRolesPerPerson * 100)})${eg}`);
      } else {
        add('Hiring', 0, rolesMax, jobs && jobs.error ? `job board could not be checked (${jobs.error})` : 'no public Greenhouse, Lever or Ashby job board found');
      }
      hiring = Math.min(hiring, H.points);
    } else if (jobs && !jobs.error) {
      const hc = input.eng_headcount;
      const value = hc ? linear(jobs.engineering / hc, H.fullAtRolesPerEngineer) : linear(jobs.engineering, H.fullAtRoles);
      facts.engRoles = jobs.engineering;
      const eg = jobs.examples.length ? `, e.g. ${jobs.examples.slice(0, 2).join('; ')}` : '';
      hiring = add('Hiring', H.points * value, H.points, hc
        ? `${plural(jobs.engineering, 'open engineering role')}${newRoles(jobs)} on ${jobs.source} for ${fmt(hc)} engineers, ${fmt((jobs.engineering / hc) * 100)} per 100 (full at ${fmt(H.fullAtRolesPerEngineer * 100)})${eg}`
        : `${plural(jobs.engineering, 'open engineering role')}${newRoles(jobs)} on ${jobs.source} (full at ${H.fullAtRoles}; engineering headcount unknown)${eg}`);
    } else {
      add('Hiring', 0, H.points, `hiring_engineers ${input.hiring_engineers ? '= N' : 'blank'}`);
      if (input.domain) note('Hiring', jobs && jobs.error ? `job board could not be checked (${jobs.error})` : 'no public Greenhouse, Lever or Ashby job board found');
    }

    if (jobs && !jobs.error) {
      const focus = jobs.focusRoles || [];
      if (focus.length) {
        facts.focusRoles = focus;
        const kinds = [...new Set(focus.map((f) => f.focus))];
        const before = hiring;
        hiring = Math.min(hiring + H.focusRoles, H.points);
        add('Hiring', hiring - before, H.focusRoles, `hiring for ${kinds.join(' and ').toLowerCase()}: ${focus.slice(0, 2).map((f) => f.title).join('; ')}${hiring - before < H.focusRoles ? ` (Hiring ${hiring - before > 0 ? 'reached' : 'was already at'} its ${fmt(H.points)}-point cap)` : ''}`);
      }
      if (jobs.trend) {
        const t = jobs.trend;
        const word = t.change > 0 ? 'speeding up' : t.change < 0 ? 'slowing down' : 'steady';
        note('Hiring', `hiring ${word}: ${fmt(t.from)} → ${fmt(t.to)} open engineering roles since ${t.since}`);
      }
    }

    // Funding
    const F = t.funding;
    const E = F.events;
    let funding = 0;
    const roundAt = Date.parse(yc.batchDate || '');
    const events = (result.funding && result.funding.events) || [];
    let best = null;
    for (const e of events) {
      const w = E.confidence[e.confidence] || 0;
      const days = Math.max(0, (now - Date.parse(e.date)) / 86400000);
      if (!Number.isFinite(days)) continue;
      if (!w) { note('Funding', `possible match, not scored: ${fundingEvent(e)}`); continue; }
      const v = w * (days <= E.fullWithinDays ? 1 : clamp01((E.zeroAfterDays - days) / (E.zeroAfterDays - E.fullWithinDays)));
      if (!best || v > best.v) best = { e, v, days };
    }
    const ycValue = Number.isFinite(roundAt) ? (() => {
      const months = Math.max(0, (now - roundAt) / MONTH_MS);
      return months <= F.fullWithinMonths ? 1 : clamp01((F.zeroAfterMonths - months) / (F.zeroAfterMonths - F.fullWithinMonths));
    })() : null;
    const eventDetail = (b) => `${fundingEvent(b.e)}, ${Math.round(b.days)} days ago (full within ${E.fullWithinDays}, 0 after ${E.zeroAfterDays})`;
    if (input.recent_funding === 'Y') {
      funding = add('Funding', F.points, F.points, 'recent_funding = Y');
    } else if (best && (ycValue === null || best.v >= ycValue)) {
      facts.fundingMonths = best.days / 30.44;
      facts.fundingStage = best.e.amountKind === 'offered' ? `filed a ${money(best.e.amount)} offering` : best.e.amount ? `raised ${money(best.e.amount)}` : 'raised';
      facts.fundingUpcoming = false;
      funding = add('Funding', F.points * best.v, F.points, eventDetail(best));
    } else if (ycValue !== null) {
      const months = Math.max(0, (now - roundAt) / MONTH_MS);
      facts.fundingMonths = months;
      facts.fundingStage = `YC ${yc.batch}`;
      facts.fundingUpcoming = roundAt > now;
      funding = add('Funding', F.points * ycValue, F.points, roundAt > now
        ? `YC ${yc.batch}, the current batch: seed round expected at Demo Day`
        : `YC ${yc.batch} Demo Day ${Math.round(months)} months ago, treated as the seed round (full within ${F.fullWithinMonths}, 0 after ${F.zeroAfterMonths})`);
      if (best) note('Funding', `also found, scored lower than the batch: ${eventDetail(best)}`);
    } else {
      add('Funding', 0, F.points, `recent_funding ${input.recent_funding ? '= N' : 'blank'}${input.yc ? '; no YC batch date' : ''}`);
    }
    if (result.funding && !events.length && input.yc) {
      note('Funding', `no Form D filing or funding news found${result.funding.errors.length ? ` (${result.funding.errors.join('; ')})` : ''}`);
    }

    // Headcount growth
    const G = t.headcountGrowth;
    let growth = 0;
    if (yc.teamSize && Number.isFinite(roundAt)) {
      const elapsed = (now - roundAt) / (12 * MONTH_MS);
      const years = Math.max(G.minYears, elapsed);
      const rate = yc.teamSize / years;
      facts.growthPerYear = rate;
      const when = elapsed < 0 ? `before YC ${yc.batch} Demo Day` : `${fmt(elapsed)} years after YC ${yc.batch}`;
      const floor = elapsed < G.minYears ? `, counted over at least ${fmt(G.minYears)} years` : '';
      growth = add('Headcount growth', G.points * linear(rate, G.fullAtPeoplePerYear), G.points,
        `about ${fmt(rate)} people a year: ${fmt(yc.teamSize)} people ${when}${floor} (estimate; full at ${fmt(G.fullAtPeoplePerYear)})`);
    } else {
      note('Headcount growth', input.yc ? 'no team size or batch on YC' : 'only available for accounts found by Scan (YC)');
    }

    // Activity
    const share = result.publicRepos ? result.activeRepos / result.publicRepos : 0;
    let activity = add('Activity', t.activity.activeRepos.points * linear(result.activeRepos, t.activity.activeRepos.fullAt), t.activity.activeRepos.points,
      `${fmt(result.activeRepos)} repos pushed in the last 90 days (full at ${fmt(t.activity.activeRepos.fullAt)})`);
    activity += add('Activity', t.activity.activeShare.points * linear(share, t.activity.activeShare.fullAt), t.activity.activeShare.points,
      `${pct(share)} of public repos active (full at ${pct(t.activity.activeShare.fullAt)})`);
    activity = Math.min(activity, t.activity.maxPoints);

    return { total: Math.min(10, hiring + funding + growth + activity), parts: { hiring, funding, growth, activity }, facts: { share, ...facts } };
  }

  function choosePlay(input, result, fit, timing, cfg) {
    const f = cfg.fit;
    const t = cfg.timing;
    const second = cfg.plays.secondaryStrength;
    const debtStrength = fit.parts.debt / f.techDebt.maxPoints;
    const A = f.aiAdoption;
    const candidates = [
      {
        name: 'Leverage play',
        strength: (timing.parts.growth + timing.parts.hiring + fit.parts.ai) / (t.headcountGrowth.points + t.hiring.points + A.maxPoints),
        pitch: () => {
          const d = [];
          if (timing.facts.growthPerYear > 0) d.push(`${fmt(input.yc.teamSize)} people, about ${fmt(timing.facts.growthPerYear)} added a year since YC`);
          if (input.hiring_engineers === 'Y') d.push('hiring engineers');
          else if (timing.facts.engRoles) d.push(plural(timing.facts.engRoles, 'open engineering role'));
          else if (input.yc && input.yc.isHiring) d.push('hiring on YC');
          if (timing.facts.focusRoles) d.push(`hiring for ${timing.facts.focusRoles[0].focus.toLowerCase()} (${timing.facts.focusRoles[0].title})`);
          const tools = fit.facts.aiTools.filter((x) => x !== 'Devin');
          if (tools.length) d.push(`already using ${toolList(tools.slice(0, 2))}`);
          return `${d.join(', ') || 'growing team'} → lead with Devin as capacity for the team they have.`;
        },
      },
      {
        name: 'Migration play',
        strength: fit.parts.legacy / f.legacy.maxPoints,
        pitch: () => {
          const d = [];
          if (fit.facts.topLegacy) d.push(`${fit.facts.topLegacy.lang}-heavy`);
          if (fit.facts.py2) d.push('Python 2-era repos');
          if (fit.facts.ng) d.push('AngularJS apps');
          if (fit.facts.large && !d.length) d.push('large legacy codebases');
          if (fit.parts.eolDebt / f.techDebt.eolVersions.points >= second && fit.facts.eolFindings.length) d.push(fit.facts.eolFindings[0]);
          if (fit.parts.issuesDebt / f.techDebt.openIssues.points >= second) d.push('high issue backlog');
          return `${d.join(', ') || 'legacy languages'} → lead with Devin for version upgrades and migrations.`;
        },
      },
      {
        name: 'Capacity play',
        strength: (timing.parts.hiring + timing.parts.funding) / (t.hiring.points + t.funding.points),
        pitch: () => {
          const d = [];
          if (input.hiring_engineers === 'Y') d.push('hiring engineers');
          else if (timing.facts.engRoles) d.push(plural(timing.facts.engRoles, 'open engineering role'));
          else if (input.yc && input.yc.isHiring) d.push('hiring on YC');
          if (input.recent_funding === 'Y') d.push('recent funding');
          else if (timing.parts.funding > 0) d.push(`${timing.facts.fundingStage} (${timing.facts.fundingUpcoming ? 'current batch' : `${Math.round(timing.facts.fundingMonths)} months ago`})`);
          return `${d.join(' + ')} → lead with Devin as added engineering capacity.`;
        },
      },
      {
        name: 'Tech debt play',
        strength: debtStrength,
        pitch: () => {
          const T = f.techDebt;
          const eol = fit.parts.eolDebt >= second * T.eolVersions.points && fit.facts.eolFindings.length;
          const deps = fit.parts.depsDebt >= second * T.outdatedDeps.points;
          const d = [];
          const leads = [];
          // With no driver past the secondary threshold, name the strongest one relative to its max.
          const shares = { issues: fit.parts.issuesDebt / T.openIssues.points, deps: fit.parts.depsDebt / T.outdatedDeps.points, eol: fit.parts.eolDebt / T.eolVersions.points };
          const top = Object.keys(shares).reduce((a, k) => (shares[k] > shares[a] ? k : a), 'issues');
          const fallback = !eol && !deps;
          const issues = fit.parts.issuesDebt >= second * T.openIssues.points || (fallback && (top === 'issues' || (top === 'eol' && !fit.facts.eolFindings.length)));
          if (fallback && top === 'eol' && fit.facts.eolFindings.length) { d.push(fit.facts.eolFindings[0]); leads.push('version upgrades'); }
          if (fallback && top === 'deps') { d.push(`${pct(fit.facts.outdatedShare)} of dependencies a major version behind`); leads.push('dependency upgrades'); }
          if (eol) { d.push(fit.facts.eolFindings[0]); leads.push('version upgrades'); }
          if (deps) { d.push(`${pct(fit.facts.outdatedShare)} of dependencies a major version behind`); if (!eol) leads.push('dependency upgrades'); }
          if (issues) { d.push(`high open issues (${fmt(fit.facts.perRepo)} per repo)`); leads.push('backlog burn-down'); }
          return `${d.join(', ')} → lead with Devin for ${leads.join(' and ')}.`;
        },
      },
      {
        name: 'Velocity play',
        strength: timing.parts.activity / t.activity.maxPoints,
        pitch: () => `${fmt(result.activeRepos)} repos pushed in 90 days → lead with Devin to keep many active codebases moving.`,
      },
    ];
    const devin = fit.facts.existingDevin ? 'Existing Devin user (Devin PRs in public repos): expansion, not net-new. ' : '';
    // Highest strength wins; ties keep the order above.
    const best = candidates.reduce((a, c) => (c.strength > a.strength ? c : a));
    if (best.strength < cfg.plays.minStrength) {
      return { name: 'Nurture', pitch: `${devin}no strong signal yet → monitor; revisit when hiring or funding changes.`, strength: best.strength };
    }
    return { name: best.name, pitch: `${devin}${best.pitch()}`, strength: best.strength };
  }

  // scan: true for companies found by Scan (YC), which use cfg.tiers.scan.
  function tierBar(cfg, scan) {
    return scan && cfg.tiers.scan ? cfg.tiers.scan : cfg.tiers;
  }

  function tierFor(fit, timing, cfg, scan) {
    const bar = tierBar(cfg, scan);
    const fitOk = fit >= bar.fitMin;
    const timingOk = timing >= bar.timingMin;
    if (fitOk && timingOk) return 1;
    if (fitOk || timingOk) return 2;
    return 3;
  }

  // Three plain sentences built from the strongest Tech debt driver: finding, typical cost, soft ask.
  function outreachDraft(company, fit, cfg) {
    const T = cfg.fit.techDebt;
    const f = fit.facts;
    const where = `Looking at ${company}'s public GitHub repos,`;
    const drivers = [
      f.eolFindings.length && {
        share: fit.parts.eolDebt / T.eolVersions.points,
        text: [
          `${where} I noticed ${f.eolFindings[0]}.`,
          'Once a runtime or framework is past end of life it stops getting security patches, and the upgrade tends to stall because it touches build, test and deploy at the same time.',
          'Is that upgrade on your roadmap this year, or has it been hard to prioritize?',
        ],
      },
      f.outdatedShare !== null && {
        share: fit.parts.depsDebt / T.outdatedDeps.points,
        text: [
          `${where} about ${pct(f.outdatedShare)} of the ${fmt(f.depsChecked)} dependencies I could check in recently active repos are at least one major version behind${f.depsExample ? `, including ${f.depsExample.name} ${f.depsExample.current} (latest is ${f.depsExample.latest})` : ''}.`,
          'When that many dependencies fall behind, each upgrade gets harder to schedule, security fixes take longer to land, and engineers spend sprint time on version conflicts instead of product work.',
          'How is your team handling dependency upgrades today?',
        ],
      },
      f.openIssues > 0 && {
        share: fit.parts.issuesDebt / T.openIssues.points,
        text: [
          `${where} I counted ${f.openIssuesIncomplete ? 'at least ' : ''}${fmt(f.openIssues)} open ${f.openIssuesIncludePrs ? 'issues and pull requests' : 'issues'} across ${fmt(f.publicRepos)} public repos, about ${fmt(f.perRepo)} per repo.`,
          'A backlog that size usually means bug fixes and small improvements compete with roadmap work, and engineers spend hours each week triaging instead of shipping.',
          'How does your team decide what gets worked down from that backlog?',
        ],
      },
    ].filter(Boolean);
    if (!drivers.length) return '';
    return drivers.reduce((a, b) => (b.share > a.share ? b : a)).text.join(' ');
  }

  // input: a CSV row or a company found by Scan (with input.yc); result: its GitHub, job-board and AI-tool signals.
  // Returns null until signals exist. now: ms timestamp for funding recency (defaults to the current time).
  function scoreAccount(input, result, config, now) {
    if (!result) return null;
    const cfg = config || DEFAULT_CONFIG;
    const reasons = [];
    const fit = scoreFit(input, result, cfg, reasons);
    const timing = scoreTiming(input, result, cfg, reasons, now || Date.now());
    const fitScore = round1(fit.total);
    const timingScore = round1(timing.total);
    const bar = tierBar(cfg, !!input.yc);
    const tier = tierFor(fitScore, timingScore, cfg, !!input.yc);
    const play = choosePlay(input, result, fit, timing, cfg);
    const cmp = (v, min) => `${v} ${v >= min ? '≥' : '<'} ${min}`;
    const techDebtScore = Math.round((fit.parts.debt / cfg.fit.techDebt.maxPoints) * 100);
    return {
      fit: fitScore,
      timing: timingScore,
      combined: round1(fitScore + timingScore),
      tier,
      tierReason: `Fit ${cmp(fitScore, bar.fitMin)}, Timing ${cmp(timingScore, bar.timingMin)}${input.yc ? ' (Scan bar)' : ''}`,
      play: play.name,
      pitch: play.pitch,
      // Top end-of-life findings (plain English) when that signal scored.
      eolFindings: fit.facts.eolFindings,
      aiTools: fit.facts.aiTools,
      existingDevinUser: fit.facts.existingDevin,
      // 0-100; above cfg.outreach.minTechDebtScore the account gets an outreach draft.
      techDebtScore,
      outreachDraft: techDebtScore > cfg.outreach.minTechDebtScore ? outreachDraft(input.company, fit, cfg) : '',
      reasons,
    };
  }

  return { SCORING_CONFIG: DEFAULT_CONFIG, scoreAccount, tierFor, languageShares };
});
