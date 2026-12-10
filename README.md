# devin-territory-planner

A static web app for territory planning: upload a list of companies and their GitHub orgs, and it pulls public engineering signals for each one from the GitHub REST API into a sortable table.

Plain HTML, CSS and JavaScript. No build step, no backend, no dependencies.

## What it shows

One row per company with your input columns plus:

| Column | Source |
| --- | --- |
| Public repos | `public_repos` on the org or user profile |
| Active repos (90d) | Public repos whose `pushed_at` is within the last 90 days |
| Open issues | Search API count of `is:issue is:open is:public` across the org (pull requests excluded). If GitHub reports the search as incomplete, the value is shown as `≥ N`. If the search API is unavailable, falls back to the sum of `open_issues_count`, which includes PRs, and marks the value with `*` |
| Stars | Sum of `stargazers_count` across all public repos |
| Top languages | Top 5 languages by bytes across non-fork, non-empty repos, with share of total |
| Status | Done, not found, rate limited, error, with details |

`github_org` can be an organization or a user account.

### Languages: exact vs estimated

- **With a token**, the app calls `/repos/{owner}/{repo}/languages` for every non-fork repo and sums the bytes (exact).
- **Without a token**, that would cost one request per repo, which the 60 requests/hour unauthenticated limit can't cover. Instead the app estimates using each repo's primary language weighted by repo size. Estimated values are shown in grey with a `≈` prefix. Adding a token afterwards enables **Fetch exact languages**, which refetches those rows.

## Input

CSV with a header row. Column names are case-insensitive.

| Column | Required | Notes |
| --- | --- | --- |
| `company` | yes | Display name |
| `github_org` | yes | Org or user login. A `https://github.com/name` URL also works |
| `eng_headcount` | no | Number, e.g. `1200` or `"1,200"` |
| `hiring_engineers` | no | `Y`/`N` (also accepts yes/no, true/false, 1/0) |
| `recent_funding` | no | `Y`/`N` |
| `notes` | no | Free text; quote it if it contains commas |

Rows without a `github_org` are skipped, and invalid values are blanked; each one is listed as a warning under the input. Duplicate orgs are fetched once.

[`sample-companies.csv`](sample-companies.csv) has 10 public companies with their tickers in `notes`. The optional headcount, hiring and funding columns are left blank there; fill them in from your own sources. The sample orgs are mid-size (66 to 385 repos), so the whole file fits in the unauthenticated limit (about 40 requests).

## Usage

1. Click **Load sample**, upload a `.csv`, or paste CSV into the text box.
2. Optionally paste a GitHub personal access token (see below).
3. Click **Fetch GitHub signals**. Rows fill in as each org finishes.
4. Click any column header to sort; click again to reverse. Empty values always sort last.
5. **Export CSV** downloads the table as shown, including how languages were computed.

### Token and rate limits

| | Unauthenticated | With token |
| --- | --- | --- |
| Core API | 60 requests/hour per IP | 5,000 requests/hour |
| Search API | 10 requests/minute | 30 requests/minute |
| Languages | Estimated | Exact bytes |

Cost per org is 1 profile request + 1 request per 100 repos, plus 1 per non-fork repo for exact languages when a token is set, plus 1 search request. Large orgs (1,000+ repos) need a token.

A classic token with no scopes, or a fine-grained token with public repository read access, is enough. The token is held in a JavaScript variable only: it is never written to localStorage, cookies or the URL, never logged, and only sent to `api.github.com`. Reloading the page clears it.

When a limit is hit, the run stops, finished rows are kept, and the remaining rows show **Rate limited** with the reset time. Click **Fetch remaining** after the reset or after adding a token to continue; finished orgs are not fetched again. Search limits reset every minute, so the app waits those out automatically. The current remaining budget is shown under the token field.

## Run locally

Serve the folder over HTTP (opening `index.html` from disk blocks **Load sample**):

```sh
python3 -m http.server 8080
# then open http://localhost:8080
```

## Deploy to GitHub Pages

1. In the repo, go to **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to **Deploy from a branch**, pick `main` and `/ (root)`, and save.
3. The site is published at `https://<owner>.github.io/devin-territory-planner/` within a minute or two.

`.nojekyll` is included so Pages serves the files as-is.

## Tests

The CSV parsing and aggregation logic in `lib.js` has unit tests using Node's built-in test runner (Node 18+):

```sh
node --test
```

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Page markup |
| `styles.css` | Styles |
| `lib.js` | Pure helpers (CSV parsing, aggregation, sorting), shared by the app and the tests |
| `app.js` | GitHub API calls, rate-limit handling, rendering |
| `sample-companies.csv` | Sample input |
| `tests/lib.test.js` | Unit tests for `lib.js` |
