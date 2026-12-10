/**
 * JobScout India — Crawler v10
 * ============================
 * Reads company list from config/companies.json — no hardcoded arrays.
 * Writes data/jobs.json, data/meta.json, data/state.json.
 *
 * Run modes:
 *   node crawler.js --diagnose   → Check every company and write data/diagnosis.json; changes no data
 *   node crawler.js              → Full run (respects 24h cooldown per company)
 *   node crawler.js --force      → Force full re-scrape of all companies
 *   node crawler.js --new-only   → Only scrape companies not yet in state.json
 *
 * Sources supported:
 *   greenhouse | lever | ashby | workable | smartrecruiters | eightfold | workday
 *   | adzuna_mnc | adzuna_city | adzuna_keyword | jsearch
 *
 * v9 changes (repo merge, 2026-08-23 — see onestopcareers design doc §6):
 *   - This file, config/, and data/ moved from a standalone `jobscout-date`
 *     repo into `crawler/` inside the onestopcareers monorepo, by explicit
 *     decision after weighing separate-vs-merged (see design doc for the
 *     tradeoff discussion — the short version: shared ATS-API knowledge
 *     with netlify/functions/job-description.js was judged worth the
 *     coupling risk of one repo, one deploy surface).
 *   - GitHub Actions workflow moved to the repo root (`.github/workflows/`
 *     only triggers from there, not from a subdirectory) with
 *     `working-directory: crawler` added to every step.
 *   - IMPORTANT: the frontend's CDN read URL (`fetchJobs.ts`) has NOT been
 *     repointed to this new location yet — see the cutover checklist in
 *     the design doc. Flipping it before this crawler has successfully
 *     run once in its new home would break the live site (reading a
 *     jobs.json that doesn't exist yet at the new path).
 *
 * v8 changes (audit findings, see onestop-jobs design doc §6 for the full
 * writeup):
 *   - Fixed version drift: header/User-Agent said v7 in most places but
 *     fetchGoogleSheet's User-Agent said "JobScout/8.0" — now consistent.
 *   - Removed dead `byMethod` stats variable (computed, never read/written).
 *   - Added a consecutive-error warning so a permanently broken company
 *     (bad slug, dead ATS board) shows up loudly in run logs instead of
 *     silently failing forever — recordState() already tracked the counter,
 *     nothing consumed it.
 *   - New: adzuna_keyword source — keyword-based Adzuna search (e.g. "data
 *     analyst", "business analyst") per city, since Adzuna has no dedicated
 *     analytics category tag, only broad buckets (it-jobs, engineering-jobs
 *     etc). This is the fastest way to get more analytics-role coverage —
 *     zero new signup, reuses the Adzuna credentials already in place.
 *   - New: jsearch source (optional, off unless JSEARCH_KEY is set) — wraps
 *     Google for Jobs via OpenWeb Ninja's JSearch API, which aggregates
 *     LinkedIn/Indeed/Glassdoor/etc. There is no official Google Jobs API;
 *     this is the verified third-party path. Free tier is 200 requests/
 *     month, so this runs on a weekly cadence, not the daily 23h TTL the
 *     rest of the pipeline uses — see JSEARCH_TTL_MS.
 *
 * India Classification (5 layers):
 *   L1 — Explicit India city/state in location → KEEP
 *   L2 — Explicit non-India city/country       → DROP
 *   L3 — Blank/remote + T1/T2 company          → KEEP
 *   L4 — Blank/remote + T3/T4 company          → DROP
 *   L5 — Source is 100% India (SR/EF/WD/AZ)   → KEEP
 */

import nodeFetch from 'node-fetch';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { detectFn, detectSeniority, isAgency } from './lib/classify.js';
import { mapPool } from './lib/pool.js';
import { fetchWorkableFeed } from './lib/workablefeed.js';

// Network access goes through httpFetch so tests can substitute recorded responses.
let httpFetch = nodeFetch;
export function __setFetch(fn) { httpFetch = fn; }

// ── ARGS ──────────────────────────────────────────────────────────────────────
const DIAGNOSE = process.argv.includes('--diagnose');
// Diagnose mode checks every company (ignoring the 23h cooldown) and writes a report,
// without changing jobs.json, meta.json or state.json.
const FORCE    = process.argv.includes('--force') || DIAGNOSE;
const NEW_ONLY = process.argv.includes('--new-only');

// ── DIAGNOSTICS ───────────────────────────────────────────────────────────────
// Every company scrape records what actually happened, so "no jobs" can be told
// apart from "broken": HTTP status of each request, network errors, and how many
// postings the platform returned before the India filter.
// v13: each scrape keeps its own record (AsyncLocalStorage), so companies can be scraped in parallel.
let globalDiag = null;
const diagStore = new AsyncLocalStorage();
const newDiag = () => ({ requests: 0, http: [], errors: [], received: 0, challenged: false });
const cur = () => diagStore.getStore() ?? globalDiag;
export function beginDiag() {
  globalDiag = newDiag();
  return globalDiag;
}
export function endDiag() {
  const d = globalDiag;
  globalDiag = null;
  return d;
}
/** Runs fn with its own diagnostic record. Resolves to { value, diag } or { error, diag }; never throws. */
export async function withDiag(fn) {
  const diag = newDiag();
  try {
    const value = await diagStore.run(diag, fn);
    return { value, diag };
  } catch (error) {
    return { error, diag };
  }
}
function noteHttp(status) {
  const d = cur();
  if (d) { d.requests += 1; d.http.push(status); }
}
function noteError(message) {
  const d = cur();
  if (d) d.errors.push(message);
}
/** Workday (and others behind Cloudflare) answer bots with a challenge page, not the API. */
function noteChallenge(r) {
  const d = cur();
  const h = r?.headers?.get?.('cf-mitigated');
  if (d && h && String(h).toLowerCase() === 'challenge') d.challenged = true;
}
/** A fallback that recovered from a failed request clears that failure from the record. */
function forgetFailures() {
  const d = cur();
  if (d) d.http = d.http.filter(s => s < 400);
}
/** Call with the number of postings a platform returned, before any filtering. */
function noteReceived(n) {
  const d = cur();
  if (d) d.received += n;
}

/**
 * ok        — India jobs found
 * filtered  — the platform returned jobs, but none are in India
 * empty     — the platform answered, with no jobs at all
 * error     — the request failed (bad company ID, moved board, broken connector, network)
 */
export function classifyOutcome(diag, kept) {
  if (kept > 0) return { status: 'ok', reason: null };
  if (diag.challenged) return { status: 'error', reason: 'blocked by a Cloudflare bot check (the platform refuses this runner)' };
  // A 429 ("too many requests") followed by a successful retry is not a failure.
  const httpFail = diag.http.find(s => s >= 400 && s !== 429);
  if (httpFail) return { status: 'error', reason: `HTTP ${httpFail}` };
  if (diag.http.length && diag.http.every(s => s === 429)) return { status: 'error', reason: 'rate limited (HTTP 429)' };
  if (diag.errors.length && diag.http.length === 0) return { status: 'error', reason: diag.errors[0] };
  if (diag.received > 0) return { status: 'filtered', reason: `${diag.received} jobs, none in India` };
  return { status: 'empty', reason: null };
}

// ── SECRETS ───────────────────────────────────────────────────────────────────
const ADZUNA_ID   = process.env.ADZUNA_APP_ID  || '';
const ADZUNA_KEY  = process.env.ADZUNA_APP_KEY || '';
const JSEARCH_KEY = process.env.JSEARCH_KEY    || '';

// ── CONFIG PATHS ──────────────────────────────────────────────────────────────
const ROOT         = process.cwd();
const COMPANIES_F  = path.join(ROOT, 'config', 'companies.json');
const STATE_F      = path.join(ROOT, 'data',   'state.json');
const JOBS_F       = path.join(ROOT, 'data',   'jobs.json');
const META_F       = path.join(ROOT, 'data',   'meta.json');
// v12: jobs.json is the lean feed the website loads; jobs-all.json keeps every fresh job.
const ALL_F        = path.join(ROOT, 'data',   'jobs-all.json');

// How long before we re-scrape a company (23h — gives buffer for daily 6am IST run)
const SCRAPE_TTL_MS = 23 * 60 * 60 * 1000;

/**
 * How many companies of each platform are scraped at the same time (v13). Polite numbers, well below
 * what job-board-aggregator runs daily (30 for Greenhouse/Lever, 5 for Ashby); a 429 still backs off.
 */
export const CONCURRENCY = {
  greenhouse: 8, lever: 8, ashby: 4, workable: 3, smartrecruiters: 4, eightfold: 2,
  workday: 3, keka: 4, zohorecruit: 3, oracle: 2, phenom: 1, avature: 1, amazon: 1, jibe: 1, workable_feed: 1,
};
// jsearch runs weekly, not daily — its free tier is 200 requests/month,
// which a daily 23h TTL would blow through in under two weeks at even a
// handful of queries. See fetchJSearch below.
const JSEARCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A company failing this many runs in a row almost always means a dead
// slug or a moved ATS board, not a transient network blip — surface it
// loudly instead of retrying forever with no one noticing.
const CONSECUTIVE_ERROR_WARN_THRESHOLD = 5;

// ── LOAD CONFIG ───────────────────────────────────────────────────────────────
const DISCOVERED_F = path.join(ROOT, 'config', 'discovered.json');

/**
 * Manual companies.json plus boards found by discover.js. Manual entries always win: a discovered
 * board is added only when no manual entry has the same id (active or not), so marking a company
 * `"status": "inactive"` in companies.json keeps it off even if discovery finds it again.
 */
export function mergeDiscovered(config, discovered) {
  const merged = { ...config };
  for (const [method, boards] of Object.entries(discovered?.platforms || {})) {
    const manual = Array.isArray(config[method]) ? config[method] : [];
    // A company can be identified by its board id, its API address or its host: any match counts.
    const ids = (c) => [c.s, c.api_base, c.host].filter(Boolean).map((v) => String(v).toLowerCase());
    const known = new Set(manual.flatMap(ids));
    const extra = boards.filter((b) => !ids(b).some((id) => known.has(id)));
    merged[method] = [...manual, ...extra];
  }
  return merged;
}

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const CONFIG = mergeDiscovered(readJSON(COMPANIES_F, {}), readJSON(DISCOVERED_F, null));

