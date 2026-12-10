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

## v11: board discovery and Indian platforms (29 Nov 2026)

**Companies are discovered, not guessed.** `discover.js` reads Common Crawl's public URL index for every
board address on each supported platform, recognises each as a company board, checks it live through
the same connector the daily crawl uses, and keeps boards with at least one India job in
`config/discovered.json`. The daily crawl reads that file together with `config/companies.json`.

- **Manual entries always win.** A discovered board is added only if `companies.json` has no entry with
  the same board id or API address. To keep a company off the site, add it to `companies.json` with
  `"status": "inactive"`. To rename a discovered company, add it to `companies.json` with the name you want.
- **Oracle boards** have host names that are codes (`fa-evmr-saasfaprod1…`), so they are held back as
  `"status": "needs-name"` until you add them to `companies.json` with a real company name.
- **Incremental:** `data/discover-state.json` remembers every board and when it was checked. Boards with
  India jobs are re-checked after 30 days, others after 90.
- **Schedule** (`.github/workflows/discover.yml`): monthly on the 2nd (reads Common Crawl, then checks),
  weekly on Sundays (checks known boards only), or manually with a choice of platforms and size. The run's
  **Summary** page shows, per platform: boards found, checked, with India jobs, without, empty, failing.

**Platforms**

| Platform | Discovered from | Notes |
| --- | --- | --- |
| Greenhouse, Lever, Ashby, Workable, SmartRecruiters | their board hosts | Public JSON feeds |
| Workday | `*.myworkdayjobs.com` | India filter from Workday's own facets; falls back to reading everything (checked by location) if a tenant rejects the filter |
| **Keka** (new) | `*.keka.com/careers` | `…/careers/api/jobs/default/active`, one request per company |
| **Zoho Recruit** (new) | `*.zohorecruit.in/.com/.eu` | Job list embedded in the careers page, one request per company |
| **Oracle Recruiting Cloud** (new) | `*.oraclecloud.com/…/CandidateExperience/…` | Public JSON, newest first; stops at the 30-day window |

Not included, by decision: **Darwinbox** (its job API is behind Cloudflare and refuses non-browser clients;
reading it would mean disguising the crawler), **Naukri, Instahyre, Cutshort, LinkedIn, Indeed** (terms
forbid scraping, and links would go to them rather than the company), **Adzuna** (ad-redirect links;
disabled since 20 Aug 2026). Planned next: SAP SuccessFactors, iCIMS, Freshteam.

**Ground rules:** only the public job feeds a company's own careers page uses; no logins; no getting
around bot protection; the crawler identifies itself (User-Agent with this repository); requests are
paced, and discovery checks one board at a time; every job links to the company's original posting.

