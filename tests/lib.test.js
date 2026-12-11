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
  ].join('\r\n')), [
    { system: 'pypi', name: 'django', version: '1.11.29' },
    { system: 'pypi', name: 'requests', version: '2.0' },
    { system: 'pypi', name: 'typing-extensions', version: '3.7' },
  ]);

  assert.deepStrictEqual(L.parseManifest('pyproject.toml', [
    '[project]', 'name = "x"', 'dependencies = [', '  "numpy>=1.16",', '  "pandas[excel] ==0.25.3", # old', ']',
    '[project.optional-dependencies]', 'dev = ["pytest>=4.6"]',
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
    </dependencies></project>`), [
    { system: 'maven', name: 'org.springframework:spring-core', version: '4.3.30' },
    { system: 'maven', name: 'junit:junit', version: '4.12' },
  ]);
});

test('dependencyRepos picks recent non-fork, non-archived repos with a supported language', () => {
  const repo = (name, o) => ({ name, size: 10, fork: false, archived: false, language: 'JavaScript', pushed_at: '2026-01-01T00:00:00Z', ...o });
  const picked = L.dependencyRepos([
    repo('old', { pushed_at: '2019-01-01T00:00:00Z' }), repo('new', { pushed_at: '2026-06-01T00:00:00Z' }),
    repo('fork', { fork: true }), repo('archived', { archived: true }), repo('rust', { language: 'Rust' }), repo('empty', { size: 0 }), repo('mid'),
  ], 2);
  assert.deepStrictEqual(picked.map((r) => r.name), ['new', 'mid']);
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