// ── LOAD + SAVE STATE ─────────────────────────────────────────────────────────
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_F, 'utf8'));
  } catch {
    return { last_full_run: null, last_run_count: 0, companies: {} };
  }
}

function saveState(state) {
  const dir = path.dirname(STATE_F);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(STATE_F, JSON.stringify(state, null, 2));
}

function stateKey(method, slug) {
  return `${method}:${slug}`;
}

/**
 * A board that has answered "not found" run after run is parked: tried once a week instead of daily
 * (v13). Job-board-aggregator keeps a dead-slug cache for the same reason. A parked board that comes
 * back is scraped normally again; --force and --diagnose still try every board.
 */
export const ROLES_ONLY_FNS = new Set(['data', 'product', 'bizops', 'consulting']);
export const PARK_AFTER = 5;
export const PARKED_RETRY_DAYS = 7;
export function isParked(entry) {
  return (entry?.consecutive_errors || 0) >= PARK_AFTER && /HTTP (404|410|422)|ENOTFOUND/.test(entry.error || '');
}

function shouldScrape(state, method, slug, ttlMs = SCRAPE_TTL_MS) {
  if (FORCE) return true;
  const key = stateKey(method, slug);
  const entry = state.companies[key];
  if (!entry) return true;                                   // Never scraped
  if (NEW_ONLY) return false;                               // --new-only: skip already-known companies
  const age = Date.now() - new Date(entry.last_scraped).getTime();
  if (isParked(entry)) return age > PARKED_RETRY_DAYS * 86400000;
  return age > ttlMs;                                       // Re-scrape if stale
}

function recordState(state, method, slug, count, error = null, outcome = null) {
  const key = stateKey(method, slug);
  const prev = state.companies[key] || {};
  const status = outcome?.status || (error ? 'error' : count === 0 ? 'empty' : 'ok');
  const reason = error || outcome?.reason || null;
  const consecutive_errors = status === 'error' ? (prev.consecutive_errors || 0) + 1 : 0;
  state.companies[key] = {
    last_scraped: new Date().toISOString(),
    last_count: count,
    status,
    error: status === 'error' ? reason : null,
    note: status === 'filtered' ? reason : undefined,
    received: outcome?.received,
    consecutive_errors,
  };
  if (consecutive_errors === CONSECUTIVE_ERROR_WARN_THRESHOLD) {
    console.log(`  🚨 ${key} has failed ${consecutive_errors} runs in a row — likely a dead slug or moved ATS board. Check companies.json.`);
  }
}

// ── INDIA CLASSIFICATION ──────────────────────────────────────────────────────
const INDIA_CITIES = [
  'bengaluru','bangalore','mumbai','bombay','delhi','new delhi','gurugram',
  'gurgaon','noida','hyderabad','secunderabad','pune','pimpri','chennai',
  'madras','kolkata','calcutta','ahmedabad','jaipur','surat','lucknow',
  'kochi','cochin','chandigarh','nagpur','bhubaneswar','indore','coimbatore',
  'vadodara','thiruvananthapuram','mysuru','mysore','visakhapatnam','vizag',
];

const INDIA_STATES = [
  'karnataka','maharashtra','telangana','andhra pradesh','tamil nadu',
  'gujarat','rajasthan','uttar pradesh','west bengal','kerala','haryana',
  'punjab','madhya pradesh','odisha','jharkhand','bihar','assam',
];

const NON_INDIA = [
  'united states','usa','u.s.a','new york','san francisco','los angeles',
  'seattle','austin','boston','chicago','denver','atlanta','miami',
  'washington dc','new jersey','california','texas','florida','illinois',
  'london','uk','united kingdom','england','germany','berlin','munich',
  'france','paris','netherlands','amsterdam','sweden','stockholm',
  'canada','toronto','vancouver','montreal','australia','sydney','melbourne',
  'singapore','dubai','uae','japan','tokyo','china','beijing','shanghai',
  'ireland','dublin','spain','madrid','poland','warsaw','czech republic',
  'hungary','romania','ukraine','israel','tel aviv','brazil','mexico',
];

/** `term` appears in `text` as a whole word (no letter on either side). */
export const PRESERVE_DAYS = 7;

/**
 * The lean feed the website loads: every role we prepare people for, plus the newest other roles,
 * newest first, capped — so pages stay fast however much discovery finds (v12).
 */
export const SITE_FEED = { otherRoles: 1500, total: 5000 };
/**
 * Roles the website has a filter for (src/features/jobs/types.ts; data shows as Analytics, bizops as
 * Strategy). v13 sorts many more jobs into engineering, sales and so on: those count as "other roles"
 * for the cap, as they did when they were filed under "other".
 */
export const SITE_ROLES = new Set(['product', 'design', 'data', 'analytics', 'bizops', 'strategy', 'consulting', 'marketing']);
export function siteFeed(jobs, limits = SITE_FEED) {
  const newest = [...jobs].sort((a, b) => String(b.posted_at || '').localeCompare(String(a.posted_at || '')));
  let others = 0;
  const out = [];
  for (const j of newest) {
    if (out.length >= limits.total) break;
    if (!SITE_ROLES.has(j.fn)) {
      if (others >= limits.otherRoles) continue;
      others += 1;
    }
    out.push(j);
  }
  return out;
}

export function hasWord(text, term) {
  if (!text.includes(term)) return false;
  const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z])${esc}([^a-z]|$)`).test(text);
}

// L5 sources — always India, no classification needed
const TRUSTED_INDIA_SOURCES = new Set(['smartrecruiters','eightfold','workday','adzuna_mnc','adzuna_city']);

function classifyIndia(location, tier, src) {
  if (TRUSTED_INDIA_SOURCES.has(src)) return 'india';
  const loc = (location || '').toLowerCase().trim();
  // Whole words only: "India" and "Pune" match, "Indiana" and "Indianapolis" don't (v12).
  if (hasWord(loc, 'india') || loc === 'in') return 'india';
  if (INDIA_CITIES.some(c => hasWord(loc, c))) return 'india';
  if (INDIA_STATES.some(s => hasWord(loc, s))) return 'india';
  if (NON_INDIA.some(c => hasWord(loc, c))) return 'skip';
  if (!loc || ['remote','global','worldwide','anywhere'].includes(loc)) {
    return (tier === 1 || tier === 2) ? 'india' : 'skip';
  }
  if (tier === 3 || tier === 4) return 'skip';
  return 'india';
}

function detectCity(loc) {
  const l = (loc || '').toLowerCase();
  if (l.includes('bengaluru') || l.includes('bangalore'))               return 'Bengaluru';
  if (l.includes('mumbai')    || l.includes('bombay'))                  return 'Mumbai';
  if (l.includes('delhi')     || l.includes('gurugram') || l.includes('gurgaon') || l.includes('noida')) return 'Delhi NCR';
  if (l.includes('hyderabad') || l.includes('secunderabad'))            return 'Hyderabad';
  if (l.includes('pune')      || l.includes('pimpri'))                  return 'Pune';
  if (l.includes('chennai')   || l.includes('madras'))                  return 'Chennai';
  if (l.includes('kolkata')   || l.includes('calcutta'))                return 'Kolkata';
  if (l.includes('ahmedabad'))                                          return 'Ahmedabad';
  if (l.includes('remote'))                                             return 'Remote';
  return 'India';
}

function detectMode(loc) {
  const l = (loc || '').toLowerCase();
  if (l.includes('remote')) return 'remote';
  if (l.includes('hybrid')) return 'hybrid';
  return 'onsite';
}

// detectSeniority and detectFn live in lib/classify.js (v13).

// ── HTTP HELPERS ──────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchJSON(url, options = {}, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const r = await httpFetch(url, {
        headers: {
          'User-Agent': 'JobScout/9.0 (github.com/Gketan97/onestopcareers)',
          ...options.headers,
        },
        signal: AbortSignal.timeout(15000),
        ...options,
      });
      noteHttp(r.status);
      if (r.status === 429) {
        const wait = 2 ** i * 2000;
        console.log(`  ⏳ Rate limited on ${url.split('?')[0]}, waiting ${wait/1000}s...`);
        await sleep(wait);
        continue;
      }
      if (!r.ok) {
        noteChallenge(r);
        console.log(`  ⚠️  HTTP ${r.status} on ${url.split('?')[0]}`);
        return null;
      }
      return await r.json();
    } catch (e) {
      noteError(e.message);
      console.log(`  ✗ Fetch error (attempt ${i + 1}): ${e.message}`);
      if (i < retries - 1) await sleep(2 ** i * 1000);
    }
  }
  return null;
}

// Text/HTML variant (Zoho Recruit embeds its job list in the careers page)
async function fetchText(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const r = await httpFetch(url, {
        headers: { 'User-Agent': 'JobScout/10 (github.com/Gketan97/onestopcareers)', Accept: 'text/html' },
        signal: AbortSignal.timeout(15000),
      });
      noteHttp(r.status);
      if (r.status === 429) { await sleep(2 ** i * 2000); continue; }
      if (!r.ok) { noteChallenge(r); return null; }
      return await r.text();
    } catch (e) {
      noteError(e.message);
      if (i < retries - 1) await sleep(2 ** i * 1000);
    }
  }
  return null;
}

// POST variant for Workday
async function postJSON(url, body, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const r = await httpFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'JobScout/9.0',
          'Accept': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      noteHttp(r.status);
      if (r.status === 429) {
        await sleep(2 ** i * 2000);
        continue;
      }
      if (!r.ok) {
        noteChallenge(r);
        console.log(`  ⚠️  HTTP ${r.status} POST ${url.split('?')[0]}`);
        return null;
      }
      return await r.json();
    } catch (e) {
      noteError(e.message);
      console.log(`  ✗ POST error (attempt ${i + 1}): ${e.message}`);
      if (i < retries - 1) await sleep(2 ** i * 1000);
    }
  }
  return null;
}

// ── JOB FACTORY ───────────────────────────────────────────────────────────────
function makeJob(fields) {
  return {
    id:        fields.id,
    title:     tidyCodedTitle(fields.title || ''),
    company:   (fields.company || '').trim(),
    location:  (fields.location || '').trim(),
    city:      fields.city || detectCity(fields.location || ''),
    mode:      fields.mode || detectMode(fields.location || ''),
    country:   'India',
    fn:        fields.fn || detectFn(fields.title || '', fields.dept || ''),
    tier:      fields.tier || 2,
    seniority: fields.seniority || detectSeniority(fields.title || ''),
    dept:      (fields.dept || '').trim(),
    url:       fields.url || '',
    color:     fields.color || '#6366f1',
    posted_at: fields.posted_at || '',
    src:       fields.src || 'other',
    ...(isAgency(fields.company) ? { agency: true } : {}),
    ...(fields.via ? { via: fields.via } : {}),
  };
}

/** v14.1: "Product Manager_Personal Loan_0408_1288_1111610" → "Product Manager - Personal Loan" (Kotak's codes). */
export function tidyCodedTitle(title) {
  const t = String(title).trim();
  if (!t.includes('_')) return t;
  const parts = t.split('_').map(p => p.trim()).filter(p => p && !/^\d+$/.test(p));
  return parts.join(' - ');
}

function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

// ── FETCHERS ──────────────────────────────────────────────────────────────────

async function fetchGreenhouse(co) {
  const d = await fetchJSON(`https://boards-api.greenhouse.io/v1/boards/${co.s}/jobs?content=false`);
  // v14: some boards (Myntra on 9 Dec) answer "not found" on the API while their job-boards page is live.
  // Only boards marked "page": true in companies.json read the page, so discovery's probes stay one request each.
  if (!d) return co.page ? fetchGreenhousePage(co) : [];
  noteReceived((d.jobs || []).length);
  const jobs = [];
  for (const j of (d.jobs || [])) {
    const loc = j.location?.name || '';
    if (classifyIndia(loc, co.t, 'greenhouse') === 'skip') continue;
    jobs.push(makeJob({
      id:        `gh-${j.id}`,
      title:     j.title,
      company:   co.n,
      location:  loc,
      dept:      j.departments?.[0]?.name || '',
      url:       `https://boards.greenhouse.io/${co.s}/jobs/${j.id}`,
      color:     co.c,
      tier:      co.t,
      posted_at: j.updated_at ? j.updated_at.slice(0, 10) : '',
      src:       'greenhouse',
    }));
  }
  // The job list has no departments (they need content=true, which also sends every description).
  // One small request fills them in, and the department sharpens the role (v13).
  if (jobs.length) {
    const depts = greenhouseDepartments(await fetchJSON(`https://boards-api.greenhouse.io/v1/boards/${co.s}/departments`, {}, 1));
    for (const job of jobs) {
      const dept = depts.get(job.id.slice(3));
      if (dept && !job.dept) Object.assign(job, { dept, fn: detectFn(job.title, dept) });
    }
  }
  await sleep(150);
  return jobs;
}

