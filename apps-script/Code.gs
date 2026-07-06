/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  JobFlow Ingestion – Google Apps Script edition (direct scraping, no Apify)
 *
 *  Runs INSIDE the Google Sheet: the sheet is the database. No Apify, no
 *  Supabase, no server — daily time-driven triggers do everything.
 *
 *  Scope: LinkedIn only. Apps Script's UrlFetchApp does plain HTTP and cannot
 *  run a headless browser, so it can scrape LinkedIn's logged-out guest jobs
 *  API (pure HTML) but NOT the browser/anti-bot portals (Indeed = Cloudflare,
 *  Naukri/Foundit = Akamai). For those, use the Node + Playwright pipeline in
 *  the parent folder. The sheet layout here is compatible with it.
 *
 *  Flow:
 *    dailyScrape       (02:00) → LinkedIn guest API → upsert "Active Jobs"
 *                                 (keyed on job_url) + append "Daily Delta"
 *    dailyStatusCheck  (05:00) → URL-check active jobs, move dead ones to
 *                                 "Expired Jobs"
 *
 *  Setup (see apps-script/README.md):
 *    1. Sheet → Extensions → Apps Script → paste this file
 *    2. Project Settings → set time zone to India Standard Time
 *    3. Run setupTriggers() once and authorize
 *
 *  Note: from Google's shared IPs LinkedIn may rate-limit; if you see 429s,
 *  lower MAX_PER_QUERY or run fewer queries.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const CONFIG = {
  QUERIES: ['software engineer', 'data analyst', 'product manager'],
  LOCATION: 'India',
  MAX_PER_QUERY: 100,       // LinkedIn guest API serves 10/page
  LOOKBACK_DAYS: 5,
  JOB_MAX_AGE_DAYS: 45,     // auto-expire without a URL check beyond this age
  STATUS_BATCH: 150,        // URL checks per dailyStatusCheck run
  SCRAPE_HOUR: 2,           // IST — set the script time zone in Project Settings
  STATUS_HOUR: 5,
  HYDRATE_DESCRIPTIONS: true, // fetch each job's description page (slower)
  HYDRATE_LIMIT: 60,          // cap description fetches per run
};

const TABS = { active: 'Active Jobs', expired: 'Expired Jobs', delta: 'Daily Delta' };

const HEADERS = [
  'job_id', 'source_portal', 'job_url', 'company_name', 'job_title',
  'employment_type', 'experience', 'location', 'remote_type', 'salary',
  'posted_date', 'skills', 'job_description', 'application_link',
  'status', 'last_checked_at', 'created_at', 'updated_at',
];
const COL = HEADERS.reduce((m, h, i) => (m[h] = i, m), {});
const DELTA_HEADERS = ['delta_date', 'change_type'].concat(HEADERS);

const EXPIRED_PHRASES = [
  /no longer accepting applications/i,
  /this (job|position|posting) (has )?(expired|been (filled|closed|removed))/i,
  /no longer (available|active|hiring)/i,
];

const LI_LIST = 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
const LI_DETAIL = 'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// ── One-time setup ───────────────────────────────────────────────────────────

function setupTriggers() {
  deleteTriggersFor_(['dailyScrape', 'dailyStatusCheck']);
  ScriptApp.newTrigger('dailyScrape').timeBased().everyDays(1).atHour(CONFIG.SCRAPE_HOUR).create();
  ScriptApp.newTrigger('dailyStatusCheck').timeBased().everyDays(1).atHour(CONFIG.STATUS_HOUR).create();
  ensureTabs_();
  Logger.log('Triggers installed: scrape @ %s:00, status check @ %s:00 (script timezone)',
    CONFIG.SCRAPE_HOUR, CONFIG.STATUS_HOUR);
}

// ── Scrape ───────────────────────────────────────────────────────────────────

