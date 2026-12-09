import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The crawler logs its progress. Printed from inside a test file, those lines can corrupt the test runner's own
// messages ("Unable to deserialize cloned data"), failing a run at random; keep them quiet here.
console.log = () => {};
import {
  __setFetch, classifyOutcome, fetchGreenhouse, greenhouseDepartments, makeJob, withDiag, fetchJSON, CONCURRENCY,
} from '../crawler.js';
import { detectFn, detectSeniority, isAgency } from '../lib/classify.js';
import { adaptivePool, mapPool } from '../lib/pool.js';
import { feedJobs, field, fetchWorkableFeed, parseFeed } from '../lib/workablefeed.js';
import { DEFAULT_PLATFORMS, addSeeds, dueBoards, runDiscovery } from '../discover.js';

const res = (status, body, headers = {}) => ({
  status, ok: status < 400,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

describe('role classification (v13)', () => {
  // Real titles from the 2026-12-09 crawl that the old rules filed as "other" or got wrong.
  const cases = [
    ['Software Development Engineer 2', '', 'engineering'],
    ['Mobile Engineer', 'Engineering', 'engineering'],
    ['Senior Database Engineer', 'All Cost Centers', 'engineering'],
    ['Full Stack Software Engineer - AI Finance Agent', 'Engineering', 'engineering'],
    ['Data Science Manager, Risk', '', 'data'],
    ['Senior Product Analyst', '', 'data'],
    ['Applied Scientist III', '', 'data'],
    ['Business Analyst', '', 'data'],
    ['Data Analyst- Finance', 'Finance', 'data'],
    ['Staff Product Manager - Finance (RTR)', '', 'product'],
    ['Product Management – Risk Product', 'Product', 'product'],
    ['Product Designer', '', 'design'],
    ['Product Marketing Manager', '', 'marketing'],
    ["Founder's Office — Strategic Projects Lead", "Founder's Office", 'bizops'],
    ['Manager- M&A', 'Finance, Legal & PR', 'bizops'],
    ['Chief of Staff', '', 'bizops'],
    ['Deployment Strategist II', 'Business & Strategy', 'bizops'],
    ['Engagement Manager', '', 'consulting'],
    ['Strategy Consultant', '', 'consulting'],
    ['SAP FICO Consultant', '', 'engineering'],
    ['Solutions Engineer, India', 'GTM', 'sales'],
    ['Account Development Representative', '', 'sales'],
    ['Manager, Key Accounts', '', 'sales'],
    ['Associate TSE', '', 'cx'],
    ['GSOC Analyst', 'Security', 'security'],
    ['Financial Analyst', '', 'finance'],
    ['AP & Expenses Projects Analyst', '', 'finance'],
    ['Practice Counsel', '', 'legal'],
    ['Senior Talent Partner, India', '', 'people'],
    ['Assistant Manager- Copy Writer', 'Enabling', 'marketing'],
    ['Manager - Graphic & Presentation Design', 'Corporate', 'design'],
    ['Team Lead', 'Guest Delight', 'cx'],
    ['Executive Assistant', '', 'other'],
  ];
  for (const [title, dept, fn] of cases) {
    it(`${title} → ${fn}`, () => assert.equal(detectFn(title, dept), fn));
  }

  it('uses the department only when the title says nothing', () => {
    assert.equal(detectFn('Senior Associate', 'Strategy & Planning'), 'bizops');
    assert.equal(detectFn('Senior Associate', ''), 'other');
    assert.equal(detectFn('Software Engineer', 'Marketing'), 'engineering', 'the title wins');
  });

  it('makeJob classifies with the department too', () => {
    assert.equal(makeJob({ id: 'x', title: 'Team Lead', dept: 'Guest Delight' }).fn, 'cx');
  });
});

describe('seniority (v13)', () => {
  const cases = [
    ['Sr. Software Engineer', 'senior'],
    ['Software Engineer III', 'senior'],
    ['SDE IV (ML Engineering)', 'senior'],
    ['Software Development Engineer 2', 'mid'],
    ['Software Engineer I, Frontend', 'junior'],
    ['Technical Support Engineer L1 - Storage', 'junior'],
    ['Talent Acquisition Internship', 'junior'],
    ['Associate Product Manager', 'junior'],
    ['Assistant Manager - Finance', 'mid'],
    ['Lead Qualification Specialist', 'mid'],
    ['Staff Engineer', 'staff'],
    ['AVP Enterprise Accounts', 'director'],
    ['Head of Growth', 'director'],
    ['Product Manager', 'mid'],
  ];
  for (const [title, level] of cases) it(`${title} → ${level}`, () => assert.equal(detectSeniority(title), level));
});

describe('staffing agencies', () => {
  it('flags agencies by company name, and only them', () => {
    assert.equal(isAgency('TeamLease Services'), true);
    assert.equal(isAgency('Bullpen Talent'), true);
    assert.equal(isAgency('Weekday AI'), true, 'posts roles for unnamed clients (330 jobs on 9 Dec)');
    assert.equal(isAgency('Pavago'), true);
    assert.equal(isAgency('Razorpay'), false);
    assert.equal(makeJob({ id: 'a', title: 'Analyst', company: 'Randstad India' }).agency, true);
    assert.equal('agency' in makeJob({ id: 'b', title: 'Analyst', company: 'Swiggy' }), false);
  });
});

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<source><publisher>Workable</publisher>
<job><title><![CDATA[Business Analyst]]></title><date>Mon, 07 Dec 2026 10:00:00 UTC</date><referencenumber>A1</referencenumber>
<url>https://apply.workable.com/j/ABC123</url><company><![CDATA[Acme India]]></company><city>Bengaluru</city><state>Karnataka</state><country>IN</country><remote>false</remote><description><![CDATA[<p>Join us &amp; grow</p>]]></description><category>Analytics</category></job>
<job><title>Business Analyst</title><date>Fri, 04 Dec 2026 10:00:00 UTC</date><url>https://apply.workable.com/j/ABC123</url><company>Acme India</company><city>Pune</city><country>IN</country><remote>false</remote></job>
<job><title>Engineer</title><date>Mon, 07 Dec 2026 10:00:00 UTC</date><url>https://apply.workable.com/j/ZZZ999</url><company>Berlin GmbH</company><city>Berlin</city><country>DE</country><remote>false</remote></job>
<job><title>Growth &amp; Strategy Associate</title><date>Tue, 08 Dec 2026 10:00:00 UTC</date><url>https://apply.workable.com/j/QQQ777</url><company>Remote Co</company><city></city><country>IN</country><remote>true</remote></job>
</source>`;

/** Splits text into small chunks so tags straddle chunk boundaries, as on a real stream. */
const chunksOf = (text, size) => (async function* () {
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
})();

describe('the Workable feed', () => {
  it('reads fields, CDATA and entities', () => {
    assert.equal(field('<title><![CDATA[A & B]]></title>', 'title'), 'A & B');
    assert.equal(field('<title>A &amp; B &#8211; C</title>', 'title'), 'A & B – C');
    assert.equal(field('<title>x</title>', 'city'), '');
  });

  it('keeps only India postings, across chunk boundaries', async () => {
    for (const size of [7, 64, 100000]) {
      const { rows, received, complete } = await parseFeed(chunksOf(FEED, size));
      assert.equal(received, 4, `chunk size ${size}`);
      assert.equal(complete, true);
      assert.deepEqual(rows.map((r) => r.company), ['Acme India', 'Acme India', 'Remote Co']);
    }
  });

  it('folds one posting listed in several cities into one job, dated when first published', async () => {
    const { rows } = await parseFeed(chunksOf(FEED, 50));
    const jobs = feedJobs(rows, makeJob);
    assert.equal(jobs.length, 2);
    const acme = jobs.find((j) => j.company === 'Acme India');
    assert.equal(acme.id, 'wk-ABC123', 'same id as the Workable API connector, so the two dedupe');
    assert.equal(acme.posted_at, '2026-12-04');
    assert.equal(acme.url, 'https://apply.workable.com/j/ABC123', 'Workable asks that its URLs stay unchanged');
    assert.equal(acme.fn, 'data');
    assert.equal(acme.via, 'workable-feed');
    const remote = jobs.find((j) => j.company === 'Remote Co');
    assert.equal(remote.mode, 'remote');
    assert.equal(remote.location, 'Remote, India');
    assert.equal(remote.title, 'Growth & Strategy Associate');
  });

  it('rejects a feed cut short instead of publishing part of it', async () => {
    const cut = FEED.slice(0, FEED.indexOf('<job><title>Engineer'));
    const fetchFn = async () => ({ status: 200, body: chunksOf(cut, 40) });
    await assert.rejects(fetchWorkableFeed({ fetchFn, makeJob }), /ended early/);
  });

  it('reports HTTP errors (Workable answers a second download within an hour with 429)', async () => {
    const statuses = [];
    const jobs = await fetchWorkableFeed({ fetchFn: async () => res(429, ''), makeJob, noteHttp: (s) => statuses.push(s) });
    assert.deepEqual(jobs, []);
    assert.deepEqual(statuses, [429]);
  });

  it('is part of the daily crawl, one download at a time', () => {
    assert.equal(CONCURRENCY.workable_feed, 1);
  });
});

describe('parallel scraping', () => {
  it('mapPool keeps list order and the limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapPool([30, 5, 20, 1, 10], 2, async (ms, i) => {
      inFlight += 1; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, ms));
      inFlight -= 1;
      return i;
    });
    assert.deepEqual(out, [0, 1, 2, 3, 4]);
    assert.equal(peak, 2);
  });

  it('adaptivePool ramps up while a platform answers and drops to one when it refuses', async () => {
    let inFlight = 0;
    const peaks = [];
    const outcomes = ['ok', 'ok', 'ok', 'ok', 'refused', 'ok', 'ok', 'ok', 'ok', 'ok'];
    let n = 0;
    await adaptivePool(outcomes.map((_, i) => i), 4, async () => {
      inFlight += 1; peaks.push(inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return outcomes[n++];
    });
    assert.equal(peaks[0], 1, 'starts with one request');
    assert.ok(Math.max(...peaks) > 1 && Math.max(...peaks) <= 4);
  });

  it('each scrape keeps its own diagnostic record when they run side by side', async () => {
    __setFetch(async (url) => {
      await new Promise((r) => setTimeout(r, url.includes('slow') ? 20 : 1));
      return url.includes('bad') ? res(404, {}) : res(200, { ok: true });
    });
    const [a, b] = await Promise.all([
      withDiag(() => fetchJSON('https://x/slow-good', {}, 1)),
      withDiag(() => fetchJSON('https://x/bad', {}, 1)),
    ]);
    assert.deepEqual(a.diag.http, [200]);
    assert.deepEqual(b.diag.http, [404]);
  });

  it('names a Cloudflare bot check instead of a bare HTTP 403', async () => {
    __setFetch(async () => res(403, 'challenge', { 'cf-mitigated': 'challenge' }));
    const { diag } = await withDiag(() => fetchJSON('https://acme.wd5.myworkdayjobs.com/x', {}, 1));
    assert.match(classifyOutcome(diag, 0).reason, /Cloudflare bot check/);
  });
});

describe('Greenhouse departments', () => {
  it('fills in each India job’s department and re-classifies it', async () => {
    __setFetch(async (url) => {
      if (url.endsWith('/departments')) {
        return res(200, { departments: [
          { id: 1, name: 'Business', child_ids: [2], jobs: [] },
          { id: 2, name: 'Strategy & Planning', child_ids: [], jobs: [{ id: 7 }] },
        ] });
      }
      return res(200, { jobs: [{ id: 7, title: 'Senior Associate', location: { name: 'Mumbai' }, updated_at: '2026-12-01T00:00:00Z' }] });
    });
    const { value: jobs } = await withDiag(() => fetchGreenhouse({ n: 'Acme', s: 'acme', t: 3, c: '#000' }));
    assert.equal(jobs[0].dept, 'Strategy & Planning');
    assert.equal(jobs[0].fn, 'bizops');
  });

  it('prefers the most specific department and ignores "No Department"', () => {
    const m = greenhouseDepartments({ departments: [
      { name: 'No Department', child_ids: [], jobs: [{ id: 1 }] },
      { name: 'Eng', child_ids: [9], jobs: [{ id: 2 }] },
      { name: 'Platform', child_ids: [], jobs: [{ id: 2 }] },
    ] });
    assert.equal(m.get('1'), undefined);
    assert.equal(m.get('2'), 'Platform');
  });
});

describe('discovery throughput (v13)', () => {
  const board = (p, b, extra = {}) => [`${p}:${b}`, { platform: p, board: b, checked: null, india: 0, total: 0, ...extra }];

  it('leaves Workable to its feed by default', () => {
    assert.ok(!DEFAULT_PLATFORMS.includes('workable'));
    assert.ok(DEFAULT_PLATFORMS.includes('greenhouse') && DEFAULT_PLATFORMS.includes('workday'));
  });

  it('checks seed boards (companies known to hire in India) first', () => {
    const state = { boards: Object.fromEntries([board('greenhouse', 'aaa'), board('greenhouse', 'bbb')]) };
    assert.equal(addSeeds(state, [{ platform: 'greenhouse', board: 'zzz', name: 'Zed' }, { platform: 'greenhouse', board: 'bbb' }, { platform: 'nope', board: 'x' }], 'openjobs'), 1);
    assert.equal(state.boards['greenhouse:zzz'].name, 'Zed');
    assert.deepEqual(dueBoards(state, ['greenhouse'], Date.now(), 10).slice(0, 2).sort(), ['greenhouse:bbb', 'greenhouse:zzz']);
  });

  it('shares the probe budget between platforms instead of spending it on the first one', async () => {
    __setFetch(async () => res(200, { jobs: [] }));
    const state = { boards: Object.fromEntries([
      ...['a', 'b', 'c', 'd', 'e'].map((b) => board('ashby', b)),
      ...['a', 'b', 'c', 'd', 'e'].map((b) => board('greenhouse', b)),
    ]) };
    const r = await runDiscovery({ platforms: ['ashby', 'greenhouse'], state, skipCrawl: true, maxProbes: 4, log: () => {} });
    assert.equal(r.summary.ashby.probed, 2);
    assert.equal(r.summary.greenhouse.probed, 2);
  });

  it('checks several boards of one platform at a time once the platform answers', async () => {
    let inFlight = 0;
    let peak = 0;
    __setFetch(async () => {
      inFlight += 1; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return res(200, { jobs: [] });
    });
    const state = { boards: Object.fromEntries(Array.from({ length: 20 }, (_, i) => board('greenhouse', `co${i}`))) };
    const r = await runDiscovery({ platforms: ['greenhouse'], state, skipCrawl: true, log: () => {} });
    assert.equal(r.summary.greenhouse.probed, 20);
    assert.ok(peak > 1, `peak ${peak}`);
  });
});

describe('dead boards are parked, not retried daily', async () => {
  const { isParked, parkedMarkdown, PARK_AFTER, reclassify, siteFeed } = await import('../crawler.js');
  it('parks a board after repeated "not found", never after a temporary error', () => {
    assert.equal(isParked({ consecutive_errors: PARK_AFTER, error: 'HTTP 404' }), true);
    assert.equal(isParked({ consecutive_errors: PARK_AFTER, error: 'HTTP 422' }), true);
    assert.equal(isParked({ consecutive_errors: PARK_AFTER - 1, error: 'HTTP 404' }), false);
    assert.equal(isParked({ consecutive_errors: 20, error: 'HTTP 503' }), false);
    assert.equal(isParked({ consecutive_errors: 20, error: 'rate limited (HTTP 429)' }), false);
  });
  it('lists parked boards in the run summary', () => {
    assert.equal(parkedMarkdown([]), '');
    assert.match(parkedMarkdown([{ company: 'Swiggy', method: 'greenhouse', slug: 'swiggy', error: 'HTTP 404', failures: 8 }]), /Swiggy \(greenhouse: `swiggy`\) — HTTP 404, 8 runs/);
  });
  it('re-sorts cached jobs with the current rules', () => {
    const j = reclassify({ id: 'x', title: 'Software Development Engineer 2', company: 'Randstad', fn: 'other', seniority: 'mid' });
    assert.equal(j.fn, 'engineering');
    assert.equal(j.agency, true);
  });
  it('the lean feed caps every role the site has no filter for, not just "other"', () => {
    const jobs = [
      ...Array.from({ length: 3 }, (_, i) => ({ id: `e${i}`, fn: 'engineering', posted_at: '2026-12-01' })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: `p${i}`, fn: 'product', posted_at: '2026-12-01' })),
    ];
    const lean = siteFeed(jobs, { otherRoles: 1, total: 100 });
    assert.equal(lean.filter((j) => j.fn === 'product').length, 3);
    assert.equal(lean.filter((j) => j.fn === 'engineering').length, 1);
  });
});

describe('Eightfold (v13.1: American Express)', async () => {
  const { fetchEightfold, eightfoldPositions } = await import('../crawler.js');
  const co = { n: 'American Express', t: 3, c: '#000', host: 'aexp.eightfold.ai', tenant: 'aexp.com' };
  const pos = (id, location) => ({ id, name: `Analyst ${id}`, location, t_update: 1764547200, canonicalPositionUrl: `https://aexp.eightfold.ai/careers/job/${id}` });

  it('falls back to the newer pcsx API when v2 answers 404, pages by start, and keeps India jobs only', async () => {
    const calls = [];
    __setFetch(async (url) => {
      calls.push(url);
      if (url.includes('/api/apply/v2/')) return res(404, {});
      const start = Number(new URL(url).searchParams.get('start'));
      // This site sends 2 jobs a page.
      const all = [pos(1, 'Bengaluru Urban, Karnataka, India'), pos(2, 'Phoenix, Arizona, United States'), pos(3, 'Gurugram, Haryana, India')];
      return res(200, { status: 200, data: { positions: all.slice(start, start + 2), count: 3 } });
    });
    const { value: jobs, diag } = await withDiag(() => fetchEightfold(co));
    assert.deepEqual(jobs.map((j) => j.id), ['ef-1', 'ef-3']);
    assert.equal(jobs[0].url, 'https://aexp.eightfold.ai/careers/job/1');
    assert.equal(jobs[0].posted_at, '2025-12-01');
    assert.equal(classifyOutcome(diag, jobs.length).status, 'ok', 'the v2 404 is not counted as a failure');
    assert.ok(calls.some((u) => u.includes('/api/pcsx/search') && u.includes('start=2')));
  });

  it('reads both response shapes', () => {
    assert.equal(eightfoldPositions({ positions: [{ id: 1 }], count: 1 }).list.length, 1);
    assert.equal(eightfoldPositions({ data: { positions: [{ id: 1 }, { id: 2 }], count: 9 } }).total, 9);
    assert.equal(eightfoldPositions(null).list.length, 0);
  });
});