/** v14: read Greenhouse's newer job-boards page, which carries its jobs as JSON ("jobPosts"), page by page. */
async function fetchGreenhousePage(co) {
  const jobs = [];
  for (let page = 1; page <= 20; page++) {
    const html = await fetchText(`https://job-boards.greenhouse.io/${co.s}?page=${page}`, 1);
    const { posts, totalPages } = greenhousePagePosts(html);
    if (!posts.length) { if (page === 1 && html) noteError('no jobs found on the job-boards page'); break; }
    noteReceived(posts.length);
    for (const j of posts) {
      const job = greenhousePageJob(co, j);
      if (job && !jobs.some(x => x.id === job.id)) jobs.push(job);
    }
    if (!totalPages || page >= totalPages) break;
    await sleep(300);
  }
  return jobs;
}

export function greenhousePagePosts(html) {
  const block = jsonAfter(html, 'jobPosts');
  const posts = Array.isArray(block?.data) ? block.data : Array.isArray(block?.jobs) ? block.jobs : [];
  return { posts, totalPages: Number(block?.total_pages || block?.totalPages || 0) };
}

export function greenhousePageJob(co, j) {
  if (!j?.id || !j?.title) return null;
  const loc = typeof j.location === 'string' ? j.location : j.location?.name || '';
  if (classifyIndia(loc, co.t, 'greenhouse') === 'skip') return null;
  const when = j.published_at || j.updated_at || j.first_published || '';
  return makeJob({
    id: `gh-${j.id}`, title: j.title, company: co.n, location: loc,
    dept: (typeof j.department === 'string' ? j.department : j.department?.name) || '',
    url: j.absolute_url || `https://job-boards.greenhouse.io/${co.s}/jobs/${j.id}`,
    color: co.c, tier: co.t, posted_at: String(when).slice(0, 10), src: 'greenhouse',
  });
}

/** Greenhouse /departments → Map(job id → department name), the most specific department winning. */
export function greenhouseDepartments(d) {
  const out = new Map();
  const list = Array.isArray(d?.departments) ? d.departments : [];
  const leafFirst = [...list].sort((a, b) => (a.child_ids?.length ? 1 : 0) - (b.child_ids?.length ? 1 : 0));
  for (const dep of leafFirst) {
    for (const j of dep.jobs || []) if (dep.name && dep.name !== 'No Department' && !out.has(String(j.id))) out.set(String(j.id), dep.name);
  }
  return out;
}

async function fetchLever(co) {
  const d = await fetchJSON(`https://api.lever.co/v0/postings/${co.s}?mode=json`);
  if (!d || !Array.isArray(d)) return [];
  noteReceived(d.length);
  const jobs = [];
  for (const j of d) {
    const loc = j.categories?.location || j.workplaceType || '';
    if (classifyIndia(loc, co.t, 'lever') === 'skip') continue;
    jobs.push(makeJob({
      id:        `lv-${j.id}`,
      title:     j.text,
      company:   co.n,
      location:  loc,
      dept:      j.categories?.department || j.categories?.team || '',
      url:       j.hostedUrl || `https://jobs.lever.co/${co.s}/${j.id}`,
      color:     co.c,
      tier:      co.t,
      posted_at: j.createdAt ? new Date(j.createdAt).toISOString().slice(0, 10) : '',
      src:       'lever',
    }));
  }
  await sleep(150);
  return jobs;
}

/**
 * Ashby public posting API — https://developers.ashbyhq.com/docs/public-job-posting-api
 * GET api.ashbyhq.com/posting-api/job-board/{board} returns { apiVersion, jobs: [...] } in one
 * response (no paging). Each job has title, location, secondaryLocations, department, team,
 * isListed, isRemote, publishedAt and jobUrl.
 * (Before v10 this read `jobPostings` / `locationName` / `publishedDate`, which the API does not
 * return — so every Ashby company came back empty.)
 */
export function ashbyLocations(j) {
  const extra = (j.secondaryLocations || []).map(l => (typeof l === 'string' ? l : l?.location)).filter(Boolean);
  return [j.location, ...extra].filter(Boolean);
}

async function fetchAshby(co) {
  const d = await fetchJSON(`https://api.ashbyhq.com/posting-api/job-board/${co.s}`);
  if (!d) return [];
  const list = (d.jobs || []).filter(j => j.isListed !== false);
  noteReceived(list.length);
  const jobs = [];
  for (const j of list) {
    // A role listed in several places counts as India if any of its locations is in India.
    const locs = ashbyLocations(j);
    const loc = locs.find(l => classifyIndia(l, co.t, 'ashby') !== 'skip')
      ?? (locs.length === 0 && classifyIndia('', co.t, 'ashby') !== 'skip' ? '' : null);
    if (loc === null || loc === undefined) continue;
    jobs.push(makeJob({
      id:        `ab-${j.id}`,
      title:     j.title,
      company:   co.n,
      location:  loc,
      mode:      j.isRemote ? 'remote' : undefined,
      dept:      j.department || j.team || '',
      url:       j.jobUrl || `https://jobs.ashbyhq.com/${co.s}/${j.id}`,
      color:     co.c,
      tier:      co.t,
      posted_at: j.publishedAt ? String(j.publishedAt).slice(0, 10) : '',
      src:       'ashby',
    }));
  }
  await sleep(150);
  return jobs;
}

/**
 * Workable public widget API — GET apply.workable.com/api/v1/widget/accounts/{account}
 * returns { name, jobs: [...] } in one response. Each job has title, shortcode, department,
 * city/state/country and locations[], published_on, url and shortlink.
 * (Before v10 this sent GET to /api/v3/accounts/{account}/jobs, which only accepts POST —
 * so every Workable company came back empty.)
 */
export function workableLocations(j) {
  const fromList = (j.locations || [])
    .filter(l => !l.hidden)
    .map(l => [l.city, l.region, l.country].filter(Boolean).join(', '));
  const single = [j.city, j.state, j.country].filter(Boolean).join(', ');
  return [...fromList, single].filter(Boolean);
}

async function fetchWorkable(co) {
  const d = await fetchJSON(`https://apply.workable.com/api/v1/widget/accounts/${co.s}`);
  if (!d) return [];
  const list = d.jobs || [];
  noteReceived(list.length);
  const jobs = [];
  for (const j of list) {
    const loc = workableLocations(j).find(l => classifyIndia(l, co.t, 'workable') !== 'skip');
    if (loc === undefined) continue;
    jobs.push(makeJob({
      id:        `wk-${j.shortcode || j.code || hashStr(co.n + j.title)}`,
      title:     j.title,
      company:   co.n,
      location:  loc,
      mode:      j.telecommuting ? 'remote' : undefined,
      dept:      j.department || '',
      url:       j.url || j.shortlink || `https://apply.workable.com/${co.s}/j/${j.shortcode}`,
      color:     co.c,
      tier:      co.t,
      posted_at: (j.published_on || j.created_at || '').slice(0, 10),
      src:       'workable',
    }));
  }
  await sleep(300);
  return jobs;
}

/**
 * SmartRecruiters public Posting API. We ask for India postings with country=in; if a company's
 * board returns nothing that way, we fetch all postings once and keep those whose location
 * country is India — so a filter mismatch can't silently empty a company.
 */
async function fetchSmartRecruitersPages(co, countryFilter) {
  const out = [];
  let offset = 0;
  while (true) {
    const q = countryFilter ? `country=${countryFilter}&` : '';
    const d = await fetchJSON(
      `https://api.smartrecruiters.com/v1/companies/${co.s}/postings?${q}limit=100&offset=${offset}`
    );
    if (!d?.content?.length) break;
    out.push(...d.content);
    const total = d.totalFound ?? d.totalElements ?? offset + d.content.length;
    offset += 100;
    if (offset >= total || d.content.length < 100) break;
    await sleep(500);
  }
  return out;
}

