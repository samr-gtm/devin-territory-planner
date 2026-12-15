const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const L = require('../lib.js');

test('parseCSV handles quotes, escaped quotes, CRLF and blank lines', () => {
  const rows = L.parseCSV('a,b\r\n"x, y","say ""hi"""\r\n\r\n"multi\nline",z');
  assert.deepStrictEqual(rows, [['a', 'b'], ['x, y', 'say "hi"'], ['multi\nline', 'z']]);
});

test('parseCompanies reads the sample file', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'sample-companies.csv'), 'utf8');
  const { companies, errors, warnings } = L.parseCompanies(text);
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(warnings, []);
  assert.strictEqual(companies.length, 10);
  assert.strictEqual(companies[0].github_org, 'Netflix');
});

test('parseCompanies normalizes values and reports bad rows', () => {
  const csv = [
    'Company,GitHub_Org,eng_headcount,hiring_engineers,recent_funding,notes',
    'Acme,https://github.com/acme-co,"1,200",yes,No,"likes ""Go"", Rust"',
    'NoOrg,,,,,',
    'Bad,not a/valid org!,,,,',
    'Odd,odd-co,lots,maybe,,',
  ].join('\n');
  const { companies, errors, warnings } = L.parseCompanies(csv);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(companies.length, 2);
  assert.deepStrictEqual(companies[0], {
    company: 'Acme', github_org: 'acme-co', eng_headcount: 1200,
    hiring_engineers: 'Y', recent_funding: 'N', notes: 'likes "Go", Rust',
  });
  assert.strictEqual(companies[1].eng_headcount, null);
  assert.strictEqual(companies[1].hiring_engineers, '');
  assert.strictEqual(warnings.length, 4);
});

test('parseCompanies rejects an unclosed quote instead of swallowing rows', () => {
  const { companies, errors } = L.parseCompanies('company,github_org,notes\nA,a,"open note\nB,b,fine\nC,c,ok');
  assert.strictEqual(companies.length, 0);
  assert.match(errors[0], /^Line 2 opens a quoted field/);
  const crlf = L.parseCompanies('company,github_org,notes\r\nA,a,ok\r\nB,b,"open\r\nC,c,ok');
  assert.match(crlf.errors[0], /^Line 3 opens a quoted field/);
});

test('parseCompanies requires company and github_org columns', () => {
  const { errors } = L.parseCompanies('name,org\nA,b');
  assert.match(errors[0], /company, github_org/);
});

test('summarizeRepos counts stars, issues and repos pushed in the window', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  const repos = [
    { stargazers_count: 10, open_issues_count: 2, pushed_at: '2026-12-01T00:00:00Z' },
    { stargazers_count: 5, open_issues_count: 0, pushed_at: '2026-09-11T00:00:00Z' },
    { stargazers_count: 1, open_issues_count: 1, pushed_at: '2026-01-01T00:00:00Z' },
  ];
  assert.deepStrictEqual(L.summarizeRepos(repos, now, 90), { stars: 16, openIssuesAndPrs: 3, activeRepos: 2 });
});

test('language totals skip forks and rank by bytes', () => {
  const repos = [
    { fork: false, size: 10, language: 'Go' },
    { fork: false, size: 30, language: 'Python' },
    { fork: true, size: 500, language: 'C' },
    { fork: false, size: 0, language: 'Ruby' },
  ];
  const approx = L.topLanguages(L.approxLanguageBytes(repos), 5);
  assert.deepStrictEqual(approx.map((l) => l.name), ['Python', 'Go']);
  assert.strictEqual(L.formatLanguages(approx), 'Python 75%, Go 25%');

  const totals = L.addLanguageBytes(L.addLanguageBytes({}, { Go: 100, Shell: 5 }), { Go: 50, TS: 400 });
  assert.deepStrictEqual(L.topLanguages(totals, 2).map((l) => [l.name, l.bytes]), [['TS', 400], ['Go', 150]]);
});

test('compareValues sorts empties last in both directions', () => {
  const vals = [3, null, 10, 1];
  assert.deepStrictEqual([...vals].sort((a, b) => L.compareValues(a, b, 'asc')), [1, 3, 10, null]);
  assert.deepStrictEqual([...vals].sort((a, b) => L.compareValues(a, b, 'desc')), [10, 3, 1, null]);
});

test('toCSV escapes and nextPageUrl reads Link headers', () => {
  assert.strictEqual(L.toCSV([['a,b', 'c"d', 1]]), '"a,b","c""d",1\n');
  assert.strictEqual(L.toCSV([['=HYPERLINK("x")', '+1', '@SUM(A1)', '-2', -3, 'ok']]), '"\'=HYPERLINK(""x"")",\'+1,\'@SUM(A1),\'-2,-3,ok\n');
  const link = '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"';
  assert.strictEqual(L.nextPageUrl(link), 'https://api.github.com/x?page=2');
  assert.strictEqual(L.nextPageUrl(null), null);
});

