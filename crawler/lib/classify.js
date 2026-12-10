/**
 * Role, seniority and agency classification (v13).
 *
 * detectFn(title, dept) → engineering | product | design | data | bizops | operations | consulting | marketing |
 *   sales | people | finance | legal | cx | security | other
 *   The website shows data as Analytics and bizops as Strategy (src/features/jobs/feed.ts).
 *
 * How it works: ordered rules on the job title, most specific first ("Product Designer" is design,
 * "Product Marketing Manager" is marketing, "Sales Engineer" is sales, "Product Analyst" is data).
 * When the title alone says nothing ("Team Lead", "Senior Associate"), the department decides.
 *
 * Before v13 a single regex per role missed common titles ("Software Development Engineer 2",
 * "Data Science Manager", "Mobile Engineer"), so 43% of jobs were "other".
 *
 * detectSeniority uses ordered rules plus level numbers ("Engineer III", "SDE 2"), an approach
 * adapted from job-board-aggregator's weighted title tiers (github.com/Feashliaa/job-board-aggregator, MIT).
 */

const norm = (s) => ` ${String(s || '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9&+#]+/g, ' ').trim()} `;

/** [role, pattern] — first match wins, so the order matters. Patterns run on the normalised title. */
const TITLE_RULES = [
  // Mixed titles first: the specific phrase decides ("Product Designer", "Product Marketing Manager",
  // "Sales Engineer", "Customer Success Engineer", "Security Engineer").
  ['design',      / (product|ux|ui|visual|graphic|interaction|service|communication|motion|instructional|game|presentation) design| designer | ux | ui ux | illustrator | animator | video editor /],
  ['marketing',   / product marketing| marketing | growth market| brand | seo | sem | content (writer|strategist|marketing|manager|lead|specialist)| copy ?writer | social media | paid (social|media|search)| performance market| demand gen| pr | public relations| communications (manager|lead|specialist|director)| thought leadership| community manager| influencer| campaign manager/],
  ['sales',       / (sales|presales|pre sales) engineer| solutions? engineer| solution consultant| solutions consultant| presales| pre sales| sales | account executive| account manager| account development| key accounts?| business development| bdr | sdr | adr | (lead|demand) qualification| inside sales| channel partner| partnerships? manager| alliances? | revenue manager| revenue | account management| deal desk| partner (manager|enablement|lead|success)| isv partner| enterprise lead/],
  ['cx',          / customer success| customer support| customer experience| customer service| support (engineer|specialist|executive|associate|analyst|lead|manager)| technical support| tse | implementation (manager|specialist|consultant|engineer)| onboarding (specialist|manager)| client servic| service delivery| guest (delight|relations|experience)| cx /],
  ['security',    / security | infosec| appsec| cyber| soc | gsoc | devsecops| penetration| vulnerability| iam | identity (and|&) access/],
  // The job's own noun beats the domain it works in: "Software Engineer, Finance" is engineering,
  // "Product Manager - Finance" is product, "Data Analyst - Finance" is data.
  // v14.4: an analytics job in an operations team is still analytics ("Wealth Operations Analytics").
  ['data',        / operations analytics| (people|wealth|risk|credit|fraud|marketing|product|business|revenue|pricing|growth|supply chain|customer) analytics| analytics engineer| business intelligence engineer| bi engineer| data scien| data analy| applied scien| applied research| decision scien| ml scientist| machine learning scientist| research scientist/],
  ['engineering', / engineer | engineers | engineering manager| developer| sde | sdet | swe | programmer| architect| (application|applications|systems|system|technology|technical|it) (development )?analyst/],
  ['bizops',      / business operations| strategy (and|&) operations| revenue operations| revops| sales operations| gtm operations| strategy (manager|lead|associate|analyst|director|head)| bizops| biz ops| chief of staff| founders? office| corporate development| m&a | strategist/],
  ['product',     / product (manager|owner|lead|head|director|management|ops|operations|specialist|strategist)| head of product| vp product| chief product| apm | associate pm | (senior |group |principal )?pm | technical product/],
  // v14.1: running a process is operations work, not strategy: branch, fraud, KYC, settlement, custody, back office.
  ['operations',  / (branch|fraud|kyc|aml|settlement|reconcil|custody|asset servicing|fund accounting|fund operations|transaction services|markets operations|trade (support|operations|processing)|cash operations|credit operations|loan operations|liability operations|back office|operations team|ops team|operations (support|officer|member|executive|associate|specialist|supervisor|analyst|manager|lead|head|director|apprentice)|processing |documentation |operations )/],
  ['finance',     / financial analyst| finance analyst| fp&a | fpa | accountant| accounting| accounts (payable|receivable)| ap | ar | audit| tax | treasury| controller| actuar| underwrit| investment (analyst|associate|banking)| equity research| billing /],
  ['data',        / analytics| business intelligence| bi (developer|analyst|engineer|lead|manager)| insights? (analyst|manager|lead|specialist|associate|scientist)| quantitative| quant | statistic| econometric| economist| research (and|&) data| research associate| knowledge analyst| mis (executive|analyst)| reporting analyst| analyst /],
  ['people',      / recruit| talent (acquisition|partner|sourcer|management)| human resource| hr | hrbp | people (ops|operations|partner|team)| payroll| learning (and|&) development| l&d | compensation| employer brand| sourcer| employee (relations|experience)| workplace experience| benefits administrator/],
  ['legal',       / legal | counsel | lawyer| advocate | attorney| paralegal| compliance| company secretary| regulatory affairs| contracts? manager| policy | public affairs| government affairs/],
  ['finance',     / financ| credit (analyst|manager|underwriter)| risk management| collections? /],
  ['consulting',  / (management|strategy|business|analytics|data|associate|senior|principal) consultant| consultant (strategy|management|analytics)| engagement manager| case team| associate partner| consulting (analyst|associate|manager)| advisory (associate|consultant|manager)/],
  ['bizops',      / strategy| strategic| category (manager|lead|head|associate|management)| growth (manager|lead|analyst|associate)| pricing (manager|analyst|lead|strategy)| program manager| programme manager| project manager| business (manager|lead|head|associate|planning)| expansion| city (manager|lead)| planning manager| pmo /],
  ['engineering', / engineering| development engineer| devops| sre | site reliability| tech lead| technical lead| full ?stack| backend| back end| frontend| front end| ios | android | mobile | firmware| embedded| qa | quality assurance| test (engineer|analyst|lead)| tester| automation| machine learning| ml | ai | data platform| database| dba | infrastructure| cloud | network | system administrator| sysadmin| scrum master| coder | technical writer| documentation/],
];