async function fetchSmartRecruiters(co) {
  let postings = await fetchSmartRecruitersPages(co, 'in');
  if (postings.length === 0) {
    const all = await fetchSmartRecruitersPages(co, null);
    noteReceived(all.length);
    postings = all.filter(j => String(j.location?.country || '').toLowerCase() === 'in');
  } else {
    noteReceived(postings.length);
  }
  return postings.map(j => {
    const city = j.location?.city || '';
    return makeJob({
      id:        `sr-${j.id}`,
      title:     j.name,
      company:   co.n,
      location:  city ? `${city}, India` : 'India',
      mode:      j.location?.remote ? 'remote' : undefined,
      dept:      j.department?.label || '',
      url:       j.ref || `https://jobs.smartrecruiters.com/${co.s}/${j.id}`,
      color:     co.c,
      tier:      co.t,
      posted_at: j.releasedDate ? String(j.releasedDate).slice(0, 10) : '',
      src:       'smartrecruiters',
    });
  });
}

/**
 * Eightfold career sites (v13.1). Two public job APIs exist:
 *   - v2:   GET {host}/api/apply/v2/jobs?domain=…&location=India&start=0&num=10 → { positions, count }
 *   - pcsx: GET {host}/api/pcsx/search?domain=…&location=India&start=0          → { data: { positions, count } }
 * Sites moved to the newer "pcsx" API answer 404 on v2 — which is what American Express did for 8 runs. We try
 * v2 first and fall back to pcsx. Paging is by start offset (the old code sent count/cursor, which v2 ignores).
 */
export function eightfoldPositions(d) {
  const box = d?.data && Array.isArray(d.data.positions) ? d.data : d;
  return { list: Array.isArray(box?.positions) ? box.positions : [], total: Number(box?.count ?? box?.total ?? 0) };
}

export function eightfoldJob(co, j) {
  const loc = j.location || (Array.isArray(j.locations) ? j.locations.find(l => /india/i.test(l)) || j.locations[0] : '') || 'India';
  const ts = j.t_update || j.t_create || j.postedTs || j.creationTs;
  const posted = ts ? new Date(Number(ts) * (Number(ts) < 1e12 ? 1000 : 1)).toISOString().slice(0, 10)
    : (j.updated_at || '').slice(0, 10);
  const url = j.canonicalPositionUrl || j.positionUrl
    ? new URL(j.canonicalPositionUrl || j.positionUrl, `https://${co.host}`).href
    : `https://${co.host}/careers/job/${j.id}`;
  return makeJob({
    id:        `ef-${j.id}`,
    title:     j.posting_name || j.name,
    company:   co.n,
    location:  loc,
    dept:      j.department || '',
    url,
    color:     co.c,
    tier:      co.t,
    posted_at: posted,
    src:       'eightfold',
  });
}

async function fetchEightfold(co) {
  const jobs = [];
  const seen = new Set();
  const PAGE = 10;
  const MAX = 3000;
  const api = (kind, start) => kind === 'v2'
    ? `https://${co.host}/api/apply/v2/jobs?domain=${co.tenant}&location=India&start=${start}&num=${PAGE}`
    : `https://${co.host}/api/pcsx/search?domain=${co.tenant}&query=&location=India&start=${start}&sort_by=timestamp`;
  let kind = 'v2';
  let first = await fetchJSON(api('v2', 0), {}, 2);
  if (!eightfoldPositions(first).list.length) {
    const alt = await fetchJSON(api('pcsx', 0), {}, 2);
    if (eightfoldPositions(alt).list.length) { kind = 'pcsx'; first = alt; forgetFailures(); }
  }
  let d = first;
  // Page by what each page actually returned: sites choose their own page size.
  for (let start = 0; start < MAX;) {
    if (start > 0) d = await fetchJSON(api(kind, start));
    const { list, total } = eightfoldPositions(d);
    if (!list.length) break;
    noteReceived(list.length);
    let fresh = 0;
    for (const j of list) {
      if (seen.has(j.id)) continue;
      seen.add(j.id);
      fresh += 1;
      const job = eightfoldJob(co, j);
      // The location filter is a request, not a promise: keep only jobs that say India.
      if (classifyIndia(job.location, 3, 'eightfold-checked') === 'skip') continue;
      jobs.push(job);
    }
    start += list.length;
    // Stop when the site has no more, or keeps sending the same page.
    if (!fresh || (total && start >= total)) break;
    await sleep(300);
  }
  return jobs;
}

/**
 * Workday career sites (Target India, Walmart, SAP…).
 * POST {api_base} where api_base looks like
 *   https://{tenant}.wd{N}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs
 * Body: { limit, offset, searchText, appliedFacets }.
 *
 * v10 fixes:
 *  - postedOn is text ("Posted Today", "Posted 3 Days Ago", "Posted 30+ Days Ago"), not a date.
 *    Passing it to new Date() threw "Invalid time value" and failed the whole company.
 *  - Location filters use internal IDs, not "India". We read the facets Workday returns on the
 *    first page and pick the one whose label is India.
 *  - Job links are built from the board's own host and site name, not a hard-coded wd5 host.
 */
