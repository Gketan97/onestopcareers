import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { recognize } from '../lib/recognize.js';
import { latestCrawls, listUrls } from '../lib/commoncrawl.js';
import {
  __setFetch, beginDiag, classifyOutcome, endDiag, fetchKeka, fetchOracle, fetchWorkday, fetchZoho,
  mergeDiscovered, zohoJobsFromHtml,
} from '../crawler.js';
import { discoveryMarkdown, dueBoards, prettyName, runDiscovery } from '../discover.js';

/** A fake network for both the crawler and Common Crawl. Rules: [match, status?, body]. */
function fakeNet(rules) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : undefined });
    const rule = rules.find((r) => (typeof r.match === 'function' ? r.match(url, opts) : url.includes(r.match)));
    const status = rule ? rule.status ?? 200 : 404;
    const body = rule ? (typeof rule.body === 'function' ? rule.body(url, opts) : rule.body) : {};
    return {
      status, ok: status < 400,
      json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  __setFetch(fn);
  return { fn, calls };
}
const fast = { pace: 0 };

describe('recognising job boards from any URL', () => {
  const cases = [
    ['https://boards.greenhouse.io/razorpaysoftwareprivatelimited/jobs/4745511005', { platform: 'greenhouse', board: 'razorpaysoftwareprivatelimited' }],
    ['https://job-boards.greenhouse.io/Acme', { platform: 'greenhouse', board: 'acme' }],
    ['https://boards.greenhouse.io/embed/job_board?for=stripe', { platform: 'greenhouse', board: 'stripe' }],
    ['https://jobs.lever.co/cred/7a1b?lever-source=x', { platform: 'lever', board: 'cred' }],
    ['https://jobs.ashbyhq.com/OpenAI/123', { platform: 'ashby', board: 'OpenAI' }],
    ['https://apply.workable.com/hirefellows/j/AB12/', { platform: 'workable', board: 'hirefellows' }],
    ['https://acme.workable.com/jobs/1', { platform: 'workable', board: 'acme' }],
    ['https://jobs.smartrecruiters.com/Visa/7438', { platform: 'smartrecruiters', board: 'Visa' }],
    ['https://minfy.keka.com/careers/jobdetails/12', { platform: 'keka', board: 'minfy' }],
    ['https://acme.zohorecruit.in/jobs/Careers/1234', { platform: 'zohorecruit', board: 'acme.zohorecruit.in' }],
    ['https://target.wd5.myworkdayjobs.com/en-US/targetcareers/job/Bangalore/X_R1', {
      platform: 'workday', board: 'target.wd5.myworkdayjobs.com/targetcareers',
      api_base: 'https://target.wd5.myworkdayjobs.com/wday/cxs/target/targetcareers/jobs' }],
    ['https://fa-evmr-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/42', {
      platform: 'oracle', board: 'fa-evmr-saasfaprod1.fa.ocs.oraclecloud.com/CX_1' }],
  ];
  for (const [url, expected] of cases) it(url.split('/')[2], () => assert.deepEqual(recognize(url), expected));

  it('ignores platform pages that are not company boards', () => {
    for (const url of [
      'https://boards.greenhouse.io/embed/job_app', 'https://jobs.lever.co/', 'https://apply.workable.com/j/AB12',
      'https://www.keka.com/pricing', 'https://acme.keka.com/hrms', 'https://www.zohorecruit.com/pricing',
      'https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/x/jobs', 'https://x.oraclecloud.com/fscmUI/faces',
      'https://example.com/careers', 'not a url',
    ]) assert.equal(recognize(url), null, url);
  });
});

