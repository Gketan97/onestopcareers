/**
 * Common Crawl URL index reader (https://index.commoncrawl.org).
 * Lists every captured URL matching a pattern across the newest monthly crawls, so job boards are
 * discovered from where they actually appear on the web instead of guessed.
 * The same method freehire and job-board-aggregator use (both MIT, credited in README).
 */

const COLLINFO = 'https://index.commoncrawl.org/collinfo.json';
const UA = 'JobScout/10 (onestopcareers discovery; github.com/Gketan97/onestopcareers)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Temporary server trouble: worth waiting and retrying (the index is often overloaded). */
const TRANSIENT = new Set([429, 500, 502, 503, 504, 520, 522, 524]);

export class CommonCrawlError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * GET with polite pacing. Temporary errors (429 and 5xx) and dropped connections are retried with
 * growing waits (pace × 2^attempt, at most a minute), as Common Crawl asks of index clients.
 */
async function getText(fetchFn, url, { retries = 6, pace = 1000 } = {}) {
  let last = 'no answer';
  for (let i = 0; i < retries; i++) {
    await sleep(i === 0 ? pace : Math.min(60000, pace * 2 ** (i + 1)));
    let r;
    try {
      r = await fetchFn(url, { headers: { 'User-Agent': UA } });
    } catch (e) {
      last = e.message;
      continue;
    }
    if (TRANSIENT.has(r.status)) { last = `HTTP ${r.status}`; continue; }
    if (r.status === 404) return '';
    if (!r.ok) throw new CommonCrawlError(`Common Crawl HTTP ${r.status} for ${url.split('?')[0]}`, r.status);
    return await r.text();
  }
  throw new CommonCrawlError(`Common Crawl kept failing (${last}) for ${url.split('?')[0]}`);
}

/** The newest `count` crawl index endpoints, newest first. */
export async function latestCrawls(fetchFn, count = 3, opts) {
  const list = JSON.parse(await getText(fetchFn, COLLINFO, opts));
  return list.slice(0, count).map((c) => ({ id: c.id, api: c['cdx-api'] }));
}

/**
 * Every URL captured for `pattern` (e.g. "jobs.lever.co/*" or "*.keka.com") in the given crawls.
 * `keep(url)` filters lines as they stream in; `maxPagesPerCrawl` bounds very large patterns.
 *
 * Never fails the whole run: if a crawl's index won't answer with the server-side filter, it is asked
 * again without it (`keep` still filters); if it still won't answer, that crawl (or page) is skipped and
 * reported through `onProblem`, and the other crawls are still read.
 */
export async function listUrls(fetchFn, crawls, pattern, { keep = () => true, filter, maxPagesPerCrawl = 200, opts, onProblem = () => {} } = {}) {
  const urls = new Set();
  let noFilter = false;
  for (const crawl of crawls) {
    const attempts = filter && !noFilter ? [filter, null] : [null];
    for (const f of attempts) {
      // `filter` narrows huge domains server-side ("~url:x" = URL contains x).
      const q = `${crawl.api}?url=${pattern}&output=json&fl=url${f ? `&filter=${encodeURIComponent(f)}` : ''}`;
      let pages;
      try {
        const info = await getText(fetchFn, `${q}&showNumPages=true&pageSize=1`, opts);
        try { pages = JSON.parse(info || '{"pages":0}').pages || 0; } catch { pages = 0; }
      } catch (e) {
        // HTTP 400: this archive rejects the server-side filter. Not a problem worth reporting:
        // ask without it (`keep` still filters), and stop sending it for this pattern.
        if (f && e.status === 400) {
          noFilter = true;
          continue;
        }
        onProblem(`${crawl.id} ${pattern}${f ? ' (filtered)' : ''}: ${e.message}`);
        continue; // try without the filter, or give up on this crawl
      }
      if (pages > maxPagesPerCrawl) {
        onProblem(`${crawl.id} ${pattern}: read the first ${maxPagesPerCrawl} of ${pages} index pages (some boards may be missed)`);
      }
      for (let p = 0; p < Math.min(pages, maxPagesPerCrawl); p++) {
        let body;
        try {
          body = await getText(fetchFn, `${q}&page=${p}&pageSize=1`, opts);
        } catch (e) {
          onProblem(`${crawl.id} ${pattern} page ${p + 1} of ${pages}: ${e.message}`);
          continue;
        }
        for (const line of body.split('\n')) {
          if (!line.trim()) continue;
          try {
            const url = JSON.parse(line).url;
            if (url && keep(url)) urls.add(url);
          } catch { /* skip malformed lines */ }
        }
      }
      break; // this crawl answered
    }
  }
  return urls;
}