export function parseWorkdayPosted(text, now = new Date()) {
  if (!text) return '';
  const t = String(text).toLowerCase();
  const day = new Date(now);
  if (t.includes('today')) return day.toISOString().slice(0, 10);
  if (t.includes('yesterday')) {
    day.setUTCDate(day.getUTCDate() - 1);
    return day.toISOString().slice(0, 10);
  }
  const m = t.match(/(\d+)\+?\s*days?/);
  if (m) {
    day.setUTCDate(day.getUTCDate() - Number(m[1]));
    return day.toISOString().slice(0, 10);
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? '' : new Date(parsed).toISOString().slice(0, 10);
}

/** Find the facet value for India: an exact "India" label first, then a country-level facet. */
export function findIndiaFacet(facets) {
  const found = [];
  const walk = (list, param) => {
    for (const f of list || []) {
      const p = f.facetParameter || param;
      if (f.descriptor && f.id && /\bindia\b/i.test(f.descriptor)) {
        found.push({ field: p, id: f.id, label: f.descriptor });
      }
      if (f.values) walk(f.values, p);
    }
  };
  walk(facets, null);
  return (
    found.find(f => f.label.trim().toLowerCase() === 'india') ||
    found.find(f => /country/i.test(f.field || '')) ||
    found[0] ||
    null
  );
}

/** https://{host}/wday/cxs/{tenant}/{site}/jobs → { origin, site } for public job links. */
export function workdayBoard(apiBase) {
  try {
    const u = new URL(apiBase);
    const m = u.pathname.match(/\/wday\/cxs\/[^/]+\/([^/]+)\/jobs/);
    return { origin: u.origin, site: m ? m[1] : '' };
  } catch {
    return { origin: '', site: '' };
  }
}

export function workdayJobUrl(apiBase, externalPath) {
  if (!externalPath) return '';
  if (externalPath.startsWith('http')) return externalPath;
  const { origin, site } = workdayBoard(apiBase);
  return `${origin}${site ? `/${site}` : ''}${externalPath}`;
}

async function fetchWorkday(co) {
  const base = co.api_base;
  if (!base) {
    console.log(`  ⚠️  No api_base for Workday company ${co.n}`);
    noteError('missing api_base in companies.json');
    return [];
  }
  const PAGE_SIZE = 20;
  const toJob = (j) => makeJob({
    id:        `wd-${hashStr(co.n + j.title + (j.externalPath || ''))}`,
    title:     j.title,
    company:   co.n,
    location:  j.locationsText || j.primaryLocation || 'India',
    dept:      j.jobFunctionSummary || '',
    url:       workdayJobUrl(base, j.externalPath),
    color:     co.c,
    tier:      co.t,
    posted_at: parseWorkdayPosted(j.postedOn),
    src:       'workday',
  });

  // First page, unfiltered: tells us the total and the available location facets. Some tenants
  // reject an empty appliedFacets object (HTTP 422), so the body is retried without it.
  let bodyBase = { searchText: '', appliedFacets: {} };
  let first = await postJSON(base, { limit: PAGE_SIZE, offset: 0, ...bodyBase });
  if (!first) {
    bodyBase = { searchText: '' };
    first = await postJSON(base, { limit: PAGE_SIZE, offset: 0, ...bodyBase });
    if (first) forgetFailures();
  }
  if (!first) return [];
  let india = co.notes?.includes('India-specific') ? null : findIndiaFacet(first.facets);
  let facets = india ? { [india.field]: [india.id] } : {};
  const keep = (j) =>
    Boolean(india) || co.notes?.includes('India-specific') ||
    // Unfiltered results are checked by their real location: 'workday' is a trusted-India source
    // only when the India facet was applied, so it is not passed as the source here.
    classifyIndia(j.locationsText || j.primaryLocation || '', co.t, 'workday-unfiltered') !== 'skip';

  const jobs = [];
  let page = first;
  let offset = 0;
  if (india) {
    const filtered = await postJSON(base, { limit: PAGE_SIZE, offset: 0, searchText: '', appliedFacets: facets });
    if (filtered) {
      page = filtered;
    } else {
      // The tenant rejected the India filter (e.g. HTTP 422): read everything and filter by location.
      india = null;
      facets = {};
      forgetFailures();
      page = first;
    }
  }
  let total = page.total || 0;
  while (true) {
    const list = page.jobPostings || [];
    noteReceived(list.length);
    for (const j of list) if (keep(j)) jobs.push(toJob(j));
    offset += PAGE_SIZE;
    if (list.length < PAGE_SIZE || offset >= total) break;
    await sleep(500);
    page = await postJSON(base, india
      ? { limit: PAGE_SIZE, offset, searchText: '', appliedFacets: facets }
      : { limit: PAGE_SIZE, offset, ...bodyBase });
    if (!page) break;
    total = page.total || total;
  }
  return jobs;
}

/**
 * Keka career portals — GET https://{board}.keka.com/careers/api/jobs/default/active returns every
 * open posting in one request (the same call the careers page makes). Field names follow freehire's
 * Keka adapter (MIT).
 */
async function fetchKeka(co) {
  const base = `https://${co.s}.keka.com/careers`;
  const d = await fetchJSON(`${base}/api/jobs/default/active`);
  if (!Array.isArray(d)) return [];
  noteReceived(d.length);
  const jobs = [];
  for (const j of d) {
    const locs = (j.jobLocations || []).map(l => [l.city, l.state, l.countryName].filter(Boolean).join(', ')).filter(Boolean);
    const loc = locs.find(l => classifyIndia(l, co.t ?? 2, 'keka') !== 'skip')
      ?? (locs.length === 0 && classifyIndia('', co.t ?? 2, 'keka') !== 'skip' ? '' : undefined);
    if (loc === undefined) continue;
    jobs.push(makeJob({
      id:        `kk-${co.s}-${j.id}`,
      title:     j.title,
      company:   co.n,
      location:  loc,
      url:       `${base}/jobdetails/${j.id}`,
      color:     co.c,
      tier:      co.t ?? 2,
      posted_at: (j.publishedOn || '').slice(0, 10),
      src:       'keka',
    }));
  }
  await sleep(200);
  return jobs;
}

/** The careers page's hidden <input id="jobs" value="…">, decoded back to JSON. */
export function zohoJobsFromHtml(html) {
  const input = String(html || '').match(/<input[^>]*\bid=["']jobs["'][^>]*>/i)?.[0];
  if (!input) return null;
  const value = input.match(/\bvalue=(["'])([\s\S]*?)\1/)?.[2];
  if (value === undefined) return null;
  const decoded = value
    .replace(/&quot;|&#34;|&#x22;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  try {
    const list = JSON.parse(decoded);
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/**
 * Zoho Recruit career sites — the board is the careers host (e.g. "acme.zohorecruit.in"). The page
 * at /jobs/Careers embeds every opening as JSON in a hidden input, so one fetch lists the board.
 * Field names follow freehire's Zoho adapter (MIT).
 */
async function fetchZoho(co) {
  const base = `https://${co.s}`;
  const html = await fetchText(`${base}/jobs/Careers`);
  if (html === null) return [];
  const list = zohoJobsFromHtml(html);
  if (!list) { noteError('no job list on careers page'); return []; }
  const open = list.filter(o => o.Publish !== false && o.id);
  noteReceived(open.length);
  const jobs = [];
  for (const o of open) {
    const loc = [o.City, o.State, o.Country].filter(Boolean).join(', ');
    if (classifyIndia(loc, co.t ?? 2, 'zohorecruit') === 'skip') continue;
    jobs.push(makeJob({
      id:        `zr-${hashStr(co.s)}-${o.id}`,
      title:     o.Posting_Title || o.Job_Opening_Name,
      company:   co.n,
      location:  loc,
      mode:      o.Remote_Job ? 'remote' : undefined,
      url:       `${base}/jobs/Careers/${o.id}`,
      color:     co.c,
      tier:      co.t ?? 2,
      posted_at: String(o.Date_Opened || '').replace(/\\/g, '').slice(0, 10),
      src:       'zohorecruit',
    }));
  }
  await sleep(300);
  return jobs;
}

/**
 * Oracle Recruiting Cloud — board "host/site" (e.g. "acme.fa.ocs.oraclecloud.com/CX_1"). Public GET
 * JSON, newest first; we stop once postings are older than the 30-day window (or at the API's
 * 10,000 offset cap). Endpoint and fields follow freehire's Oracle adapter (MIT).
 */
export function oracleBoard(board) {
  const i = String(board || '').indexOf('/');
  return i > 0 ? { host: board.slice(0, i), site: board.slice(i + 1) } : null;
}

async function fetchOracle(co) {
  const b = oracleBoard(co.s);
  if (!b) { noteError('board must look like host/site'); return []; }
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const LIMIT = 100;
  const jobs = [];
  for (let offset = 0; offset < 10000; offset += LIMIT) {
    const url = `https://${b.host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions` +
      `?onlyData=true&expand=requisitionList.secondaryLocations` +
      `&finder=findReqs;siteNumber=${b.site},limit=${LIMIT},offset=${offset},sortBy=POSTING_DATES_DESC`;
    const d = await fetchJSON(url);
    const page = d?.items?.[0];
    const list = page?.requisitionList || [];
    noteReceived(list.length);
    for (const r of list) {
      const locs = [r.PrimaryLocation, ...(r.secondaryLocations || []).map(l => l.Name)].filter(Boolean);
      const loc = locs.find(l => classifyIndia(l, co.t ?? 3, 'oracle') !== 'skip');
      if (loc === undefined) continue;
      jobs.push(makeJob({
        id:        `or-${hashStr(b.host)}-${r.Id}`,
        title:     r.Title,
        company:   co.n,
        location:  loc,
        url:       `https://${b.host}/hcmUI/CandidateExperience/en/sites/${b.site}/job/${r.Id}`,
        color:     co.c,
        tier:      co.t ?? 3,
        posted_at: String(r.PostedDate || '').slice(0, 10),
        src:       'oracle',
      }));
    }
    const total = page?.TotalJobsCount ?? 0;
    const oldest = list.at(-1)?.PostedDate || '';
    if (list.length < LIMIT || offset + LIMIT >= total || (oldest && oldest.slice(0, 10) < cutoff)) break;
    await sleep(400);
  }
  return jobs;
}

async function fetchAdzunaMNC(co) {
  const jobs = [];
  const seen = new Set();
  const url = `https://api.adzuna.com/v1/api/jobs/in/search/1?app_id=${ADZUNA_ID}&app_key=${ADZUNA_KEY}&results_per_page=50&company=${encodeURIComponent(co.q)}&content-type=application/json`;
  const d = await fetchJSON(url);
  if (!d?.results) return [];
  for (const j of d.results) {
    const id = `az-mnc-${j.id || hashStr(co.n + j.title)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    jobs.push(makeJob({
      id,
      title:     j.title || '',
      company:   co.n,
      location:  j.location?.display_name || 'India',
      dept:      j.category?.label || '',
      url:       j.redirect_url || '',
      color:     co.c,
      tier:      3,
      posted_at: j.created ? j.created.slice(0, 10) : '',
      src:       'adzuna',
    }));
  }
  await sleep(300);
  return jobs;
}

async function fetchAdzunaCity(query) {
  const { cat, where } = query;
  const jobs = [];
  const seen = new Set();
  for (let page = 1; page <= 3; page++) {
    const url = `https://api.adzuna.com/v1/api/jobs/in/search/${page}?app_id=${ADZUNA_ID}&app_key=${ADZUNA_KEY}&results_per_page=50&category=${cat}&where=${where}&content-type=application/json`;
    const d = await fetchJSON(url);
    if (!d?.results?.length) break;
    for (const j of d.results) {
      const id = `az-${j.id || hashStr(j.title + (j.company?.display_name || ''))}`;
      if (seen.has(id)) continue;
      seen.add(id);
      jobs.push(makeJob({
        id,
        title:     j.title || '',
        company:   j.company?.display_name || '',
        location:  j.location?.display_name || where,
        dept:      j.category?.label || '',
        url:       j.redirect_url || '',
        color:     '#F97316',
        tier:      2,
        posted_at: j.created ? j.created.slice(0, 10) : '',
        src:       'adzuna',
      }));
    }
    const total = d.count || 0;
    if (page * 50 >= total) break;
    await sleep(300);
  }
  return jobs;
}

/**
 * Adzuna keyword search — targets specific role titles (e.g. "data analyst")
 * that don't map to any single Adzuna category tag. Adzuna's categories are
 * broad buckets (it-jobs, engineering-jobs, accounting-finance-jobs, etc.) —
 * there's no "data" or "analytics" category, so the only way to target
 * analytics roles specifically is a keyword search via the `what` param.
 * Uses the same ADZUNA_ID/ADZUNA_KEY already configured — no new signup.
 */
async function fetchAdzunaKeyword(query) {
  const { what, where } = query;
  const jobs = [];
  const seen = new Set();
  for (let page = 1; page <= 2; page++) {
    const url = `https://api.adzuna.com/v1/api/jobs/in/search/${page}?app_id=${ADZUNA_ID}&app_key=${ADZUNA_KEY}&results_per_page=50&what=${encodeURIComponent(what)}&where=${encodeURIComponent(where)}&content-type=application/json`;
    const d = await fetchJSON(url);
    if (!d?.results?.length) break;
    for (const j of d.results) {
      const id = `az-kw-${j.id || hashStr(j.title + (j.company?.display_name || ''))}`;
      if (seen.has(id)) continue;
      seen.add(id);
      jobs.push(makeJob({
        id,
        title:     j.title || '',
        company:   j.company?.display_name || '',
        location:  j.location?.display_name || where,
        dept:      j.category?.label || '',
        fn:        'data', // these queries are analytics-keyword-targeted by construction
        url:       j.redirect_url || '',
        color:     '#0D9488',
        tier:      2,
        posted_at: j.created ? j.created.slice(0, 10) : '',
        src:       'adzuna',
      }));
    }
    const total = d.count || 0;
    if (page * 50 >= total) break;
    await sleep(300);
  }
  return jobs;
}

/**
 * JSearch (via OpenWeb Ninja) — wraps Google for Jobs, which itself
 * aggregates LinkedIn/Indeed/Glassdoor/ZipRecruiter/etc. There is no
 * official public Google Jobs API — Google Cloud Talent Solution is a
 * different product (for publishing YOUR OWN jobs into ML-powered search,
 * not for querying others' listings). JSearch is the verified path.
 *
 * Fully optional: skips cleanly if JSEARCH_KEY isn't set, same pattern as
 * Adzuna. Free tier is 200 requests/month / 1000/hour — see JSEARCH_TTL_MS
 * (weekly cadence) for why this isn't run on the daily 23h cycle. At ~15
 * queries/run (5 cities × 3 analytics titles) weekly, that's ~65/month,
 * comfortably inside the free tier. Bumping to daily would need the $25/mo
 * Pro tier (10k requests/month) — verify current pricing before assuming
 * this number still holds, vendor pricing pages change.
 */
async function fetchJSearch(query) {
  if (!JSEARCH_KEY) return [];
  const jobs = [];
  try {
    const url = `https://api.openwebninja.com/jsearch/search-v2?query=${encodeURIComponent(query)}&country=in`;
    const r = await httpFetch(url, {
      headers: { 'x-api-key': JSEARCH_KEY },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) {
      console.log(`  ⚠️  JSearch HTTP ${r.status} for "${query}"`);
      return [];
    }
    const d = await r.json();
    for (const j of (d.data || [])) {
      // job_apply_link is the direct-to-source URL JSearch resolved —
      // real, not fabricated, same "no AI-generated dead links" standard
      // the rest of the pipeline holds to (see design doc §2 claims audit).
      if (!j.job_apply_link) continue;
      jobs.push(makeJob({
        id:        `js-${hashStr(j.job_id || (j.employer_name + j.job_title))}`,
        title:     j.job_title || '',
        company:   j.employer_name || '',
        location:  j.job_city ? `${j.job_city}, India` : 'India',
        fn:        'data',
        url:       j.job_apply_link,
        color:     '#0D9488',
        tier:      3,
        posted_at: j.job_posted_at_datetime_utc ? j.job_posted_at_datetime_utc.slice(0, 10) : '',
        src:       'jsearch',
      }));
    }
  } catch (e) {
    console.log(`  ✗  JSearch error for "${query}": ${e.message}`);
  }
  return jobs;
}

// ── PHENOM AND AVATURE CAREER SITES (v13.3) ──────────────────────────────────
/**
 * Pulls the JSON object that follows `"key":` out of a page, by matching braces (strings respected).
 * Phenom career sites (careers.united.com, careers.bcg.com) embed their search results in the page as
 * phApp.ddo = {…"eagerLoadRefineSearch":{…"data":{"jobs":[…]}}…}.
 */
export function jsonAfter(html, key) {
  const at = String(html || '').indexOf(`"${key}":`);
  if (at === -1) return null;
  let i = html.indexOf('{', at);
  if (i === -1) return null;
  const start = i;
  let depth = 0, inStr = false, esc = false;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

/** Phenom: GET {host}/{site}/search-results?location=India&from=N — 10 jobs a page, read from the page itself. */
async function fetchPhenom(co) {
  const jobs = [];
  const seen = new Set();
  // Some Phenom sites ignore or reject location=India; then read the whole list (capped) and keep India jobs.
  let filter = '&location=India';
  let cap = 2000;
  for (let from = 0; from < cap;) {
    const html = await fetchText(`https://${co.host}/${co.site}/search-results?keywords=${filter}&from=${from}&s=1`);
    const box = jsonAfter(html, 'eagerLoadRefineSearch');
    const list = box?.data?.jobs || [];
    if (!list.length && from === 0 && filter && box) { filter = ''; cap = 800; continue; }
    if (!list.length) { if (from === 0 && html !== null && !box) noteError('no job list on the search page'); break; }
    noteReceived(list.length);
    for (const j of list) {
      const id = j.jobId || j.jobSeqNo || j.reqId;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const loc = [j.city, j.state, j.country].filter(Boolean).join(', ') || j.location || j.cityStateCountry || '';
      if (classifyIndia(loc, 3, 'phenom') === 'skip') continue;
      jobs.push(makeJob({
        id: `ph-${hashStr(co.host)}-${id}`,
        title: j.title, company: co.n, location: loc, dept: j.category || '',
        url: `https://${co.host}/${co.site}/job/${id}`,
        color: co.c, tier: co.t, posted_at: String(j.postedDate || j.dateCreated || '').slice(0, 10), src: 'phenom',
      }));
    }
    from += list.length;
    if (box.totalHits && from >= box.totalHits) break;
    await sleep(400);
  }
  return jobs;
}

/**
 * Avature (careers.bain.com): server-rendered search pages, 10 jobs each, paged with ?jobOffset=N. Each job is
 * a link to …/FolderDetail/{title}/{id}; co.s is the search path, already limited to India (…/SearchJobs/India).
 */
export function avatureJobsFromHtml(html, base) {
  const out = [];
  const re = /<a[^>]+href="([^"]*\/FolderDetail\/[^"\/]+\/(\d+))"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const title = m[3].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    if (!title || /^(learn more|apply|share)/i.test(title) || out.some(o => o.id === m[2])) continue;
    // The location usually follows the link within the same result block.
    const after = html.slice(m.index + m[0].length, m.index + m[0].length + 600).replace(/<[^>]+>/g, '\n');
    const loc = after.split('\n').map(t => t.trim()).find(t => t && !/learn more|share|linkedin/i.test(t)) || '';
    out.push({ id: m[2], title, location: loc, url: new URL(m[1], base).href });
  }
  return out;
}

async function fetchAvature(co) {
  const jobs = [];
  const base = `https://${co.s}`;
  const PER = 50;
  for (let offset = 0; offset < 1000; offset += PER) {
    const html = await fetchText(`${base}${base.includes('?') ? '&' : '?'}jobRecordsPerPage=${PER}&jobOffset=${offset}`);
    const list = avatureJobsFromHtml(html, base);
    if (!list.length) { if (offset === 0 && html !== null) noteError('no jobs found on the search page'); break; }
    noteReceived(list.length);
    let fresh = 0;
    for (const j of list) {
      const id = `av-${hashStr(co.s)}-${j.id}`;
      if (jobs.some(x => x.id === id)) continue;
      fresh += 1;
      jobs.push(makeJob({ id, title: j.title, company: co.n, location: j.location || 'India', url: j.url,
        color: co.c, tier: co.t, src: 'avature' }));
    }
    if (!fresh || list.length < 10) break;
    await sleep(400);
  }
  return jobs;
}

/** v14 Amazon: amazon.jobs answers its own search as JSON, 100 jobs a page, newest first. */
async function fetchAmazon(co) {
  const jobs = [];
  const seen = new Set();
  const country = co.s || 'IND';
  for (let offset = 0; offset < 3000; offset += 100) {
    const d = await fetchJSON(`https://www.amazon.jobs/en/search.json?normalized_country_code%5B%5D=${country}&result_limit=100&offset=${offset}&sort=recent`);
    const list = Array.isArray(d?.jobs) ? d.jobs : [];
    if (!list.length) { if (offset === 0 && d) noteError('no jobs in the search answer'); break; }
    noteReceived(list.length);
    for (const j of list) {
      const job = amazonJob(co, j);
      if (job && !seen.has(job.id)) { seen.add(job.id); jobs.push(job); }
    }
    if (list.length < 100) break;
    await sleep(300);
  }
  return jobs;
}

export function amazonDate(text) {
  const t = Date.parse(`${String(text || '').replace(/\s+/g, ' ').trim()} UTC`);
  return Number.isNaN(t) ? '' : new Date(t).toISOString().slice(0, 10);
}

export function amazonJob(co, j) {
  const id = j?.id_icims || j?.id;
  if (!id || !j.title) return null;
  if (j.country_code && !/^(IND|IN)$/i.test(j.country_code)) return null;
  const loc = j.normalized_location || j.location || [j.city, 'India'].filter(Boolean).join(', ');
  return makeJob({
    id: `amz-${id}`, title: j.title, company: co.n, location: loc,
    dept: j.job_category || j.business_category || '',
    url: j.job_path ? `https://www.amazon.jobs${j.job_path}` : `https://www.amazon.jobs/en/jobs/${id}`,
    color: co.c, tier: co.t, posted_at: amazonDate(j.posted_date), src: 'amazon',
  });
}

/** v14 Jibe (iCIMS) careers sites, such as jobs.zs.com: GET {host}/api/jobs?page=N, 100 jobs a page. */
async function fetchJibe(co) {
  const jobs = [];
  const seen = new Set();
  for (let page = 1; page <= 30; page++) {
    const d = await fetchJSON(`https://${co.host}/api/jobs?page=${page}&limit=100&sortBy=posted_date&descending=true&internal=false`);
    const list = Array.isArray(d?.jobs) ? d.jobs : [];
    if (!list.length) { if (page === 1 && d) noteError('no jobs in the search answer'); break; }
    noteReceived(list.length);
    for (const raw of list) {
      const job = jibeJob(co, raw?.data || raw);
      if (job && !seen.has(job.id)) { seen.add(job.id); jobs.push(job); }
    }
    if (list.length < 100 || (d.totalCount && page * 100 >= d.totalCount)) break;
    await sleep(300);
  }
  return jobs;
}

export function jibeJob(co, j) {
  const id = j?.req_id || j?.slug || j?.id;
  if (!id || !j.title) return null;
  const loc = j.full_location || j.location_name || [j.city, j.state, j.country].filter(Boolean).join(', ');
  if (classifyIndia(loc, co.t, 'jibe') === 'skip') return null;
  const cat = Array.isArray(j.categories) ? j.categories[0]?.name : j.category;
  return makeJob({
    id: `jb-${hashStr(co.host)}-${id}`, title: j.title, company: co.n, location: loc, dept: cat || '',
    url: j.apply_url && !/\/apply\b/.test(j.apply_url) ? j.apply_url : `https://${co.host}/jobs/${j.slug || id}?lang=en-us`,
    color: co.c, tier: co.t, posted_at: String(j.posted_date || j.create_date || '').slice(0, 10), src: 'jibe',
  });
}

// ── DISPATCH ──────────────────────────────────────────────────────────────────
async function scrapeCompany(method, co, state) {
  const slug = co.s || co.host || co.q || co.n;
  if (!shouldScrape(state, method, slug)) {
    const entry = state.companies[stateKey(method, slug)];
    if (isParked(entry)) {
      PARKED.push({ method, company: co.n, slug, error: entry.error, failures: entry.consecutive_errors });
      return null;
    }
    console.log(`  ⏭  ${co.n} — skipped (scraped ${Math.round((Date.now() - new Date(entry.last_scraped).getTime()) / 3600000)}h ago, ${entry.last_count} jobs)`);
    return null; // null = use cached jobs
  }

  const FETCHERS = {
    greenhouse: fetchGreenhouse, lever: fetchLever, ashby: fetchAshby, workable: fetchWorkable,
    smartrecruiters: fetchSmartRecruiters, eightfold: fetchEightfold, workday: fetchWorkday, keka: fetchKeka,
    zohorecruit: fetchZoho, oracle: fetchOracle, adzuna_mnc: fetchAdzunaMNC, phenom: fetchPhenom, avature: fetchAvature, amazon: fetchAmazon, jibe: fetchJibe,
    workable_feed: () => fetchWorkableFeed({ fetchFn: httpFetch, makeJob, noteHttp, noteReceived, noteError }),
  };
  if (!FETCHERS[method]) {
    console.log(`  ⚠️  Unknown method: ${method}`);
    return [];
  }

  const { value: fetched, error, diag } = await withDiag(() => FETCHERS[method](co));
  // v14.1: "roles_only": true keeps only the site's fields for an employer whose board is mostly other work
  // (Kotak: 3,378 jobs, mostly branch sales). The run report still counts what the board held.
  const jobs = co.roles_only && Array.isArray(fetched) ? fetched.filter(j => ROLES_ONLY_FNS.has(j.fn)) : fetched;
  // v14.1: the company's industry tag travels with each job, so the site can show a sector on the card.
  if (co.ind && Array.isArray(jobs)) for (const j of jobs) j.ind = co.ind;
  if (error) {
    console.log(`  ✗  ${co.n} — error: ${error.message}`);
    recordState(state, method, slug, 0, error.message);
    RUN.push({ method, company: co.n, slug, status: 'error', reason: error.message, received: diag.received, jobs: 0 });
    return null;
  }
  const count = jobs.length;
  const outcome = { ...classifyOutcome(diag, count), received: diag.received };
  const icon = { ok: '✓', filtered: '·', empty: '○', error: '✗' }[outcome.status];
  console.log(`  ${icon}  ${co.n} — ${outcome.status}: ${count} India jobs${outcome.reason ? ` (${outcome.reason})` : ''}`);
  recordState(state, method, slug, count, null, outcome);
  RUN.push({ method, company: co.n, slug, ...outcome, jobs: count });
  // A failed request must not wipe this company's jobs off the site: keep its cached jobs
  // (they still age out after 30 days if the problem persists).
  if (outcome.status === 'error') return null;
  return jobs;
}

// ── RUN REPORT ────────────────────────────────────────────────────────────────
// One entry per company scraped this run (cached companies are not re-checked).
export const RUN = [];
/** Boards parked this run (see isParked): listed in the run report so someone can fix their slugs. */
export const PARKED = [];

/** Per-source counts of each outcome, plus the companies behind every non-ok outcome. */
export function summarise(run) {
  const bySource = {};
  for (const r of run) {
    const s = (bySource[r.method] ??= { companies: 0, ok: 0, filtered: 0, empty: 0, error: 0, jobs: 0, received: 0, problems: [] });
    s.companies += 1;
    s[r.status] += 1;
    s.jobs += r.jobs;
    s.received += r.received || 0;
    if (r.status !== 'ok') s.problems.push({ company: r.company, slug: r.slug, status: r.status, reason: r.reason });
  }
  return bySource;
}

/**
 * A run is unhealthy (and the workflow fails, so GitHub emails the owner) when a whole
 * platform fails, or the job count collapses — instead of quietly publishing fewer jobs.
 */
export function assessHealth(bySource, total, previousTotal) {
  const problems = [];
  for (const [method, s] of Object.entries(bySource)) {
    if (s.companies >= 3 && s.error === s.companies) problems.push(`All ${s.companies} ${method} companies failed`);
  }
  // A collapse also means we keep publishing the last good feed rather than this one.
  let protect = false;
  if (total === 0) { problems.push('No jobs at all'); protect = true; }
  else if (previousTotal >= 50 && total < previousTotal * 0.5) {
    problems.push(`Job count fell from ${previousTotal} to ${total}`);
    protect = true;
  }
  return { healthy: problems.length === 0, protect, problems };
}

/** Markdown for the GitHub Actions run page. */
export function reportMarkdown(title, bySource, health) {
  const lines = [`## ${title}`, ''];
  if (health) lines.push(health.healthy ? '**Healthy.**' : `**Unhealthy:** ${health.problems.join('; ')}`, '');
  lines.push('| Source | Companies | ✓ OK | · No India jobs | ○ Empty | ✗ Error | India jobs | All jobs seen |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const [m, s] of Object.entries(bySource)) {
    lines.push(`| ${m} | ${s.companies} | ${s.ok} | ${s.filtered} | ${s.empty} | ${s.error} | ${s.jobs} | ${s.received} |`);
  }
  for (const [m, s] of Object.entries(bySource)) {
    const errs = s.problems.filter(p => p.status === 'error' || p.status === 'empty');
    if (!errs.length) continue;
    lines.push('', `### ${m}: empty or failing (${errs.length})`, '');
    for (const p of errs.slice(0, 40)) lines.push(`- ${p.company} (\`${p.slug}\`): ${p.status}${p.reason ? ` — ${p.reason}` : ''}`);
    if (errs.length > 40) lines.push(`- …and ${errs.length - 40} more (see diagnosis.json)`);
  }
  return lines.join('\n') + '\n';
}

export function parkedMarkdown(parked) {
  if (!parked.length) return '';
  const lines = ['', `### Parked boards (${parked.length})`, '',
    `These answered "not found" ${PARK_AFTER}+ runs in a row, so they are tried weekly instead of daily. Their slug in companies.json is probably wrong; board discovery may already have found the right one (config/discovered.json).`, ''];
  for (const p of parked.slice(0, 60)) lines.push(`- ${p.company} (${p.method}: \`${p.slug}\`) — ${p.error}, ${p.failures} runs`);
  if (parked.length > 60) lines.push(`- …and ${parked.length - 60} more`);
  return lines.join('\n') + '\n';
}

function writeStepSummary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
}

/** Cached jobs are sorted again with today's rules, so a rule change shows on the site at once (v13). */
export function reclassify(j) {
  const out = { ...j, fn: detectFn(j.title, j.dept), seniority: detectSeniority(j.title) };
  if (isAgency(j.company)) out.agency = true; else delete out.agency;
  return out;
}

// ── DEDUP ─────────────────────────────────────────────────────────────────────
function dedup(jobs) {
  const seen = new Map();
  const out = [];
  for (const j of jobs) {
    if (!j.id || !j.title) continue;
    const key = `${j.company}|${j.title}|${j.city}`.toLowerCase().replace(/[^a-z0-9|]/g, '');
    if (seen.has(key)) {
      const idx = seen.get(key);
      if ((j.posted_at || '') > (out[idx].posted_at || '')) out[idx] = j;
    } else {
      seen.set(key, out.length);
      out.push(j);
    }
  }
  return out;
}
// ── GOOGLE SHEET FETCHER ──────────────────────────────────────────────────────
const GSHEET_CSV_URL = process.env.GSHEET_CSV_URL || '';

function parseCSV(text) {
  const lines = text.trim().split('\n');
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));
  return lines.slice(1).map(line => {
    const values = [];
    let current = '', inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') { inQuotes = !inQuotes; }
      else if (ch === ',' && !inQuotes) { values.push(current.trim()); current = ''; }
      else { current += ch; }
    }
    values.push(current.trim());
    const row = {};
    headers.forEach((h, i) => { row[h] = (values[i] || '').replace(/^"|"$/g, '').trim(); });
    return row;
  }).filter(row => row.title && row.company);
  // Fixed 2026-08-26 — this filter previously also required row.id to be
  // truthy, which silently discarded every row with a blank id before it
  // could ever reach fetchGoogleSheet's own fallback logic further down
  // (`id: row.id || manual-${hashStr(...)}`), which exists specifically
  // to handle blank ids. Found via a real RCA: a manually added row with
  // a blank id (correct — blank id is the documented, intended way to
  // add a manual job) was confirmed present in the published CSV when
  // opened directly in a browser, yet the crawler logged "0 rows in
  // sheet" — meaning this filter, not a stale publish link or a
  // User-Agent issue, was the actual cause.
}

async function fetchGoogleSheet() {
  if (!GSHEET_CSV_URL) { console.log('  ⚠️  GSHEET_CSV_URL not set — skipping'); return []; }
  console.log('  ↳ Fetching Google Sheet...');
  try {
    const r = await httpFetch(GSHEET_CSV_URL, {
      headers: { 'User-Agent': 'JobScout/9.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const csvText = await r.text();
    const rows = parseCSV(csvText);
    console.log(`  ↳ ${rows.length} rows in sheet`);
    const jobs = [];
    const TARGET_FNS = new Set(['data','product','bizops','engineering','finance','design']);
    for (const row of rows) {
      const fn = row.fn || detectFn(row.title);
      if (!TARGET_FNS.has(fn)) continue;
      const posted = row.posted_at && /^\d{4}-\d{2}-\d{2}$/.test(row.posted_at)
        ? row.posted_at : new Date().toISOString().slice(0, 10);
      jobs.push(makeJob({
        id: row.id || `manual-${hashStr(row.company + row.title)}`,
        title: row.title, company: row.company,
        location: row.location || 'India',
        city: row.city || detectCity(row.location || ''),
        mode: row.mode || detectMode(row.location || ''),
        fn, seniority: row.seniority || detectSeniority(row.title),
        url: row.url || '', color: row.color || '#6366f1',
        posted_at: posted, src: 'manual', tier: 2,
      }));
    }
    console.log(`  ✓  Google Sheet: ${jobs.length} valid jobs`);
    return jobs;
  } catch (e) {
    console.log(`  ✗  Google Sheet error: ${e.message}`);
    return [];
  }
}

// ── MAIN ──────────────────────────────────────────────────────────────────────
async function main() {
  const mode = DIAGNOSE ? 'DIAGNOSE' : FORCE ? 'FORCE' : NEW_ONLY ? 'NEW-ONLY' : 'INCREMENTAL';
  console.log(`\n🚀 JobScout Crawler v13 — mode: ${mode}`);
  console.log(`   ${new Date().toISOString()}\n`);

  const startTime = Date.now();
  const state = loadState();

  // Load existing jobs.json so we can merge when skipping companies
  let existingJobs = [];
  // Always loaded (even with --force): companies that error keep their previous jobs.
  {
    try {
      const existing = JSON.parse(fs.readFileSync(fs.existsSync(ALL_F) ? ALL_F : JOBS_F, 'utf8'));
      existingJobs = existing.jobs || [];
      console.log(`📦 Loaded ${existingJobs.length} existing jobs from cache\n`);
    } catch {
      console.log(`📦 No existing jobs.json — will do full scrape\n`);
    }
  }

  const freshJobs = [];    // jobs from companies scraped this run
  const skippedCompanies = new Set(); // companies we skipped (will use existing)

  // Scrape each method/source group
  const methods = ['greenhouse','lever','ashby','workable','smartrecruiters','eightfold','workday','keka','zohorecruit','oracle','phenom','avature','amazon','jibe','workable_feed'];
  let feedSkipped = false;
  for (const method of methods) {
    const companies = (CONFIG[method] || []).filter(co => (co.status || 'active') === 'active');
    if (!companies.length) continue;
    const parallel = CONCURRENCY[method] || 1;
    console.log(`\n── ${method.toUpperCase()} (${companies.length} companies, ${parallel} at a time) ──`);
    // Results come back in list order, so the output does not depend on which request finished first.
    const results = await mapPool(companies, parallel, co => scrapeCompany(method, co, state));
    results.forEach((result, i) => {
      if (result === null) {
        // skipped or failed — will pull from existing jobs
        if (method === 'workable_feed') feedSkipped = true;
        else skippedCompanies.add(companies[i].n);
      } else {
        freshJobs.push(...result);
      }
    });
  }

  // Adzuna and JSearch are intentionally disabled — decision 2026-08-20.
  // Reasons: Adzuna's redirect_url routes through an ad-serving redirect
  // page before reaching the actual listing, which conflicts with the
  // "pulled directly from company career pages" trust claim in the
  // platform hero (see onestop-jobs design doc §2 claims audit). JSearch
  // isn't free at meaningful query volume (200 req/month free tier).
  // Code below is commented out, not deleted — both are fully working and
  // can be re-enabled by uncommenting when/if the tradeoffs change. See
  // design doc §6 pipeline architecture section for the full writeup.
  console.log('\n⏸  Adzuna sourcing disabled (commented out in crawler.js — ad-redirect links, see design doc §6)');
  console.log('⏸  JSearch sourcing disabled (commented out in crawler.js — not free at volume, see design doc §6)');

  /*
  // Adzuna (only if keys present)
  if (ADZUNA_ID) {
    const mncList = (CONFIG.adzuna_mnc || []).filter(co => (co.status || 'active') === 'active');
    if (mncList.length) {
      console.log(`\n── ADZUNA MNC (${mncList.length} companies) ──`);
      for (const co of mncList) {
        const result = await scrapeCompany('adzuna_mnc', co, state);
        if (result !== null) freshJobs.push(...result);
      }
    }

    const cityList = (CONFIG.adzuna_city || []).filter(co => (co.status || 'active') === 'active');
    if (cityList.length) {
      console.log(`\n── ADZUNA CITY (${cityList.length} queries) ──`);
      for (const q of cityList) {
        const key = `${q.cat}/${q.where}`;
        if (!shouldScrape(state, 'adzuna_city', key)) {
          console.log(`  ⏭  ${key} — skipped`);
          continue;
        }
        try {
          const jobs = await fetchAdzunaCity(q);
          console.log(`  ✓  ${key} — ${jobs.length} jobs`);
          recordState(state, 'adzuna_city', key, jobs.length);
          freshJobs.push(...jobs);
        } catch (e) {
          console.log(`  ✗  ${key} — ${e.message}`);
          recordState(state, 'adzuna_city', key, 0, e.message);
        }
      }
    }

    // Analytics-role keyword search — see fetchAdzunaKeyword doc comment.
    const keywordList = (CONFIG.adzuna_keyword || []).filter(co => (co.status || 'active') === 'active');
    if (keywordList.length) {
      console.log(`\n── ADZUNA KEYWORD — analytics roles (${keywordList.length} queries) ──`);
      for (const q of keywordList) {
        const key = `${q.what}/${q.where}`;
        if (!shouldScrape(state, 'adzuna_keyword', key)) {
          console.log(`  ⏭  ${key} — skipped`);
          continue;
        }
        try {
          const jobs = await fetchAdzunaKeyword(q);
          console.log(`  ✓  ${key} — ${jobs.length} jobs`);
          recordState(state, 'adzuna_keyword', key, jobs.length);
          freshJobs.push(...jobs);
        } catch (e) {
          console.log(`  ✗  ${key} — ${e.message}`);
          recordState(state, 'adzuna_keyword', key, 0, e.message);
        }
      }
    }
  } else {
    console.log('\n⚠️  Skipping Adzuna — ADZUNA_APP_ID not set');
  }

  // JSearch (Google for Jobs, via OpenWeb Ninja) — optional, weekly cadence.
  // See fetchJSearch doc comment for why this isn't on the daily cycle.
  if (JSEARCH_KEY) {
    const jsearchQueries = (CONFIG.jsearch_analytics || []).filter(q => (q.status || 'active') === 'active');
    if (jsearchQueries.length) {
      console.log(`\n── JSEARCH — analytics roles, weekly (${jsearchQueries.length} queries) ──`);
      for (const q of jsearchQueries) {
        const key = q.query;
        if (!shouldScrape(state, 'jsearch', key, JSEARCH_TTL_MS)) {
          console.log(`  ⏭  ${key} — skipped (within weekly window)`);
          continue;
        }
        try {
          const jobs = await fetchJSearch(q.query);
          console.log(`  ✓  ${key} — ${jobs.length} jobs`);
          recordState(state, 'jsearch', key, jobs.length);
          freshJobs.push(...jobs);
        } catch (e) {
          console.log(`  ✗  ${key} — ${e.message}`);
          recordState(state, 'jsearch', key, 0, e.message);
        }
        await sleep(500);
      }
    }
  } else {
    console.log('\n⚠️  Skipping JSearch — JSEARCH_KEY not set (optional, see fetchJSearch doc comment)');
  }
  */



  // Diagnose mode: report what every company returned, then stop without changing any data.
  if (DIAGNOSE) {
    const bySource = summarise(RUN);
    const dataDir = path.join(ROOT, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'diagnosis.json'), JSON.stringify({
      at: new Date().toISOString(), bySource, companies: RUN,
    }, null, 2));
    const md = reportMarkdown('Crawler diagnosis', bySource, null);
    writeStepSummary(md);
    console.log('\n' + md);
    console.log('🩺 Diagnosis written to data/diagnosis.json — jobs.json, meta.json and state.json were not changed.\n');
    return;
  }

  // Google Sheet manual jobs
  console.log('\n── GOOGLE SHEET ──');
  const sheetJobs = await fetchGoogleSheet();
  freshJobs.push(...sheetJobs);

  // Merge: fresh jobs + preserved jobs from skipped companies
  let allJobs;
  const keepCached = j => (j.via === 'workable-feed' ? feedSkipped : skippedCompanies.has(j.company));
  if ((skippedCompanies.size > 0 || feedSkipped) && existingJobs.length > 0) {
    console.log(`\n── Merging ${skippedCompanies.size} skipped companies from cache ──`);
    // A job kept from cache must have been seen within the last 7 days: if a company keeps failing,
    // its jobs leave the site within a week instead of pointing at closed postings for a month (v12).
    const nowIso = new Date().toISOString();
    const preserved = existingJobs
      .filter(keepCached)
      .map(j => reclassify({ ...j, seen_at: j.seen_at || nowIso }))
      .filter(j => Date.now() - Date.parse(j.seen_at) <= PRESERVE_DAYS * 86400000);
    console.log(`   Preserved ${preserved.length} cached jobs`);
    allJobs = [...freshJobs, ...preserved];
  } else {
    allJobs = freshJobs;
  }

  // Dedup
  console.log('\n── Deduplicating ──');
  const deduped = dedup(allJobs);

  // Drop stale (>30 days, but only if they have a date — undated jobs are kept)
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 30);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  const fresh = deduped.filter(j => !j.posted_at || j.posted_at >= cutoffStr);

  // Stats
  const sources  = {};
  const cities   = {};
  for (const j of fresh) {
    sources[j.src]  = (sources[j.src]  || 0) + 1;
    cities[j.city]  = (cities[j.city]  || 0) + 1;
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

  console.log(`\n── Results ──────────────────────`);
  console.log(`Total jobs:    ${fresh.length.toLocaleString()}`);
  console.log(`Deduped from:  ${deduped.length.toLocaleString()}`);
  console.log(`Elapsed:       ${elapsed}s`);
  console.log(`Sources:`, sources);
  console.log(`Cities:`, cities);

  // Run health: fail loudly instead of quietly publishing fewer jobs.
  const previousTotal = state.last_run_count || 0;
  const bySource = summarise(RUN);
  const health = assessHealth(bySource, fresh.length, previousTotal);
  if (!fs.existsSync(path.join(ROOT, 'data'))) fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'run-report.json'), JSON.stringify({
    at: new Date().toISOString(), mode, count: fresh.length, previous: previousTotal, ...health, bySource, parked: PARKED,
  }, null, 2));
  writeStepSummary(reportMarkdown(`Crawler run — ${fresh.length} jobs`, bySource, health) + parkedMarkdown(PARKED));
  if (PARKED.length) console.log(`\n🅿️  ${PARKED.length} boards parked (not found ${PARK_AFTER}+ runs in a row; retried weekly). See run-report.json.`);
  if (!health.healthy) console.log(`\n🚨 Unhealthy run: ${health.problems.join('; ')}`);

  if (health.protect) {
    console.log('🛡  Keeping the last published jobs.json and meta.json — this run looks broken.');
  }

  // Write output
  const dataDir = path.join(ROOT, 'data');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  const stamp = new Date().toISOString();
  const all = fresh.map(j => ({ ...j, seen_at: j.seen_at || stamp }));
  const lean = siteFeed(all);
  if (!health.protect) {
    fs.writeFileSync(ALL_F, JSON.stringify({ v: 9, count: all.length, updated_at: stamp, jobs: all }));
    fs.writeFileSync(JOBS_F, JSON.stringify({ v: 9, count: lean.length, total: all.length, updated_at: stamp, jobs: lean }));
    if (lean.length < all.length) console.log(`🪶 Site feed: ${lean.length} of ${all.length} jobs (full list in jobs-all.json)`);
  }

  if (!health.protect) fs.writeFileSync(META_F, JSON.stringify({
    v: 9,
    count: fresh.length,
    updated_at: new Date().toISOString(),
    sources,
    cities,
    elapsed_s: parseFloat(elapsed),
    mode,
  }, null, 2));

  // Update + save state
  state.last_full_run  = FORCE || !NEW_ONLY ? new Date().toISOString() : state.last_full_run;
  if (!health.protect) state.last_run_count = fresh.length;
  saveState(state);

  console.log(health.protect
    ? '\n⚠️  Done — kept the previous jobs.json and meta.json; wrote state.json and run-report.json\n'
    : '\n✅ Done — wrote data/jobs.json, data/meta.json, data/state.json, data/run-report.json\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error('Fatal:', e); process.exit(1); });
}

export {
  classifyIndia, detectFn, detectSeniority, isAgency, makeJob, dedup, fetchJSON,
  fetchPhenom, fetchAvature, fetchAmazon, fetchJibe, fetchGreenhouse, fetchLever, fetchAshby, fetchWorkable, fetchSmartRecruiters, fetchEightfold, fetchWorkday,
  scrapeCompany, recordState, main, ALL_F, fetchKeka, fetchZoho, fetchOracle, fetchText,
};