test('baseVersion pins the lowest allowed version and rejects open ranges', () => {
  assert.strictEqual(L.baseVersion('^1.2.3'), '1.2.3');
  assert.strictEqual(L.baseVersion('~0.4'), '0.4');
  assert.strictEqual(L.baseVersion('>=2,<3'), '2');
  assert.strictEqual(L.baseVersion('==1.11.29'), '1.11.29');
  assert.strictEqual(L.baseVersion('v1.9.1'), '1.9.1');
  assert.strictEqual(L.baseVersion('<3,>=2.1'), '2.1');
  assert.strictEqual(L.baseVersion('<3 >=2'), '2');
  assert.strictEqual(L.baseVersion('!=1.5, >=1.2'), '1.2');
  for (const spec of ['*', 'latest', '<3', 'github:user/repo', 'file:../x', 'workspace:^1', 'npm:foo@1', '']) assert.strictEqual(L.baseVersion(spec), null, spec);
});

test('isOutdated means a newer major, or a newer minor on 0.x', () => {
  assert.strictEqual(L.isOutdated('3.10.1', '4.17.21'), true);
  assert.strictEqual(L.isOutdated('4.1', '4.17.21'), false);
  assert.strictEqual(L.isOutdated('0.4.0', '0.5.1'), true);
  assert.strictEqual(L.isOutdated('0.5', '0.5.9'), false);
  assert.strictEqual(L.isOutdated('5.0.0', '4.0.0'), false);
  assert.strictEqual(L.isOutdated('abc', '1.0.0'), null);
});

test('parseManifest reads package.json, requirements.txt, pyproject.toml, go.mod and pom.xml', () => {
  assert.deepStrictEqual(L.parseManifest('package.json', JSON.stringify({
    dependencies: { react: '^16.8.0', local: 'file:../x', any: '*' }, devDependencies: { jest: '~24.9.0', react: '^16.8.0' },
  })), [{ system: 'npm', name: 'react', version: '16.8.0' }, { system: 'npm', name: 'jest', version: '24.9.0' }]);
  assert.deepStrictEqual(L.parseManifest('package.json', '{ not json'), []);

  assert.deepStrictEqual(L.parseManifest('requirements.txt', [
    '# pinned', 'Django==1.11.29', 'requests[socks] >= 2.0 ; python_version > "3"', 'flask', '-r base.txt',
    'git+https://github.com/x/y.git#egg=y', 'Typing_Extensions~=3.7  # inline',
    'urllib3<2,>=1.21.1', 'six>1.9', 'pytz @ https://example.com/pytz.whl',
  ].join('\r\n')), [
    { system: 'pypi', name: 'django', version: '1.11.29' },
    { system: 'pypi', name: 'requests', version: '2.0' },
    { system: 'pypi', name: 'typing-extensions', version: '3.7' },
    { system: 'pypi', name: 'urllib3', version: '1.21.1' },
  ]);

  assert.deepStrictEqual(L.parseManifest('pyproject.toml', [
    '[project]  # metadata', 'name = "x"', 'dependencies = [', '  "numpy>=1.16",', '  "pandas[excel] ==0.25.3", # old', ']',
    '[project.optional-dependencies]', 'dev = ["pytest>=4.6"]', '# docs = ["sphinx>=1.0"]',
    '[tool.poetry.dependencies]', 'python = "^3.8"', 'click = "^7.0"', 'attrs = { version = "^19.3", optional = true }',
  ].join('\n')).map((d) => `${d.name}@${d.version}`), ['numpy@1.16', 'pandas@0.25.3', 'pytest@4.6', 'click@7.0', 'attrs@19.3']);

  assert.deepStrictEqual(L.parseManifest('go.mod', [
    'module example.com/x', 'go 1.16', 'require github.com/pkg/errors v0.8.1',
    'require (', '\tgithub.com/gin-gonic/gin v1.6.3', '\tgolang.org/x/sys v0.0.0-2020 // indirect', ')',
  ].join('\n')), [
    { system: 'go', name: 'github.com/pkg/errors', version: '0.8.1' },
    { system: 'go', name: 'github.com/gin-gonic/gin', version: '1.6.3' },
  ]);

  assert.deepStrictEqual(L.parseManifest('pom.xml', `<project>
    <properties><spring.version>4.3.30.RELEASE</spring.version></properties>
    <dependencies>
      <dependency><groupId>org.springframework</groupId><artifactId>spring-core</artifactId><version>\${spring.version}</version></dependency>
      <dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.12</version><scope>test</scope></dependency>
      <dependency><groupId>a</groupId><artifactId>managed</artifactId></dependency>
      <dependency><groupId>a</groupId><artifactId>unknown</artifactId><version>\${missing}</version></dependency>
      <!-- <dependency><groupId>old</groupId><artifactId>disabled</artifactId><version>1.0</version></dependency> -->
    </dependencies>
    <dependencyManagement><dependencies>
      <dependency><groupId>pinned</groupId><artifactId>unused</artifactId><version>1.0</version></dependency>
    </dependencies></dependencyManagement></project>`), [
    { system: 'maven', name: 'org.springframework:spring-core', version: '4.3.30' },
    { system: 'maven', name: 'junit:junit', version: '4.12' },
  ]);
});