describe('Phenom and Avature career sites (v13.3: United, BCG, Bain)', async () => {
  const { fetchPhenom, fetchAvature, jsonAfter, avatureJobsFromHtml } = await import('../crawler.js');

  it('reads the job list a Phenom page embeds, pages through it, and keeps India jobs', async () => {
    const page = (jobs, total) => `<html><script>phApp.ddo = {"siteConfig":{"a":"x"},"eagerLoadRefineSearch":{"status":200,"hits":${jobs.length},"totalHits":${total},"data":{"jobs":${JSON.stringify(jobs)}}}};</script></html>`;
    const j = (id, city, country) => ({ jobId: id, title: `Analyst ${id} {x}`, city, state: '', country, category: 'Corporate', postedDate: '2026-12-01T00:00:00.000+0000' });
    const urls = [];
    __setFetch(async (url) => {
      urls.push(url);
      const from = Number(new URL(url).searchParams.get('from'));
      const all = [j('GGN1', 'Gurugram', 'India'), j('CHI2', 'Chicago', 'United States'), j('GGN3', 'Gurugram', 'India')];
      return res(200, page(all.slice(from, from + 2), all.length));
    });
    const { value: jobs } = await withDiag(() => fetchPhenom({ n: 'United Airlines', t: 3, c: '#000', host: 'careers.united.com', site: 'us/en' }));
    assert.deepEqual(jobs.map((x) => x.url), ['https://careers.united.com/us/en/job/GGN1', 'https://careers.united.com/us/en/job/GGN3']);
    assert.equal(jobs[0].posted_at, '2026-12-01');
    assert.ok(urls.some((u) => u.includes('from=2')));
  });

  it('reads the whole list when a site returns nothing for location=India', async () => {
    const page = (jobs) => `phApp.ddo = {"eagerLoadRefineSearch":{"totalHits":${jobs.length},"data":{"jobs":${JSON.stringify(jobs)}}}};`;
    __setFetch(async (url) => res(200, url.includes('location=India') ? page([])
      : page([{ jobId: 'GGN9', title: 'Associate Analyst', city: 'Gurugram', state: 'Haryana', country: 'India' }, { jobId: 'HOU1', title: 'Analyst', city: 'Houston', country: 'United States' }])));
    const { value: jobs } = await withDiag(() => fetchPhenom({ n: 'United Airlines', t: 3, c: '#000', host: 'careers.united.com', site: 'us/en' }));
    assert.deepEqual(jobs.map((x) => x.title), ['Associate Analyst']);
  });

  it('extracts a JSON object safely, braces inside strings included', () => {
    assert.deepEqual(jsonAfter('x = {"k":{"a":"}{","b":[1,{"c":2}]}};', 'k'), { a: '}{', b: [1, { c: 2 }] });
    assert.equal(jsonAfter('<html>nothing</html>', 'k'), null);
  });

  it('reads Avature search results and stops after the last page', async () => {
    const html = `<ul><li><a class="link" href="https://careers.bain.com/jobs/FolderDetail/Associate-Research-and-Data-Services/92166">Associate, Research &amp; Data Services</a><span>New Delhi</span><a href="https://careers.bain.com/jobs/FolderDetail/Associate-Research-and-Data-Services/92166">Learn more</a></li>
      <li><a href="/jobs/FolderDetail/Lead-Platform-Engineer/96570">Lead Platform Engineer</a><div>Bengaluru, Mumbai, New Delhi</div></li></ul>`;
    assert.deepEqual(avatureJobsFromHtml(html, 'https://careers.bain.com/jobs/SearchJobs/India').map((j) => [j.id, j.title, j.location]),
      [['92166', 'Associate, Research & Data Services', 'New Delhi'], ['96570', 'Lead Platform Engineer', 'Bengaluru, Mumbai, New Delhi']]);
    __setFetch(async (url) => res(200, url.includes('jobOffset=0') && url.includes('jobRecordsPerPage=50') ? html : '<p>No results</p>'));
    const { value: jobs } = await withDiag(() => fetchAvature({ n: 'Bain & Company', t: 3, c: '#c00', s: 'careers.bain.com/jobs/SearchJobs/India' }));
    assert.equal(jobs.length, 2);
    assert.equal(jobs[1].url, 'https://careers.bain.com/jobs/FolderDetail/Lead-Platform-Engineer/96570');
    assert.equal(jobs[0].fn, 'data');
  });
});