describe('Common Crawl index', () => {
  it('reads the newest crawls, pages through results, and passes the filter', async () => {
    const { fn, calls } = fakeNet([
      { match: 'collinfo.json', body: [{ id: 'CC-2', 'cdx-api': 'https://cc/CC-2-index' }, { id: 'CC-1', 'cdx-api': 'https://cc/CC-1-index' }, { id: 'CC-0', 'cdx-api': 'https://cc/CC-0-index' }] },
      { match: 'showNumPages=true', body: '{"pages": 2}' },
      { match: (u) => u.includes('CC-2') && u.includes('page=0'), body: '{"url":"https://minfy.keka.com/careers"}\n{"url":"https://www.keka.com/pricing"}\n' },
      { match: (u) => u.includes('CC-2') && u.includes('page=1'), body: '{"url":"https://acme.keka.com/careers/jobdetails/3"}\n' },
      { match: (u) => u.includes('CC-1') && u.includes('page='), body: '{"url":"https://minfy.keka.com/careers/x"}\n' },
    ]);
    const crawls = await latestCrawls(fn, 2, fast);
    assert.deepEqual(crawls.map((c) => c.id), ['CC-2', 'CC-1']);
    const urls = await listUrls(fn, crawls, '*.keka.com', { filter: '~url:/careers', keep: (u) => u.includes('/careers'), opts: fast });
    assert.equal(urls.size, 3);
    assert.ok(calls.some((c) => c.url.includes('filter=~url%3A%2Fcareers')));
    assert.ok(!calls.some((c) => c.url.includes('CC-0')), 'only the newest crawls are read');
  });

  it('waits and retries when the index is busy', async () => {
    let n = 0;
    const { fn } = fakeNet([{ match: 'collinfo.json', status: undefined, body: () => [{ id: 'CC-9', 'cdx-api': 'https://cc/CC-9-index' }] }]);
    const busyOnce = async (url, o) => (n++ === 0 ? { status: 503, ok: false, text: async () => '' } : fn(url, o));
    assert.equal((await latestCrawls(busyOnce, 1, fast))[0].id, 'CC-9');
  });
});

describe('Keka', () => {
  it('reads the careers API and keeps India roles', async () => {
    fakeNet([{ match: 'minfy.keka.com/careers/api/jobs/default/active', body: [
      { id: 11, title: 'Business Analyst', jobLocations: [{ city: 'Hyderabad', state: 'Telangana', countryName: 'India' }], publishedOn: '2026-11-20T00:00:00' },
      { id: 12, title: 'Account Manager', jobLocations: [{ city: 'Dubai', countryName: 'United Arab Emirates' }], publishedOn: '2026-11-21T00:00:00' },
    ] }]);
    beginDiag();
    const jobs = await fetchKeka({ n: 'Minfy', s: 'minfy', t: 2 });
    const diag = endDiag();
    assert.deepEqual(jobs.map((j) => j.title), ['Business Analyst']);
    assert.equal(jobs[0].url, 'https://minfy.keka.com/careers/jobdetails/11');
    assert.equal(jobs[0].posted_at, '2026-11-20');
    assert.equal(diag.received, 2);
  });
});