**Credits.** The discovery method and the field mappings for Keka, Zoho Recruit and Oracle follow
[freehire](https://github.com/strelov1/freehire) (MIT) and
[job-board-aggregator](https://github.com/Feashliaa/job-board-aggregator) (MIT). Their code was used as a
reference; none of their data is used (freehire's data licence requires a paid plan for products offered
to others, and job-board-aggregator's datasets need permission for commercial use). Board URLs come from
[Common Crawl](https://commoncrawl.org).

**Common Crawl outages (v11.1).** The index is often overloaded. Temporary errors (429, 500, 502, 503, 504)
and dropped connections are retried with growing waits (up to a minute). If a filtered query keeps failing,
it is asked again without the filter; if a monthly archive still won't answer, it is skipped and listed under
**Common Crawl problems** in the run's Summary. An outage never stops a run: known boards are still checked,
and the next run tries the index again.

## v12: safeguards planned before the first full discovery run (30 Nov 2026)

- **Never lose a long run.** Discovery stops cleanly at a time budget (`--time-budget-min`, 240 by default,
  under GitHub's 300) and saves `data/discover-state.json` every 200 boards; the workflow commits whatever
  was saved even if the run was cut off. The next run continues where it stopped.
- **Rate limits aren't broken boards.** After 5 refusals in a row (HTTP 403/429), a platform is paused for
  the rest of the run and its remaining boards stay unchecked. Boards that errored are re-checked after
  7 days (India boards after 30, others after 90).
- **Only recent India jobs count.** A board is kept only if it has India jobs posted in the last 30 days
  (undated jobs count).
- **India filter uses whole words.** "Indiana" and "Indianapolis" no longer count as India. Unknown
  locations count as India only for Keka boards and Zoho Recruit's India region (`.zohorecruit.in`).
- **A lean site feed.** `data/jobs.json` (what the website loads) has every role we prepare people for plus
  the newest 1,500 other roles, at most 5,000 jobs; `data/jobs-all.json` has every fresh job.
- **Closed jobs leave within a week.** Jobs kept from cache for a failing company must have been seen in
  the last 7 days (each job carries `seen_at`).
- **Cut-off results are reported**, and boards are recorded as Common Crawl results stream in (no URL lists
  kept in memory).

**Alarm that doesn't depend on GitHub:** the website's `/api/jobs-health` returns 503 when the feed is more
than 36 hours old. Point a free uptime monitor at it (see the site's README).

**Taking a company off the site:** add it to `config/companies.json` with `"status": "inactive"`.

**v12.1 (30 Nov 2026):** both workflows install with `npm ci` (exactly what the lock file says, without
rewriting it) and pull with `git pull --rebase --autostash`. Before this, `npm install` rewrote the
tracked `package-lock.json` on GitHub's machine, so the pull before pushing refused to run ("cannot pull
with rebase: You have unstaged changes") and runs failed to save. An archive that rejects Common Crawl's
server-side filter (HTTP 400) is now asked without it, quietly.

## v14.1: operations, Kotak and coded titles (10 Dec 2026)

- **Operations is its own type.** Running a process (branch, fraud, KYC, settlement, custody, back office, "Operations
  Team Member", "Head of Operations") was filed as strategy, so 453 "strategy" jobs were mostly operations. Now `operations`.
  Business operations, strategy and operations, revenue and sales operations stay where they were.
- **Business roles count as strategy and business** (`bizops`): category management, growth manager, pricing.
- **Kotak keeps only the site's fields** (`"roles_only": true`): its board had 3,378 jobs, mostly branch sales, and
  took 748 of the website feed's other-role places. Any board can use the flag.
- **Each job carries its company's industry** (`ind` from companies.json), for the sector pill on the site's cards.
- **Coded titles tidied:** "Product Manager_Personal Loan_0408_1288_1111610" reads "Product Manager - Personal Loan".
- On the 10 Dec jobs: 9,617 become 6,320; the site's five fields hold 1,055 genuine roles; operations 366.

Tests: 4 new in `test/v14.test.js`. 150 pass.

## v14: companies from the master list (10 Dec 2026)

Built from the company master list (a sheet of 130 employers by domain and category, with each one's real careers
platform). Also carries v13.6, which had not been installed.

- **New boards, each checked on its live job site:** Citi, Barclays, Bank of America (BA Continuum India), Genpact,
  Gartner, JioStar, Kantar, Morningstar, Apollo and Visa's early-careers site (Workday); HSBC (Eightfold); Kotak
  Mahindra Bank (Oracle); PhonePe (SmartRecruiters `PHONEPELIMITED`, 131 Bengaluru jobs); NPCI (Zoho Recruit);
  Krafton India (Greenhouse); PriceLabs (Workable).
- **Amazon** (new `amazon` method): amazon.jobs answers its own search as JSON; India only, 100 a page, newest first.
- **ZS Associates** (new `jibe` method): iCIMS Jibe careers sites answer `/api/jobs?page=N`.
- **Myntra:** Greenhouse's API says "not found" while job-boards.greenhouse.io/myntra is live. Boards marked
  `"page": true` now read that page when the API fails. Only flagged boards do, so discovery stays one request a board.
- **97 guessed boards switched off** (`inactive`, with a note): each answered "not found" on 9 Dec because its board
  name was a guess (Zomato, Zepto, Nykaa, Dream11, Delhivery, Netflix and others). Their real careers sites are in the
  master list; most are own sites that need their own connector. PhonePe's and Razorpay's old entries are `moved`.
- Classifier: "Business Intelligence Engineer" and "BI Engineer" are analytics, not engineering.

Tests: `test/v14.test.js` (13 new). 146 pass.

## v13: lessons from open-source crawlers (9 Dec 2026)

Studied five open-source job crawlers and adopted what fits an India-only, official-API crawler:
job-board-aggregator (Feashliaa, MIT — 1M+ jobs from 20k companies), OpenJobs (Outscal, MIT — a
company dataset with hiring countries), OpenPostings (89 ATS connectors; no licence, so ideas only),
JobSpy (LinkedIn/Indeed/Naukri) and jobber.

| Change | Why | Where |
| --- | --- | --- |
| **Role sorting rewritten** — ordered rules on the title (the job's own noun wins: "Software Engineer, Finance" is engineering), then the department when the title says nothing. New roles: `consulting`, `legal`. Seniority reads level numbers ("Engineer III", "SDE 2") and "Sr."; staffing agencies get `agency: true`. Cached jobs are re-sorted every run. | 43% of jobs were "other"; on the 9 Dec feed that falls to 6%. Jobs in analytics, product, strategy and consulting: 104 → 131. | `lib/classify.js` |
| **Greenhouse departments** — one extra request per board with India jobs. | The job list has no departments without `content=true` (which sends every description). | `fetchGreenhouse` |
| **Workable feed** — Workable's hourly XML feed of every customer's postings, read as a stream, India rows only. A feed cut short is rejected whole; the last good feed's jobs are kept. | Every India job on Workable without knowing the companies. From job-board-aggregator. | `lib/workablefeed.js`, `workable_feed` in companies.json |
| **Parallel scraping** — several companies per platform at a time (`CONCURRENCY`); each scrape keeps its own diagnostics (AsyncLocalStorage). | Thousands of discovered boards must fit the daily run. | `crawler.js` |
| **Discovery throughput** — platforms probed side by side; each starts at one board at a time and ramps up while it answers (drops back on a refusal); the probe budget is shared in turns between platforms; default budget 8,000. Workable left to its feed. | ~16,000 boards found, ~3,000 checked — nearly all Ashby, because boards were checked one at a time in platform order. | `discover.js`, `lib/pool.js` |
| **Seed boards** — 384 job boards of companies OpenJobs lists as hiring in India, checked first. Kept only if they have recent India jobs. | Spend probes where India jobs are likely. | `config/seeds.json` (MIT notice: `config/seeds.LICENSE-openjobs.txt`) |
| **Dead boards parked** — after 5 "not found" runs in a row a board is tried weekly, and listed under "Parked boards" in the run summary. | 129 entries in companies.json (Swiggy, Zomato, PhonePe, Zerodha…) have never answered: their slugs were guesses. | `isParked` |
| **Cloudflare bot checks named** — a challenge page is reported as such, not as a bare 403. | Workday began challenging GitHub-hosted runners in Nov 2026 (job-board-aggregator's notes). | `noteChallenge` |

Not adopted: LinkedIn, Indeed and Naukri scraping (JobSpy). They are not public APIs, sit behind bot
protection that blocks datacenter IPs (GitHub runners), and their listings would break the site's
"straight from company career pages" promise.

### v13.1 (9 Dec 2026): major employers

Found the real job boards of major employers and added them to companies.json (marked `"added": "2026-12-09"`):
Swiggy, Whatfix, ServiceNow, Uber, Canva, Shopify, Rebel Foods (SmartRecruiters); PayPal, NVIDIA, BlackRock, Deutsche
Bank, Fractal, Adobe, Salesforce, Intel, Mastercard, GE, CrowdStrike, Walmart Global Tech, HPE, Philips, MiQ (Workday);
Goldman Sachs, JPMorgan Chase (Oracle); Myntra, Postman, IMC, Zeta Global, Truecaller (Greenhouse); Zeta, Paytm
Payments Services, Nium, Fam, Mindtickle (Lever); Tiger Analytics, Cars24 (Workable); Snowflake, Supabase, Substack
(Ashby); Setu (Zoho Recruit). The 22 old entries for these companies, on the wrong platform, are now `"moved"`.
Employers still out of reach are listed under `_needs_new_connector`. Weekday AI, Pavago and Cynet Corp are flagged as
recruiting agencies (`agency: true`).

Also: Visa (Workday; its SmartRecruiters page is empty), BNY (Oracle). The Eightfold connector now pages correctly and
falls back to Eightfold's newer `pcsx` API, which American Express moved to (its old API answered 404 for 8 runs); every
Eightfold job's location is checked for India.

Product and finance majors: Coupang (Greenhouse), Morgan Stanley (Workday and Eightfold), Microsoft and Qualcomm
(Eightfold). McKinsey runs its own careers site: listed under `_needs_new_connector`.

New connectors: **Phenom** (`phenom` in companies.json: `{n, host, site}`), which reads the job list each Phenom search
page embeds (United Airlines, BCG); **Avature** (`avature`: `{n, s: "host/jobs/SearchJobs/India"}`), which reads the
search result pages (Bain). Expedia moved to Workday (wd108 and wd5). Research-and-data and knowledge-analyst roles
count as analytics. Consulting: Accenture and Alvarez & Marsal (Workday), Roland Berger (SmartRecruiters).

v13.6 (first run results): Phenom falls back to the full job list when a site returns nothing for location=India
(United Airlines); Avature asks for 50 jobs a page (Bain returned only 10); 15 entries that returned no India jobs or
an error on 9 Dec are switched off with the reason in `notes`; test logging silenced (it made test runs fail at random).
