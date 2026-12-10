import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';

// Keep the crawler's progress lines out of the test runner's output (see v13.test.js).
console.log = () => {};
import {
  __setFetch, withDiag, fetchGreenhouse, fetchAmazon, fetchJibe, amazonJob, amazonDate, jibeJob,
  greenhousePagePosts, greenhousePageJob, CONCURRENCY, classifyOutcome,
} from '../crawler.js';

const res = (status, body) => ({
  status, ok: status < 400,
  headers: { get: () => null },
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

describe('Greenhouse job-boards page, when the API says "not found" (v14: Myntra)', () => {
  const post = (id, title, location) => ({ id, title, location, published_at: '2026-12-08T10:00:00Z', department: { name: 'Product' } });
  const page = (posts, totalPages) =>
    `<script>window.__remixContext = {"state":{"loaderData":{"routes/$url_token":{"board":{"name":"Myntra"},"jobPosts":{"data":${JSON.stringify(posts)},"page":1,"total_pages":${totalPages}}}}}};</script>`;

  it('reads the job list from the page', () => {
    const { posts, totalPages } = greenhousePagePosts(page([post(1, 'Product Manager 3', 'Bengaluru')], 2));
    assert.equal(posts.length, 1);
    assert.equal(totalPages, 2);
    const job = greenhousePageJob({ n: 'Myntra', s: 'myntra', t: 1, c: '#f00' }, posts[0]);
    assert.equal(job.id, 'gh-1');
    assert.equal(job.posted_at, '2026-12-08');
    assert.equal(job.url, 'https://job-boards.greenhouse.io/myntra/jobs/1');
    assert.equal(job.fn, 'product');
  });

  it('falls back to the page, pages through it, and counts the run as ok', async () => {
    const urls = [];
    __setFetch(async (url) => {
      urls.push(url);
      if (url.includes('boards-api')) return res(404, { error: 'not found' });
      const p = Number(new URL(url).searchParams.get('page'));
      if (p === 1) return res(200, page([post(1, 'Product Manager 3', 'Bengaluru'), post(2, 'Brand Lead', 'London, UK')], 2));
      return res(200, page([post(3, 'Data Scientist', 'Bengaluru, Karnataka')], 2));
    });
    const { value: jobs, diag } = await withDiag(() => fetchGreenhouse({ n: 'Myntra', s: 'myntra', t: 1, c: '#f00', page: true }));
    assert.deepEqual(jobs.map((j) => j.id), ['gh-1', 'gh-3']);
    assert.ok(urls.some((u) => u.includes('page=2')));
    assert.equal(classifyOutcome(diag, jobs.length).status, 'ok');
  });

  it('does not read the page for boards without the flag', async () => {
    const urls = [];
    __setFetch(async (url) => { urls.push(url); return res(404, {}); });
    await withDiag(() => fetchGreenhouse({ n: 'Guess', s: 'guess', t: 1, c: '#000' }));
    assert.equal(urls.length, 1);
  });

  it('still reports the error when the page has no jobs either', async () => {
    __setFetch(async (url) => (url.includes('boards-api') ? res(404, {}) : res(200, '<html>Page not found</html>')));
    const { value: jobs, diag } = await withDiag(() => fetchGreenhouse({ n: 'Gone', s: 'gone', t: 1, c: '#000', page: true }));
    assert.equal(jobs.length, 0);
    assert.equal(classifyOutcome(diag, 0).status, 'error');
  });
});

describe('Amazon (v14)', () => {
  const j = (id, title, extra = {}) => ({
    id_icims: id, title, normalized_location: 'Bengaluru, Karnataka, IND', city: 'Bengaluru', country_code: 'IND',
    posted_date: 'December  8, 2026', job_path: `/en/jobs/${id}/x`, job_category: 'Business Intelligence', ...extra,
  });

  it('turns a search result into a job', () => {
    const job = amazonJob({ n: 'Amazon', t: 3, c: '#f90' }, j('3012345', 'Business Intelligence Engineer'));
    assert.equal(job.id, 'amz-3012345');
    assert.equal(job.city, 'Bengaluru');
    assert.equal(job.posted_at, '2026-12-08');
    assert.equal(job.url, 'https://www.amazon.jobs/en/jobs/3012345/x');
    assert.equal(job.fn, 'data');
    assert.equal(amazonJob({ n: 'Amazon', t: 3 }, j('9', 'Analyst', { country_code: 'USA' })), null);
    assert.equal(amazonDate('not a date'), '');
  });

  it('pages 100 at a time, asks for India only, and stops at a short page', async () => {
    const urls = [];
    __setFetch(async (url) => {
      urls.push(url);
      const offset = Number(new URL(url).searchParams.get('offset'));
      const n = offset === 0 ? 100 : 7;
      return res(200, { hits: 107, jobs: Array.from({ length: n }, (_, i) => j(String(offset + i), 'Program Manager')) });
    });
    const { value: jobs } = await withDiag(() => fetchAmazon({ n: 'Amazon', t: 3, c: '#f90', s: 'IND' }));
    assert.equal(jobs.length, 107);
    assert.equal(urls.length, 2);
    assert.ok(urls[0].includes('normalized_country_code%5B%5D=IND'));
  });
});

describe('Jibe careers sites: ZS (v14)', () => {
  const co = { n: 'ZS Associates', t: 3, c: '#e02', host: 'jobs.zs.com' };
  const j = (id, title, loc) => ({ data: { req_id: id, slug: id, title, full_location: loc, posted_date: '2026-11-23T06:39:00+0000', categories: [{ name: 'Insights & Analytics' }] } });

  it('keeps India jobs and links to the job page', async () => {
    __setFetch(async (url) => {
      const p = Number(new URL(url).searchParams.get('page'));
      return res(200, p === 1
        ? { totalCount: 2, jobs: [j('68386', 'Decision Analytics Associate Consultant', 'Pune, Maharashtra, India'), j('70001', 'Consultant', 'Evanston, IL, United States')] }
        : { totalCount: 2, jobs: [] });
    });
    const { value: jobs } = await withDiag(() => fetchJibe(co));
    assert.deepEqual(jobs.map((x) => x.url), ['https://jobs.zs.com/jobs/68386?lang=en-us']);
    assert.equal(jobs[0].posted_at, '2026-11-23');
    assert.equal(jobs[0].city, 'Pune');
  });

  it('ignores a job with no title', () => {
    assert.equal(jibeJob(co, { req_id: '1' }), null);
  });
});

describe('company list (v14)', () => {
  const config = JSON.parse(readFileSync(new URL('../config/companies.json', import.meta.url)));
  const active = (method) => (config[method] || []).filter((c) => (c.status || 'active') === 'active');
  const has = (method, name) => active(method).some((c) => c.n === name);

  it('has the boards checked on 10 Dec', () => {
    for (const n of ['Citi', 'Barclays', 'Bank of America', 'Genpact', 'Gartner', 'JioStar', 'Kantar']) assert.ok(has('workday', n), n);
    assert.ok(has('smartrecruiters', 'PhonePe'));
    assert.ok(has('eightfold', 'HSBC'));
    assert.ok(has('oracle', 'Kotak Mahindra Bank'));
    assert.ok(has('zohorecruit', 'NPCI'));
    assert.ok(has('amazon', 'Amazon'));
    assert.ok(has('jibe', 'ZS Associates'));
    assert.ok(active('greenhouse').some((c) => c.n === 'Myntra' && c.page === true));
  });

  it('switches off guessed boards and the old PhonePe board', () => {
    assert.ok(!has('greenhouse', 'Zomato'));
    assert.ok(!has('greenhouse', 'PhonePe'));
    assert.ok(!has('ashby', 'Razorpay'));
    assert.ok(has('greenhouse', 'Razorpay'));
  });

  it('gives every Workday entry a well-formed address', () => {
    for (const c of active('workday')) assert.match(c.api_base, /^https:\/\/[^/]+\.myworkdayjobs\.com\/wday\/cxs\/[^/]+\/[^/]+\/jobs$/, c.n);
  });

  it('crawls the new platforms one company at a time', () => {
    assert.equal(CONCURRENCY.amazon, 1);
    assert.equal(CONCURRENCY.jibe, 1);
  });
});

describe('v14.1: operations work, Kotak, coded titles', async () => {
  const { detectFn } = await import('../lib/classify.js');
  const { tidyCodedTitle, ROLES_ONLY_FNS } = await import('../crawler.js');

  it('files running a process as operations, not strategy', () => {
    for (const t of ['Fraud Operations Specialist', 'KYC Operations Senior Manager - Vice President', 'Operations Team Member - DVU',
      'Assistant Manager - Branch Operations', 'Markets Operations - SVP', 'Head of Operations']) assert.equal(detectFn(t), 'operations', t);
  });

  it('keeps real strategy, business and product roles where they were', () => {
    assert.equal(detectFn('Business Operations Manager'), 'bizops');
    assert.equal(detectFn('Strategy & Operations Lead'), 'bizops');
    assert.equal(detectFn('Chief of Staff'), 'bizops');
    assert.equal(detectFn('Assistant Manager, Category Management'), 'bizops');
    assert.equal(detectFn('Growth Manager'), 'bizops');
    assert.equal(detectFn('Product Operations Manager'), 'product');
    assert.equal(detectFn('Data Analyst - Operations'), 'data');
  });

  it('tidies coded titles', () => {
    assert.equal(tidyCodedTitle('Product Manager_Personal Loan_0408_1288_1111610'), 'Product Manager - Personal Loan');
    assert.equal(tidyCodedTitle('Policy Analyst_Support Services-Consumer Risk_Mumbai'), 'Policy Analyst - Support Services-Consumer Risk - Mumbai');
    assert.equal(tidyCodedTitle('Senior Analyst'), 'Senior Analyst');
  });

  it('keeps only the site fields for Kotak', () => {
    const config = JSON.parse(readFileSync(new URL('../config/companies.json', import.meta.url)));
    assert.equal(config.oracle.find((c) => c.n === 'Kotak Mahindra Bank').roles_only, true);
    assert.deepEqual([...ROLES_ONLY_FNS].sort(), ['bizops', 'consulting', 'data', 'product']);
  });
});

describe('v14.2: lesser-known US tech companies and new GCCs', () => {
  const config = JSON.parse(readFileSync(new URL('../config/companies.json', import.meta.url)));
  const active = (method) => (config[method] || []).filter((c) => (c.status || 'active') === 'active');
  it('has the boards found on 10 Dec', () => {
    for (const n of ['Sumo Logic', 'Smartsheet', 'Zscaler', 'Glean', 'DoorDash', 'Capco'])
      assert.ok(active('greenhouse').some((c) => c.n === n), n);
    for (const n of ['Vanguard', 'Walmart Global Tech', 'S&P Global', 'Fidelity International'])
      assert.ok(active('workday').some((c) => c.n === n), n);
    assert.ok(active('smartrecruiters').some((c) => c.n === "McDonald's"));
    assert.equal(active('greenhouse').find((c) => c.n === 'DoorDash').s, 'doordashindia');
    assert.match(active('workday').find((c) => c.n === 'Walmart Global Tech').api_base, /wd504/);
  });
  it('names each company once per board', () => {
    for (const [method, list] of Object.entries(config)) {
      if (!Array.isArray(list)) continue;
      const keys = list.filter((c) => c.n && (c.status || 'active') === 'active').map((c) => `${c.n}|${c.api_base || c.s || c.host || c.q}`);
      assert.equal(new Set(keys).size, keys.length, method);
    }
  });
});

describe('v14.3: Uber, Netflix, European and AI companies', () => {
  const config = JSON.parse(readFileSync(new URL('../config/companies.json', import.meta.url)));
  const active = (m) => (config[m] || []).filter((c) => (c.status || 'active') === 'active');
  it('reads Uber from its Oracle site', () => {
    assert.equal(active('oracle').find((c) => c.n === 'Uber').s, 'iaziqy.fa.ocs.oraclecloud.com/UberCareers');
  });
  it('has Adyen, Tide, Funding Societies and the AI startups', () => {
    for (const [m, n] of [['greenhouse', 'Adyen'], ['greenhouse', 'Tide'], ['workable', 'Funding Societies (Modalku)'], ['ashby', 'Sarvam AI'], ['ashby', 'Bolna AI'], ['lever', 'Level AI']])
      assert.ok(active(m).some((c) => c.n === n), n);
  });
});

describe('v14.4: sportswear brands, travel companies, startups and fixes', () => {
  const config = JSON.parse(readFileSync(new URL('../config/companies.json', import.meta.url)));
  const active = (m) => (config[m] || []).filter((c) => (c.status || 'active') === 'active');
  it('reads Netflix from Eightfold now that its Lever board is gone', () => {
    assert.ok(active('eightfold').some((c) => c.n === 'Netflix' && c.host === 'explore.jobs.netflix.net'));
    assert.ok(!active('lever').some((c) => c.n === 'Netflix' || c.n === 'Spotify'));
  });
  it('has the new travel boards and brands', () => {
    for (const [m, n] of [['greenhouse', 'Agoda'], ['ashby', 'Headout'], ['smartrecruiters', 'ixigo'], ['workday', 'Sabre'], ['workday', 'Amadeus'], ['workday', 'Nike'], ['avature', 'lululemon']])
      assert.ok(active(m).some((c) => c.n === n), n);
  });
  it('keeps analytics jobs in operations teams as analytics', async () => {
    const { detectFn } = await import('../lib/classify.js');
    assert.equal(detectFn('Vice President - Wealth Operations Analytics'), 'data');
    assert.equal(detectFn('Operations Analytics Manager'), 'data');
    assert.equal(detectFn('KYC Operations Analyst'), 'operations');
  });
});

describe('v14.5: Indian unicorns and Keka boards', () => {
  const config = JSON.parse(readFileSync(new URL('../config/companies.json', import.meta.url)));
  const active = (m) => (config[m] || []).filter((c) => (c.status || 'active') === 'active');
  it('reads the unicorns found on 10 Dec', () => {
    for (const [m, n] of [['lever', 'Upstox'], ['lever', 'Pocket FM'], ['greenhouse', 'Glance'], ['workday', 'BrowserStack'], ['workday', 'Uniphore'], ['workable', 'Innovaccer'], ['smartrecruiters', 'slice']])
      assert.ok(active(m).some((c) => c.n === n), n);
  });
  it('has a Keka list the crawler reads', () => {
    assert.deepEqual(active('keka').map((c) => c.s).sort(), ['gokwik', 'jupiter']);
  });
});

describe('v14.6: 100 more companies and board fixes', () => {
  const config = JSON.parse(readFileSync(new URL('../config/companies.json', import.meta.url)));
  const active = (m) => (config[m] || []).filter((c) => (c.status || 'active') === 'active');
  it('has boards from each batch', () => {
    for (const [m, n] of [['lever', 'Hevo Data'], ['greenhouse', 'AlphaSense'], ['workday', 'FactSet'], ['eightfold', 'National Australia Bank'], ['workday', 'Lloyds Technology Centre'], ['workday', 'Amgen'], ['smartrecruiters', 'Nielsen'], ['phenom', "Lowe's India"]])
      assert.ok(active(m).some((c) => c.n === n), n);
  });
  it('fixes Target, PwC and State Street boards', () => {
    assert.ok(active('workday').some((c) => c.n === 'Target India' && c.board === 'targetcareers'));
    assert.ok(active('workday').some((c) => c.board === 'Global_Experienced_Careers'));
    assert.ok(!active('adzuna_mnc').some((c) => c.n === 'State Street'));
  });
  it('keeps only target roles for the biggest operations-heavy boards', () => {
    for (const n of ['NTT DATA', 'Northern Trust', 'MUFG', 'Cigna (Evernorth)', 'State Street', 'Nielsen'])
      assert.ok(Object.values(config).flat().some((c) => c && c.n === n && c.roles_only === true), n);
  });
});