describe('Zoho Recruit', () => {
  const list = [
    { id: '101', Posting_Title: 'Product Manager', City: 'Pune', Country: 'India', Publish: true, Remote_Job: false, Date_Opened: '2026-11-18' },
    { id: '102', Posting_Title: 'Hidden role', City: 'Pune', Country: 'India', Publish: false },
    { id: '103', Posting_Title: 'Sales Lead', City: 'Austin', Country: 'United States', Publish: true },
  ];
  const escaped = JSON.stringify(list).replace(/"/g, '&quot;');
  const html = `<html><body><input type="hidden" id="jobs" value="${escaped}"><p>Careers</p></body></html>`;

  it('decodes the job list embedded in the careers page', () => {
    assert.equal(zohoJobsFromHtml(html).length, 3);
    assert.equal(zohoJobsFromHtml('<html>no list</html>'), null);
  });

  it('keeps published India roles and links to each posting', async () => {
    fakeNet([{ match: 'acme.zohorecruit.in/jobs/Careers', body: html }]);
    const jobs = await fetchZoho({ n: 'Acme', s: 'acme.zohorecruit.in', t: 2 });
    assert.deepEqual(jobs.map((j) => j.title), ['Product Manager']);
    assert.equal(jobs[0].url, 'https://acme.zohorecruit.in/jobs/Careers/101');
    assert.equal(jobs[0].posted_at, '2026-11-18');
  });
});

describe('Oracle Recruiting Cloud', () => {
  it('reads newest first and stops at the 30-day window', async () => {
    const recent = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const old = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    const page = (offset) => ({ items: [{ TotalJobsCount: 500, requisitionList: Array.from({ length: 100 }, (_, i) => ({
      Id: String(offset + i), Title: `Analyst ${offset + i}`, PostedDate: offset === 0 ? recent : old,
      PrimaryLocation: i % 2 ? 'Bengaluru, Karnataka, India' : 'Chicago, IL, United States',
    })) }] });
    const { calls } = fakeNet([{ match: 'recruitingCEJobRequisitions', body: (u) => page(Number(u.match(/offset=(\d+)/)[1])) }]);
    const jobs = await fetchOracle({ n: 'Acme', s: 'acme.fa.ocs.oraclecloud.com/CX_1', t: 3 });
    assert.equal(calls.length, 2, 'stops after the page that reaches past 30 days');
    assert.equal(jobs.length, 100, 'India roles from both pages (the crawl drops old ones later)');
    assert.equal(jobs[0].url, 'https://acme.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/1');
    assert.match(calls[0].url, /siteNumber=CX_1,limit=100,offset=0,sortBy=POSTING_DATES_DESC/);
  });
});

describe('Workday fallbacks', () => {
  const base = 'https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/Ext/jobs';
  const posting = (i, loc) => ({ title: `Role ${i}`, externalPath: `/job/x/R_${i}`, locationsText: loc, postedOn: 'Posted Today' });

  it('a rejected India filter (HTTP 422) falls back to reading everything', async () => {
    const real = fakeNet([
      { match: (u, o) => Boolean(JSON.parse(o.body).appliedFacets?.locationCountry), status: 422, body: {} },
      { match: () => true, body: { total: 2, facets: [{ facetParameter: 'locationCountry', values: [{ descriptor: 'India', id: 'IN' }] }],
        jobPostings: [posting(1, 'Pune, India'), posting(2, 'Dallas, TX')] } },
    ]);
    beginDiag();
    const jobs = await fetchWorkday({ n: 'Acme', s: 'acme', api_base: base, t: 3 });
    const diag = endDiag();
    assert.deepEqual(jobs.map((j) => j.title), ['Role 1']);
    assert.equal(classifyOutcome(diag, jobs.length).status, 'ok', 'the recovered 422 is not reported as an error');
    assert.ok(real.calls.length >= 2);
  });

  it('a rejected empty filter object is retried without it', async () => {
    const { calls } = fakeNet([
      { match: (u, o) => 'appliedFacets' in JSON.parse(o.body), status: 422, body: {} },
      { match: () => true, body: { total: 1, jobPostings: [posting(1, 'Hyderabad, India')] } },
    ]);
    beginDiag();
    const jobs = await fetchWorkday({ n: 'Acme', s: 'acme', api_base: base, t: 3 });
    const diag = endDiag();
    assert.equal(jobs.length, 1);
    assert.equal(classifyOutcome(diag, 1).status, 'ok');
    assert.equal('appliedFacets' in calls[1].body, false);
  });
});

describe('merging discovered boards with the manual list', () => {
  const manual = {
    greenhouse: [{ n: 'Razorpay', s: 'razorpaysoftwareprivatelimited' }, { n: 'Old Co', s: 'oldco', status: 'inactive' }],
    workday: [{ n: 'Target', api_base: 'https://target.wd5.myworkdayjobs.com/wday/cxs/target/targetcareers/jobs' }],
  };
  const discovered = { platforms: {
    greenhouse: [{ n: 'Razorpay X', s: 'RazorpaySoftwarePrivateLimited' }, { n: 'Oldco', s: 'oldco' }, { n: 'New Co', s: 'newco' }],
    workday: [{ n: 'Target', s: 'target.wd5.myworkdayjobs.com/targetcareers', api_base: 'https://target.wd5.myworkdayjobs.com/wday/cxs/target/targetcareers/jobs' }],
    keka: [{ n: 'Minfy', s: 'minfy' }],
  } };
  const merged = mergeDiscovered(manual, discovered);

  it('keeps manual entries and adds only new boards', () => {
    assert.deepEqual(merged.greenhouse.map((c) => c.n), ['Razorpay', 'Old Co', 'New Co']);
    assert.equal(merged.workday.length, 1, 'matched by API address');
    assert.deepEqual(merged.keka.map((c) => c.n), ['Minfy']);
  });
});

describe('a discovery run', () => {
  const recent = new Date().toISOString();
  const net = () => fakeNet([
    { match: 'collinfo.json', body: [{ id: 'CC-1', 'cdx-api': 'https://cc/CC-1-index' }] },
    { match: 'showNumPages=true', body: '{"pages":1}' },
    { match: (u) => u.includes('boards.greenhouse.io') && u.includes('page=0'), body:
      '{"url":"https://boards.greenhouse.io/indiaco/jobs/1"}\n{"url":"https://boards.greenhouse.io/berlinco/jobs/2"}\n{"url":"https://boards.greenhouse.io/gone/jobs/3"}\n' },
    { match: (u) => u.includes('keka.com') && u.includes('page=0'), body: '{"url":"https://minfy.keka.com/careers"}\n' },
    { match: (u) => u.includes('page=0'), body: '' },
    { match: 'boards-api.greenhouse.io/v1/boards/indiaco/jobs', body: { jobs: [{ id: 1, title: 'PM', location: { name: 'Bengaluru' }, updated_at: recent }] } },
    { match: 'boards-api.greenhouse.io/v1/boards/indiaco', body: { name: 'India Co Pvt Ltd' } },
    { match: 'boards-api.greenhouse.io/v1/boards/berlinco/jobs', body: { jobs: [{ id: 2, title: 'Eng', location: { name: 'Berlin, Germany' } }] } },
    { match: 'minfy.keka.com/careers/api/jobs/default/active', body: [{ id: 5, title: 'Analyst', jobLocations: [{ city: 'Chennai', countryName: 'India' }], publishedOn: recent }] },
  ]);

  it('finds boards, probes them, and keeps those with India jobs', async () => {
    const { fn } = net();
    const now = Date.now();
    const r = await runDiscovery({ fetchFn: fn, platforms: ['greenhouse', 'keka'], now, ccOpts: fast, log: () => {} });
    assert.deepEqual(r.summary.greenhouse, { found: 3, newBoards: 3, probed: 3, india: 1, noIndia: 1, empty: 0, error: 1 });
    assert.deepEqual(r.discovered.platforms.greenhouse.map((b) => [b.n, b.s, b.india]), [['India Co Pvt Ltd', 'indiaco', 1]]);
    assert.deepEqual(r.discovered.platforms.keka.map((b) => [b.n, b.t, b.status]), [['Minfy', 2, 'active']]);

    // A second run soon after re-checks nothing; after 31 days only the India board is due.
    const again = await runDiscovery({ fetchFn: fn, platforms: ['greenhouse', 'keka'], state: r.state, now: now + 3600000, skipCrawl: true, log: () => {} });
    assert.equal(again.summary.greenhouse.probed, 0);
    // Failed boards are re-checked after 7 days; India boards after 30; others after 90.
    assert.deepEqual(dueBoards(r.state, ['greenhouse', 'keka'], now + 8 * 86400000, 10), ['greenhouse:gone']);
    assert.deepEqual(dueBoards(r.state, ['greenhouse', 'keka'], now + 31 * 86400000, 10).sort(), ['greenhouse:gone', 'greenhouse:indiaco', 'keka:minfy']);
    assert.deepEqual(dueBoards(r.state, ['greenhouse', 'keka'], now + 91 * 86400000, 10).length, 4);
  });

  it('holds back Oracle boards until they have a readable company name', async () => {
    const state = { boards: { 'oracle:x.fa.ocs.oraclecloud.com/cx_1': {
      platform: 'oracle', board: 'x.fa.ocs.oraclecloud.com/CX_1', checked: new Date().toISOString(), india: 4, total: 9 } } };
    const r = await runDiscovery({ fetchFn: net().fn, platforms: ['oracle'], state, skipCrawl: true, log: () => {} });
    assert.equal(r.discovered.platforms.oracle[0].status, 'needs-name');
  });

  it('turns board ids into readable names', () => {
    assert.equal(prettyName('acme-labs'), 'Acme Labs');
    assert.equal(prettyName('acme.zohorecruit.in'), 'Acme');
  });
});

describe('Common Crawl outages (the 502 seen on the first real run)', () => {
  const COLL = { match: 'collinfo.json', body: [{ id: 'CC-2', 'cdx-api': 'https://cc/CC-2-index' }, { id: 'CC-1', 'cdx-api': 'https://cc/CC-1-index' }] };

  it('retries temporary server errors (502, 504, 500) and then succeeds', async () => {
    let calls = 0;
    const statuses = [502, 504, 500];
    const { fn } = fakeNet([COLL]);
    const flaky = async (url, o) => (calls++ < statuses.length ? { status: statuses[calls - 1], ok: false, text: async () => '' } : fn(url, o));
    assert.equal((await latestCrawls(flaky, 1, fast))[0].id, 'CC-2');
    assert.equal(calls, 4);
  });

  it('asks again without the server-side filter if the filtered query keeps failing', async () => {
    const problems = [];
    const { fn } = fakeNet([
      { match: (u) => u.includes('filter='), status: 502, body: '' },
      { match: 'showNumPages=true', body: '{"pages":1}' },
      { match: 'page=0', body: '{"url":"https://minfy.keka.com/careers"}\n{"url":"https://minfy.keka.com/hrms"}\n' },
    ]);
    const urls = await listUrls(fn, [{ id: 'CC-2', api: 'https://cc/CC-2-index' }], '*.keka.com', {
      filter: '~url:/careers', keep: (u) => u.includes('/careers'), opts: fast, onProblem: (m) => problems.push(m),
    });
    assert.deepEqual([...urls], ['https://minfy.keka.com/careers']);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /CC-2 \*\.keka\.com \(filtered\): .*502/);
  });

  it('skips a crawl that will not answer, keeps the others, and reports it', async () => {
    const problems = [];
    const { fn } = fakeNet([
      { match: 'CC-2', status: 502, body: '' },
      { match: (u) => u.includes('CC-1') && u.includes('showNumPages'), body: '{"pages":1}' },
      { match: (u) => u.includes('CC-1') && u.includes('page=0'), body: '{"url":"https://jobs.lever.co/cred/1"}\n' },
    ]);
    const crawls = [{ id: 'CC-2', api: 'https://cc/CC-2-index' }, { id: 'CC-1', api: 'https://cc/CC-1-index' }];
    const urls = await listUrls(fn, crawls, 'jobs.lever.co/*', { opts: fast, onProblem: (m) => problems.push(m) });
    assert.deepEqual([...urls], ['https://jobs.lever.co/cred/1']);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^CC-2 jobs\.lever\.co\/\*: Common Crawl kept failing \(HTTP 502\)/);
  });

  it('a full outage never stops the run: known boards are still checked and the problem is reported', async () => {
    const recent = new Date().toISOString();
    const { fn } = fakeNet([
      { match: 'commoncrawl.org', status: 502, body: '' },
      { match: 'minfy.keka.com/careers/api/jobs/default/active', body: [{ id: 5, title: 'Analyst', jobLocations: [{ city: 'Chennai', countryName: 'India' }], publishedOn: recent }] },
    ]);
    const state = { boards: { 'keka:minfy': { platform: 'keka', board: 'minfy', checked: null, india: 0, total: 0 } } };
    const r = await runDiscovery({ fetchFn: fn, platforms: ['keka'], state, ccOpts: fast, log: () => {} });
    assert.equal(r.summary.keka.probed, 1);
    assert.deepEqual(r.discovered.platforms.keka.map((b) => b.s), ['minfy']);
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], /list of crawls/);
  });
});

