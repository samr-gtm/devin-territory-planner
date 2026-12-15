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

  // Root files read per repo, by the repo's primary language: dependency manifests plus runtime version files.
  const JS_FILES = ['package.json', '.nvmrc'];
  const JVM_FILES = ['pom.xml', 'build.gradle', 'build.gradle.kts'];
const PINNED_RUNTIME_FILES = new Set(['.nvmrc', '.python-version']);
  const MANIFESTS_BY_LANGUAGE = {
    JavaScript: JS_FILES, TypeScript: JS_FILES, Vue: JS_FILES, Svelte: JS_FILES,
    Python: ['requirements.txt', 'pyproject.toml', '.python-version'],
    Go: ['go.mod'],
    Java: JVM_FILES, Kotlin: JVM_FILES, Scala: JVM_FILES, Groovy: JVM_FILES,
    Ruby: ['Gemfile.lock'],
  };

  // Non-fork, non-archived repos with a supported language: the `active` most recently pushed within the activity
  // window, then the `inactive` largest of the rest. Each is tagged with `active`.
  function scanRepos(repos, now, active, inactive) {
    const cutoff = now - ACTIVE_WINDOW_DAYS * 86400000;
    const candidates = languageRepos(repos).filter((r) => !r.archived && MANIFESTS_BY_LANGUAGE[r.language]);
    const isActive = (r) => r.pushed_at && Date.parse(r.pushed_at) >= cutoff;
    const recent = candidates.filter(isActive).sort((a, b) => Date.parse(b.pushed_at) - Date.parse(a.pushed_at)).slice(0, active);
    const old = candidates.filter((r) => !isActive(r)).sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, inactive);
    return [...recent.map((r) => ({ ...r, active: true })), ...old.map((r) => ({ ...r, active: false }))];
  }

  // Lowest concrete version a spec allows: "^1.2.3" -> "1.2.3", ">=2,<3" -> "2". Specs without one ("*", "<3", git URLs) -> null.
  function baseVersion(spec) {
    // Check each comparator ("<3, >=2" or "<3 >=2"), so a leading upper bound doesn't hide the lower one.
    for (const part of String(spec || '').split(/\s*,\s*|\s+(?=[<>=~^!])/)) {
      const m = /^\s*(?:\^|~=|~|===|==|>=|=|v)?\s*v?(\d+(?:\.\d+){0,2})/.exec(part);
      if (m) return m[1];
    }
    return null;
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
    const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*([<>=!~][^;]*)/.exec(line);
    if (!m) return null;
    const version = baseVersion(m[2]);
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
      const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
      if (header) section = header[1].trim();
      else if (/^\s*#/.test(line)) { /* comment line */ }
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

  // Maven dependencies the project uses: XML comments and <dependencyManagement> version pins are ignored.
  function parsePom(source) {
    const text = source.replace(/<!--[\s\S]*?-->/g, '').replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '');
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

  // Gemfile.lock: direct DEPENDENCIES, with resolved versions from the top-level GEM specs.
  function parseGemfileLock(text) {
    const resolved = {};
    for (const m of text.matchAll(/^ {4}([A-Za-z0-9][\w.-]*) \(([^)\s]+)[^)]*\)\s*$/gm)) resolved[m[1]] = m[2];
    const block = /^DEPENDENCIES\r?\n((?: {2}\S.*\r?\n?)*)/m.exec(text);
    if (!block) return [];
    return block[1].split(/\r?\n/).map((l) => /^ {2}([A-Za-z0-9][\w.-]*?)!?(?:\s|$)/.exec(l)).filter(Boolean)
      .map((m) => ({ system: 'rubygems', name: m[1], version: baseVersion(resolved[m[1]]) }))
      .filter((d) => d.version);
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
    else if (filename === 'Gemfile.lock') deps = parseGemfileLock(src);
    else deps = [];
    const seen = new Set();
    return deps.filter((d) => (seen.has(dependencyKey(d)) ? false : seen.add(dependencyKey(d))));
  }

  // ---------- Runtime and framework versions ----------

  // "1.8" / "1_8" -> "8"; other Java versions unchanged.
  const javaVersion = (v) => (v ? String(v).replace(/^1[._](\d+)$/, '$1') : null);
  const firstMatch = (text, patterns) => {
    for (const re of patterns) { const m = re.exec(text); if (m) return m[1]; }
    return null;
  };

  // Lowest runtime/framework versions a root file declares, keyed by tech (node, python, java, angularjs, react,
  // django, rails, spring-boot). Matched against SCORING_CONFIG.endOfLife at scoring time.
  // Remove // and /* */ comments outside '...' and "..." strings (Groovy/Kotlin build scripts).
