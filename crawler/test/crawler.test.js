import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  RUN, __setFetch, assessHealth, beginDiag, classifyOutcome, endDiag, fetchAshby, fetchSmartRecruiters,
  fetchWorkable, fetchWorkday, findIndiaFacet, parseWorkdayPosted, reportMarkdown, scrapeCompany, summarise,
  workdayJobUrl,
} from '../crawler.js';

/** A fake network: each rule matches a URL fragment and returns a status and body. */
function fakeNet(rules) {
  const calls = [];
  __setFetch(async (url, opts = {}) => {
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : undefined });
    const rule = rules.find(r => (typeof r.match === 'function' ? r.match(url, opts) : url.includes(r.match)));
    if (!rule) return { status: 404, ok: false, json: async () => ({}) };
    const body = typeof rule.body === 'function' ? rule.body(url, opts) : rule.body;
    const status = rule.status ?? 200;
    return { status, ok: status < 400, json: async () => body };
  });
  return calls;
}

const co = (extra) => ({ n: 'Acme', s: 'acme', c: '#123456', t: 2, ...extra });

beforeEach(() => { RUN.length = 0; });

describe('outcomes: telling broken apart from empty', () => {
  it('ok when India jobs were found', () => {
    assert.equal(classifyOutcome({ http: [200], errors: [], received: 5 }, 2).status, 'ok');
  });
  it('error with the HTTP status when a request failed', () => {
    assert.deepEqual(classifyOutcome({ http: [404], errors: [], received: 0 }, 0), { status: 'error', reason: 'HTTP 404' });
  });
  it('error with the message when the network failed', () => {
    assert.equal(classifyOutcome({ http: [], errors: ['timeout'], received: 0 }, 0).reason, 'timeout');
  });
  it('a rate limit followed by a successful retry is not an error', () => {
    assert.equal(classifyOutcome({ http: [429, 200], errors: [], received: 0 }, 0).status, 'empty');
  });
  it('filtered when jobs exist but none are in India', () => {
    assert.deepEqual(classifyOutcome({ http: [200], errors: [], received: 7 }, 0), {
      status: 'filtered', reason: '7 jobs, none in India',
    });
  });
  it('empty when the platform answered with no jobs', () => {
    assert.equal(classifyOutcome({ http: [200], errors: [], received: 0 }, 0).status, 'empty');
  });
});

describe('Ashby (documented posting API: jobs[], location, publishedAt)', () => {
  it('reads the documented fields and keeps only listed India roles', async () => {
    fakeNet([{ match: 'api.ashbyhq.com/posting-api/job-board/acme', body: {
      apiVersion: '1',
      jobs: [
        { id: 'a1', title: 'Product Analyst', location: 'Bengaluru, India', department: 'Data', publishedAt: '2026-11-20T10:00:00Z', jobUrl: 'https://jobs.ashbyhq.com/acme/a1', isListed: true },
        { id: 'a2', title: 'PM', location: 'London', secondaryLocations: [{ location: 'Mumbai' }], publishedAt: '2026-11-21T00:00:00Z', isListed: true },
        { id: 'a3', title: 'Engineer', location: 'Berlin', publishedAt: '2026-11-22T00:00:00Z' },
        { id: 'a4', title: 'Hidden', location: 'Pune', isListed: false },
      ],
    } }]);
    beginDiag();
    const jobs = await fetchAshby(co());
    const diag = endDiag();
    assert.deepEqual(jobs.map(j => j.title), ['Product Analyst', 'PM']);
    assert.equal(jobs[0].posted_at, '2026-11-20');
    assert.equal(jobs[0].dept, 'Data');
    assert.equal(jobs[1].location, 'Mumbai');
    assert.equal(diag.received, 3, 'unlisted roles are not counted');
  });
});