test('scanRepos takes recent active repos, then the largest inactive ones', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const repo = (name, o) => ({ name, size: 10, fork: false, archived: false, language: 'JavaScript', pushed_at: '2026-11-01T00:00:00Z', ...o });
  const picked = L.scanRepos([
    repo('old-small', { pushed_at: '2019-01-01T00:00:00Z', size: 5 }), repo('old-big', { pushed_at: '2018-01-01T00:00:00Z', size: 900 }),
    repo('new', { pushed_at: '2026-11-20T00:00:00Z' }), repo('mid'), repo('newest', { pushed_at: '2026-11-30T00:00:00Z' }),
    repo('fork', { fork: true }), repo('archived', { archived: true }), repo('rust', { language: 'Rust' }), repo('empty', { size: 0 }),
  ], now, 2, 1);
  assert.deepStrictEqual(picked.map((r) => `${r.name}:${r.active}`), ['newest:true', 'new:true', 'old-big:false']);
});

test('detectVersions reads runtime and framework versions from root files', () => {
  assert.deepStrictEqual(L.detectVersions('package.json', JSON.stringify({ engines: { node: '>=14.17' }, dependencies: { angular: '~1.5.8', react: '^15.6.2' } })),
    { node: '14.17', angularjs: '1.5.8', react: '15.6.2' });
  assert.deepStrictEqual(L.detectVersions('package.json', JSON.stringify({ dependencies: { '@angular/core': '^17.0.0' } })), {});
  assert.deepStrictEqual(L.detectVersions('.nvmrc', 'v14.21.3\n'), { node: '14.21.3' });
  assert.deepStrictEqual(L.detectVersions('.nvmrc', 'lts/hydrogen'), {});
  assert.deepStrictEqual(L.detectVersions('.python-version', '3.7.12\n'), { python: '3.7.12' });
  assert.deepStrictEqual(L.detectVersions('pyproject.toml', '[project]\nrequires-python = ">=3.8"\ndependencies = ["Django>=3.1"]\n'), { python: '3.8', django: '3.1' });
  assert.deepStrictEqual(L.detectVersions('pyproject.toml', '[tool.poetry.dependencies]\npython = "^3.6"\n'), { python: '3.6' });
  assert.deepStrictEqual(L.detectVersions('requirements.txt', 'django==2.2.28\n'), { django: '2.2.28' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project>
    <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>2.7.18</version></parent>
    <properties><java.version>1.8</java.version></properties></project>`), { java: '8', 'spring-boot': '2.7.18' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><properties><boot.version>2.5.4</boot.version><!-- <java.version>1.8</java.version> --></properties>
    <dependencyManagement><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-dependencies</artifactId>
    <version>\${boot.version}</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement></project>`), { 'spring-boot': '2.5.4' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId>
    <configuration><release>17</release></configuration></plugin></plugins></build></project>`), { java: '17' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><properties><maven.compiler.release>\${jdk}</maven.compiler.release><jdk>1.8</jdk></properties></project>`), { java: '8' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><properties><maven.compiler.release>\${release.from.profile}</maven.compiler.release><maven.compiler.source>1.8</maven.compiler.source></properties></project>`), {});
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><properties><maven.compiler.release>\${x}</maven.compiler.release></properties>
    <build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration><release>8</release></configuration></plugin></plugins></build></project>`), { java: '8' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><profiles><profile><id>jdk17</id><properties><maven.compiler.release>17</maven.compiler.release></properties></profile></profiles>
    <properties><maven.compiler.release>8</maven.compiler.release></properties></project>`), { java: '8' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><properties><maven.compiler.release>8</maven.compiler.release><docs>17</docs></properties>
    <build><plugins><plugin><artifactId>maven-javadoc-plugin</artifactId><configuration><release>\${docs}</release></configuration></plugin></plugins></build></project>`), { java: '8' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><build><pluginManagement><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><version>3.11.0</version></plugin></plugins></pluginManagement>
    <plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration><release>8</release></configuration></plugin></plugins></build></project>`), { java: '8' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><properties><jdk>1.8</jdk></properties>
    <build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration><release>\${jdk}</release></configuration></plugin></plugins></build></project>`), { java: '8' });
  assert.deepStrictEqual(L.detectVersions('pom.xml', `<project><properties><java.version>\${y}</java.version><maven.compiler.source>1.8</maven.compiler.source></properties></project>`), { java: '8' });
  assert.deepStrictEqual(L.detectVersions('build.gradle', "plugins { id 'org.springframework.boot' version '2.3.4.RELEASE' }\nsourceCompatibility = '1.8'\n"),
    { java: '8', 'spring-boot': '2.3.4' });
  assert.deepStrictEqual(L.detectVersions('build.gradle.kts', 'plugins { id("org.springframework.boot") version "3.2.0" }\njava { toolchain { languageVersion.set(JavaLanguageVersion.of(21)) } }\n'),
    { java: '21', 'spring-boot': '3.2.0' });
  assert.deepStrictEqual(L.detectVersions('build.gradle', "// sourceCompatibility = '1.8'\n/* id 'org.springframework.boot' version '2.1.0' */\nplugins { id 'org.springframework.boot' version '3.3.1' }\nrepositories { maven { url 'https://repo.example.com/x' } }\nsourceCompatibility = '17'\n"),
    { java: '17', 'spring-boot': '3.3.1' });
  assert.deepStrictEqual(L.detectVersions('build.gradle', "sourceSets { main { java { include '**/*.java' } } }\nsourceCompatibility = '17'\njar { exclude 'META-INF/**/*.SF' }\n"),
    { java: '17' });
  assert.deepStrictEqual(L.detectVersions('build.gradle', "java {/* sourceCompatibility = '1.8' */\n  sourceCompatibility = '17' }\n"), { java: '17' });
  const lock = 'GEM\n  remote: https://rubygems.org/\n  specs:\n    actionpack (5.2.8)\n      rack (~> 2.0)\n    rails (5.2.8)\n    rack (2.2.4)\n\nDEPENDENCIES\n  rails (~> 5.2)\n  rack\n\nBUNDLED WITH\n   2.3.7\n';
  assert.deepStrictEqual(L.detectVersions('Gemfile.lock', lock), { rails: '5.2.8' });
  assert.deepStrictEqual(L.parseManifest('Gemfile.lock', lock), [{ system: 'rubygems', name: 'rails', version: '5.2.8' }, { system: 'rubygems', name: 'rack', version: '2.2.4' }]);
  assert.deepStrictEqual(L.mergeVersions({ node: '16' }, { node: '14.2', react: '17' }), { node: '14.2', react: '17' });
});

