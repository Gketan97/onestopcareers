/**
 * Board recogniser: turns any job-board URL into { platform, board }, or null.
 * Board ids are exactly what the matching connector in crawler.js expects:
 *   greenhouse/lever/ashby/workable/smartrecruiters/keka → the company's board token
 *   zohorecruit → the careers host (the TLD is the tenant's data region)
 *   workday     → { board: "host/site", api_base }
 *   oracle      → "host/siteNumber" (e.g. "acme.fa.ocs.oraclecloud.com/CX_1")
 * Approach adapted from freehire's atsboard recogniser (MIT, github.com/strelov1/freehire).
 */

// Path segments that are platform pages, not company boards.
const NOT_BOARDS = new Set([
  'embed', 'api', 'j', 'jobs', 'job', 'search', 'login', 'signin', 'apply', 'careers', 'static', 'assets',
  'favicon.ico', 'robots.txt', 'sitemap.xml', 'v1', 'v2', 'v3', 'widget', 'oauth', 'privacy', 'terms', 'en', 'en-us',
]);

const TOKEN = /^[a-z0-9][a-z0-9._-]{0,79}$/i;

function firstSegment(u) {
  const seg = u.pathname.split('/').filter(Boolean)[0] || '';
  try { return decodeURIComponent(seg); } catch { return seg; }
}

function token(seg) {
  const t = String(seg || '').trim();
  if (!TOKEN.test(t) || NOT_BOARDS.has(t.toLowerCase())) return null;
  return t;
}

export function recognize(raw) {
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();

  // Greenhouse: boards.greenhouse.io/{token}, job-boards.greenhouse.io/{token}, embed ?for={token}
  if (host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') {
    const forParam = u.searchParams.get('for');
    const t = token(forParam || firstSegment(u));
    return t ? { platform: 'greenhouse', board: t.toLowerCase() } : null;
  }
  // Lever (US): jobs.lever.co/{token}
  if (host === 'jobs.lever.co') {
    const t = token(firstSegment(u));
    return t ? { platform: 'lever', board: t.toLowerCase() } : null;
  }
  // Ashby: jobs.ashbyhq.com/{board} (board names keep their case in the API)
  if (host === 'jobs.ashbyhq.com') {
    const t = token(firstSegment(u));
    return t ? { platform: 'ashby', board: t } : null;
  }
  // Workable: apply.workable.com/{account} or {account}.workable.com
  if (host === 'apply.workable.com') {
    const t = token(firstSegment(u));
    return t ? { platform: 'workable', board: t.toLowerCase() } : null;
  }
  if (host.endsWith('.workable.com') && !['www.workable.com', 'apply.workable.com', 'jobs.workable.com', 'help.workable.com'].includes(host)) {
    const t = token(host.split('.')[0]);
    return t ? { platform: 'workable', board: t.toLowerCase() } : null;
  }
  // SmartRecruiters: jobs.smartrecruiters.com/{Company}/… or careers.smartrecruiters.com/{Company}
  if (host === 'jobs.smartrecruiters.com' || host === 'careers.smartrecruiters.com') {
    const t = token(firstSegment(u));
    return t ? { platform: 'smartrecruiters', board: t } : null;
  }
  // Keka: {sub}.keka.com/careers…
  if (host.endsWith('.keka.com') && u.pathname.toLowerCase().startsWith('/careers')) {
    const t = token(host.slice(0, -'.keka.com'.length));
    return t && !t.includes('.') ? { platform: 'keka', board: t.toLowerCase() } : null;
  }
  // Zoho Recruit: {sub}.zohorecruit.{in|com|eu|com.au|jp|com.cn}/jobs/…
  const zoho = host.match(/^([a-z0-9-]+)\.zohorecruit\.(in|com|eu|com\.au|jp|com\.cn)$/);
  if (zoho && u.pathname.toLowerCase().startsWith('/jobs')) {
    return { platform: 'zohorecruit', board: host };
  }
  // Workday: {tenant}.wd{N}.myworkdayjobs.com/[{locale}/]{site}/…
  const wd = host.match(/^([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
  if (wd) {
    const segs = u.pathname.split('/').filter(Boolean);
    const site = /^[a-z]{2}-[a-z]{2}$/i.test(segs[0] || '') ? segs[1] : segs[0];
    if (!site || site === 'wday' || NOT_BOARDS.has(site.toLowerCase())) return null;
    const tenant = wd[1];
    return {
      platform: 'workday',
      board: `${host}/${site}`,
      api_base: `https://${host}/wday/cxs/${tenant}/${site}/jobs`,
    };
  }
  // Oracle Recruiting Cloud: {host}/hcmUI/CandidateExperience/{lang}/sites/{site}/…
  if (host.endsWith('.oraclecloud.com')) {
    const m = u.pathname.match(/\/hcmUI\/CandidateExperience\/[a-z-]+\/sites\/([A-Za-z0-9_]+)/i);
    return m ? { platform: 'oracle', board: `${host}/${m[1]}` } : null;
  }
  return null;
}