describe('Workable (public widget API)', () => {
  it('uses GET on the widget endpoint and reads locations', async () => {
    const calls = fakeNet([{ match: 'apply.workable.com/api/v1/widget/accounts/acme', body: {
      name: 'Acme',
      jobs: [
        { title: 'Business Analyst', shortcode: 'AB12', department: 'Ops', city: 'Pune', country: 'India', published_on: '2026-11-18', url: 'https://apply.workable.com/acme/j/AB12/' },
        { title: 'Designer', shortcode: 'CD34', locations: [{ city: 'Austin', country: 'United States' }, { city: 'Hyderabad', country: 'India' }], published_on: '2026-11-19' },
        { title: 'Sales', shortcode: 'EF56', city: 'Paris', country: 'France', published_on: '2026-11-19' },
      ],
    } }]);
    const jobs = await fetchWorkable(co());
    assert.equal(calls[0].body, undefined, 'a GET request, with no body');
    assert.deepEqual(jobs.map(j => j.title), ['Business Analyst', 'Designer']);
    assert.equal(jobs[0].url, 'https://apply.workable.com/acme/j/AB12/');
    assert.equal(jobs[1].location, 'Hyderabad, India');
  });
});

describe('SmartRecruiters', () => {
  it('falls back to all postings when the India filter returns nothing', async () => {
    fakeNet([
      { match: 'country=in', body: { content: [], totalFound: 0 } },
      { match: 'postings?limit', body: { totalFound: 2, content: [
        { id: 's1', name: 'Strategy Associate', location: { city: 'Mumbai', country: 'in' }, releasedDate: '2026-11-25T00:00:00Z', ref: 'https://x.example.com/s1' },
        { id: 's2', name: 'Analyst', location: { city: 'Austin', country: 'us' }, releasedDate: '2026-11-25T00:00:00Z' },
      ] } },
    ]);
    beginDiag();
    const jobs = await fetchSmartRecruiters(co());
    const diag = endDiag();
    assert.deepEqual(jobs.map(j => j.title), ['Strategy Associate']);
    assert.equal(diag.received, 2);
  });
});