function stripCodeComments(src) {
  let out = '';
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      out += c;
      if (c === '\\') out += src[++i] || '';
      else if (c === quote || c === '\n') quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      out += c;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      out += ' ';
    } else {
      out += c;
    }
  }
  return out;
}

function detectVersions(filename, text) {
    const src = String(text || '');
    const out = {};
    const set = (tech, v) => { if (v) out[tech] = v; };
    const dep = (system, name) => { const d = parseManifest(filename, src).find((x) => x.system === system && x.name === name); return d && d.version; };
    if (filename === 'package.json') {
      let pkg = null;
      try { pkg = JSON.parse(src); } catch { /* unparseable */ }
      if (pkg && pkg.engines && typeof pkg.engines.node === 'string') set('node', baseVersion(pkg.engines.node));
      set('angularjs', dep('npm', 'angular'));
      set('react', dep('npm', 'react'));
    } else if (filename === '.nvmrc' || filename === '.node-version') {
      set('node', baseVersion(src.trim()));
    } else if (filename === '.python-version') {
      set('python', baseVersion(src.trim()));
    } else if (filename === 'requirements.txt' || filename === 'pyproject.toml') {
      if (filename === 'pyproject.toml') {
        set('python', baseVersion(firstMatch(src, [/^\s*requires-python\s*=\s*["']([^"']+)["']/m, /^\s*python\s*=\s*["']([^"']+)["']/m])));
      }
      set('django', dep('pypi', 'django'));
    } else if (filename === 'pom.xml') {
      // Profiles are opt-in, so read the default build only.
      const pom = src.replace(/<!--[\s\S]*?-->/g, '').replace(/<profiles>[\s\S]*?<\/profiles>/g, '');
      const props = /<properties>([\s\S]*?)<\/properties>/.exec(pom);
      const resolve = (v) => v && v.replace(/\$\{([^}]+)\}/g, (all, a) => rawProp(a) || all);
      const rawProp = (k) => { const m = props && new RegExp(`<${k.replace(/\./g, '\\.')}>\\s*([^<\\s]+)\\s*</`).exec(props[1]); return m ? m[1] : null; };
      // Resolve one level of ${alias}, e.g. <maven.compiler.release>${java.version}</maven.compiler.release>.
      const prop = (k) => resolve(rawProp(k));
      const isJava = (v) => v && /^(1\.\d+|\d+)$/.test(v);
      const compiler = (pom.match(/<plugin>[\s\S]*?<\/plugin>/g) || []).filter((p) => /<artifactId>\s*maven-compiler-plugin\s*</.test(p)).join('\n');
      const tag = (t) => resolve(firstMatch(compiler, [new RegExp(`<${t}>\\s*([^<\\s]+)\\s*</${t}>`)]));
      // Maven uses release over source/target. A declared release we can't resolve means unknown, not a fallback to source.
      const releases = [tag('release'), prop('maven.compiler.release')].filter(Boolean);
      const sources = [prop('java.version'), prop('maven.compiler.source'), tag('source'), prop('maven.compiler.target')];
      const java = (releases.length ? releases : sources).find(isJava);
      if (java) set('java', javaVersion(java));
      const parent = /<parent>([\s\S]*?)<\/parent>/.exec(pom);
      const boot = parent && /spring-boot-starter-parent/.test(parent[1]) ? baseVersion((/<version>\s*([^<]+?)\s*<\/version>/.exec(parent[1]) || [])[1]) : null;
      // Spring Boot is often pinned through the spring-boot-dependencies BOM in <dependencyManagement>.
      const bom = /<groupId>\s*org\.springframework\.boot\s*<\/groupId>\s*<artifactId>\s*spring-boot-dependencies\s*<\/artifactId>\s*<version>\s*([^<]+?)\s*<\/version>/.exec(pom);
      const bootDep = parseManifest(filename, src).find((d) => d.name.startsWith('org.springframework.boot:'));
      set('spring-boot', boot || (bom && baseVersion(bom[1].replace(/\$\{([^}]+)\}/, (all, k) => prop(k) || all))) || (bootDep && bootDep.version));
    } else if (filename === 'build.gradle' || filename === 'build.gradle.kts') {
      const gradle = stripCodeComments(src);
      set('java', javaVersion(firstMatch(gradle, [
        /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/,
        /(?:source|target)Compatibility\s*=?\s*(?:JavaVersion\.VERSION_|["'])?(1[._]\d+|\d+)/,
        /jvmTarget\s*(?:=|\.set\()\s*["'](1\.\d+|\d+)["']/,
      ])));
      set('spring-boot', baseVersion(firstMatch(gradle, [
        /["']?org\.springframework\.boot["']?\s*\)?\s*version\s*\(?\s*["']([\d.]+)/,
        /spring-boot-gradle-plugin:([\d.]+)/,
        /springBootVersion\s*=\s*["']([\d.]+)/,
      ])));
    } else if (filename === 'Gemfile.lock') {
      set('rails', baseVersion((/^ {4}rails \(([^)\s]+)/m.exec(src) || [])[1]));
    }
    return out;
  }

  const versionLess = (a, b) => {
    const x = parseVersion(a);
    const y = parseVersion(b);
    return !!x && !!y && (x[0] < y[0] || (x[0] === y[0] && x[1] < y[1]));
  };

  // Keep the lowest version per tech across a repo's files.
  function mergeVersions(into, found) {
    for (const [tech, v] of Object.entries(found)) if (!into[tech] || versionLess(v, into[tech])) into[tech] = v;
    return into;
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

  async function pool(items, size, fn) {
    let i = 0;
    const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length) { const item = items[i++]; await fn(item); }
    });
    await Promise.all(workers);
  }

  // Reads root files of sampled repos and looks up the latest version of each dependency.
  // io: { fetchText(url) -> text|null, fetchJson(url) -> json|null, latestCache: Map, progress(msg), now }.
  // Fetchers throw on network/HTTP errors (except 404 -> null); AbortError is rethrown, other per-file errors are skipped.
  async function scanDependencies(repos, io, opts) {
    const o = { activeRepos: 20, inactiveRepos: 10, maxLookups: 150, ...(opts || {}) };
    const progress = io.progress || (() => {});
    const sample = scanRepos(repos, io.now || Date.now(), o.activeRepos, o.inactiveRepos);
    const deps = [];
    const scanned = [];
    let manifests = 0;
    let read = 0;
    await pool(sample, 4, async (repo) => {
      const entry = { name: repo.name, active: repo.active, pushed_at: repo.pushed_at, files: 0, versions: {} };
      // .nvmrc / .python-version name the runtime actually used; manifests only give a supported floor.
      const pinned = {};
      for (const file of MANIFESTS_BY_LANGUAGE[repo.language]) {
        try {
          const text = await io.fetchText(`https://raw.githubusercontent.com/${repo.full_name}/${encodeURI(repo.default_branch || 'HEAD')}/${file}`);
          if (text === null) continue;
          entry.files++;
          manifests++;
          if (PINNED_RUNTIME_FILES.has(file)) Object.assign(pinned, detectVersions(file, text));
          else mergeVersions(entry.versions, detectVersions(file, text));
          // Outdated-dependency share uses active repos only, so abandoned code doesn't dominate it.
          if (repo.active) deps.push(...parseManifest(file, text));
        } catch (e) {
          if (e.name === 'AbortError') throw e;
        }
      }
      Object.assign(entry.versions, pinned);
      scanned.push(entry);
      read++;
      progress(`Reading dependency files, ${read} of ${sample.length} repos`);
    });

    const unique = [...new Map(deps.map((d) => [dependencyKey(d), d])).values()].slice(0, o.maxLookups);
    const latest = new Map();
    let looked = 0;
    let failed = 0;
    let lastError = '';
    await pool(unique, 8, async (dep) => {
      const key = dependencyKey(dep);
      try {
        if (!io.latestCache.has(key)) {
          io.latestCache.set(key, io.fetchJson(`https://api.deps.dev/v3/systems/${dep.system}/packages/${encodeURIComponent(dep.name)}`)
            .then(latestFromDepsDev)
            .catch((e) => { io.latestCache.delete(key); throw e; }));
        }
        latest.set(key, await io.latestCache.get(key));
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        failed++;
        lastError = e.message;
      }
      looked++;
      if (looked % 10 === 0 || looked === unique.length) progress(`Checking dependency versions, ${looked} of ${unique.length}`);
    });
    const order = new Map(sample.map((r, i) => [r.name, i]));
    return {
      reposSampled: sample.length,
      activeSampled: sample.filter((r) => r.active).length,
      manifests,
      packages: unique.length,
      ...summarizeDependencies(deps.filter((d) => latest.has(dependencyKey(d))), latest),
      repos: scanned.sort((a, b) => order.get(a.name) - order.get(b.name)),
      ...(unique.length && failed === unique.length ? { error: lastError } : {}),
    };
  }

  // Fetched results saved in localStorage between visits. Bump the version when fetchSignals' result shape changes.
  const RESULTS_CACHE_VERSION = 1;

  function storeResults(map) {
    return JSON.stringify({ version: RESULTS_CACHE_VERSION, entries: Object.fromEntries(map) });
  }

  // Map of org -> result for entries fetched within maxAgeMs; anything unreadable or stale is dropped.
  function restoreResults(text, now, maxAgeMs) {
    const out = new Map();
    let data;
    try { data = JSON.parse(text || 'null'); } catch (e) { return out; }
    if (!data || data.version !== RESULTS_CACHE_VERSION || !data.entries || typeof data.entries !== 'object') return out;
    for (const [org, result] of Object.entries(data.entries)) {
      const at = Date.parse(result && result.fetchedAt);
      if (!Number.isFinite(at) || now - at > maxAgeMs || at > now + 60000) continue;
      out.set(org, { ...result, fetchedAt: new Date(at) });
    }
    return out;
  }

  // ---------- Discovery (YC directory) and enrichment ----------

  function hostOf(url) {
    const s = String(url || '').trim();
    if (!s) return '';
    try { return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).hostname.replace(/^www\./, '').toLowerCase(); } catch (e) { return ''; }
  }

  const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  // YC directory (community mirror of ycombinator.com/companies, refreshed daily): one JSON list per tag, CORS-enabled.
  const YC_API = 'https://yc-oss.github.io/api/tags/';
  const YC_TAGS = ['artificial-intelligence', 'machine-learning', 'generative-ai', 'ai', 'ai-assistant'];
  // Demo Day month of each batch season, when YC companies typically raise their seed round.
  const YC_DEMO_MONTH = { winter: 3, spring: 6, summer: 9, fall: 12 };

  // "Summer 2024" -> 2024-09-01 (that batch's Demo Day), or null.
  function ycBatchDate(batch) {
    const m = /^(winter|spring|summer|fall)\s+(\d{4})$/i.exec(String(batch || '').trim());
    if (!m) return null;
    return new Date(Date.UTC(Number(m[2]), YC_DEMO_MONTH[m[1].toLowerCase()] - 1, 1)).toISOString();
  }

  function companyFromYc(x) {
    const domain = hostOf(x.website);
    return {
      company: x.name || domain,
      github_org: '',
      eng_headcount: null,
      hiring_engineers: '',
      recent_funding: '',
      notes: x.one_liner || '',
      domain,
      yc: {
        id: x.id,
        slug: x.slug || '',
        teamSize: finite(x.team_size),
        batch: x.batch || '',
        batchDate: ycBatchDate(x.batch),
        stage: x.stage || '',
        isHiring: x.isHiring === true,
        website: x.website || '',
        url: x.url || (x.slug ? `https://www.ycombinator.com/companies/${x.slug}` : ''),
        location: x.all_locations || '',
      },
    };
  }

  // Active US companies from the tag lists, deduplicated, with a website and a team of minTeam..maxTeam people.
  // Fields Scan uses from a YC directory entry; the full tag lists are several MB.
  const YC_FIELDS = ['id', 'name', 'slug', 'website', 'one_liner', 'team_size', 'batch', 'stage', 'status', 'isHiring', 'regions', 'all_locations', 'url'];

  // The tag lists reduced to the entries ycCandidates could ever keep (any team size), with only YC_FIELDS: what Scan caches and the nightly scan publishes.
  function ycDirectory(lists) {
    const keepIds = new Set(ycCandidates(lists, { minTeam: 1 }).map((c) => c.yc.id));
    const byId = new Map();
    for (const list of lists) {
      for (const x of list || []) {
        if (x && keepIds.has(x.id) && !byId.has(x.id)) byId.set(x.id, Object.fromEntries(YC_FIELDS.map((k) => [k, x[k]])));
      }
    }
    return [...byId.values()];
  }

  function ycCandidates(lists, opts) {
    const o = { minTeam: 1, maxTeam: 500, region: 'United States of America', ...opts };
    const byId = new Map();
    for (const list of lists) for (const x of list || []) if (x && x.id != null && !byId.has(x.id)) byId.set(x.id, x);
    const seen = new Set();
    const out = [];
    for (const x of byId.values()) {
      const size = finite(x.team_size);
      if (x.status !== 'Active' || !size || size < o.minTeam || size > o.maxTeam) continue;
      if (!(x.regions || []).includes(o.region)) continue;
      const c = companyFromYc(x);
      if (!c.domain || seen.has(c.domain)) continue;
      seen.add(c.domain);
      out.push(c);
    }
    return out;
  }

  // Login guesses for a company's GitHub org: domain label, then the name squashed and hyphenated.
  function orgCandidates(company, domain) {
    const label = hostOf(domain).split('.')[0] || '';
    const words = String(company || '').toLowerCase().replace(/\b(inc|llc|ltd|corp|co|corporation|technologies|labs?|ai)\b\.?/g, ' ').match(/[a-z0-9]+/g) || [];
    const out = [label, words.join(''), words.join('-'), `${label}ai`, `${label}-ai`, `${label}hq`];
    return [...new Set(out.filter((x) => /^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(x)))];
  }

  // The GitHub org whose profile website is on the company's domain (GitHub /users/{login} responses). Name matches alone don't count.
  function matchGithubOrg(domain, profiles) {
    const d = hostOf(domain);
    if (!d) return null;
    const hit = (profiles || []).find((p) => {
      if (!p || p.type !== 'Organization') return false;
      const h = hostOf(p.blog);
      return h === d || h.endsWith(`.${d}`) || d.endsWith(`.${h}`) && h.includes('.');
    });
    return hit ? hit.login : null;
  }

  // Public job-board APIs that allow browser calls. Each maps its response to { title, department, text }.
  const JOB_BOARDS = [
    {
      name: 'Greenhouse',
      url: (slug) => `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`,
      jobs: (d) => (d && Array.isArray(d.jobs) ? d.jobs.map((j) => ({
        title: j.title || '', department: (j.departments || []).map((x) => x.name).join(' '), text: j.content || '',
        url: j.absolute_url || '', postedAt: j.first_published || j.updated_at || null,
      })) : null),
    },
    {
      name: 'Lever',
      url: (slug) => `https://api.lever.co/v0/postings/${slug}?mode=json`,
      jobs: (d) => (Array.isArray(d) ? d.map((j) => ({
        title: j.text || '',
        department: [j.categories && j.categories.department, j.categories && j.categories.team].filter(Boolean).join(' '),
        text: [j.descriptionPlain, j.additionalPlain, (j.lists || []).map((l) => l.content).join(' ')].filter(Boolean).join(' '),
        url: j.hostedUrl || '', postedAt: Number.isFinite(j.createdAt) ? new Date(j.createdAt).toISOString() : null,
      })) : null),
    },
    {
      name: 'Ashby',
      url: (slug) => `https://api.ashbyhq.com/posting-api/job-board/${slug}`,
      jobs: (d) => (d && Array.isArray(d.jobs) ? d.jobs.filter((j) => j.isListed !== false).map((j) => ({
        title: j.title || '', department: [j.department, j.team].filter(Boolean).join(' '), text: j.descriptionPlain || '',
        url: j.jobUrl || '', postedAt: j.publishedAt || null,
      })) : null),
    },
  ];

  const ENG_TITLE = /\b(engineer(ing)?|developer|software|swe|sre|devops|programmer|technical staff|architect)\b/i;
  const NON_ENG_TITLE = /\b(sales|solutions?|customer|support|success|recruit(er|ing)?|account|partner(ships)?|marketing|legal|finance)\b/i;
  function isEngineeringJob(job) {
    const title = job.title || '';
    if (NON_ENG_TITLE.test(title)) return false;
    return ENG_TITLE.test(title) || /\bengineering\b/i.test(job.department || '');
  }

  // Names of tools (from SCORING_CONFIG.aiCodingTools) whose `pattern` appears in the text.
  function aiToolMentions(text, tools) {
    const s = String(text || '');
    return (tools || []).filter((t) => t.pattern && new RegExp(t.pattern).test(s)).map((t) => t.tool);
  }

  const postedTime = (j) => { const t = Date.parse(j.postedAt || ''); return Number.isFinite(t) ? t : null; };
  const jobLink = (j) => ({ title: j.title, url: /^https:\/\//.test(j.url || '') ? j.url : '', postedAt: j.postedAt || null });

  // opts: { focus: SCORING_CONFIG.hiringFocus, newRoleDays, now }. Titles and links are kept so the reasons can be checked.
  function summarizeJobs(source, slug, jobs, tools, opts) {
    const o = { focus: [], newRoleDays: 30, now: Date.now(), ...opts };
    const eng = jobs.filter(isEngineeringJob);
    const dated = eng.filter((j) => postedTime(j) !== null);
    const recent = dated.filter((j) => postedTime(j) >= o.now - o.newRoleDays * 86400000);
    const newestFirst = eng.slice().sort((a, b) => (postedTime(b) || 0) - (postedTime(a) || 0));
    const focusRoles = [];
    for (const j of newestFirst) {
      const f = o.focus.find((x) => new RegExp(x.pattern, 'i').test(j.title));
      if (f && focusRoles.length < 5) focusRoles.push({ ...jobLink(j), focus: f.focus });
    }
    const mentions = new Map();
    const aiPosts = [];
    for (const j of jobs) {
      const found = aiToolMentions(`${j.title} ${j.text}`, tools);
      found.forEach((t) => mentions.set(t, (mentions.get(t) || 0) + 1));
      if (found.length && aiPosts.length < 5) aiPosts.push({ ...jobLink(j), tools: found });
    }
    return {
      source, slug, total: jobs.length, engineering: eng.length,
      // Posting dates: how many engineering roles have one, and how many of those are new.
      datedEngineering: dated.length, recentEngineering: recent.length, newRoleDays: o.newRoleDays,
      examples: newestFirst.slice(0, 3).map((j) => j.title),
      roles: newestFirst.slice(0, 10).map(jobLink),
      focusRoles,
      aiMentions: [...mentions.entries()].sort((a, b) => b[1] - a[1]).map(([tool, posts]) => ({ tool, posts })),
      aiPosts,
    };
  }

  // First public job board found for the company, trying slugs from the domain, the name and opts.slugs.
  // io.fetchJson(url) -> json | null on 404. Returns null if none.
  async function findJobBoard(company, domain, io, tools, opts) {
    const label = hostOf(domain).split('.')[0] || '';
    const words = String(company || '').toLowerCase().match(/[a-z0-9]+/g) || [];
    const extra = ((opts && opts.slugs) || []).map((x) => String(x || '').toLowerCase());
    const slugs = [...new Set([label, words.join(''), words.join('-'), ...extra].filter((x) => /^[a-z0-9][a-z0-9-]*$/.test(x)))];
    // A board with no open postings still exists (unknown slugs return 404), so it is used when no board has postings;
    // that way a company that stops hiring records 0 roles instead of "no board".
    let empty = null;
    for (const slug of slugs) {
      for (const board of JOB_BOARDS) {
        let data;
        try { data = await io.fetchJson(board.url(slug)); } catch (e) { if (e.name === 'AbortError') throw e; continue; }
        const jobs = data && board.jobs(data);
        if (jobs && jobs.length) return summarizeJobs(board.name, slug, jobs, tools, opts);
        if (jobs && !empty) empty = { board, slug };
      }
    }
    return empty ? summarizeJobs(empty.board.name, empty.slug, [], tools, opts) : null;
  }


  // ---------- Funding: SEC Form D filings and news stories ----------

  const LEGAL_SUFFIX = /\b(inc|incorporated|llc|l l c|corp|corporation|co|company|ltd|limited|lp|pbc|plc)\b\.?\s*$/;
  // Investor vehicles named after a company (e.g. "Acme SPV I, a Series of ... LLC") are evidence of a round, but not the company's own filing.
  const SPV_RE = /\b(a series of|spv|fund|ventures?|capital|partners|holdings|roll ?up vehicles?|investors?|opportunit(y|ies))\b/i;

  // "Acme AI, Inc. (CIK 0001234567)" -> "acme ai"
  function normalizeEntity(name) {
    let s = String(name || '').toLowerCase().replace(/\(cik [^)]*\)/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
    for (let i = 0; i < 2; i++) s = s.replace(LEGAL_SUFFIX, '').trim();
    return s;
  }

  // YC all_locations "San Francisco, CA, USA; New York, NY, USA" -> [{ city: 'san francisco', state: 'ca' }, ...]
  function placesOf(locations) {
    return String(locations || '').split(';').map((p) => p.split(',').map((x) => x.trim().toLowerCase())).filter((p) => p[0]).map((p) => ({ city: p[0], state: p[1] || '' }));
  }

  // Confidence that a Form D search hit (efts.sec.gov _source) is the company's own filing, or null when it isn't about the company.
  // high: issuer name and city match; medium: name matches and the address is in the same state, or a Delaware registered agent;
  // low (shown, not scored): name matches but the address is elsewhere, or an investor vehicle named after the company.
  function matchFormD(src, company, locations) {
    const issuer = String((src.display_names || [])[0] || '').replace(/\s*\(CIK [^)]*\)\s*$/i, '').trim();
    const want = normalizeEntity(company);
    const got = normalizeEntity(issuer);
    const where = String((src.biz_locations || [])[0] || '');
    const base = { issuer, where };
    if (!want || !got) return null;
    if (got !== want) {
      return SPV_RE.test(issuer) && got.startsWith(`${want} `)
        ? { ...base, confidence: 'low', why: 'an investor vehicle named after the company, not its own filing' } : null;
    }
    const [city, state] = where.split(',').map((x) => x.trim().toLowerCase());
    const places = placesOf(locations);
    if (places.some((p) => p.city === city && (!p.state || p.state === state))) return { ...base, confidence: 'high', why: `name and city (${where}) match` };
    if (places.some((p) => p.state && p.state === state)) return { ...base, confidence: 'medium', why: `name matches; ${where} is in the same state` };
    if (state === 'de' && !places.some((p) => p.state === 'de')) return { ...base, confidence: 'medium', why: `name matches; ${where} is a Delaware registered-agent address` };
    return { ...base, confidence: 'low', why: `name matches, but the filing address ${where || '(none)'} isn't where the company is` };
  }

  // Amounts and date from a Form D primary_doc.xml.
  function parseFormD(xml) {
    const s = String(xml || '');
    const tag = (t) => { const m = s.match(new RegExp(`<${t}>\\s*([^<]*?)\\s*</${t}>`)); return m ? m[1] : null; };
    const num = (t) => { const v = Number(tag(t)); return Number.isFinite(v) && v > 0 ? v : null; };
    const first = s.match(/<dateOfFirstSale>\s*<value>\s*(\d{4}-\d{2}-\d{2})/);
    return { amountSold: num('totalAmountSold'), amountOffered: num('totalOfferingAmount'), firstSale: first ? first[1] : null, industry: tag('industryGroupType') };
  }

  // "$12.5M", "$40 million", "$1.2B" in a headline -> dollars.
  function parseAmount(text) {
    // The round is the first dollar amount that isn't a valuation ("valued at $3.2B", "a $12M valuation").
    const s = String(text || '');
    const re = /\$\s?(?:(\d{1,3}(?:,\d{3})+)|(\d+(?:\.\d+)?)\s?(k|m|mm|mn|million|b|bn|billion)\b)/gi;
    let m;
    while ((m = re.exec(s))) {
      const before = s.slice(0, m.index);
      const after = s.slice(m.index + m[0].length);
      if (!/(valued at|valuation of)\s*$/i.test(before) && !/^\s*(?:(?!(?:as|and|while|with|after|amid|on|at|in|for|to)\s)[a-z-]+\s+)?valuation/i.test(after)) break;
    }
    if (!m) return null;
    if (m[1]) return Number(m[1].replace(/,/g, ''));
    const unit = m[3].toLowerCase();
    return Number(m[2]) * (unit === 'k' ? 1e3 : unit.startsWith('b') ? 1e9 : 1e6);
  }

  // A funding headline names a round or valuation, or pairs a raise verb with a $, € or £ amount in K/M/B ("raises prices" doesn't count).
  // Only dollar amounts are recorded (parseAmount).
  const ROUND_WORDS = /\b(funding|seed round|pre-seed|series [a-f]|valuation|valued at|unicorn)\b/i;
  const RAISE_VERB = /\b(raises?|raised|raising|secures?|secured|lands|closes|nabs|bags|snags|gets)\b/i;
  const NOT_FUNDING = /\b(contracts?|deals?|orders?|awards?|revenue|ARR|sales|customers?|prices?|pricing|fees?|fines?|penalt(?:y|ies)|settlements?|lawsuits?)\b/i;
  const ROUND_AMOUNT = /[$€£]\s?(\d+(?:\.\d+)?\s?(k|m|mm|mn|million|b|bn|billion)\b|\d{1,3}(,\d{3})+)/i;
  const isFundingHeadline = (t) => ROUND_WORDS.test(t) || (RAISE_VERB.test(t) && ROUND_AMOUNT.test(t) && !NOT_FUNDING.test(t));

  // Confidence that a news story (title, url) reports the company's funding, or null when it doesn't name it with a funding word.
  // high: the story is on the company's site, or the title also names its domain or YC; medium: the headline opens with
  // "<Company> raises/secures/..."; low (shown, not scored): the name appears somewhere in a funding headline.
  function matchNewsStory(story, company, domain) {
    const title = String(story.title || '');
    const name = String(company || '').trim();
    if (!name || !isFundingHeadline(title)) return null;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(^|[^A-Za-z0-9])${esc}([^A-Za-z0-9]|$)`, 'i').test(title)) return null;
    const host = hostOf(domain);
    const storyHost = hostOf(story.url || '');
    if (host && (storyHost === host || storyHost.endsWith(`.${host}`))) return { confidence: 'high', why: `published on ${host}` };
    if ((host && title.toLowerCase().includes(host)) || /\b(YC|Y Combinator)\b/.test(title)) return { confidence: 'high', why: 'headline names the company and YC or its domain' };
    if (new RegExp(`^${esc}(,? (Inc|AI))?\\s+(raises|raised|secures|lands|closes|announces|gets|nabs|bags|snags)\\b`, 'i').test(title)) {
      return { confidence: 'medium', why: 'headline opens with the company raising' };
    }
    return { confidence: 'low', why: 'name appears in a funding headline; could be another company' };
  }

  // Hiring snapshots: history[key] = [[day, engineeringRoles, newRoles, totalRoles], ...], one per day, oldest first.
  // Compares against the latest snapshot at least minDays old: { since, from, to, change }, or null.
  function hiringTrend(rows, jobs, now, minDays = 7) {
    const cutoff = now - minDays * 86400000;
    for (let i = (rows || []).length - 1; i >= 0; i--) {
      if (Date.parse(rows[i][0]) <= cutoff) return { since: rows[i][0], from: rows[i][1], to: jobs.engineering, change: jobs.engineering - rows[i][1] };
    }
    return null;
  }

  // Saves today's snapshot for key (replacing an earlier one from today) and returns the trend against older ones.
  function recordHiringSnapshot(history, key, jobs, now, keep = 120) {
    const day = new Date(now).toISOString().slice(0, 10);
    const rows = history[key] || (history[key] = []);
    const trend = hiringTrend(rows, jobs, now);
    const snap = [day, jobs.engineering, jobs.datedEngineering ? jobs.recentEngineering : null, jobs.total];
    if (rows.length && rows[rows.length - 1][0] === day) rows[rows.length - 1] = snap;
    else rows.push(snap);
    if (rows.length > keep) rows.splice(0, rows.length - keep);
    return trend;
  }

  // AI coding tool config files (CLAUDE.md, .cursorrules, ...) in the most recently pushed repos.
  // io: { fetchText(url) -> text | null on 404, now }.
  async function scanAiTools(repos, io, tools, maxRepos) {
    const cutoff = (io.now || Date.now()) - ACTIVE_WINDOW_DAYS * 86400000;
    const sample = repos
      .filter((r) => !r.fork && !r.archived && r.size > 0 && r.pushed_at && Date.parse(r.pushed_at) >= cutoff)
      .sort((a, b) => Date.parse(b.pushed_at) - Date.parse(a.pushed_at))
      .slice(0, maxRepos || 10);
    const files = [];
    (tools || []).forEach((t) => (t.files || []).forEach((f) => files.push({ file: f, tool: t.tool })));
    const byTool = {};
    const examples = [];
    let withTools = 0;
    await pool(sample, 4, async (repo) => {
      const found = new Set();
      await pool(files, 4, async ({ file, tool }) => {
        try {
          const text = await io.fetchText(`https://raw.githubusercontent.com/${repo.full_name}/${encodeURI(repo.default_branch || 'HEAD')}/${file}`);
          if (text !== null) { found.add(tool); if (examples.length < 3) examples.push(`${repo.name}/${file}`); }
        } catch (e) { if (e.name === 'AbortError') throw e; }
      });
      if (found.size) withTools++;
      found.forEach((t) => { byTool[t] = (byTool[t] || 0) + 1; });
    });
    return { reposScanned: sample.length, reposWithTools: withTools, share: sample.length ? withTools / sample.length : 0, byTool, examples };
  }

  // PRs opened by AI coding agents, from one GitHub search: { total, byTool: { Devin: 3 } }. items: search result items.
  function countBotPrs(items, total, tools) {
    const byLogin = new Map();
    (tools || []).forEach((t) => (t.bots || []).forEach((b) => byLogin.set(`${b}[bot]`, t.tool)));
    const byTool = {};
    for (const it of items || []) {
      const tool = byLogin.get(it.user && it.user.login);
      if (tool) byTool[tool] = (byTool[tool] || 0) + 1;
    }
    return { total: total || 0, byTool, sampled: (items || []).length };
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
    storeResults,
    restoreResults,
    MANIFESTS_BY_LANGUAGE,
    scanRepos,
    detectVersions,
    mergeVersions,
    scanDependencies,
    baseVersion,
    isOutdated,
    dependencyKey,
    parseManifest,
    latestFromDepsDev,
    summarizeDependencies,
    hostOf,
    YC_API,
    YC_TAGS,
    ycBatchDate,
    companyFromYc,
    ycCandidates,
    ycDirectory,
    orgCandidates,
    matchGithubOrg,
    JOB_BOARDS,
    isEngineeringJob,
    aiToolMentions,
    summarizeJobs,
    findJobBoard,
    normalizeEntity,
    placesOf,
    matchFormD,
    parseFormD,
    parseAmount,
    matchNewsStory,
    summarizeJobs,
    hiringTrend,
    recordHiringSnapshot,
    scanAiTools,
    countBotPrs,
  };
});
