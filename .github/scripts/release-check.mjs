// Release check (SEED-06 part A): reads a live or preview website and reports
// what is broken. Read only: it only fetches pages, links and images, never
// writes anywhere but its own report file. Used by release-check.yml.
//
// A "problem" can make SEED roll a release back by itself, so only what this
// site itself broke counts: other sites' links, embeds and scripts, slow outside
// resources and bot blocking are warnings or "could not check", never problems.
//
// Environment (all set by the workflow; nothing secret):
//   CHECK_ID        SEED's id for this check, echoed in the report
//   SITE_URL        https address of the site to check (no path needed)
//   PAGES           optional: paths to check, separated by commas or new lines
//                   (default: every <loc> of SITE_URL/sitemap.xml, else "/")
//   REQUIRED_PAGES  optional: paths that must still answer 200 (legal pages SEED
//                   saw in the release before); a missing one is legal_missing
//   STRICT_LINKS    "true" (default): broken same-site links and images are
//                   problems; "false": they are warnings
//   OUT_DIR         where report.json and summary.md go
//   RETRY_WAIT_MS   wait before a finding is checked again (default 30000)
//   TIME_LIMIT_MS   stop starting new work after this long (default 6 minutes)
//   NO_BROWSER      "1": skip Chrome (script errors are not checked); for tests
//   LOOK_DIR        folder where playwright-core is installed
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const LIMITS = { pages: 60, links: 400, listItems: 20, sitemaps: 10, rechecks: 100 };
export const LEGAL_PATHS = ['/privacy', '/sms-terms', '/terms-and-conditions', '/sms'];
const UA = 'SEED-release-check/1 (+https://github.com/Contractor-SOS/site-tools)';
/** Answers that mean "something stands in front of the site" (bot blocking, rate limits), not "the release broke it". */
const BLOCKED = new Set([401, 403, 429, 503]);
/** Script errors browsers raise on healthy pages. */
const HARMLESS_ERRORS = [/ResizeObserver loop/i, /^Script error\.?$/i];