test('scanDependencies reads files per repo, checks active repos\' dependencies, and skips unreadable files', async () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const repo = (name, o) => ({ name, full_name: `acme/${name}`, default_branch: 'main', size: 10, fork: false, language: 'JavaScript', pushed_at: '2026-11-20T00:00:00Z', ...o });
  const files = {
    'acme/web/main/package.json': JSON.stringify({ engines: { node: '14' }, dependencies: { react: '^15.0.0', lodash: '^4.0.0' } }),
    'acme/web/main/.nvmrc': '16',
    'acme/legacy/main/package.json': JSON.stringify({ dependencies: { angular: '1.4.0' } }),
  };
  const io = {
    now,
    latestCache: new Map(),
    fetchText: async (url) => {
      if (url.includes('/broken/')) throw new Error('raw.githubusercontent.com returned 500');
      return files[url.replace('https://raw.githubusercontent.com/', '')] ?? null;
    },
    fetchJson: async (url) => ({ versions: [{ versionKey: { version: url.endsWith('/react') ? '19.0.0' : '4.17.21' }, isDefault: true }] }),
  };
  const scan = await L.scanDependencies([repo('web'), repo('broken'), repo('legacy', { pushed_at: '2018-01-01T00:00:00Z' })], io);
  assert.deepStrictEqual(scan.repos, [
    { name: 'web', active: true, pushed_at: '2026-11-20T00:00:00Z', files: 2, versions: { node: '16', react: '15.0.0' } },
    { name: 'broken', active: true, pushed_at: '2026-11-20T00:00:00Z', files: 0, versions: {} },
    { name: 'legacy', active: false, pushed_at: '2018-01-01T00:00:00Z', files: 1, versions: { angularjs: '1.4.0' } },
  ]);
  assert.strictEqual(scan.reposSampled, 3);
  assert.strictEqual(scan.activeSampled, 2);
  assert.strictEqual(scan.checked, 2);
  assert.strictEqual(scan.outdated, 1);
  assert.strictEqual(scan.error, undefined);
});

