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