/** Departments, for titles that say nothing on their own. */
const DEPT_RULES = [
  ['design',      / design| creative| ux /],
  ['product',     / product /],
  ['data',        / data | analytics| insights| business intelligence| decision science/],
  ['consulting',  / consulting| advisory/],
  ['bizops',      / strategy| business operations| bizops| chief of staff| founders? office| corporate development| expansion| program management/],
  ['marketing',   / marketing| brand| growth| communications| content| paid media| social/],
  ['sales',       / sales| gtm | go to market| revenue| business development| partnerships| s&m /],
  ['cx',          / customer| support| success| service| guest| experience/],
  ['people',      / people| hr | human resources| talent| recruit/],
  ['finance',     / financ| accounting| tax | treasury/],
  ['legal',       / legal| compliance| risk & compliance/],
  ['security',    / security/],
  ['engineering', / engineering| technology| tech | r&d | research| it | information technology| infrastructure| platform/],
];

/** "SAP Consultant", "Salesforce Consultant": technology consultants, not management consulting. */
const TECH_CONSULTANT = / (sap|oracle|salesforce|servicenow|workday|dynamics|netsuite|erp|crm|cloud|aws|azure|gcp|devops|java|python|net|qa|testing|technical|functional|it|network|security|abap|fico|mm|sd|hcm|successfactors|integration|data engineering) /;

export function detectFn(title, dept = '') {
  const t = norm(title);
  if (/ consultant /.test(t) && TECH_CONSULTANT.test(t)) return / security | cyber/.test(t) ? 'security' : 'engineering';
  for (const [fn, re] of TITLE_RULES) if (re.test(t)) return fn;
  const d = norm(dept);
  if (d.trim()) for (const [fn, re] of DEPT_RULES) if (re.test(d)) return fn;
  return 'other';
}

const LEVEL_WORDS = '(?:engineer|developer|sde|sdet|analyst|scientist|associate|specialist|consultant|designer|architect|manager|accountant|executive|representative|programmer)';
const LEVEL_JUNIOR = new RegExp(` ${LEVEL_WORDS} (?:i|1|l1) `);
const LEVEL_MID = new RegExp(` ${LEVEL_WORDS} (?:ii|2|l2) `);
const LEVEL_SENIOR = new RegExp(` ${LEVEL_WORDS} (?:iii|iv|v|3|4|5|l3|l4|l5) `);

/** junior | mid | senior | staff | director (the website shows staff as Senior). */
export function detectSeniority(title) {
  const t = norm(title);
  if (/ (intern|internship|trainee|apprentice|fresher|graduate trainee|new grad|campus hire) /.test(t)) return 'junior';
  if (/ (chief|cxo|ceo|cto|cfo|coo|cmo|cpo|vp|svp|evp|avp|vice president|director|head of|head |gm |general manager) /.test(t)) return 'director';
  if (/ (principal|staff|distinguished|fellow) /.test(t) && !/ staff (accountant|nurse) /.test(t)) return 'staff';
  if (/ (senior|sr|snr|lead|senior manager) /.test(t) && !/ lead (generation|gen|qualification) /.test(t)) return 'senior';
  if (LEVEL_SENIOR.test(t)) return 'senior';
  if (/ assistant manager /.test(t)) return 'mid';
  if (LEVEL_MID.test(t)) return 'mid';
  if (/ (junior|jr|entry level|entry|associate|assistant|graduate) /.test(t) || LEVEL_JUNIOR.test(t)) return 'junior';
  return 'mid';
}

/**
 * Staffing and recruitment agencies post jobs for unnamed clients. They are flagged (agency: true)
 * so the website can hide or label them. Matched on the company name only.
 */
const AGENCY = / (teamlease|randstad|quess|adecco|manpower|manpowergroup|ciel hr|abc consultants|michael page|hays|kelly services|careernet|xpheno|antal|taggd|people prime|peopleprime|staffing|recruitment|recruiters|recruiting|placement|placements|manpower services|hr solutions|talent solutions|bullpen talent|weekday ai|weekday works|pavago|cynet corp) /;
export function isAgency(company) {
  return AGENCY.test(norm(company));
}