test('summarizeDependencies counts only checkable declarations and lists the furthest behind', () => {
  const deps = [
    { system: 'npm', name: 'lodash', version: '3.10.1' }, { system: 'npm', name: 'lodash', version: '3.0.0' },
    { system: 'npm', name: 'react', version: '16.8.0' }, { system: 'npm', name: 'left-pad', version: '1.0.0' },
    { system: 'npm', name: 'gone', version: '1.0.0' },
  ];
  const latest = new Map([['npm:lodash', '4.17.21'], ['npm:react', '19.3.1'], ['npm:left-pad', '1.3.0'], ['npm:gone', null]]);
  assert.deepStrictEqual(L.summarizeDependencies(deps, latest), {
    checked: 4, outdated: 3, share: 0.75,
    examples: [{ name: 'react', current: '16.8.0', latest: '19.3.1' }, { name: 'lodash', current: '3.10.1', latest: '4.17.21' }],
  });
  assert.strictEqual(L.latestFromDepsDev({ versions: [{ versionKey: { version: '1.0.0' } }, { versionKey: { version: '2.0.0' }, isDefault: true }] }), '2.0.0');
  assert.strictEqual(L.latestFromDepsDev({}), null);
  assert.strictEqual(L.latestFromDepsDev({ versions: [{ versionKey: { version: 'v1.12.0' }, isDefault: true }] }), '1.12.0');
});

test('restoreResults keeps fresh saved results, revives dates and drops stale or unreadable data', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  const day = 24 * 3600e3;
  const saved = L.storeResults(new Map([
    ['airbnb', { login: 'airbnb', publicRepos: 200, fetchedAt: new Date(now - 3600e3) }],
    ['okta', { login: 'okta', publicRepos: 300, fetchedAt: new Date(now - 2 * day) }],
  ]));
  const back = L.restoreResults(saved, now, day);
  assert.deepStrictEqual([...back.keys()], ['airbnb']);
  assert.strictEqual(back.get('airbnb').publicRepos, 200);
  assert.ok(back.get('airbnb').fetchedAt instanceof Date);
  assert.strictEqual(back.get('airbnb').fetchedAt.getTime(), now - 3600e3);
  for (const bad of [null, '', 'not json', '{"version":0,"entries":{}}', '{"version":1,"entries":{"x":{}}}']) {
    assert.strictEqual(L.restoreResults(bad, now, day).size, 0, String(bad));
  }
});

const SCORING = require('../scoring.js').SCORING_CONFIG;

const yc = (o) => ({ id: 1, name: 'Acme AI', website: 'https://www.acme.ai/', team_size: 40, batch: 'Summer 2024', stage: 'Early', status: 'Active', isHiring: true, regions: ['United States of America', 'America / Canada'], slug: 'acme-ai', one_liner: 'Agents for X', ...o });

test('ycBatchDate maps a batch to its Demo Day month', () => {
  assert.strictEqual(L.ycBatchDate('Summer 2024'), '2024-09-01T00:00:00.000Z');
  assert.strictEqual(L.ycBatchDate('winter 2026'), '2026-03-01T00:00:00.000Z');
  assert.strictEqual(L.ycBatchDate('Fall 2025'), '2025-12-01T00:00:00.000Z');
  assert.strictEqual(L.ycBatchDate('IK12'), null);
  assert.strictEqual(L.ycBatchDate(undefined), null);
});

test('companyFromYc maps a directory entry to a planner row', () => {
  const c = L.companyFromYc(yc({}));
  assert.strictEqual(c.company, 'Acme AI');
  assert.strictEqual(c.github_org, '');
  assert.strictEqual(c.domain, 'acme.ai');
  assert.strictEqual(c.notes, 'Agents for X');
  assert.deepStrictEqual([c.yc.teamSize, c.yc.batch, c.yc.isHiring, c.yc.url], [40, 'Summer 2024', true, 'https://www.ycombinator.com/companies/acme-ai']);
});

test('ycCandidates keeps active US companies in the team-size range, deduplicated', () => {
  const lists = [
    [yc({}), yc({ id: 2, name: 'Tiny', website: 'tiny.ai', team_size: 3 }), yc({ id: 3, name: 'Gone', website: 'gone.ai', status: 'Inactive' })],
    [yc({}), yc({ id: 4, name: 'Big', website: 'big.ai', team_size: 900 }), yc({ id: 5, name: 'EU', website: 'eu.ai', regions: ['Europe'] }),
      yc({ id: 6, name: 'No site', website: '' }), yc({ id: 7, name: 'Acme dupe', website: 'acme.ai' }), yc({ id: 8, name: 'Unknown size', website: 'u.ai', team_size: null })],
  ];
  assert.deepStrictEqual(L.ycCandidates(lists, { minTeam: 10 }).map((c) => c.company), ['Acme AI']);
  assert.deepStrictEqual(L.ycCandidates(lists, {}).map((c) => c.company), ['Acme AI', 'Tiny']);
});

