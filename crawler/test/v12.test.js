import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { listUrls } from '../lib/commoncrawl.js';
import { __setFetch, classifyIndia, hasWord, siteFeed } from '../crawler.js';
import { REFUSALS_TO_PAUSE, companyFor, runDiscovery } from '../discover.js';

function fakeNet(rules) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push(url);
    const rule = rules.find((r) => (typeof r.match === 'function' ? r.match(url, opts) : url.includes(r.match)));
    const status = rule ? rule.status ?? 200 : 404;
    const body = rule ? (typeof rule.body === 'function' ? rule.body(url, opts) : rule.body) : {};
    return { status, ok: status < 400, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
  __setFetch(fn);
  return { fn, calls };
}
const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

describe('India filter: whole words only', () => {
  it('rejects Indiana and Indianapolis, which contain the letters “india”', () => {
    assert.equal(hasWord('indianapolis, in', 'india'), false);
    assert.equal(classifyIndia('Indianapolis, IN', 3, 'greenhouse'), 'skip');
    assert.equal(classifyIndia('Indiana, United States', 3, 'greenhouse'), 'skip');
    assert.equal(classifyIndia('Fort Wayne, Indiana', 3, 'zohorecruit'), 'skip');
  });

  it('still accepts real Indian locations however they are written', () => {
    for (const loc of ['India', 'Remote (India)', 'Bengaluru Urban', 'New Delhi', 'Pune, Maharashtra', 'Hyderabad/Remote', 'IN-Mumbai']) {
      assert.equal(classifyIndia(loc, 3, 'greenhouse'), 'india', loc);
    }
  });
});

describe('the lean site feed', () => {
  const job = (fn, posted, i) => ({ id: `${fn}-${i}`, fn, posted_at: posted });
  it('keeps every role we cover, caps other roles, and caps the total, newest first', () => {
    const jobs = [
      ...Array.from({ length: 5 }, (_, i) => job('analytics', day(i), i)),
      ...Array.from({ length: 8 }, (_, i) => job('other', day(i), i)),
    ];
    const lean = siteFeed(jobs, { otherRoles: 3, total: 100 });
    assert.equal(lean.filter((j) => j.fn === 'analytics').length, 5);
    assert.deepEqual(lean.filter((j) => j.fn === 'other').map((j) => j.id), ['other-0', 'other-1', 'other-2']);
    assert.equal(siteFeed(jobs, { otherRoles: 100, total: 4 }).length, 4);
    assert.deepEqual(siteFeed(jobs, { otherRoles: 100, total: 2 }).map((j) => j.posted_at), [day(0), day(0)]);
  });
});

describe('discovery safeguards', () => {
  const unchecked = (boards) => Object.fromEntries(boards.map((b) => [`greenhouse:${b}`, { platform: 'greenhouse', board: b, checked: null, india: 0, total: 0 }]));

  it('pauses a platform that keeps refusing, leaving its other boards unchecked (not broken)', async () => {
    const boards = Array.from({ length: REFUSALS_TO_PAUSE + 3 }, (_, i) => `co${i}`);
    const { calls } = fakeNet([{ match: 'boards-api.greenhouse.io', status: 403, body: {} }]);
    const state = { boards: unchecked(boards) };
    const r = await runDiscovery({ platforms: ['greenhouse'], state, skipCrawl: true, log: () => {} });
    assert.equal(calls.length, REFUSALS_TO_PAUSE, 'stops asking after the limit');
    assert.ok(Object.values(state.boards).every((b) => b.checked === null), 'refused boards stay unchecked');
    assert.match(r.problems.join('\n'), /greenhouse: paused for this run after 5 refusals/);
  });

  it('stops cleanly at the time limit and saves progress along the way', async () => {
    const recent = new Date().toISOString();
    fakeNet([{ match: 'boards-api.greenhouse.io', body: { jobs: [{ id: 1, title: 'PM', location: { name: 'Pune' }, updated_at: recent }] } }]);
    const state = { boards: unchecked(['a', 'b', 'c', 'd', 'e']) };
    let t = 0;
    const saves = [];
    const r = await runDiscovery({
      platforms: ['greenhouse'], state, skipCrawl: true, log: () => {},
      clock: () => (t += 1), deadline: 3.5, checkpointEvery: 2, onCheckpoint: () => saves.push(1),
    });
    assert.equal(r.summary.greenhouse.probed, 3);
    assert.equal(saves.length, 1);
    assert.match(r.problems.join('\n'), /Stopped at the time limit/);
    assert.equal(Object.values(state.boards).filter((b) => b.checked === null).length, 2);
  });

  it('does not keep a board whose India jobs are all old', async () => {
    fakeNet([{ match: 'boards-api.greenhouse.io', body: { jobs: [{ id: 1, title: 'PM', location: { name: 'Pune' }, updated_at: `${day(90)}T00:00:00Z` }] } }]);
    const r = await runDiscovery({ platforms: ['greenhouse'], state: { boards: unchecked(['stale']) }, skipCrawl: true, log: () => {} });
    assert.equal(r.discovered.platforms.greenhouse, undefined);
    assert.equal(r.state.boards['greenhouse:stale'].india, 0);
  });

  it('reports when Common Crawl results were cut off', async () => {
    const problems = [];
    const { fn } = fakeNet([
      { match: 'showNumPages=true', body: '{"pages":5}' },
      { match: 'page=', body: '{"url":"https://jobs.lever.co/cred/1"}\n' },
    ]);
    await listUrls(fn, [{ id: 'CC-1', api: 'https://cc/CC-1-index' }], 'jobs.lever.co/*', {
      maxPagesPerCrawl: 2, opts: { pace: 0 }, onProblem: (m) => problems.push(m),
    });
    assert.deepEqual(problems, ['CC-1 jobs.lever.co/*: read the first 2 of 5 index pages (some boards may be missed)']);
  });
});

describe('which discovered boards treat an unknown location as India', () => {
  it('only Keka and Zoho Recruit’s India region; everything else is judged by stated location', () => {
    assert.equal(companyFor('keka', { board: 'minfy' }).t, 2);
    assert.equal(companyFor('zohorecruit', { board: 'acme.zohorecruit.in' }).t, 2);
    assert.equal(companyFor('zohorecruit', { board: 'acme.zohorecruit.com' }).t, 3);
    assert.equal(companyFor('zohorecruit', { board: 'acme.zohorecruit.eu' }).t, 3);
    assert.equal(companyFor('greenhouse', { board: 'acme' }).t, 3);
  });
});

