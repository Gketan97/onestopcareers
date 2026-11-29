# crawler/

The job data pipeline for OneStopCareers. Merged into this repo from a
standalone `jobscout-date` repo on 2026-08-23 — see the design doc
(`docs/DESIGN_DOC.md`, "repo merge" entry) for why, and the cutover
checklist for what still needs to happen before this becomes the live
data source.

## What it does

Pulls job listings directly from each company's own ATS (Greenhouse,
Lever, Ashby, Workable, SmartRecruiters, Eightfold, Workday) — no
scraping, no HTML parsing, all official public APIs. Classifies by
India-relevance, dedupes, drops anything older than 30 days, writes
`data/jobs.json` / `data/meta.json` / `data/state.json`.

Runs daily via `.github/workflows/crawl.yml` **at the repo root** (GitHub
only discovers workflows there, not in subdirectories) — that workflow
sets `working-directory: crawler` for every step, so it behaves as if it
lived here even though the YAML file itself can't.

## Running it locally

```bash
cd crawler
npm install
npm run crawl              # incremental (skips companies scraped <23h ago)
node crawler.js --force    # full re-scrape of everyone
node crawler.js --new-only # only companies never scraped before
```

No secrets are required to run — Adzuna and JSearch are currently
disabled (see the v8/v9 changelog at the top of `crawler.js`), and the
Google Sheet manual-entry step skips gracefully if `GSHEET_CSV_URL` isn't
set.

## Files

- `crawler.js` — the whole pipeline, one file
- `config/companies.json` — the company registry (single source of truth — add companies here, not in code)
- `config/pipeline.json` — backlog of companies not yet onboarded (needs ATS/slug research before they can move to `companies.json`)
- `data/` — output, committed back by the GitHub Action after each run

## This does NOT run automatically as part of the frontend build

`npm run build` at the repo root only builds the Vite frontend in `src/`.
This crawler runs on its own schedule, completely independent of any
frontend deploy — pushing frontend changes does not trigger a crawl, and
a crawl completing does not trigger a frontend deploy (the frontend reads
`data/jobs.json` from a CDN, not from a local build-time import).

## v10: diagnosis, run health and connector fixes (29 Nov 2026)

**Every company now gets an outcome** in `data/state.json` and the run summary:

| Outcome | Meaning | What to do |
| --- | --- | --- |
| `ok` | India jobs found | Nothing |
| `filtered` | The platform returned jobs, none in India | Nothing, or remove the company if it never hires in India |
| `empty` | The platform answered with no jobs | Usually fine; check the board if it stays empty for weeks |
| `error` | The request failed (reason recorded, e.g. `HTTP 404`) | A wrong board ID or a moved board: fix it in `config/companies.json` |

Before v10, failed requests were recorded as `empty`, so broken connectors and wrong IDs were invisible.

**Diagnose mode** — *Actions → JobScout Crawler → Run workflow → mode: diagnose*. Checks every company, writes a
report to the run's **Summary** page (and `data/diagnosis.json`, downloadable from the run), and changes no data.
Locally: `npm run diagnose`.

**Run health** — each run writes `data/run-report.json`. A run is unhealthy when every company on a platform fails,
or the job count falls below half of the last run. Unhealthy runs fail the workflow's last step, so GitHub emails
the repository owner. If the count collapses, the last good `jobs.json` is kept instead of publishing the collapsed
one. A company whose request fails keeps its previous jobs (they still age out after 30 days).

**Connector fixes**

- **Ashby** read fields the API doesn’t return (`jobPostings`, `locationName`, `publishedDate`); now reads the
  documented `jobs[]`, `location`, `secondaryLocations`, `publishedAt`, and skips unlisted roles.
- **Workable** sent GET to an endpoint that only accepts POST; now uses the public widget API
  (`apply.workable.com/api/v1/widget/accounts/{account}`).
- **Workday** crashed on text dates (“Posted 3 Days Ago” → “Invalid time value”); now parses them, finds the
  India location filter from Workday’s own facets instead of guessing, and builds links from the board’s host and
  site name.
- **SmartRecruiters** falls back to all postings, filtered by country, if the India filter returns nothing.

**Tests** — `npm test` (Node’s built-in runner, sample responses, no network). They also run before every crawl.