function dailyScrape() {
  ensureTabs_();
  const tpr = 'r' + (CONFIG.LOOKBACK_DAYS * 86400);
  const collected = [];
  const seen = {};

  CONFIG.QUERIES.forEach((query) => {
    for (let start = 0; start < CONFIG.MAX_PER_QUERY; start += 10) {
      const url = LI_LIST + '?keywords=' + encodeURIComponent(query) +
        '&location=' + encodeURIComponent(CONFIG.LOCATION) + '&f_TPR=' + tpr + '&start=' + start;
      let res;
      try {
        res = UrlFetchApp.fetch(url, { headers: { 'User-Agent': UA }, muteHttpExceptions: true });
      } catch (e) {
        Logger.log('list fetch error "%s" start=%s: %s', query, start, e);
        break;
      }
      const code = res.getResponseCode();
      if (code === 429 || code === 403) { Logger.log('LinkedIn blocked (%s) "%s" start=%s', code, query, start); break; }
      if (code !== 200) break;

      const cards = parseCards_(res.getContentText());
      if (cards.length === 0) break;
      cards.forEach((c) => {
        if (c.job_url && !seen[c.job_url]) { seen[c.job_url] = true; collected.push(c); }
      });
      if (cards.length < 10) break;
      Utilities.sleep(1500 + Math.floor(Math.random() * 1500));
    }
  });

  // Lookback filter (keep unknown dates)
  const cutoff = new Date(Date.now() - CONFIG.LOOKBACK_DAYS * 864e5);
  let jobs = collected.filter((j) => !j.posted_date || new Date(j.posted_date) >= cutoff);

  if (CONFIG.HYDRATE_DESCRIPTIONS) hydrate_(jobs.slice(0, CONFIG.HYDRATE_LIMIT));

  const { added, updated } = upsertActive_(jobs);
  Logger.log('scrape done: %s jobs → %s new, %s updated', jobs.length, added, updated);
}

