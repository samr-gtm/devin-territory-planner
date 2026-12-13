# devin-territory-planner

A static web app for territory planning. **Scan** finds US AI companies with 1–500 employees in Apollo, checks each one's public GitHub org, job board and AI coding tools, and scores and tiers them. A CSV of companies and GitHub orgs still works as a fallback.

**Live:** https://samr-gtm.github.io/devin-territory-planner/

Plain HTML, CSS and JavaScript. No build step and no dependencies. The only server piece is a one-file Cloudflare Worker that holds the Apollo API key for Scan.

## Scan: find and score AI companies

One click runs discovery, enrichment and scoring:

1. **Discovery (Apollo, through the Worker):** Company Search with `q_organization_keyword_tags` = artificial intelligence, machine learning, llm, ai-native, generative ai; `organization_num_employees_ranges` = 1–500; `organization_locations` = United States; optionally a minimum 12-month headcount growth.
2. **Enrichment (Apollo, through the Worker):** Bulk Company Enrichment adds 6- and 12-month headcount growth, engineering headcount, the latest funding round and the website domain.
3. **Public signals (browser):** for each company,
   - the GitHub org whose profile website is on the company's domain (likely logins first, then GitHub's org search; a name match alone is not accepted). With no match, GitHub signals score 0 and the company is scored on the rest;
   - the usual GitHub signals and Tech debt scan;
   - AI coding tool files in the 10 most recently pushed repos, and PRs opened by AI coding agents in the last 12 months;
   - open roles on the company's public Greenhouse, Lever or Ashby job board, matched by domain or name.
4. **Scoring:** the same Fit, Timing, tier, play and outreach rules as CSV rows. Rows fill in as each company finishes.

**Sources:** Apollo's API and public APIs only (GitHub REST, raw.githubusercontent.com, deps.dev and the Greenhouse, Lever and Ashby job-board APIs). Nothing is scraped, and no LinkedIn data is used.

**Apollo credits:** Company Search is 1 credit per page (up to 100 companies) and enrichment is 1 credit per company, so a 25-company Scan costs about 26 credits. Apollo results are saved in the browser for 7 days, so running the same Scan again costs nothing; **Clear cache** forgets them.

**GitHub requests:** each company takes about 10 GitHub requests (finding the org plus its signals). Paste a GitHub token for anything over a handful of companies: the unauthenticated limit is 60 per hour.

### Set up the Worker

Apollo doesn't accept calls from a browser page, and a key in page code would be public, so the key lives in a Cloudflare Worker ([`worker/worker.js`](worker/worker.js)). It only exposes `POST /discover` and `POST /jobs`, only answers the origins in `ALLOWED_ORIGINS` and callers with the `ACCESS_CODE`, and returns a trimmed set of company fields. The Worker refuses to run until both secrets are set.

```bash
cd worker
npx wrangler login
npx wrangler secret put APOLLO_API_KEY      # an Apollo API key with search + enrichment access
npx wrangler secret put ACCESS_CODE         # required: callers must send this code, so a found Worker URL can't spend your credits
npx wrangler deploy                          # prints https://territory-planner-apollo.<you>.workers.dev
```

Edit `ALLOWED_ORIGINS` in [`worker/wrangler.toml`](worker/wrangler.toml) if you serve the planner from somewhere other than GitHub Pages or `http://localhost:8080`. Then paste the Worker URL and the access code into the planner. The URL is remembered in the browser; the access code is not.

### CSV fallback

