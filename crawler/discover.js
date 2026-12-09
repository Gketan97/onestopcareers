/**
 * JobScout board discovery
 * =========================
 * Finds job boards instead of guessing them:
 *   1. Common Crawl's public URL index → every captured URL on each platform's board hosts
 *   2. recognise each URL as { platform, board }
 *   3. probe each board live through the same connector the daily crawl uses
 *   4. keep boards with at least one India job → config/discovered.json
 *
 * The daily crawl reads config/discovered.json together with config/companies.json; manual entries
 * always win (see mergeDiscovered in crawler.js). This never changes data/jobs.json.
 *
 * Incremental: data/discover-state.json remembers every board seen and when it was checked. Each run
 * checks unchecked boards first, then boards due a re-check (India boards after 30 days, others after
 * 90), up to --max-probes. Probes run one at a time, to stay polite to every platform.
 *
 * Method credit: freehire (github.com/strelov1/freehire) and job-board-aggregator
 * (github.com/Feashliaa/job-board-aggregator), both MIT. Their data is not used.
 *
 *   node discover.js                                  # all platforms
 *   node discover.js --platforms keka,zohorecruit     # some platforms
 *   node discover.js --max-probes 500                 # smaller run
 *   node discover.js --skip-crawl                     # only re-probe boards already known
 */

import nodeFetch from 'node-fetch';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { recognize } from './lib/recognize.js';
import { latestCrawls, listUrls } from './lib/commoncrawl.js';
import * as crawler from './crawler.js';
import { adaptivePool } from './lib/pool.js';

/** Where each platform's boards live, and which captured URLs are worth recognising. */
export const PLATFORMS = {
  greenhouse:      { patterns: ['boards.greenhouse.io/*', 'job-boards.greenhouse.io/*'] },
  lever:           { patterns: ['jobs.lever.co/*'] },
  ashby:           { patterns: ['jobs.ashbyhq.com/*'] },
  workable:        { patterns: ['apply.workable.com/*'] },
  smartrecruiters: { patterns: ['jobs.smartrecruiters.com/*'] },
  workday:         { patterns: ['*.myworkdayjobs.com'] },
  keka:            { patterns: ['*.keka.com'], filter: '~url:/careers' },
  zohorecruit:     { patterns: ['*.zohorecruit.in', '*.zohorecruit.com', '*.zohorecruit.eu'], filter: '~url:/jobs' },
  oracle:          { patterns: ['*.oraclecloud.com'], filter: '~url:CandidateExperience' },
};

const CONNECTOR = {
  greenhouse: crawler.fetchGreenhouse,
  lever: crawler.fetchLever,
  ashby: crawler.fetchAshby,
  workable: crawler.fetchWorkable,
  smartrecruiters: crawler.fetchSmartRecruiters,
  workday: crawler.fetchWorkday,
  keka: crawler.fetchKeka,
  zohorecruit: crawler.fetchZoho,
  oracle: crawler.fetchOracle,
};

/**
 * Platforms checked by default. Workable is left out: its public feed (lib/workablefeed.js) already
 * brings every India job on Workable into the daily crawl, so probing its boards one by one adds nothing.
 * Run it explicitly with --platforms workable if the feed is ever switched off.
 */
export const DEFAULT_PLATFORMS = Object.keys(PLATFORMS).filter((p) => p !== 'workable');

/** Boards checked at the same time on each platform, at most (v13; each starts at 1 and ramps up). */
export const PROBE_CONCURRENCY = {
  greenhouse: 6, lever: 6, ashby: 3, workable: 2, smartrecruiters: 3, workday: 3, keka: 3, zohorecruit: 2, oracle: 1,
};

/**
 * Seed boards: job boards of companies known to hire in India, checked before anything else.
 * config/seeds.json is built from OpenJobs (github.com/outscal/OpenJobs, MIT; © 2026 Santiago
 * Fernández de Valderrama and Outscal): every ATS link of a company whose postings include India,
 * read with the same recogniser as Common Crawl URLs. Seeds are only candidates: each is probed like
 * any other board and kept only if it has recent India jobs.
 */
export function addSeeds(state, seeds = [], source = 'seed') {
  let added = 0;
  for (const s of seeds) {
    if (!s?.platform || !s.board || !PLATFORMS[s.platform]) continue;
    const key = `${s.platform}:${String(s.board).toLowerCase()}`;
    const b = state.boards[key];
    if (!b) {
      state.boards[key] = { platform: s.platform, board: s.board, api_base: s.api_base, name: s.name, seed: source, checked: null, india: 0, total: 0 };
      added += 1;
    } else {
      b.seed ??= source;
      if (s.name && !b.name) b.name = s.name;
    }
  }
  return added;
}