test('GitHub org match needs the org website on the company domain', () => {
  const profiles = [
    { login: 'acme', type: 'Organization', blog: 'https://acme.com' },
    { login: 'acme-ai', type: 'Organization', blog: 'www.acme.ai/' },
  ];
  assert.strictEqual(L.matchGithubOrg('acme.ai', profiles), 'acme-ai');
  assert.strictEqual(L.matchGithubOrg('acme.io', profiles), null);
  assert.strictEqual(L.matchGithubOrg('acme.ai', [{ login: 'acme', type: 'User', blog: 'acme.ai' }]), null);
  assert.deepStrictEqual(L.orgCandidates('Hugging Face, Inc.', 'huggingface.co').slice(0, 2), ['huggingface', 'hugging-face']);
});

test('engineering roles exclude sales and support engineers', () => {
  const titles = ['Senior Software Engineer', 'Member of Technical Staff', 'Solutions Engineer', 'Sales Engineer', 'Account Executive', 'ML Researcher'];
  assert.deepStrictEqual(titles.filter((title) => L.isEngineeringJob({ title, department: '' })), ['Senior Software Engineer', 'Member of Technical Staff']);
  assert.ok(L.isEngineeringJob({ title: 'Research Scientist', department: 'Engineering' }));
});

test('job boards: first board with jobs wins; AI tool mentions are counted per post', async () => {
  const io = {
    fetchJson: async (url) => {
      if (url.startsWith('https://api.ashbyhq.com/posting-api/job-board/acme')) {
        return { jobs: [
          { title: 'Backend Engineer', department: 'Engineering', descriptionPlain: 'We use Cursor and Claude Code daily.' },
          { title: 'Frontend Engineer', department: 'Engineering', descriptionPlain: 'Experience with GitHub Copilot is a plus.' },
          { title: 'Account Executive', department: 'Sales', descriptionPlain: 'cursor-free role' },
          { title: 'Hidden', isListed: false, descriptionPlain: '' },
        ] };
      }
      return null;
    },
  };
  const j = await L.findJobBoard('Acme AI', 'acme.ai', io, SCORING.aiCodingTools);
  assert.strictEqual(j.source, 'Ashby');
  assert.strictEqual(j.total, 3);
  assert.strictEqual(j.engineering, 2);
  assert.deepStrictEqual(j.aiMentions.map((m) => m.tool).sort(), ['Claude Code', 'Cursor', 'GitHub Copilot']);
  assert.strictEqual(await L.findJobBoard('Nobody', 'nobody.ai', { fetchJson: async () => null }, SCORING.aiCodingTools), null);
});

test('scanAiTools finds tool config files in recently pushed repos only', async () => {
  const now = Date.parse('2026-12-01');
  const repo = (name, pushed, o) => ({ name, full_name: `acme/${name}`, default_branch: 'main', size: 10, pushed_at: pushed, ...o });
  const repos = [repo('api', '2026-11-20'), repo('web', '2026-11-10'), repo('old', '2023-01-01'), repo('fork', '2026-11-25', { fork: true })];
  const files = new Set(['https://raw.githubusercontent.com/acme/api/main/CLAUDE.md', 'https://raw.githubusercontent.com/acme/api/main/AGENTS.md', 'https://raw.githubusercontent.com/acme/old/main/.cursorrules']);
  const s = await L.scanAiTools(repos, { now, fetchText: async (url) => (files.has(url) ? 'x' : null) }, SCORING.aiCodingTools, 10);
  assert.strictEqual(s.reposScanned, 2);
  assert.strictEqual(s.reposWithTools, 1);
  assert.deepStrictEqual(s.byTool, { 'Claude Code': 1, Codex: 1 });
});

test('countBotPrs groups agent PRs by tool', () => {
  const items = [{ user: { login: 'devin-ai-integration[bot]' } }, { user: { login: 'copilot-swe-agent[bot]' } }, { user: { login: 'devin-ai-integration[bot]' } }, { user: { login: 'someone' } }];
  assert.deepStrictEqual(L.countBotPrs(items, 4, SCORING.aiCodingTools), { total: 4, byTool: { Devin: 2, 'GitHub Copilot': 1 }, sampled: 4 });
});

