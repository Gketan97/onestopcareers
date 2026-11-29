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

const DAY = 86400000;
export const RECHECK_DAYS = { india: 30, other: 90 };
// Platforms built for Indian employers: a board with no location is most likely in India.
const INDIAN_PLATFORMS = new Set(['keka', 'zohorecruit']);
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
  const co = { n: name, s: entry.board, t: INDIAN_PLATFORMS.has(platform) ? 2 : 3, c: colorFor(name) };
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
    if (!b.checked) { due.push({ key, rank: 0 }); continue; }
    const age = (now - Date.parse(b.checked)) / DAY;
    const limit = b.india > 0 ? RECHECK_DAYS.india : RECHECK_DAYS.other;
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
  crawler.beginDiag();
  let jobs = [];
  try {
    jobs = await CONNECTOR[platform](co);
  } catch (e) {
    crawler.endDiag();
    return { status: 'error', reason: e.message, india: 0, total: 0 };
  }
  const diag = crawler.endDiag();
  const outcome = crawler.classifyOutcome(diag, jobs.length);
  return { ...outcome, india: jobs.length, total: diag.received };
}

/**
 * One discovery run. Pure apart from the network calls, so tests can drive it with a fake network.
 * Returns the updated state, the discovered company list and a summary.
 */
export async function runDiscovery({ fetchFn = nodeFetch, platforms = Object.keys(PLATFORMS), maxProbes = 1500,
  skipCrawl = false, crawlCount = 3, state = { boards: {} }, now = Date.now(), ccOpts, log = console.log } = {}) {
  const summary = {};
  for (const p of platforms) summary[p] = { found: 0, newBoards: 0, probed: 0, india: 0, noIndia: 0, empty: 0, error: 0 };

  // 1–2. Candidate boards from Common Crawl.
  if (!skipCrawl) {
    const crawls = await latestCrawls(fetchFn, crawlCount, ccOpts);
    log(`🕸  Common Crawl: ${crawls.map((c) => c.id).join(', ')}`);
    for (const platform of platforms) {
      const spec = PLATFORMS[platform];
      const found = new Map();
      for (const pattern of spec.patterns) {
        const urls = await listUrls(fetchFn, crawls, pattern, {
          filter: spec.filter,
          keep: (u) => recognize(u)?.platform === platform,
          opts: ccOpts,
        });
        for (const u of urls) {
          const r = recognize(u);
          if (r) found.set(r.board.toLowerCase(), r);
        }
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

  // 3. Probe due boards, one at a time.
  const queue = dueBoards(state, platforms, now, maxProbes);
  log(`🔎 Probing ${queue.length} boards`);
  for (const key of queue) {
    const b = state.boards[key];
    const result = await probe(b.platform, b);
    if (b.platform === 'greenhouse' && result.india > 0 && !b.name) b.name = (await greenhouseName(b.board)) || undefined;
    Object.assign(b, { checked: new Date(now).toISOString(), india: result.india, total: result.total, status: result.status, reason: result.reason || undefined });
    const s = summary[b.platform];
    s.probed += 1;
    if (result.india > 0) s.india += 1;
    else if (result.status === 'filtered') s.noIndia += 1;
    else if (result.status === 'error') s.error += 1;
    else s.empty += 1;
  }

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
  return { state, discovered, summary, pending };
}

export function discoveryMarkdown(summary, discovered, pending) {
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
  return lines.join('\n') + '\n';
}

export async function cli(fetchFn = nodeFetch, ccOpts) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
  const platforms = (arg('--platforms') || Object.keys(PLATFORMS).join(',')).split(',').map((s) => s.trim()).filter((p) => PLATFORMS[p]);
  const maxProbes = Number(arg('--max-probes') || 1500);
  const root = process.cwd();
  const stateFile = path.join(root, 'data', 'discover-state.json');
  const outFile = path.join(root, 'config', 'discovered.json');
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { boards: {} };

  const { discovered, summary, pending } = await runDiscovery({
    fetchFn, ccOpts, platforms, maxProbes, state, skipCrawl: process.argv.includes('--skip-crawl'),
  });
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 1));
  // Keep boards for platforms not run this time.
  const previous = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : { platforms: {} };
  for (const [p, list] of Object.entries(previous.platforms || {})) {
    if (!platforms.includes(p)) discovered.platforms[p] = list;
  }
  fs.writeFileSync(outFile, JSON.stringify(discovered, null, 1));
  const md = discoveryMarkdown(summary, discovered, pending);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log('\n' + md);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().catch((e) => { console.error('Fatal:', e); process.exit(1); });
}