/** Parse the guest-API HTML into job objects via regex (no DOM in Apps Script). */
function parseCards_(html) {
  const out = [];
  const blocks = html.split('<li');
  blocks.forEach((b) => {
    const url = match_(b, /href="(https:\/\/[a-z]+\.linkedin\.com\/jobs\/view\/[^"?]+)/i);
    const title = clean_(match_(b, /base-search-card__title"[^>]*>([\s\S]*?)<\/h3>/i));
    if (!url || !title) return;
    const urn = match_(b, /data-entity-urn="urn:li:jobPosting:(\d+)"/i);
    out.push({
      job_id: urn || '',
      source_portal: 'linkedin',
      job_url: url,
      job_title: title,
      company_name: clean_(match_(b, /base-search-card__subtitle"[^>]*>([\s\S]*?)<\/h4>/i)),
      location: clean_(match_(b, /job-search-card__location"[^>]*>([\s\S]*?)<\/span>/i)),
      posted_date: normDate_(match_(b, /datetime="([\d-]+)"/i)),
      remote_type: /remote|work from home|wfh/i.test(b) ? 'remote' : 'unknown',
    });
  });
  return out;
}

function hydrate_(jobs) {
  jobs.forEach((job) => {
    if (!job.job_id) return;
    try {
      const res = UrlFetchApp.fetch(LI_DETAIL + job.job_id, { headers: { 'User-Agent': UA }, muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) return;
      const html = res.getContentText();
      const desc = match_(html, /show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/i);
      if (desc) job.job_description = clean_(desc).slice(0, 2000);
      const crit = html.match(/description__job-criteria-text[^>]*>([\s\S]*?)<\/span>/gi) || [];
      if (crit[0]) job.experience = clean_(crit[0].replace(/<[^>]+>/g, ''));
      if (crit[1]) job.employment_type = clean_(crit[1].replace(/<[^>]+>/g, ''));
    } catch (e) { /* skip on error */ }
    Utilities.sleep(700);
  });
}

// ── Status check ─────────────────────────────────────────────────────────────

function dailyStatusCheck() {
  const sheet = getTab_(TABS.active);
  const rows = sheet.getLastRow() - 1;
  if (rows < 1) return;
  const data = sheet.getRange(2, 1, rows, HEADERS.length).getValues();
  const now = new Date();
  const maxAge = CONFIG.JOB_MAX_AGE_DAYS * 864e5;

  const order = data.map((r, i) => ({ i, checked: r[COL.last_checked_at] || 0 }))
    .sort((a, b) => new Date(a.checked) - new Date(b.checked))
    .slice(0, CONFIG.STATUS_BATCH).map((o) => o.i);

  const expiredRows = [];
  for (let b = 0; b < order.length; b += 20) {
    const batch = order.slice(b, b + 20);
    const reqs = batch.map((i) => ({
      url: data[i][COL.job_url], muteHttpExceptions: true, followRedirects: true,
      headers: { 'User-Agent': UA },
    }));
    let resps;
    try { resps = UrlFetchApp.fetchAll(reqs); } catch (e) { Logger.log('fetchAll: %s', e); continue; }

    batch.forEach((i, k) => {
      const code = resps[k].getResponseCode();
      let verdict = 'live';
      if (code === 404 || code === 410) verdict = 'expired';
      else if (code === 200) {
        if (EXPIRED_PHRASES.some((re) => re.test(resps[k].getContentText().slice(0, 300000)))) verdict = 'expired';
      } else verdict = 'inconclusive'; // 403/429/999 — never expire on a block
      const posted = data[i][COL.posted_date];
      if (verdict !== 'expired' && posted && (now - new Date(posted)) > maxAge) verdict = 'expired';

      data[i][COL.last_checked_at] = now;
      data[i][COL.updated_at] = now;
      if (verdict === 'expired') { data[i][COL.status] = 'expired'; expiredRows.push(i); }
    });
    Utilities.sleep(1500);
  }

  sheet.getRange(2, 1, rows, HEADERS.length).setValues(data);

  if (expiredRows.length > 0) {
    const exp = getTab_(TABS.expired);
    const moved = expiredRows.map((i) => data[i]);
    exp.getRange(exp.getLastRow() + 1, 1, moved.length, HEADERS.length).setValues(moved);
    appendDelta_(moved, 'expired');
    expiredRows.sort((a, b) => b - a).forEach((i) => sheet.deleteRow(i + 2));
  }
  Logger.log('status check: %s checked, %s expired', order.length, expiredRows.length);
}

// ── Sheet helpers ────────────────────────────────────────────────────────────

function ensureTabs_() {
  getTab_(TABS.active); getTab_(TABS.expired); getTab_(TABS.delta, DELTA_HEADERS);
}

function getTab_(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    const h = headers || HEADERS;
    sheet.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function upsertActive_(jobs) {
  const sheet = getTab_(TABS.active);
  const rows = Math.max(sheet.getLastRow() - 1, 0);
  const existing = rows > 0 ? sheet.getRange(2, 1, rows, HEADERS.length).getValues() : [];
  const index = {};
  existing.forEach((r, i) => { index[r[COL.job_url]] = i; });

  const now = new Date();
  const newRows = [], deltaNew = [], deltaUpdated = [];
  let updated = 0;

  jobs.forEach((job) => {
    if (index[job.job_url] !== undefined) {
      const i = index[job.job_url];
      existing[i] = jobToRow_(job, existing[i][COL.created_at], now); // preserve created_at
      deltaUpdated.push(existing[i]); updated++;
    } else {
      const row = jobToRow_(job, now, now);
      newRows.push(row); deltaNew.push(row);
    }
  });

  if (existing.length > 0) sheet.getRange(2, 1, existing.length, HEADERS.length).setValues(existing);
  if (newRows.length > 0) sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, HEADERS.length).setValues(newRows);
  if (deltaNew.length > 0) appendDelta_(deltaNew, 'new');
  if (deltaUpdated.length > 0) appendDelta_(deltaUpdated, 'updated');
  return { added: newRows.length, updated: updated };
}

function appendDelta_(rows, changeType) {
  const sheet = getTab_(TABS.delta, DELTA_HEADERS);
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const payload = rows.map((r) => [today, changeType].concat(r));
  sheet.getRange(sheet.getLastRow() + 1, 1, payload.length, DELTA_HEADERS.length).setValues(payload);
}

function jobToRow_(job, createdAt, updatedAt) {
  const row = new Array(HEADERS.length).fill('');
  Object.keys(job).forEach((k) => { if (COL[k] !== undefined) row[COL[k]] = job[k]; });
  row[COL.status] = 'active';
  row[COL.last_checked_at] = updatedAt;
  row[COL.created_at] = createdAt;
  row[COL.updated_at] = updatedAt;
  return row;
}

// ── Tiny parsing utils ───────────────────────────────────────────────────────

function match_(s, re) { const m = s.match(re); return m ? m[1] : ''; }
function clean_(s) {
  return s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#\d+;/g, '')
    .replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
}
function normDate_(s) {
  if (!s) return '';
  const d = new Date(s);
  return isNaN(d.getTime()) ? '' : Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd');
}

function deleteTriggersFor_(names) {
  ScriptApp.getProjectTriggers().forEach((t) => {
    if (names.indexOf(t.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(t);
  });
}