test('ycDirectory keeps only candidates, once each, with the fields Scan uses', () => {
  const lists = [[yc({ long_description: 'x'.repeat(1000) }), yc({ id: 3, name: 'Gone', website: 'gone.ai', status: 'Inactive' })], [yc({})]];
  const d = L.ycDirectory(lists);
  assert.strictEqual(d.length, 1);
  assert.strictEqual(d[0].long_description, undefined);
  assert.deepStrictEqual(L.ycCandidates([d], {}).map((c) => c.company), ['Acme AI']);
});

test('job boards: new roles, focus roles and AI tool posts keep titles and links', async () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const io = {
    fetchJson: async (url) => (url === 'https://api.lever.co/v0/postings/acme?mode=json' ? [
      { text: 'Senior Platform Engineer', categories: { team: 'Engineering' }, descriptionPlain: 'We pair with Claude Code and Devin.', hostedUrl: 'https://jobs.lever.co/acme/1', createdAt: Date.parse('2026-12-01') },
      { text: 'Developer Productivity Engineer', categories: { team: 'Engineering' }, descriptionPlain: '', hostedUrl: 'https://jobs.lever.co/acme/2', createdAt: Date.parse('2026-09-01') },
      { text: 'Backend Engineer', categories: { team: 'Engineering' }, descriptionPlain: 'Build our AI copilot for lawyers. Experience with AI coding tools a plus.', hostedUrl: 'https://jobs.lever.co/acme/3', createdAt: Date.parse('2026-12-10') },
      { text: 'Account Executive', categories: { team: 'Sales' }, descriptionPlain: 'Devin from sales will onboard you.', hostedUrl: 'https://jobs.lever.co/acme/4', createdAt: Date.parse('2026-12-10') },
    ] : null),
  };
  const j = await L.findJobBoard('Acme', '', io, SCORING.aiCodingTools, { focus: SCORING.hiringFocus, newRoleDays: 30, now });
  assert.strictEqual(j.source, 'Lever');
  assert.deepStrictEqual([j.engineering, j.datedEngineering, j.recentEngineering], [3, 3, 2]);
  assert.deepStrictEqual(j.focusRoles.map((x) => [x.focus, x.title, x.url]), [
    ['Platform engineering', 'Senior Platform Engineer', 'https://jobs.lever.co/acme/1'],
    ['Developer productivity', 'Developer Productivity Engineer', 'https://jobs.lever.co/acme/2'],
  ]);
  // "AI copilot" is not GitHub Copilot, and Devin as a first name is not the tool.
  assert.deepStrictEqual(j.aiPosts.map((x) => [x.title, x.tools]), [
    ['Senior Platform Engineer', ['Claude Code', 'Devin']],
    ['Backend Engineer', ['AI coding tools']],
  ]);
  assert.strictEqual(j.roles[0].title, 'Backend Engineer');
});

test('hiring snapshots: one per day, trend against the latest one at least a week old', () => {
  const h = {};
  const day = (d) => Date.parse(`${d}T12:00:00Z`);
  assert.strictEqual(L.recordHiringSnapshot(h, 'k', { engineering: 4, total: 6 }, day('2026-12-01')), null);
  assert.strictEqual(L.recordHiringSnapshot(h, 'k', { engineering: 5, total: 7 }, day('2026-12-05')), null);
  L.recordHiringSnapshot(h, 'k', { engineering: 6, total: 8, datedEngineering: 6, recentEngineering: 2 }, day('2026-12-05'));
  assert.deepStrictEqual(h.k, [['2026-12-01', 4, null, 6], ['2026-12-05', 6, 2, 8]]);
  assert.deepStrictEqual(L.recordHiringSnapshot(h, 'k', { engineering: 9, total: 12 }, day('2026-12-13')), { since: '2026-12-05', from: 6, to: 9, change: 3 });
});

test('Form D matching: name plus city is high, Delaware agent is medium, elsewhere or an SPV is low, other names are ignored', () => {
  const loc = 'San Francisco, CA, USA';
  const hit = (name, where) => ({ display_names: [`${name}  (CIK 0001234567)`], biz_locations: [where] });
  assert.strictEqual(L.normalizeEntity('Acme AI, Inc. (CIK 0001)'), 'acme ai');
  assert.strictEqual(L.matchFormD(hit('ACME AI, INC.', 'San Francisco, CA'), 'Acme AI', loc).confidence, 'high');
  assert.strictEqual(L.matchFormD(hit('Acme AI Inc', 'Wilmington, DE'), 'Acme AI', loc).confidence, 'medium');
  assert.strictEqual(L.matchFormD(hit('Acme AI Inc', 'Los Angeles, CA'), 'Acme AI', loc).confidence, 'medium');
  assert.strictEqual(L.matchFormD(hit('Acme AI LLC', 'Austin, TX'), 'Acme AI', loc).confidence, 'low');
  assert.strictEqual(L.matchFormD(hit('Acme AI SPV I, a Series of CGF2026 LLC', 'Claymont, DE'), 'Acme AI', loc).confidence, 'low');
  assert.strictEqual(L.matchFormD(hit('Acme Robotics Inc', 'San Francisco, CA'), 'Acme AI', loc), null);
  // A fund that only mentions the name (here as a series label) is ignored.
  assert.strictEqual(L.matchFormD(hit('Nucleation Capital, LP - Acme AI', 'Claymont, DE'), 'Acme AI', loc), null);
});

