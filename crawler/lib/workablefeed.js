/**
 * Workable's public job feed (v13)
 * =================================
 * Workable publishes one XML feed with the open postings of every company on Workable, rebuilt every
 * hour for job boards: https://www.workable.com/boards/workable.xml
 *   <source><job><title/><date/><referencenumber/><url/><company/><city/><state/><country/>
 *     <remote/><description/><category/>…</job>…</source>
 * So India jobs on Workable need no company list: the feed says which companies are hiring here.
 *
 * The feed is large (about 870 MB of XML, sent gzipped), so it is read as a stream and only India
 * postings are kept. A feed cut short is rejected whole, never published in part: the crawler then
 * keeps the feed jobs of the last good run. Workable answers a second full download within an hour
 * with HTTP 429, so the crawl reads it at most once a day (the usual 23-hour cooldown).
 * A posting open in several places has one <job> per place, all with the same <url>: they become one
 * job. Workable asks that <url> values are not changed.
 *
 * Method credit: job-board-aggregator (github.com/Feashliaa/job-board-aggregator, MIT).
 */

export const WORKABLE_FEED_URL = 'https://www.workable.com/boards/workable.xml';
const DOWNLOAD_LIMIT_MS = 12 * 60 * 1000;
const PALETTE = ['#2563EB', '#0F766E', '#7C3AED', '#B45309', '#BE185D', '#1D4ED8', '#334155', '#C2410C', '#15803D', '#9333EA'];

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s) {
  return s
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ENTITIES[e])
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .trim();
}

/** Text of <tag>…</tag> in one <job> block, CDATA or not; '' if absent. */
export function field(block, tag) {
  const open = block.indexOf(`<${tag}>`);
  if (open === -1) return '';
  const close = block.indexOf(`</${tag}>`, open);
  if (close === -1) return '';
  let v = block.slice(open + tag.length + 2, close);
  const cdata = v.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return cdata ? cdata[1].trim() : decode(v);
}

function isIndia(country) {
  const c = country.trim().toLowerCase();
  return c === 'in' || c === 'ind' || c === 'india';
}

function colorFor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function isoDay(text) {
  const t = Date.parse(text);
  return Number.isNaN(t) ? '' : new Date(t).toISOString().slice(0, 10);
}

/**
 * Parses the feed from an async iterable of chunks (Buffers or strings). Keeps India rows only.
 * Returns { rows, received, complete }: complete is false when the document never reached </source>.
 */
export async function parseFeed(chunks) {
  const decoder = new TextDecoder();
  const rows = [];
  let received = 0;
  let buf = '';
  let complete = false;
  for await (const chunk of chunks) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let pos = 0;
    for (;;) {
      const start = buf.indexOf('<job>', pos);
      if (start === -1) break;
      const end = buf.indexOf('</job>', start);
      if (end === -1) { pos = start; break; }
      const block = buf.slice(start + 5, end);
      pos = end + 6;
      received += 1;
      // Cheap test first: most of the feed is not India.
      const country = field(block, 'country');
      if (!isIndia(country)) continue;
      rows.push({
        title: field(block, 'title'),
        company: field(block, 'company'),
        url: field(block, 'url'),
        date: field(block, 'date'),
        city: field(block, 'city'),
        state: field(block, 'state'),
        remote: field(block, 'remote').toLowerCase() === 'true',
        category: field(block, 'category'),
      });
    }
    if (buf.indexOf('</source>', pos) !== -1) complete = true;
    // Keep only the unfinished tail (an open <job>, or a few bytes that may hold the start of a tag).
    buf = pos > 0 ? buf.slice(pos) : buf.length > 64 && buf.indexOf('<job>') === -1 ? buf.slice(-64) : buf;
  }
  return { rows, received, complete };
}

/** India feed rows → jobs: one per posting URL, earliest date, the first stated city. */
export function feedJobs(rows, makeJob) {
  const byUrl = new Map();
  for (const r of rows) {
    if (!r.title || !r.company || !/^https:\/\//.test(r.url)) continue;
    const list = byUrl.get(r.url) || [];
    list.push(r);
    byUrl.set(r.url, list);
  }
  const jobs = [];
  for (const [url, list] of byUrl) {
    list.sort((a, b) => (isoDay(a.date) || '9999').localeCompare(isoDay(b.date) || '9999'));
    const first = list.find((r) => r.city) || list[0];
    const remote = list.some((r) => r.remote);
    const place = [first.city, first.state].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
    const location = place ? `${place}, India` : remote ? 'Remote, India' : 'India';
    const code = url.match(/\/j\/([A-Za-z0-9]+)/)?.[1];
    jobs.push(makeJob({
      id: code ? `wk-${code}` : `wkf-${hash(url)}`,
      title: first.title,
      company: first.company,
      location,
      mode: remote ? 'remote' : undefined,
      dept: first.category,
      url,
      color: colorFor(first.company),
      tier: 3,
      posted_at: isoDay(list[0].date),
      src: 'workable',
      via: 'workable-feed',
    }));
  }
  return jobs;
}

function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

/** Downloads and parses the feed. Throws on a cut-short feed; records HTTP status through noteHttp. */
export async function fetchWorkableFeed({ fetchFn, makeJob, noteHttp = () => {}, noteReceived = () => {}, url = WORKABLE_FEED_URL }) {
  const started = Date.now();
  const r = await fetchFn(url, {
    headers: { 'User-Agent': 'JobScout/13 (github.com/Gketan97/onestopcareers)', Accept: 'application/xml' },
    redirect: 'manual',
    signal: AbortSignal.timeout(DOWNLOAD_LIMIT_MS),
  });
  noteHttp(r.status);
  if (r.status !== 200) {
    console.log(`  ⚠️  Workable feed: HTTP ${r.status}`);
    return [];
  }
  const chunks = r.body && typeof r.body[Symbol.asyncIterator] === 'function' ? r.body : [await r.text()];
  const { rows, received, complete } = await parseFeed(chunks);
  if (!complete) throw new Error(`Workable feed ended early after ${received} postings; keeping the last good feed`);
  noteReceived(received);
  const jobs = feedJobs(rows, makeJob);
  console.log(`  📰 Workable feed: ${received.toLocaleString()} postings worldwide, ${jobs.length} in India (${Math.round((Date.now() - started) / 1000)}s)`);
  return jobs;
}