const DAY = 86400000;
export const RECHECK_DAYS = { india: 30, other: 90, error: 7 };
/** After this many refusals in a row (403, 429), a platform is left alone for the rest of the run. */
export const REFUSALS_TO_PAUSE = 5;
const RECENT_DAYS = 30;
const PALETTE = ['#2563EB', '#0F766E', '#7C3AED', '#B45309', '#BE185D', '#1D4ED8', '#334155', '#C2410C', '#15803D', '#9333EA'];

export function prettyName(board) {
  return String(board)
    .replace(/\.(zohorecruit)\..*$/, '')
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function colorFor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/** The company object a connector expects for a discovered board. */
export function companyFor(platform, entry) {
  const name = entry.name || prettyName(entry.board);
  // Tier 2 (an unknown location counts as India) only where the platform says the employer is Indian:
  // Keka, and Zoho Recruit boards in its India region (.in). Zoho's .com/.eu boards are mostly
  // employers abroad, so they are judged strictly by each job's stated location.
  const indian = platform === 'keka' || (platform === 'zohorecruit' && /\.zohorecruit\.in$/.test(entry.board));
  const co = { n: name, s: entry.board, t: indian ? 2 : 3, c: colorFor(name) };
  if (platform === 'workday') {
    co.api_base = entry.api_base;
    co.tenant = entry.board.split('.')[0];
    co.n = entry.name || prettyName(co.tenant);
  }
  return co;
}

/** Which boards to probe this run: never-checked first, then the longest-overdue re-checks. */
export function dueBoards(state, platforms, now, maxProbes) {
  const due = [];
  for (const [key, b] of Object.entries(state.boards)) {
    if (!platforms.includes(b.platform)) continue;
    // Unchecked seed boards (companies known to hire in India) come first, then other unchecked boards.
    if (!b.checked) { due.push({ key, rank: b.seed ? -1 : 0 }); continue; }
    const age = (now - Date.parse(b.checked)) / DAY;
    // Errors are often temporary (an outage, a rate limit): check them again within a week.
    const limit = b.status === 'error' ? RECHECK_DAYS.error : b.india > 0 ? RECHECK_DAYS.india : RECHECK_DAYS.other;
    if (age >= limit) due.push({ key, rank: 1, age });
  }
  due.sort((a, b) => a.rank - b.rank || (b.age || 0) - (a.age || 0) || a.key.localeCompare(b.key));
  return due.slice(0, maxProbes).map((d) => d.key);
}

/** Greenhouse publishes each board's company name; use it for boards we keep. */
async function greenhouseName(board) {
  const d = await crawler.fetchJSON(`https://boards-api.greenhouse.io/v1/boards/${board}`, {}, 2);
  return typeof d?.name === 'string' && d.name.trim() ? d.name.trim() : null;
}

/** Probe one board with the daily crawl's own connector: how many jobs, how many in India. */
export async function probe(platform, entry) {
  const co = companyFor(platform, entry);
  const { value: jobs, error, diag } = await crawler.withDiag(() => CONNECTOR[platform](co));
  if (error) return { status: 'error', reason: error.message, india: 0, total: 0 };
  // Only recent India jobs count (undated ones are given the benefit of the doubt): a board whose
  // India postings are all months old is not worth crawling every day (v12).
  const cutoff = new Date(Date.now() - RECENT_DAYS * DAY).toISOString().slice(0, 10);
  const recent = jobs.filter((j) => !j.posted_at || j.posted_at >= cutoff).length;
  const outcome = crawler.classifyOutcome(diag, recent);
  return { ...outcome, india: recent, total: diag.received };
}

/**
 * One discovery run. Pure apart from the network calls, so tests can drive it with a fake network.
 * Returns the updated state, the discovered company list and a summary.
 */
export async function runDiscovery({ fetchFn = nodeFetch, platforms = Object.keys(PLATFORMS), maxProbes = 1500,
  skipCrawl = false, crawlCount = 3, state = { boards: {} }, now = Date.now(), ccOpts, log = console.log,
  deadline = Infinity, clock = Date.now, onCheckpoint = () => {}, checkpointEvery = 200 } = {}) {
  const summary = {};
  for (const p of platforms) summary[p] = { found: 0, newBoards: 0, probed: 0, india: 0, noIndia: 0, empty: 0, error: 0 };
  const problems = [];

  // 1–2. Candidate boards from Common Crawl.
  // A Common Crawl outage never stops the run: known boards are still checked below.
  let crawls = [];
  if (!skipCrawl) {
    try {
      crawls = await latestCrawls(fetchFn, crawlCount, ccOpts);
      log(`🕸  Common Crawl: ${crawls.map((c) => c.id).join(', ')}`);
    } catch (e) {
      problems.push(`Common Crawl's list of crawls: ${e.message}`);
      log(`⚠️  Common Crawl unavailable (${e.message}); checking known boards only`);
    }
  }
  if (crawls.length) {
    for (const platform of platforms) {
      const spec = PLATFORMS[platform];
      const found = new Map();
      for (const pattern of spec.patterns) {
        if (clock() > deadline) break;
        // Boards are recorded as index lines stream in; URLs themselves are never stored (memory).
        await listUrls(fetchFn, crawls, pattern, {
          filter: spec.filter,
          keep: (u) => {
            const r = recognize(u);
            if (r?.platform === platform) found.set(r.board.toLowerCase(), r);
            return false;
          },
          opts: ccOpts,
          onProblem: (msg) => { problems.push(msg); log(`  ⚠️  ${msg}`); },
        });
      }
      summary[platform].found = found.size;
      for (const r of found.values()) {
        const key = `${platform}:${r.board.toLowerCase()}`;
        if (!state.boards[key]) {
          state.boards[key] = { platform, board: r.board, api_base: r.api_base, checked: null, india: 0, total: 0 };
          summary[platform].newBoards += 1;
        }
      }
      log(`  ${platform}: ${found.size} boards in the index (${summary[platform].newBoards} new)`);
    }
  }

  // 3. Probe due boards. v13: platforms run side by side, each with a few boards at a time (starting
  // at one and ramping up while the platform answers), and the run's budget is shared out in turns
  // between platforms — before, one platform's backlog could take a whole run while the others waited.
  const due = dueBoards(state, platforms, now, Infinity);
  const queues = new Map(platforms.map((p) => [p, []]));
  for (const key of due) queues.get(state.boards[key].platform)?.push(key);
  const picked = new Map(platforms.map((p) => [p, []]));
  for (let taken = 0, round = 0; taken < maxProbes; round += 1) {
    let any = false;
    for (const p of platforms) {
      const key = queues.get(p)[round];
      if (key === undefined || taken >= maxProbes) continue;
      picked.get(p).push(key);
      taken += 1;
      any = true;
    }
    if (!any) break;
  }
  log(`🔎 Probing ${[...picked.values()].reduce((n, q) => n + q.length, 0)} boards (${[...picked].filter(([, q]) => q.length).map(([p, q]) => `${p} ${q.length}`).join(', ')})`);
  const refusals = {};
  const paused = new Set();
  let probedCount = 0;
  let stoppedEarly = false;
  const probeOne = async (key) => {
    const b = state.boards[key];
    // The clock is read once per board, so the time limit behaves as in the one-at-a-time version.
    if (stoppedEarly || clock() > deadline) { stoppedEarly = true; return 'ok'; }
    const result = await probe(b.platform, b);
    // Circuit breaker: a platform refusing us (403/429) is rate limiting, not broken boards. Stop asking
    // it for this run and leave the rest of its boards unchecked, instead of marking them as errors.
    if (result.status === 'error' && /HTTP (403|429)|rate limited|Cloudflare/.test(result.reason || '')) {
      refusals[b.platform] = (refusals[b.platform] || 0) + 1;
      if (refusals[b.platform] >= REFUSALS_TO_PAUSE && !paused.has(b.platform)) {
        paused.add(b.platform);
        problems.push(`${b.platform}: paused for this run after ${REFUSALS_TO_PAUSE} refusals in a row (${result.reason})`);
        log(`  ⏸  ${b.platform} paused after ${REFUSALS_TO_PAUSE} refusals`);
      }
      return 'refused';
    }
    refusals[b.platform] = 0;
    if (b.platform === 'greenhouse' && result.india > 0 && !b.name) b.name = (await greenhouseName(b.board)) || undefined;
    Object.assign(b, { checked: new Date(now).toISOString(), india: result.india, total: result.total, status: result.status, reason: result.reason || undefined });
    const s = summary[b.platform];
    s.probed += 1;
    if (result.india > 0) s.india += 1;
    else if (result.status === 'filtered') s.noIndia += 1;
    else if (result.status === 'error') s.error += 1;
    else s.empty += 1;
    probedCount += 1;
    if (probedCount % checkpointEvery === 0) onCheckpoint(state);
    return 'ok';
  };
  await Promise.all(platforms.map((p) => adaptivePool(picked.get(p), PROBE_CONCURRENCY[p] || 1, probeOne,
    () => paused.has(p) || stoppedEarly)));
  if (stoppedEarly) problems.push('Stopped at the time limit; the next run continues where this one stopped.');

  // 4. Boards with India jobs become the discovered company list.
  const discovered = { generated_at: new Date(now).toISOString(), platforms: {} };
  for (const b of Object.values(state.boards)) {
    if (!(b.india > 0)) continue;
    const co = companyFor(b.platform, b);
    // Oracle boards have no readable company name (hosts look like "fa-evmr-saasfaprod1…"):
    // hold them back until a name is set in companies.json, instead of showing a code on the site.
    const status = b.platform === 'oracle' && !b.name ? 'needs-name' : 'active';
    (discovered.platforms[b.platform] ??= []).push({
      ...co, status, src: 'discovered', india: b.india, total: b.total, checked: b.checked,
    });
  }
  for (const list of Object.values(discovered.platforms)) list.sort((a, b) => b.india - a.india || a.n.localeCompare(b.n));

  const pending = dueBoards(state, platforms, now + 1, Infinity).length;
  return { state, discovered, summary, pending, problems };
}

export function discoveryMarkdown(summary, discovered, pending, problems = []) {
  const lines = ['## Board discovery', ''];
  lines.push('| Platform | Boards in Common Crawl | New this run | Checked this run | ✓ India jobs | · No India jobs | ○ Empty | ✗ Error | Boards kept |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const [p, s] of Object.entries(summary)) {
    const kept = (discovered.platforms[p] || []).length;
    lines.push(`| ${p} | ${s.found} | ${s.newBoards} | ${s.probed} | ${s.india} | ${s.noIndia} | ${s.empty} | ${s.error} | ${kept} |`);
  }
  const jobs = Object.values(discovered.platforms).flat().reduce((n, b) => n + b.india, 0);
  const held = Object.values(discovered.platforms).flat().filter((b) => b.status !== 'active').length;
  lines.push('', `**${Object.values(discovered.platforms).flat().length} boards with India jobs** (about ${jobs} India jobs).`);
  if (held) lines.push(`${held} held back until they have a company name (set it in companies.json).`);
  if (pending) lines.push(`${pending} boards still waiting to be checked — the next run continues.`);
  if (problems.length) {
    lines.push('', `### Common Crawl problems (${problems.length})`, '',
      'Temporary index errors are retried; anything still failing was skipped, and the next run tries again.', '');
    for (const p of problems.slice(0, 30)) lines.push(`- ${p}`);
    if (problems.length > 30) lines.push(`- …and ${problems.length - 30} more`);
  }
  return lines.join('\n') + '\n';
}

export async function cli(fetchFn = nodeFetch, ccOpts) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
  const platforms = (arg('--platforms') || DEFAULT_PLATFORMS.join(',')).split(',').map((s) => s.trim()).filter((p) => PLATFORMS[p]);
  const maxProbes = Number(arg('--max-probes') || 1500);
  // Stop cleanly before GitHub's 5-hour limit; progress is saved along the way (checkpoints).
  const budgetMin = Number(arg('--time-budget-min') || 240);
  const root = process.cwd();
  const stateFile = path.join(root, 'data', 'discover-state.json');
  const outFile = path.join(root, 'config', 'discovered.json');
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { boards: {} };
  const seedFile = path.join(root, 'config', 'seeds.json');
  if (fs.existsSync(seedFile)) {
    const seeds = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
    const added = addSeeds(state, seeds.boards || seeds, seeds.source || 'seed');
    console.log(`🌱 ${added} new seed boards from config/seeds.json`);
  }
  const saveState = (st) => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(st, null, 1));
  };

  const { discovered, summary, pending, problems } = await runDiscovery({
    fetchFn, ccOpts, platforms, maxProbes, state, skipCrawl: process.argv.includes('--skip-crawl'),
    deadline: Date.now() + budgetMin * 60000,
    onCheckpoint: (st) => { saveState(st); console.log('💾 Progress saved'); },
  });
  saveState(state);
  // Keep boards for platforms not run this time.
  const previous = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : { platforms: {} };
  for (const [p, list] of Object.entries(previous.platforms || {})) {
    if (!platforms.includes(p)) discovered.platforms[p] = list;
  }
  fs.writeFileSync(outFile, JSON.stringify(discovered, null, 1));
  const md = discoveryMarkdown(summary, discovered, pending, problems);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log('\n' + md);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().catch((e) => { console.error('Fatal:', e); process.exit(1); });
}