test('parseFormD and parseAmount read amounts and dates', () => {
  const xml = '<offeringData><industryGroup><industryGroupType>Other Technology</industryGroupType></industryGroup><typesOfSecuritiesOffered/>'
    + '<dateOfFirstSale><value>2026-10-30</value></dateOfFirstSale><offeringSalesAmounts><totalOfferingAmount>5000000</totalOfferingAmount>'
    + '<totalAmountSold>4200000</totalAmountSold></offeringSalesAmounts></offeringData>';
  assert.deepStrictEqual(L.parseFormD(xml), { amountSold: 4200000, amountOffered: 5000000, firstSale: '2026-10-30', industry: 'Other Technology' });
  assert.strictEqual(L.parseAmount('Acme raises $12.5M seed'), 12.5e6);
  assert.strictEqual(L.parseAmount('Acme valued at $3.2B'), null);
  assert.strictEqual(L.parseAmount('Acme raises 40 million'), null);
  assert.strictEqual(L.parseAmount('Acme raises $750,000'), 750000);
  assert.strictEqual(L.parseAmount('Acme raises $3M at a $12,000,000 valuation'), 3e6);
  assert.strictEqual(L.parseAmount('Acme becomes a unicorn, now valued at $3.2B'), null);
  assert.strictEqual(L.parseAmount('Acme hits $1B valuation after raising $50M'), 5e7);
  assert.strictEqual(L.parseAmount('Acme closes Series A at a $10M total'), 1e7);
  assert.strictEqual(L.parseAmount('Acme lands at a $100M implied valuation'), null);
  assert.strictEqual(L.parseAmount('Acme raises $50M as valuation doubles to $1B'), 5e7);
  assert.strictEqual(L.parseAmount('Acme hits $2B record valuation, raises $80M'), 8e7);
  assert.strictEqual(L.parseAmount('Acme raises $40M and valuation soars'), 4e7);
});

test('news matching: own site or YC is high, "<Company> raises" is medium, a passing mention is low', () => {
  const m = (title, url, name = 'Harper') => L.matchNewsStory({ title, url }, name, 'harper.co');
  assert.strictEqual(m('Harper raises $47M', 'https://harper.co/blog/series-a').confidence, 'high');
  assert.strictEqual(m('Harper (YC W25) raises $47M Series A', 'https://techcrunch.com/x').confidence, 'high');
  assert.strictEqual(m('Harper raises $47M for AI insurance brokerage', 'https://techcrunch.com/x').confidence, 'medium');
  assert.strictEqual(m('Roman Harper raises $2M for a youth foundation', 'https://espn.com/x').confidence, 'low');
  assert.strictEqual(m('Roman Harper raises eyebrows with Kentucky', 'https://espn.com/x'), null);
  assert.strictEqual(m('Harper raises prices for brokers', 'https://techcrunch.com/x'), null);
  assert.strictEqual(m('Harper secures $10M', 'https://techcrunch.com/x').confidence, 'medium');
  assert.strictEqual(m('Harper lands $10M contract with the Navy', 'https://techcrunch.com/x'), null);
  assert.strictEqual(m('Harper raises €10M', 'https://techcrunch.com/x').confidence, 'medium');
  assert.strictEqual(m('Harper raises API prices to £20 per million tokens', 'https://techcrunch.com/x'), null);
  assert.strictEqual(m('Harper raises $750,000 to expand its team', 'https://techcrunch.com/x').confidence, 'medium');
  assert.strictEqual(m('Harper gets a $250,000 fine', 'https://techcrunch.com/x'), null);
  assert.strictEqual(m('Harper launches a new product', 'https://techcrunch.com/x'), null);
  assert.strictEqual(m('Harperly raises $5M', 'https://techcrunch.com/x'), null);
});

test('job boards: a board with no postings counts as 0 roles when no board has postings', async () => {
  const io = { fetchJson: async (url) => (url.startsWith('https://boards-api.greenhouse.io/v1/boards/acme/') ? { jobs: [] } : null) };
  const j = await L.findJobBoard('Acme', 'acme.ai', io, SCORING.aiCodingTools);
  assert.deepStrictEqual([j.source, j.slug, j.total, j.engineering], ['Greenhouse', 'acme', 0, 0]);
});
