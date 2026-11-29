/**
 * Common Crawl URL index reader (https://index.commoncrawl.org).
 * Lists every captured URL matching a pattern across the newest monthly crawls, so job boards are
 * discovered from where they actually appear on the web instead of guessed.
 * The same method freehire and job-board-aggregator use (both MIT, credited in README).
 */

const COLLINFO = 'https://index.commoncrawl.org/collinfo.json';
const UA = 'JobScout/10 (onestopcareers discovery; github.com/Gketan97/onestopcareers)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** GET with polite pacing and backoff on 503/429 (the index throttles busy clients). */
async function getText(fetchFn, url, { retries = 5, pace = 1000 } = {}) {
  for (let i = 0; i < retries; i++) {
    await sleep(i === 0 ? pace : pace * 2 ** i);
    let r;
    try {
      r = await fetchFn(url, { headers: { 'User-Agent': UA } });
    } catch (e) {
      if (i === retries - 1) throw e;
      continue;
    }
    if (r.status === 503 || r.status === 429) continue;
    if (r.status === 404) return '';
    if (!r.ok) throw new Error(`Common Crawl HTTP ${r.status} for ${url.split('?')[0]}`);
    return await r.text();
  }
  throw new Error(`Common Crawl kept refusing ${url.split('?')[0]} (busy)`);
}

/** The newest `count` crawl index endpoints, newest first. */
export async function latestCrawls(fetchFn, count = 3, opts) {
  const list = JSON.parse(await getText(fetchFn, COLLINFO, opts));
  return list.slice(0, count).map((c) => ({ id: c.id, api: c['cdx-api'] }));
}

/**
 * Every URL captured for `pattern` (e.g. "jobs.lever.co/*" or "*.keka.com") in the given crawls.
 * `keep(url)` filters lines as they stream in; `maxPagesPerCrawl` bounds very large patterns.
 */
export async function listUrls(fetchFn, crawls, pattern, { keep = () => true, filter, maxPagesPerCrawl = 200, opts } = {}) {
  const urls = new Set();
  for (const crawl of crawls) {
    // `filter` narrows huge domains server-side ("~url:x" = URL contains x); `keep` still checks every line.
    const q = `${crawl.api}?url=${pattern}&output=json&fl=url${filter ? `&filter=${encodeURIComponent(filter)}` : ''}`;
    const info = await getText(fetchFn, `${q}&showNumPages=true&pageSize=1`, opts);
    let pages = 0;
    try { pages = JSON.parse(info || '{"pages":0}').pages || 0; } catch { pages = 0; }
    for (let p = 0; p < Math.min(pages, maxPagesPerCrawl); p++) {
      const body = await getText(fetchFn, `${q}&page=${p}&pageSize=1`, opts);
      for (const line of body.split('\n')) {
        if (!line.trim()) continue;
        try {
          const url = JSON.parse(line).url;
          if (url && keep(url)) urls.add(url);
        } catch { /* skip malformed lines */ }
      }
    }
  }
  return urls;
}