describe('Workday', () => {
  it('reads text dates instead of crashing', () => {
    const now = new Date('2026-11-29T08:00:00Z');
    assert.equal(parseWorkdayPosted('Posted Today', now), '2026-11-29');
    assert.equal(parseWorkdayPosted('Posted Yesterday', now), '2026-11-28');
    assert.equal(parseWorkdayPosted('Posted 3 Days Ago', now), '2026-11-26');
    assert.equal(parseWorkdayPosted('Posted 30+ Days Ago', now), '2026-10-30');
    assert.equal(parseWorkdayPosted('2026-11-01', now), '2026-11-01');
    assert.equal(parseWorkdayPosted('whenever', now), '');
    assert.equal(parseWorkdayPosted(undefined, now), '');
  });

  it('finds the India location filter among Workday’s own facets', () => {
    const facets = [
      { facetParameter: 'locations', values: [{ descriptor: 'Bangalore, India', id: 'city-1' }, { descriptor: 'Austin, TX', id: 'city-2' }] },
      { facetParameter: 'locationMainGroup', values: [
        { facetParameter: 'locationCountry', values: [{ descriptor: 'India', id: 'c4f78be1' }, { descriptor: 'United States', id: 'bc33aa3' }] },
      ] },
    ];
    assert.deepEqual(findIndiaFacet(facets), { field: 'locationCountry', id: 'c4f78be1', label: 'India' });
    assert.equal(findIndiaFacet([{ facetParameter: 'locations', values: [{ descriptor: 'Austin', id: 'x' }] }]), null);
  });

  it('builds job links from the board’s own host and site', () => {
    const base = 'https://target.wd5.myworkdayjobs.com/wday/cxs/target/targetcareers/jobs';
    assert.equal(workdayJobUrl(base, '/job/Bangalore/Analyst_R123'), 'https://target.wd5.myworkdayjobs.com/targetcareers/job/Bangalore/Analyst_R123');
    assert.equal(workdayJobUrl(base, 'https://elsewhere.example.com/j/1'), 'https://elsewhere.example.com/j/1');
  });

  it('filters by the discovered facet and pages through results', async () => {
    const base = 'https://acme.wd3.myworkdayjobs.com/wday/cxs/acme/External/jobs';
    const posting = (i) => ({ title: `Analyst ${i}`, externalPath: `/job/Pune/A_${i}`, locationsText: 'Pune, India', postedOn: 'Posted 2 Days Ago' });
    const calls = fakeNet([{ match: () => true, body: (url, opts) => {
      const b = JSON.parse(opts.body);
      if (!b.appliedFacets.locationCountry) {
        return { total: 500, facets: [{ facetParameter: 'locationCountry', values: [{ descriptor: 'India', id: 'IN-ID' }] }], jobPostings: [] };
      }
      if (b.offset === 0) return { total: 25, jobPostings: Array.from({ length: 20 }, (_, i) => posting(i)) };
      return { total: 0, jobPostings: Array.from({ length: 5 }, (_, i) => posting(20 + i)) };
    } }]);
    const jobs = await fetchWorkday(co({ api_base: base }));
    assert.equal(jobs.length, 25);
    assert.deepEqual(calls[1].body.appliedFacets, { locationCountry: ['IN-ID'] });
    assert.equal(jobs[0].url, 'https://acme.wd3.myworkdayjobs.com/External/job/Pune/A_0');
    assert.match(jobs[0].posted_at, /^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('scrapeCompany records why a company returned nothing', () => {
  it('a wrong company ID is an error, not "empty" — and keeps its previous jobs', async () => {
    fakeNet([{ match: 'boards-api.greenhouse.io', status: 404, body: {} }]);
    const state = { companies: {} };
    const result = await scrapeCompany('greenhouse', co({ s: 'wrong-id' }), state);
    assert.equal(result, null, 'null means "use this company\'s cached jobs"');
    assert.equal(state.companies['greenhouse:wrong-id'].status, 'error');
    assert.equal(state.companies['greenhouse:wrong-id'].error, 'HTTP 404');
    assert.equal(RUN[0].status, 'error');
  });

  it('jobs outside India are "filtered", with the count', async () => {
    fakeNet([{ match: 'boards-api.greenhouse.io', body: { jobs: [{ id: 1, title: 'X', location: { name: 'Berlin, Germany' } }] } }]);
    const state = { companies: {} };
    await scrapeCompany('greenhouse', co({ s: 'berlin-co', t: 4 }), state);
    assert.equal(state.companies['greenhouse:berlin-co'].status, 'filtered');
    assert.equal(state.companies['greenhouse:berlin-co'].received, 1);
  });
});

describe('run health and the report', () => {
  const run = [
    { method: 'ashby', company: 'A', slug: 'a', status: 'error', reason: 'HTTP 404', received: 0, jobs: 0 },
    { method: 'ashby', company: 'B', slug: 'b', status: 'error', reason: 'HTTP 404', received: 0, jobs: 0 },
    { method: 'ashby', company: 'C', slug: 'c', status: 'error', reason: 'HTTP 404', received: 0, jobs: 0 },
    { method: 'greenhouse', company: 'D', slug: 'd', status: 'ok', reason: null, received: 9, jobs: 4 },
  ];

  it('flags a platform where every company failed', () => {
    const h = assessHealth(summarise(run), 400, 420);
    assert.equal(h.healthy, false);
    assert.deepEqual(h.problems, ['All 3 ashby companies failed']);
  });

  it('flags a collapse in the job count, and keeps the last good feed', () => {
    assert.deepEqual(assessHealth({}, 100, 423), { healthy: false, protect: true, problems: ['Job count fell from 423 to 100'] });
    assert.deepEqual(assessHealth({}, 0, 0), { healthy: false, protect: true, problems: ['No jobs at all'] });
    assert.deepEqual(assessHealth({}, 400, 423), { healthy: true, protect: false, problems: [] });
  });

  it('a whole platform failing is reported, but still publishes (other sources are fine)', () => {
    const h = assessHealth(summarise(run), 400, 420);
    assert.equal(h.protect, false);
  });

  it('writes a readable report listing failing companies', () => {
    const md = reportMarkdown('Crawler diagnosis', summarise(run), null);
    assert.match(md, /\| ashby \| 3 \| 0 \| 0 \| 0 \| 3 \| 0 \| 0 \|/);
    assert.match(md, /- A \(`a`\): error — HTTP 404/);
  });
});
