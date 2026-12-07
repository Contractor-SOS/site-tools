// Release check (SEED-06 part A): reads a live or preview website and reports
// what is broken. Read only: it only fetches pages, links and images, never
// writes anywhere but its own report file. Used by release-check.yml.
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
//   TIME_LIMIT_MS   stop starting new work after this long (default 8 minutes)
//   NO_BROWSER      "1": skip Chrome (script errors are not checked); for tests
//   LOOK_DIR        folder where playwright-core is installed
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const LIMITS = { pages: 60, links: 400, listItems: 20 };
export const LEGAL_PATHS = ['/privacy', '/sms-terms', '/terms-and-conditions', '/sms'];
const UA = 'SEED-release-check/1 (+https://github.com/Contractor-SOS/site-tools)';

export function normalizePath(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/[?#].*$/, '');
  if (s.length > 1) s = s.replace(/\/index\.html$/i, '/').replace(/\.html$/i, '');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s || '/';
}

export function splitList(v) {
  return String(v || '')
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** The paths named by a sitemap, whatever host it names (production or pages.dev). */
export function sitemapPaths(xml) {
  const out = [];
  for (const m of String(xml).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    try {
      out.push(normalizePath(new URL(m[1].replace(/&amp;/g, '&')).pathname));
    } catch {
      /* not an address: skipped */
    }
  }
  return [...new Set(out)];
}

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchStatus(url, { method = 'GET', timeoutMs = 15000 } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, redirect: 'follow', signal: ctl.signal, headers: { 'user-agent': UA } });
    const type = res.headers.get('content-type') || '';
    const body = method === 'GET' ? await res.text() : '';
    return { status: res.status, type, body, finalUrl: res.url };
  } catch (e) {
    return { status: 0, type: '', body: '', error: e && e.name === 'AbortError' ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(t);
  }
}

/** One target: HEAD first, GET when HEAD isn't allowed. */
async function targetStatus(url) {
  const head = await fetchStatus(url, { method: 'HEAD' });
  if (head.status === 405 || head.status === 501 || head.status === 403) return fetchStatus(url);
  return head;
}

const detailOf = (r) => (r.status ? String(r.status) : r.error || 'unreachable');

export async function runCheck(env, deps = {}) {
  const started = Date.now();
  const timeLimit = Number(env.TIME_LIMIT_MS || 8 * 60 * 1000);
  const retryWait = Number(env.RETRY_WAIT_MS ?? 30000);
  const strict = String(env.STRICT_LINKS || 'true').toLowerCase() !== 'false';
  const overTime = () => Date.now() - started > timeLimit;
  const site = new URL(String(env.SITE_URL || '').trim());
  const origin = site.origin;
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

  // Can the site be reached at all? If not, nothing here can say the release is broken.
  const home = await fetchStatus(pageUrl('/'));
  if (home.status === 0) {
    const again = retryWait ? (await sleep(retryWait), await fetchStatus(pageUrl('/'))) : home;
    if (again.status === 0) {
      report.status = 'could_not_check';
      report.warnings = [{ kind: 'site_unreachable', page: '/', target: origin, detail: detailOf(again) }];
      report.warnings_total = 1;
      report.checked_at = new Date().toISOString();
      return report;
    }
  }

  // Which pages
  let pages = splitList(env.PAGES).map(normalizePath).filter(Boolean);
  if (!pages.length) {
    const sm = await fetchStatus(origin + '/sitemap.xml');
    pages = sm.status === 200 ? sitemapPaths(sm.body) : [];
    if (!pages.length) pages = ['/'];
  }
  const required = splitList(env.REQUIRED_PAGES).map(normalizePath).filter(Boolean);
  pages = [...new Set(pages)].slice(0, LIMITS.pages);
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
    if (r.status !== 200 || !/html/i.test(r.type)) {
      note(problems, { kind: 'page_down', page: p, target: url, detail: r.status === 200 ? 'not HTML' : detailOf(r) }, async () => {
        const again = await fetchStatus(url);
        return again.status !== 200 || !/html/i.test(again.type);
      });
      continue;
    }
    let refs = null;
    if (browser) {
      const seen = await browser.visit(url);
      if (seen.error) {
        note(problems, { kind: 'page_error', page: p, target: url, detail: seen.error.slice(0, 200) }, async () => !!(await browser.visit(url)).error);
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
    if (r.status !== 200) {
      note(problems, { kind: 'legal_missing', page: p, target: url, detail: detailOf(r) }, async () => (await fetchStatus(url)).status !== 200);
    }
  }

  // Links, images and embeds: each target once
  const targets = new Map();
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
    if (t.type === 'embed') {
      if (!(r.status >= 200 && r.status < 400)) {
        note(problems, { kind: 'embed_down', page: t.page, target, detail: detailOf(r) }, async () => {
          const a = await targetStatus(t.abs);
          return !(a.status >= 200 && a.status < 400);
        });
      }
      continue;
    }
    if (!t.same) {
      if (r.status >= 400 || r.status === 0) warnings.push({ kind: 'external_link', page: t.page, target, detail: detailOf(r) });
      continue;
    }
    if (r.status !== 200) {
      const kind = t.type === 'image' ? 'broken_image' : 'broken_link';
      note(strict ? problems : warnings, { kind, page: t.page, target, detail: detailOf(r) }, async () => (await targetStatus(t.abs)).status !== 200);
    }
  }
  if (targets.size > checked) warnings.push({ kind: 'not_all_checked', page: '', target: '', detail: `${checked} of ${targets.size} links checked` });
  if (overTime()) warnings.push({ kind: 'time_limit', page: '', target: '', detail: 'stopped at the time limit' });

  if (pending.length && retryWait) await sleep(retryWait);
  for (const { list, f, recheck } of pending) {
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

/** Chrome through playwright-core: uncaught script errors, a blank body, and the page's references. */
export async function openBrowser(lookDir) {
  const require = createRequire(path.join(lookDir, 'package.json'));
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome', headless: true, timeout: 30000, args: ['--no-first-run', '--disable-extensions'] });
  return {
    async visit(url) {
      const context = await browser.newContext({ userAgent: UA, serviceWorkers: 'block' });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
      try {
        await page.goto(url, { waitUntil: 'load', timeout: 30000 });
        await page.waitForTimeout(1500);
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
        let error = errors[0] ? 'script error: ' + errors[0] : '';
        if (!error && !facts.text && !facts.media) error = 'blank page';
        return { error, refs: facts.refs };
      } catch (e) {
        return { error: 'did not load: ' + String((e && e.message) || e).split('\n')[0], refs: null };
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
    could_not_check: 'Could not check: the site did not answer.',
  }[report.status];
  const lines = [`## Release check ${report.check_id}`, '', head, '', `Pages checked: ${report.pages_checked}.`];
  for (const [title, list, total] of [['Problems', report.problems, report.problems_total], ['Warnings', report.warnings, report.warnings_total]]) {
    if (!list.length) continue;
    lines.push('', `### ${title} (${total})`);
    for (const f of list) lines.push(`- ${f.kind}: ${f.page} → ${f.target} (${f.detail})`);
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
    console.error('::error::The release check stopped: ' + String((e && e.message) || e));
    process.exit(1);
  });
}
