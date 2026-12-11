/* Pure helpers shared by the browser app and the Node tests. No DOM access. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TerritoryLib = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const REQUIRED_COLUMNS = ['company', 'github_org'];
  const OPTIONAL_COLUMNS = ['eng_headcount', 'hiring_engineers', 'recent_funding', 'notes'];
  const ACTIVE_WINDOW_DAYS = 90;

  // RFC 4180 CSV: quoted fields, escaped quotes (""), commas and newlines inside quotes.
  function parseCSV(text) {
    return parseCSVDetailed(text).rows;
  }

  // Also reports the line of a quote that is never closed, which would otherwise swallow the rest of the file.
  function parseCSVDetailed(text) {
    const rows = [];
    let line = 1;
    let quoteLine = 0;
    let row = [];
    let field = '';
    let inQuotes = false;
    const src = String(text || '').replace(/^\uFEFF/, '');
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === '\r' || (c === '\n' && src[i - 1] !== '\r')) line++;
      if (inQuotes) {
        if (c === '"') {
          if (src[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += c;
      } else if (c === '"') { inQuotes = true; quoteLine = line; }
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && src[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return {
      rows: rows.filter((r) => r.some((v) => v.trim() !== '')),
      unclosedQuoteLine: inQuotes ? quoteLine : 0,
    };
  }

  function normalizeOrg(value) {
    let v = String(value || '').trim();
    v = v.replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/^@/, '');
    return v.split(/[/?#]/)[0].trim();
  }

  function normalizeYN(value) {
    const v = String(value || '').trim().toLowerCase();
    if (!v) return '';
    if (['y', 'yes', 'true', '1'].includes(v)) return 'Y';
    if (['n', 'no', 'false', '0'].includes(v)) return 'N';
    return null;
  }

  function parseHeadcount(value) {
    const v = String(value || '').trim().replace(/[,_\s]/g, '');
    if (!v) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : NaN;
  }

  // Returns { companies, errors, warnings }. Errors stop the import; warnings skip or blank a value.
  function parseCompanies(text) {
    const result = { companies: [], errors: [], warnings: [] };
    const { rows, unclosedQuoteLine } = parseCSVDetailed(text);
    if (unclosedQuoteLine) {
      result.errors.push(`Line ${unclosedQuoteLine} opens a quoted field that is never closed. Add the closing " so the rows after it are not merged into that field.`);
      return result;
    }
    if (!rows.length) { result.errors.push('No rows found. Paste CSV text or upload a .csv file.'); return result; }
    const header = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
    const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
    if (missing.length) {
      result.errors.push(`Missing required column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. The first row must be a header.`);
      return result;
    }
    const idx = {};
    REQUIRED_COLUMNS.concat(OPTIONAL_COLUMNS).forEach((c) => { idx[c] = header.indexOf(c); });
    const get = (r, c) => (idx[c] >= 0 ? (r[idx[c]] || '').trim() : '');

    rows.slice(1).forEach((r, i) => {
      const line = i + 2;
      const company = get(r, 'company');
      const org = normalizeOrg(get(r, 'github_org'));
      if (!org) { result.warnings.push(`Row ${line}: no github_org, skipped${company ? ` (${company})` : ''}.`); return; }
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(org)) {
        result.warnings.push(`Row ${line}: "${org}" is not a valid GitHub account name, skipped.`); return;
      }
      const headcount = parseHeadcount(get(r, 'eng_headcount'));
      if (Number.isNaN(headcount)) result.warnings.push(`Row ${line}: eng_headcount "${get(r, 'eng_headcount')}" is not a number, left blank.`);
      const yn = {};
      ['hiring_engineers', 'recent_funding'].forEach((c) => {
        const v = normalizeYN(get(r, c));
        if (v === null) result.warnings.push(`Row ${line}: ${c} "${get(r, c)}" should be Y or N, left blank.`);
        yn[c] = v || '';
      });
      result.companies.push({
        company: company || org,
        github_org: org,
        eng_headcount: Number.isNaN(headcount) ? null : headcount,
        hiring_engineers: yn.hiring_engineers,
        recent_funding: yn.recent_funding,
        notes: get(r, 'notes'),
      });
    });
    if (!result.companies.length && !result.errors.length) result.errors.push('No usable rows: every row was skipped.');
    return result;
  }

  function summarizeRepos(repos, now, windowDays) {
    const cutoff = (now instanceof Date ? now.getTime() : now) - (windowDays || ACTIVE_WINDOW_DAYS) * 86400000;
    let stars = 0;
    let openIssuesAndPrs = 0;
    let activeRepos = 0;
    for (const r of repos) {
      stars += r.stargazers_count || 0;
      openIssuesAndPrs += r.open_issues_count || 0;
      if (r.pushed_at && Date.parse(r.pushed_at) >= cutoff) activeRepos++;
    }
    return { stars, openIssuesAndPrs, activeRepos };
  }

  // Repos that count toward language totals: skip forks (their code is mostly upstream's) and empty repos.
  function languageRepos(repos) {
    return repos.filter((r) => !r.fork && (r.size || 0) > 0);
  }

  function addLanguageBytes(totals, langMap) {
    for (const [lang, bytes] of Object.entries(langMap || {})) totals[lang] = (totals[lang] || 0) + bytes;
    return totals;
  }

  // Without a token we cannot afford one call per repo, so estimate bytes from each repo's primary language and size (KB).
  function approxLanguageBytes(repos) {
    const totals = {};
    for (const r of languageRepos(repos)) if (r.language) totals[r.language] = (totals[r.language] || 0) + r.size * 1024;
    return totals;
  }

  function topLanguages(totals, n) {
    const entries = Object.entries(totals || {}).filter(([, b]) => b > 0);
    const sum = entries.reduce((s, [, b]) => s + b, 0);
    return entries
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, n || 5)
      .map(([name, bytes]) => ({ name, bytes, share: sum ? bytes / sum : 0 }));
  }

  function formatLanguages(langs) {
    return langs.map((l) => `${l.name} ${Math.round(l.share * 100)}%`).join(', ');
  }

  // Nulls/empties always sort last, regardless of direction.
  function compareValues(a, b, dir) {
    const empty = (v) => v === null || v === undefined || v === '';
    if (empty(a) && empty(b)) return 0;
    if (empty(a)) return 1;
    if (empty(b)) return -1;
    const d = dir === 'desc' ? -1 : 1;
    if (typeof a === 'number' && typeof b === 'number') return (a - b) * d;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' }) * d;
  }

  function toCSV(rows) {
    const esc = (v) => {
      let s = v === null || v === undefined ? '' : String(v);
      // Neutralize spreadsheet formulas (CSV injection) in text cells.
      if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return rows.map((r) => r.map(esc).join(',')).join('\n') + '\n';
  }

  // ---------- Dependencies (tech debt signal) ----------

  // Root manifest files checked per repo, by the repo's primary language.
  const MANIFESTS_BY_LANGUAGE = {
    JavaScript: ['package.json'], TypeScript: ['package.json'], Vue: ['package.json'], Svelte: ['package.json'],
    Python: ['requirements.txt', 'pyproject.toml'],
    Go: ['go.mod'],
    Java: ['pom.xml'], Kotlin: ['pom.xml'], Scala: ['pom.xml'], Groovy: ['pom.xml'],
  };

  // Most recently pushed non-fork, non-archived repos whose language has a manifest we can read.
  function dependencyRepos(repos, n) {
    return languageRepos(repos)
      .filter((r) => !r.archived && MANIFESTS_BY_LANGUAGE[r.language])
      .sort((a, b) => Date.parse(b.pushed_at || 0) - Date.parse(a.pushed_at || 0))
      .slice(0, n);
  }

  // Lowest concrete version a spec allows: "^1.2.3" -> "1.2.3", ">=2,<3" -> "2". Specs without one ("*", "<3", git URLs) -> null.
  function baseVersion(spec) {
    const m = /^\s*(?:\^|~=|~|===|==|>=|=|v)?\s*v?(\d+(?:\.\d+){0,2})/.exec(String(spec || ''));
    return m ? m[1] : null;
  }

  function parseVersion(v) {
    const m = /^v?(\d+)(?:\.(\d+))?/.exec(String(v || ''));
    return m ? [Number(m[1]), Number(m[2] || 0)] : null;
  }

  // At least one breaking release behind: a newer major, or a newer minor while still on 0.x. null if either is unparseable.
  function isOutdated(current, latest) {
    const c = parseVersion(current);
    const l = parseVersion(latest);
    if (!c || !l) return null;
    if (l[0] !== c[0]) return l[0] > c[0];
    return c[0] === 0 && l[1] > c[1];
  }

  const normalizePypi = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');
  const dependencyKey = (d) => `${d.system}:${d.name}`;

  // PEP 508 requirement: "requests[socks] >= 2.0 ; python_version > '3'"
  function parseRequirement(line) {
    const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*((?:===|==|~=|>=)\s*[0-9][^,;\s]*)/.exec(line);
    if (!m) return null;
    const version = baseVersion(m[2].replace(/\s+/g, ''));
    return version ? { system: 'pypi', name: normalizePypi(m[1]), version } : null;
  }

  // Quoted strings of a TOML array starting at the "[" at index i, honoring "]" inside quotes.
  function tomlStrings(src, i) {
    const out = [];
    let quote = null;
    let cur = '';
    for (i++; i < src.length; i++) {
      const c = src[i];
      if (quote) {
        if (c === quote) { out.push(cur); cur = ''; quote = null; } else cur += c;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '#') { while (i < src.length && src[i] !== '\n') i++; }
      else if (c === ']') break;
    }
    return out;
  }

  function parsePyproject(text) {
    const deps = [];
    let section = '';
    const lines = text.split('\n');
    let offset = 0;
    for (const line of lines) {
      const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (header) section = header[1].trim();
      else if (/^(project|project\.optional-dependencies)$/.test(section) && /=\s*\[/.test(line)
        && (section !== 'project' || /^\s*dependencies\s*=/.test(line))) {
        tomlStrings(text, offset + line.indexOf('[', line.indexOf('='))).forEach((req) => { const d = parseRequirement(req); if (d) deps.push(d); });
      } else if (/^tool\.poetry\.(dependencies|dev-dependencies|group\.[^.]+\.dependencies)$/.test(section)) {
        const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{[^}]*\bversion\s*=\s*["']([^"']*)["'])/.exec(line);
        if (m && m[1].toLowerCase() !== 'python') {
          const version = baseVersion(m[2] || m[3] || m[4]);
          if (version) deps.push({ system: 'pypi', name: normalizePypi(m[1]), version });
        }
      }
      offset += line.length + 1;
    }
    return deps;
  }

  function parsePom(text) {
    const props = {};
    const propsBlock = /<properties>([\s\S]*?)<\/properties>/.exec(text);
    if (propsBlock) for (const m of propsBlock[1].matchAll(/<([\w.-]+)>\s*([^<]*?)\s*<\/\1>/g)) props[m[1]] = m[2];
    const tag = (block, name) => { const m = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(block); return m ? m[1] : ''; };
    const deps = [];
    for (const m of text.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
      const group = tag(m[1], 'groupId');
      const artifact = tag(m[1], 'artifactId');
      const raw = tag(m[1], 'version').replace(/\$\{([^}]+)\}/g, (all, k) => (k in props ? props[k] : all));
      const version = raw.includes('${') ? null : baseVersion(raw.replace(/^\[/, ''));
      if (group && artifact && version) deps.push({ system: 'maven', name: `${group}:${artifact}`, version });
    }
    return deps;
  }

  function parseGoMod(text) {
    const deps = [];
    let inBlock = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*require\s*\(/.test(line)) { inBlock = true; continue; }
      if (inBlock && /^\s*\)/.test(line)) { inBlock = false; continue; }
      if (/\/\/\s*indirect/.test(line)) continue;
      const m = (inBlock ? /^\s*(\S+)\s+(v\d\S*)/ : /^\s*require\s+(\S+)\s+(v\d\S*)/).exec(line);
      if (m) deps.push({ system: 'go', name: m[1], version: m[2].replace(/^v/, '') });
    }
    return deps;
  }

  function parsePackageJson(text) {
    let pkg;
    try { pkg = JSON.parse(text); } catch { return []; }
    const deps = [];
    for (const field of ['dependencies', 'devDependencies']) {
      const map = pkg && typeof pkg[field] === 'object' ? pkg[field] : {};
      for (const [name, spec] of Object.entries(map || {})) {
        const version = typeof spec === 'string' ? baseVersion(spec) : null;
        if (version) deps.push({ system: 'npm', name, version });
      }
    }
    return deps;
  }

  // Pinned or minimum-version dependencies declared in a manifest, deduplicated. Unparseable files yield [].
  function parseManifest(filename, text) {
    const src = String(text || '');
    let deps;
    if (filename === 'package.json') deps = parsePackageJson(src);
    else if (filename === 'requirements.txt') deps = src.split(/\r?\n/).map((l) => l.replace(/#.*/, '')).filter((l) => !/^\s*-|:\/\//.test(l)).map(parseRequirement).filter(Boolean);
    else if (filename === 'pyproject.toml') deps = parsePyproject(src);
    else if (filename === 'go.mod') deps = parseGoMod(src);
    else if (filename === 'pom.xml') deps = parsePom(src);
    else deps = [];
    const seen = new Set();
    return deps.filter((d) => (seen.has(dependencyKey(d)) ? false : seen.add(dependencyKey(d))));
  }

  // Default (latest stable) version from a deps.dev v3 GetPackage response.
  function latestFromDepsDev(data) {
    const v = ((data && data.versions) || []).find((x) => x.isDefault);
    return v ? v.versionKey.version.replace(/^v(?=\d)/, '') : null;
  }

  // deps: [{ system, name, version }] (one per manifest declaration); latest: Map of dependencyKey -> latest version or null.
  function summarizeDependencies(deps, latest) {
    let checked = 0;
    const behind = [];
    for (const d of deps) {
      const l = latest.get(dependencyKey(d));
      const outdated = l ? isOutdated(d.version, l) : null;
      if (outdated === null) continue;
      checked++;
      if (outdated) behind.push({ name: d.name, current: d.version, latest: l, gap: parseVersion(l)[0] - parseVersion(d.version)[0] });
    }
    const examples = [];
    for (const b of behind.sort((a, c) => c.gap - a.gap || a.name.localeCompare(c.name))) {
      if (!examples.some((e) => e.name === b.name)) examples.push({ name: b.name, current: b.current, latest: b.latest });
      if (examples.length === 3) break;
    }
    return { checked, outdated: behind.length, share: checked ? behind.length / checked : 0, examples };
  }

  function nextPageUrl(linkHeader) {
    const m = /<([^>]+)>;\s*rel="next"/.exec(linkHeader || '');
    return m ? m[1] : null;
  }

  return {
    ACTIVE_WINDOW_DAYS,
    parseCSV,
    normalizeOrg,
    normalizeYN,
    parseHeadcount,
    parseCompanies,
    summarizeRepos,
    languageRepos,
    addLanguageBytes,
    approxLanguageBytes,
    topLanguages,
    formatLanguages,
    compareValues,
    toCSV,
    nextPageUrl,
    MANIFESTS_BY_LANGUAGE,
    dependencyRepos,
    baseVersion,
    isOutdated,
    dependencyKey,
    parseManifest,
    latestFromDepsDev,
    summarizeDependencies,
  };
});