Click **Use a CSV instead** to upload or paste a CSV, as before (see [Input](#input)). CSV rows get the new AI coding tool signal from their GitHub org. Hiring and funding come from the CSV's Y/N columns, and headcount growth is only available through Scan.

## Demo: scan one account live

Open the planner with `?scan=<github_org>` and it loads that one account and scans it:

https://samr-gtm.github.io/devin-territory-planner/?scan=airbnb&company=Airbnb

Optional parameters: `company`, `headcount`, `hiring=Y` and `funding=Y`. Locally, `./demo.sh airbnb Airbnb` serves the folder and opens the same URL.

In the table, **Scan** next to a company fetches just that account, and **Rescan** fetches it again, skipping the cache. Results are saved in the browser's localStorage for 24 hours. Reloading the page or running again reuses them without any requests, and the Status column shows how old they are. **Clear cache** forgets them. The token is never saved.

## Tech Debt signal

The Tech debt signal estimates how much upgrade and maintenance work an account's code is carrying, from what is visible in its public GitHub org. It is part of Fit, with three inputs worth up to `techDebt.maxPoints` (2) together:

| Input | Points | Full points at |
| --- | --- | --- |
| Open issues per public repo | 1 | 15 issues per repo |
| Share of dependencies in active repos at least one major version behind | 1 | 50%, needs at least 10 checked |
| Share of scanned repos on end-of-life runtimes or frameworks, inactive repos counted at 0.25 | 1 | 30%, needs at least 3 repos scanned |

The **Tech debt score** is those points ÷ `maxPoints` × 100. Above 60 the account gets an outreach draft. All of these values are in `SCORING_CONFIG` in `scoring.js`.

Limits:
- **Public repos only.** Most companies keep their product code private. The signal sees open source projects, SDKs and samples, which may be newer or older than the main codebase. A low score means "nothing visible", not "no tech debt".
- **Sampled.** Up to 30 repos per org, root files only. Monorepos, nested manifests, Gradle dependencies and versions inherited from a parent POM are not read.
- **Declared versions.** The scan reads minimum or pinned versions from manifests, not what is deployed.
- **Issue counts depend on habits.** Some orgs track work outside GitHub issues, and popular projects collect issues from users.
- **Missing data scores 0 and is never a penalty.** Accounts with no org, no public repos, or too little to check stay neutral.

## What it shows

One row per company with your input columns plus:

| Column | Source |
| --- | --- |
| Public repos | `public_repos` on the org or user profile |
| Active repos (90d) | Public repos whose `pushed_at` is within the last 90 days |
| Open issues | Search API count of `is:issue is:open is:public` across the org (pull requests excluded). If GitHub reports the search as incomplete, the value is shown as `≥ N`. If the search API is unavailable, falls back to the sum of `open_issues_count`, which includes PRs, and marks the value with `*` |
| Outdated deps | Share of declared dependencies in active repos at least one major version behind the latest release (see below) |
| Stars | Sum of `stargazers_count` across all public repos |
| Top languages | Top 5 languages by bytes across non-fork, non-empty repos, with share of total |
| Status | Done, not found, rate limited, error, with details |

`github_org` can be an organization or a user account.

### Languages: exact vs estimated

- **With a token**, the app calls `/repos/{owner}/{repo}/languages` for every non-fork repo and sums the bytes (exact).
- **Without a token**, that would cost one request per repo, which the 60 requests/hour unauthenticated limit can't cover. Instead the app estimates using each repo's primary language weighted by repo size. Estimated values are shown in grey with a `≈` prefix. Adding a token afterwards enables **Fetch exact languages**, which refetches those rows.

### Dependency and end-of-life scan

For each org the app samples up to 30 non-fork, non-archived repos whose main language it can read: the 20 most recently pushed within 90 days (active), plus the 10 largest older ones (inactive). It fetches these root files from `raw.githubusercontent.com`:

| Language | Files |
| --- | --- |
| JavaScript, TypeScript, Vue, Svelte | `package.json` (`dependencies`, `devDependencies`, `engines.node`), `.nvmrc` |
| Python | `requirements.txt`, `pyproject.toml` (PEP 621 and Poetry, including `requires-python`), `.python-version` |
| Go | `go.mod` (direct requirements only) |
| Java, Kotlin, Scala, Groovy | `pom.xml` (`${property}` versions resolved, `<dependencyManagement>` pins ignored), `build.gradle`, `build.gradle.kts` |
| Ruby | `Gemfile.lock` |

Two signals come out of the scan:

- **Outdated deps** (active repos only): each dependency's pinned or minimum version (`^1.2.3` → 1.2.3, `>=2` → 2) is compared to the latest release from [deps.dev](https://deps.dev). A dependency is outdated if a newer major exists, or a newer minor while it is on 0.x. Up to 150 distinct packages are looked up per org and cached across orgs. Unpinned specs (`*`, git URLs, versions inherited from a parent POM) and Gradle dependencies are skipped.
- **End-of-life versions** (all sampled repos): the lowest Node, Python, Java, AngularJS, React, Django, Rails and Spring Boot version each repo declares is checked against `SCORING_CONFIG.endOfLife`. The top 3 findings, such as "4 active repos still on Node 14", are shown in "Why this score" and exported as `eol_findings`.

These requests do not use GitHub API quota and never carry your token. Package names from public manifests are sent to deps.dev. Manifests outside the repo root, and Go modules that moved to a `/vN` path, are not covered.

## Scoring

Once an account's GitHub signals load, it gets two scores, a tier and a recommended play. The table is sorted by tier, then by Fit + Timing. Click ▸ on a row to see every signal and the points it added.

All weights and thresholds are in the `SCORING_CONFIG` object at the top of [`scoring.js`](scoring.js). Edit it and reload the page.

**Fit (0–10): do they look like a Devin buyer?**

| Signal | Max points | How it scores |
|---|---|---|
| Engineering scale | 3 | Public repos (1.5) and engineering headcount (1.5; `eng_headcount`, or Apollo's engineering department count for Scan), log-scaled, full at 500 repos / 2,000 engineers. If headcount is blank, repos carry all 3 points |
| Legacy and migration | 3 | Share of code in weighted legacy languages (Java, COBOL, PHP, Perl, VB, Fortran, …), full at 40% (2). Python repos last pushed before 2020, as a proxy for Python 2 (0.5). AngularJS repos matched by name, description or topic (0.5). Repos over 100 MB in a legacy language (1). Capped at 3 |
| Tech debt | 2 | Open issues per public repo, full at 15 (1). Share of dependencies a major version behind, full at 50%; needs 10 checked dependencies (1). End-of-life versions: flagged repos ÷ scanned repos, where an active repo counts 1 and an inactive one 0.25, full at 30%; needs 3 scanned repos (1). Capped at 2. Missing data scores 0 with the reason shown, so accounts without public repos are not penalized |
| AI coding tool adoption | 2 | Share of the 10 most recently pushed repos with a tool file such as `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.github/copilot-instructions.md` or `.windsurfrules`, full at 30%; needs 2 repos (1). PRs opened by AI coding agents (Copilot agent, Devin, Claude, Cursor, Jules) in the last 12 months, full at 10 (0.5). Job posts naming an AI coding tool, full at 2 posts (0.5). The tool list is `SCORING_CONFIG.aiCodingTools`. Accounts with Devin PRs are labelled "Existing Devin user" in the pitch |

End-of-life thresholds live in `SCORING_CONFIG.endOfLife`; edit `below` to change what counts as outdated:

| Tech | Flagged below |
|---|---|
| Node | 18 |
| Python | 3.9 |
| Java | 11 (Java 8 and older) |
| AngularJS | 2 (any AngularJS) |
| React | 16 |
| Django | 3.2 |
| Rails | 6 |
| Spring Boot | 3 (1.x and 2.x) |

**Timing (0–10): is there a reason to reach out now?**

| Signal | Max points | How it scores |
|---|---|---|
| Engineering hiring | 3 | Open engineering roles on the public job board ÷ engineering headcount, full at 15 per 100 engineers; or the count, full at 10, when headcount is unknown. Sales, solutions and support engineers don't count. `hiring_engineers` = Y earns full points |
| Funding | 3 | Months since the latest round in Apollo: full within 6 months, fading to 0 at 18. `recent_funding` = Y earns full points |
| Headcount growth | 2 | Apollo 12-month headcount growth, full at 30% (6-month growth × 2 if that's all Apollo has). Shrinking scores 0 |
| Recent activity | 2 | Repos pushed in the last 90 days (full at 100) and the share of repos active (full at 50%) |

**Tier:** Tier 1 = Fit ≥ 7 and Timing ≥ 6. Tier 2 = Fit ≥ 7 or Timing ≥ 6. Tier 3 = everything else.

**Play:** each signal group gets a strength (its points as a share of its maximum), and the strongest group picks the play. Ties go in the order below. If no group reaches 40%, the play is Nurture.

| Play | Driven by | Pitch angle |
|---|---|---|
| Leverage play | Headcount growth + hiring + AI adoption | "headcount up 48% in 12 months, 9 open engineering roles, already using Claude Code and Cursor → lead with Devin as capacity for the team they have." |
| Migration play | Legacy and migration | e.g. "Java-heavy, high issue backlog → lead with Devin for version upgrades and migrations." |
| Capacity play | Hiring + funding | "hiring engineers + recent funding → lead with Devin as added engineering capacity." |
| Tech debt play | Tech debt | "high open issues (12 per repo) → lead with Devin for backlog burn-down." or "4 active repos still on Node 14 → lead with Devin for version upgrades." |
| Velocity play | Recent activity | "184 repos pushed in 90 days → lead with Devin to keep many active codebases moving." |
| Nurture | Nothing strong | "no strong signal yet → monitor; revisit when hiring or funding changes." |

**Outreach draft:** the Tech debt score is Tech debt points ÷ `techDebt.maxPoints` × 100. Above `SCORING_CONFIG.outreach.minTechDebtScore` (default 60), the account gets a 3-sentence note for the CTO or VP Engineering, built from its strongest Tech debt driver (end-of-life versions, outdated dependencies or open issues):

> Looking at Acme's public GitHub repos, I noticed 4 active repos still on Node 14. Once a runtime or framework is past end of life it stops getting security patches, and the upgrade tends to stall because it touches build, test and deploy at the same time. Is that upgrade on your roadmap this year, or has it been hard to prioritize?

The draft is shown in the Outreach draft column and exported as `tech_debt_score` and `outreach_draft`. The templates are in `outreachDraft` in `scoring.js`.

Without a token, the legacy language share uses estimated languages. Add a token to score on exact bytes. For CSV rows, hiring and funding come only from the CSV, so leaving them blank caps Timing at 2 (activity), and no CSV account can reach Tier 1. Missing Apollo, job-board or AI-tool data scores 0 with the reason shown; it never subtracts.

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

1. Click **Scan** (see above), or open **Use a CSV instead** and click **Load sample**, upload a `.csv`, or paste CSV into the text box.
2. Optionally paste a GitHub personal access token (see below).
3. Click **Fetch GitHub signals**. Rows fill in as each org finishes.
4. Click any column header to sort; click again to reverse. Empty values always sort last.
5. The summary bar at the top counts Tier 1, 2 and 3 accounts. **Export to CSV** downloads the scored accounts, Tier 1 first and then by Fit + Timing. Each row includes the raw signals, how languages were computed, and the points behind both scores.

### Token and rate limits

| | Unauthenticated | With token |
| --- | --- | --- |
| Core API | 60 requests/hour per IP | 5,000 requests/hour |
| Search API | 10 requests/minute | 30 requests/minute |
| Languages | Estimated | Exact bytes |

Cost per org is 1 profile request + 1 request per 100 repos, plus 1 per non-fork repo for exact languages when a token is set, plus 1 search request. Large orgs (1,000+ repos) need a token. The dependency scan adds up to 90 `raw.githubusercontent.com` and 150 deps.dev requests per org, which do not count against these limits.

A classic token with no scopes, or a fine-grained token with public repository read access, is enough. The token is held in a JavaScript variable only: it is never written to localStorage, cookies or the URL, never logged, and only sent to `api.github.com` (not to `raw.githubusercontent.com` or deps.dev). Reloading the page clears it. Fetched results are saved in localStorage for 24 hours; the token is not.

When a limit is hit, the run stops, finished rows are kept, and the remaining rows show **Rate limited** with the reset time. Click **Fetch remaining** after the reset or after adding a token to continue; finished orgs are not fetched again. Search limits reset every minute, so the app waits those out automatically. The current remaining budget is shown under the token field.

## Run locally

Serve the folder over HTTP (opening `index.html` from disk blocks **Load sample**):

```sh
python3 -m http.server 8080
# then open http://localhost:8080
```

## Deploy to GitHub Pages

Every push to `main` runs the unit tests and then publishes the app to https://samr-gtm.github.io/devin-territory-planner/ through [`.github/workflows/pages.yml`](.github/workflows/pages.yml). Pull requests run only the tests.

One-time setup by a repo admin: go to **Settings → Pages**, set **Source** to **GitHub Actions**, then merge to `main` or run the workflow from the **Actions** tab.

To host a fork, do the same in the fork. The URL becomes `https://<owner>.github.io/<repo>/`.

## Tests

The CSV parsing and aggregation logic in `lib.js` and the scoring model in `scoring.js` have unit tests using Node's built-in test runner (Node 18+):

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
| `demo.sh` | Serves the folder and opens it scanning one account |
| `scoring.js` | `SCORING_CONFIG` weights plus Fit, Timing, tier and play rules |
| `worker/worker.js`, `worker/wrangler.toml` | Cloudflare Worker that holds the Apollo key and runs Company Search + Bulk Enrichment for Scan |
| `tests/lib.test.js` | Unit tests for `lib.js` |
| `tests/scoring.test.js` | Unit tests for `scoring.js` |
| `tests/worker.test.mjs` | Unit tests for the Worker (origins, access code, Apollo filters, field trimming) |