export function normalizePath(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/[?#].*$/, '');
  if (s.length > 1) s = s.replace(/\/index\.html$/i, '/').replace(/\.html$/i, '');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s || '/';
}

/** A path that names a file (a PDF, an image), not a page: checked like a link, 200 is enough. */
export function isFilePath(p) {
  const last = String(p).split('/').pop() || '';
  const m = last.match(/\.([A-Za-z0-9]{1,6})$/);
  return !!m && !/^html?$/i.test(m[1]);
}

export function splitList(v) {
  return String(v || '')
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function locs(xml) {
  const out = [];
  for (const m of String(xml).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    try {
      out.push(new URL(m[1].replace(/&amp;/g, '&')));
    } catch {
      /* not an address: skipped */
    }
  }
  return out;
}

/** The paths named by a sitemap, whatever host it names (production or pages.dev). */
export function sitemapPaths(xml) {
  return [...new Set(locs(xml).map((u) => normalizePath(u.pathname)))];
}

/** A sitemap index lists other sitemaps, not pages. */
export const isSitemapIndex = (xml) => /<sitemapindex\b/i.test(String(xml));

/** Links, images and frames of one page, from its HTML (used without a browser). */
export function extractRefs(html) {
  const refs = [];
  const attr = (tag, name) => {
    const m = tag.match(new RegExp('\\s' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i'));
    return m ? (m[2] ?? m[3] ?? m[4] ?? '') : null;
  };
  for (const m of String(html).matchAll(/<(a|img|iframe|embed|link|source)\b[^>]*>/gi)) {
    const tag = m[0];
    const kind = m[1].toLowerCase();
    if (kind === 'a') {
      const h = attr(tag, 'href');
      if (h !== null) refs.push({ type: 'link', url: h });
    } else if (kind === 'img' || kind === 'source') {
      const s = attr(tag, 'src') ?? attr(tag, 'srcset')?.split(/\s+/)[0] ?? null;
      if (s) refs.push({ type: 'image', url: s });
    } else if (kind === 'iframe' || kind === 'embed') {
      const s = attr(tag, 'src');
      if (s) refs.push({ type: 'embed', url: s });
    } else if (kind === 'link') {
      const rel = (attr(tag, 'rel') || '').toLowerCase();
      const h = attr(tag, 'href');
      if (h && rel.includes('stylesheet')) refs.push({ type: 'link', url: h });
    }
  }
  return refs;
}

/** Sorts one reference: same-site, other site, or skipped (mailto, tel, #, javascript, data). */
export function classify(ref, pageUrl, siteOrigin) {
  const raw = String(ref.url || '').trim();
  if (!raw || raw.startsWith('#') || /^(mailto|tel|sms|javascript|data|blob):/i.test(raw)) return null;
  let u;
  try {
    u = new URL(raw, pageUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  return { ...ref, abs: u.href, same: u.origin === siteOrigin };
}

/** Is this script error the site's own? Only errors thrown by the site's own scripts (or inline ones) count. */
export function ownScriptError(message, stack, siteOrigin) {
  const text = String(message || '');
  if (HARMLESS_ERRORS.some((re) => re.test(text))) return false;
  const urls = String(stack || '').match(/https?:\/\/[^\s)'"]+/g) || [];
  if (!urls.length) return true; // inline script of the page itself
  return urls.some((u) => {
    try {
      return new URL(u).origin === siteOrigin;
    } catch {
      return false;
    }
  });
}

/** Text from the site goes into the public log: no workflow commands. */
export const logSafe = (s) => String(s).replace(/::/g, ': :').replace(/[\r\n]+/g, ' ');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchStatus(url, { method = 'GET', timeoutMs = 15000 } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, redirect: 'follow', signal: ctl.signal, headers: { 'user-agent': UA } });
    const type = res.headers.get('content-type') || '';
    const challenged = /challenge/i.test(res.headers.get('cf-mitigated') || '');
    const body = method === 'GET' ? await res.text() : '';
    return { status: res.status, type, body, finalUrl: res.url || url, challenged };
  } catch (e) {
    return { status: 0, type: '', body: '', finalUrl: url, error: e && e.name === 'AbortError' ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(t);
  }
}

const ok2xx3xx = (s) => s >= 200 && s < 400;

/** One target: HEAD first; any answer but a success is asked again with GET (many servers answer HEAD badly). */
async function targetStatus(url) {
  const head = await fetchStatus(url, { method: 'HEAD' });
  if (head.status === 200) return head;
  return fetchStatus(url);
}

const detailOf = (r) => (r.status ? String(r.status) : r.error || 'unreachable');
/** The same site: hosts equal once a leading www. is dropped. */
export function sameSiteHost(a, b) {
  try {
    const h = (u) => new URL(u).hostname.toLowerCase().replace(/^www\./, '');
    return h(a) === h(b);
  } catch {
    return false;
  }
}
const originOf = (u) => {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
};

export async function runCheck(env, deps = {}) {
  const started = Date.now();
  const timeLimit = Number(env.TIME_LIMIT_MS || 6 * 60 * 1000);
  const retryWait = Number(env.RETRY_WAIT_MS ?? 30000);
  const strict = String(env.STRICT_LINKS || 'true').toLowerCase() !== 'false';
  const overTime = () => Date.now() - started > timeLimit;
  const site = new URL(String(env.SITE_URL || '').trim());
  let origin = site.origin;
  const pageUrl = (p) => origin + (p === '/' ? '/' : p);
  const report = {
    check_id: String(env.CHECK_ID || ''),
    site_url: origin,
    status: 'passed',
    pages_checked: 0,
    problems: [],
    warnings: [],
    problems_total: 0,
    warnings_total: 0,
    legal_pages_found: [],
    run_id: String(env.RUN_ID || ''),
    run_url: String(env.RUN_URL || ''),
    checked_at: '',
  };
  const problems = [];
  const warnings = [];
  const cannotCheck = (kind, detail) => {
    report.status = 'could_not_check';
    report.warnings = [{ kind, page: '/', target: origin, detail }];
    report.warnings_total = 1;
    report.checked_at = new Date().toISOString();
    return report;
  };

  // Can the site be read at all? No answer, or something standing in front of it
  // (bot blocking, a challenge, rate limits): nothing here can say the release is broken.
  let home = await fetchStatus(pageUrl('/'));
  if (home.status === 0 || BLOCKED.has(home.status) || home.challenged) {
    if (retryWait) await sleep(retryWait);
    home = await fetchStatus(pageUrl('/'));
    if (home.status === 0) return cannotCheck('site_unreachable', detailOf(home));
    if (BLOCKED.has(home.status) || home.challenged) return cannotCheck('site_blocked', home.challenged ? 'challenge' : String(home.status));
  }
  // The address the home page ends up on is the site (a bare domain that sends people to www, or the other way):
  // otherwise every same-site link would look like another site and nothing broken could count
  const landed = originOf(home.finalUrl);
  if (landed && landed !== origin) {
    // Only the same site with or without www. (a release that sends its home page elsewhere, or a sign-in page in
    // front of a preview, would otherwise have the whole check run against another site)
    if (!sameSiteHost(landed, origin) || !(landed.startsWith('https://') || landed.startsWith(site.protocol))) {
      return cannotCheck('site_redirected_away', landed);
    }
    warnings.push({ kind: 'site_moved', page: '/', target: landed, detail: 'checked at the address the home page goes to' });
    origin = landed;
    report.site_url = landed;
  }

  // Which pages: the sitemap (or the sitemaps of a sitemap index), files apart
  let paths = splitList(env.PAGES).map(normalizePath).filter(Boolean);
  if (!paths.length) {
    const sm = await fetchStatus(origin + '/sitemap.xml');
    if (sm.status === 200 && isSitemapIndex(sm.body)) {
      for (const child of locs(sm.body).slice(0, LIMITS.sitemaps)) {
        const c = await fetchStatus(origin + child.pathname);
        if (c.status === 200) paths.push(...sitemapPaths(c.body));
      }
    } else if (sm.status === 200) {
      paths = sitemapPaths(sm.body);
    }
    if (!paths.length) paths = ['/'];
  }
  paths = [...new Set(paths)];
  const files = paths.filter(isFilePath);
  const pages = paths.filter((p) => !isFilePath(p)).slice(0, LIMITS.pages);
  const required = splitList(env.REQUIRED_PAGES).map(normalizePath).filter(Boolean);
  report.legal_pages_found = pages.filter((p) => LEGAL_PATHS.includes(p));

  // A finding counts only if it is still there after the wait (Cloudflare edge warm-up)
  const pending = [];
  const note = (list, f, recheck) => pending.push({ list, f, recheck });

  const browser = deps.browser || null;
  const refsByPage = new Map();
  for (const p of pages) {
    if (overTime()) break;
    const url = pageUrl(p);
    const r = await fetchStatus(url);
    report.pages_checked += 1;
    if (BLOCKED.has(r.status) || r.challenged) {
      warnings.push({ kind: 'page_blocked', page: p, target: url, detail: r.challenged ? 'challenge' : String(r.status) });
      continue;
    }
    if (r.status !== 200 || !/html/i.test(r.type)) {
      note(problems, { kind: 'page_down', page: p, target: url, detail: r.status === 200 ? 'not HTML' : detailOf(r) }, async () => {
        const again = await fetchStatus(url);
        return !BLOCKED.has(again.status) && (again.status !== 200 || !/html/i.test(again.type));
      });
      continue;
    }
    let refs = null;
    if (browser) {
      const seen = await browser.visit(url, origin);
      for (const w of seen.warnings || []) warnings.push({ ...w, page: p });
      if (seen.error) {
        note(problems, { kind: 'page_error', page: p, target: url, detail: seen.error.slice(0, 200) }, async () => !!(await browser.visit(url, origin)).error);
      }
      refs = seen.refs;
    }
    refsByPage.set(p, refs || extractRefs(r.body));
  }

  // Required pages (the legal pages of the release before)
  for (const p of required) {
    if (overTime()) break;
    const url = pageUrl(p);
    const r = await fetchStatus(url);
    if (r.status !== 200 && !BLOCKED.has(r.status)) {
      note(problems, { kind: 'legal_missing', page: p, target: url, detail: detailOf(r) }, async () => {
        const a = await fetchStatus(url);
        return a.status !== 200 && !BLOCKED.has(a.status);
      });
    }
  }

  // Links, images, embeds and the sitemap's files: each target once
  const targets = new Map();
  for (const f of files) targets.set(pageUrl(f), { type: 'link', abs: pageUrl(f), same: true, page: '/sitemap.xml' });
  for (const [p, refs] of refsByPage) {
    for (const ref of refs) {
      const c = classify(ref, pageUrl(p), origin);
      if (!c) continue;
      if (!targets.has(c.abs)) targets.set(c.abs, { ...c, page: p });
    }
  }
  let checked = 0;
  for (const t of targets.values()) {
    if (overTime() || checked >= LIMITS.links) break;
    checked += 1;
    const r = await targetStatus(t.abs);
    const target = t.same ? new URL(t.abs).pathname + new URL(t.abs).search : t.abs;
    // Another site's embed, or a same-site address that sends people to another site
    // (/book → a booking service): their outage is not this release's fault
    const leftSite = t.same && r.finalUrl && originOf(r.finalUrl) && originOf(r.finalUrl) !== origin;
    if (!t.same || leftSite) {
      if (!ok2xx3xx(r.status)) warnings.push({ kind: t.type === 'embed' ? 'external_embed' : 'external_link', page: t.page, target, detail: detailOf(r) });
      continue;
    }
    if (BLOCKED.has(r.status)) {
      warnings.push({ kind: 'target_blocked', page: t.page, target, detail: String(r.status) });
      continue;
    }
    if (t.type === 'embed') {
      if (!ok2xx3xx(r.status)) {
        note(problems, { kind: 'embed_down', page: t.page, target, detail: detailOf(r) }, async () => !ok2xx3xx((await targetStatus(t.abs)).status));
      }
      continue;
    }
    if (r.status !== 200) {
      const kind = t.type === 'image' ? 'broken_image' : 'broken_link';
      note(strict ? problems : warnings, { kind, page: t.page, target, detail: detailOf(r) }, async () => {
        const a = await targetStatus(t.abs);
        return a.status !== 200 && !BLOCKED.has(a.status);
      });
    }
  }
  if (targets.size > checked) warnings.push({ kind: 'not_all_checked', page: '', target: '', detail: `${checked} of ${targets.size} links checked` });
  if (overTime()) warnings.push({ kind: 'time_limit', page: '', target: '', detail: 'stopped at the time limit' });

  // Second look, capped in number and time
  if (pending.length && retryWait) await sleep(retryWait);
  const recheckUntil = Date.now() + 2 * 60 * 1000;
  for (const [i, { list, f, recheck }] of pending.entries()) {
    if (i >= LIMITS.rechecks || Date.now() > recheckUntil) {
      warnings.push({ kind: 'not_all_rechecked', page: '', target: '', detail: `${pending.length - i} findings not checked again, so not counted` });
      break;
    }
    if (await recheck()) list.push(f);
  }

  report.problems_total = problems.length;
  report.warnings_total = warnings.length;
  report.problems = problems.slice(0, LIMITS.listItems);
  report.warnings = warnings.slice(0, LIMITS.listItems);
  report.status = problems.length ? 'problems' : 'passed';
  report.checked_at = new Date().toISOString();
  return report;
}

/** Chrome through playwright-core: the site's own uncaught script errors, a blank body, and the page's references. */
export async function openBrowser(lookDir) {
  const require = createRequire(path.join(lookDir, 'package.json'));
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome', headless: true, timeout: 30000, args: ['--no-first-run', '--disable-extensions'] });
  return {
    async visit(url, siteOrigin) {
      const context = await browser.newContext({ userAgent: UA, serviceWorkers: 'block' });
      const page = await context.newPage();
      const own = [];
      const warnings = [];
      page.on('pageerror', (e) => {
        const message = String((e && e.message) || e);
        if (ownScriptError(message, e && e.stack, siteOrigin)) own.push(message);
        else warnings.push({ kind: 'other_script_error', target: url, detail: message.slice(0, 200) });
      });
      let answered = 0;
      try {
        // Only the page itself, not every outside image, frame or tracker
        const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        answered = res ? res.status() : 0;
        await page.waitForTimeout(3000);
        const facts = await page.evaluate(() => {
          const pick = (sel, a, type) => [...document.querySelectorAll(sel)].map((e) => ({ type, url: e.getAttribute(a) || '' }));
          return {
            text: (document.body && document.body.innerText.trim().length) || 0,
            media: document.querySelectorAll('img,video,iframe,svg,canvas').length,
            refs: [
              ...pick('a[href]', 'href', 'link'),
              ...pick('link[rel~="stylesheet"][href]', 'href', 'link'),
              ...pick('img[src]', 'src', 'image'),
              ...pick('iframe[src],embed[src]', 'src', 'embed'),
            ],
          };
        });
        let error = own[0] ? 'script error: ' + own[0] : '';
        if (!error && !facts.text && !facts.media) error = 'blank page';
        return { error, refs: facts.refs, warnings };
      } catch (e) {
        const msg = String((e && e.message) || e).split('\n')[0];
        // The page answered but didn't settle in time: slow, not broken
        if (answered === 200 || /timeout/i.test(msg)) {
          warnings.push({ kind: 'slow_page', target: url, detail: msg.slice(0, 200) });
          return { error: '', refs: null, warnings };
        }
        return { error: 'did not load: ' + msg, refs: null, warnings };
      } finally {
        await context.close();
      }
    },
    close: () => browser.close(),
  };
}

export function summaryOf(report) {
  const head = {
    passed: 'Passed: nothing broken found.',
    problems: `Problems found: ${report.problems_total}.`,
    could_not_check: 'Could not check: the site did not answer, or something in front of it blocked the check.',
  }[report.status];
  const lines = [`## Release check ${logSafe(report.check_id)}`, '', head, '', `Pages checked: ${report.pages_checked}.`];
  for (const [title, list, total] of [['Problems', report.problems, report.problems_total], ['Warnings', report.warnings, report.warnings_total]]) {
    if (!list.length) continue;
    lines.push('', `### ${title} (${total})`);
    for (const f of list) lines.push(logSafe(`- ${f.kind}: ${f.page} → ${f.target} (${f.detail})`));
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const env = process.env;
  const out = env.OUT_DIR || '.';
  fs.mkdirSync(out, { recursive: true });
  let browser = null;
  if (env.NO_BROWSER !== '1') browser = await openBrowser(env.LOOK_DIR || '.');
  let report;
  try {
    report = await runCheck(env, { browser });
  } finally {
    if (browser) await browser.close();
  }
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'summary.md'), summaryOf(report));
  console.log(summaryOf(report));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  main().catch((e) => {
    console.error('::error::The release check stopped: ' + logSafe(String((e && e.message) || e)));
    process.exit(1);
  });
}