describe('the discovery summary', () => {
  it('lists Common Crawl problems so a partial run is visible', () => {
    const md = discoveryMarkdown({ keka: { found: 0, newBoards: 0, probed: 0, india: 0, noIndia: 0, empty: 0, error: 0 } },
      { platforms: {} }, 0, ['CC-2 *.keka.com: Common Crawl kept failing (HTTP 502)']);
    assert.match(md, /### Common Crawl problems \(1\)/);
    assert.match(md, /- CC-2 \*\.keka\.com: Common Crawl kept failing \(HTTP 502\)/);
  });
});

describe('archives that reject the server-side filter (HTTP 400, seen on the first real run)', () => {
  it('fall back quietly and stop sending the filter for that pattern', async () => {
    const problems = [];
    const { fn, calls } = fakeNet([
      { match: (u) => u.includes('filter='), status: 400, body: '' },
      { match: 'showNumPages=true', body: '{"pages":1}' },
      { match: 'page=0', body: '{"url":"https://acme.zohorecruit.in/jobs/Careers"}\n' },
    ]);
    const crawls = [{ id: 'CC-2', api: 'https://cc/CC-2-index' }, { id: 'CC-1', api: 'https://cc/CC-1-index' }];
    const urls = await listUrls(fn, crawls, '*.zohorecruit.in', { filter: '~url:/jobs', opts: fast, onProblem: (m) => problems.push(m) });
    assert.equal(urls.size, 1);
    assert.deepEqual(problems, [], 'a rejected filter is not a problem');
    assert.equal(calls.filter((c) => c.url.includes('filter=')).length, 1, 'the filter is sent once, then dropped');
  });
});
