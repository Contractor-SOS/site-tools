// Tests for release-check.mjs: node --test .github/scripts/
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runCheck, sitemapPaths, extractRefs, classify, normalizePath, summaryOf, LIMITS, ownScriptError, logSafe, isFilePath, sameSiteHost } from './release-check.mjs';

function serve(routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const r = routes[req.url.replace(/\?.*$/, '')];
      if (!r) {
        res.writeHead(404, { 'content-type': 'text/html' });
        return res.end('not found');
      }
      res.writeHead(r.status || 200, { 'content-type': r.type || 'text/html' });
      res.end(req.method === 'HEAD' ? '' : r.body || '');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
const base = (server) => `http://127.0.0.1:${server.address().port}`;
const env = (server, more = {}) => ({ CHECK_ID: 'REL-test-1', SITE_URL: base(server), RETRY_WAIT_MS: '0', RUN_ID: '1', RUN_URL: 'https://example.test/run/1', ...more });

test('a healthy site passes; pages come from the sitemap whatever host it names', async () => {
  const server = await serve({
    '/sitemap.xml': { type: 'application/xml', body: '<urlset><url><loc>https://www.example.com/</loc></url><url><loc>https://www.example.com/privacy</loc></url></urlset>' },
    '/': { body: '<a href="/privacy">p</a><img src="/logo.png"><a href="#top">t</a><a href="tel:+15555555555">c</a>' },
    '/privacy': { body: '<p>privacy</p>' },
    '/logo.png': { type: 'image/png', body: 'x' },
  });
  try {
    const r = await runCheck(env(server));
    assert.equal(r.status, 'passed');
    assert.equal(r.pages_checked, 2);
    assert.deepEqual(r.legal_pages_found, ['/privacy']);
    assert.equal(r.problems_total, 0);
    assert.equal(r.check_id, 'REL-test-1');
  } finally {
    server.close();
  }
});

test('broken link, broken image, page down, embed down and a missing legal page are problems; another site is a warning', async () => {
  const server = await serve({
    '/': { body: '<a href="/missing">m</a><img src="/gone.png"><iframe src="/form-down"></iframe><a href="http://127.0.0.1:1/x">other</a>' },
    '/form-down': { status: 500 },
  });
  try {
    const r = await runCheck(env(server, { PAGES: '/, /our-process', REQUIRED_PAGES: '/sms-terms' }));
    assert.equal(r.status, 'problems');
    const kinds = r.problems.map((p) => p.kind).sort();
    assert.deepEqual(kinds, ['broken_image', 'broken_link', 'embed_down', 'legal_missing', 'page_down']);
    assert.ok(r.problems.find((p) => p.kind === 'broken_link' && p.page === '/' && p.target === '/missing' && p.detail === '404'));
    assert.ok(r.warnings.find((w) => w.kind === 'external_link'));
    assert.ok(!r.problems.some((p) => p.kind === 'external_link'));
    assert.match(summaryOf(r), /Problems found: 5/);
  } finally {
    server.close();
  }
});

test('STRICT_LINKS false: broken links and images are warnings; a page down still counts', async () => {
  const server = await serve({ '/': { body: '<a href="/missing">m</a>' } });
  try {
    const r = await runCheck(env(server, { STRICT_LINKS: 'false', PAGES: '/,/gone' }));
    assert.deepEqual(r.problems.map((p) => p.kind), ['page_down']);
    assert.ok(r.warnings.find((w) => w.kind === 'broken_link'));
  } finally {
    server.close();
  }
});

test('a finding that is fixed by the time it is checked again does not count', async () => {
  let calls = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/flaky') {
      calls += 1;
      res.writeHead(calls === 1 ? 502 : 200, { 'content-type': 'text/html' });
      return res.end('ok');
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<a href="/flaky">f</a>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await runCheck(env(server, { PAGES: '/' }));
    assert.equal(r.status, 'passed');
  } finally {
    server.close();
  }
});

test('a site that does not answer is could_not_check, never problems', async () => {
  const r = await runCheck({ CHECK_ID: 'REL-x', SITE_URL: 'http://127.0.0.1:1', RETRY_WAIT_MS: '0' });
  assert.equal(r.status, 'could_not_check');
  assert.equal(r.problems_total, 0);
});

test('helpers: sitemap paths, references, classify, normalize; list limits', () => {
  assert.deepEqual(sitemapPaths('<loc>https://a.com/x.html</loc><loc>https://b.dev/x</loc><loc>nope</loc>'), ['/x']);
  assert.equal(normalizePath('about/'), '/about');
  assert.equal(normalizePath('/index.html'), '/');
  const refs = extractRefs('<a href=/a>a</a><img src=\'/i.png\'><iframe src="https://f.zite.so/x"></iframe><link rel="stylesheet" href="/s.css">');
  assert.deepEqual(refs.map((r) => r.type), ['link', 'image', 'embed', 'link']);
  assert.equal(classify({ url: 'mailto:a@b.c' }, 'https://s.dev/', 'https://s.dev'), null);
  assert.equal(classify({ url: '/a#b' }, 'https://s.dev/x', 'https://s.dev').abs, 'https://s.dev/a');
  assert.equal(classify({ url: 'https://o.com/' }, 'https://s.dev/', 'https://s.dev').same, false);
  assert.equal(LIMITS.pages, 60);
  assert.equal(LIMITS.links, 400);
});

test('review must-fix 3: bot blocking or a challenge on the home page is could_not_check, never problems', async () => {
  for (const r of [{ status: 403 }, { status: 429 }, { status: 503 }]) {
    const server = await serve({ '/': r });
    try {
      const out = await runCheck(env(server));
      assert.equal(out.status, 'could_not_check', String(r.status));
      assert.equal(out.problems_total, 0);
    } finally {
      server.close();
    }
  }
  const server = http.createServer((req, res) => {
    res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' });
    res.end('Just a moment');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    assert.equal((await runCheck(env(server))).status, 'could_not_check');
  } finally {
    server.close();
  }
});

test('review must-fix 4: a sitemap index is followed, and a PDF in the sitemap is checked like a link', async () => {
  const server = await serve({
    '/sitemap.xml': { type: 'application/xml', body: '<sitemapindex><sitemap><loc>https://www.example.com/sitemap-pages.xml</loc></sitemap></sitemapindex>' },
    '/sitemap-pages.xml': { type: 'application/xml', body: '<urlset><url><loc>https://www.example.com/</loc></url><url><loc>https://www.example.com/about</loc></url><url><loc>https://www.example.com/brochure.pdf</loc></url></urlset>' },
    '/': { body: '<p>home</p>' },
    '/about': { body: '<p>about</p>' },
    '/brochure.pdf': { type: 'application/pdf', body: '%PDF' },
  });
  try {
    const r = await runCheck(env(server));
    assert.equal(r.status, 'passed', JSON.stringify(r.problems));
    assert.equal(r.pages_checked, 2);
  } finally {
    server.close();
  }
  assert.equal(isFilePath('/brochure.pdf'), true);
  assert.equal(isFilePath('/about'), false);
  assert.equal(isFilePath('/about.html'), false);
});

test('review should-fixes 1, 4, 6: HEAD refused but GET fine passes; other sites embeds and same-site addresses that leave the site are warnings', async () => {
  let other;
  other = await serve({ '/down': { status: 500 } });
  const otherBase = base(other);
  const server = http.createServer((req, res) => {
    if (req.url === '/embed') {
      res.writeHead(req.method === 'HEAD' ? 404 : 200, { 'content-type': 'text/html' });
      return res.end('ok');
    }
    if (req.url === '/book') {
      res.writeHead(302, { location: otherBase + '/down' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<iframe src="/embed"></iframe><iframe src="' + otherBase + '/down"></iframe><a href="/book">book</a>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await runCheck(env(server, { PAGES: '/' }));
    assert.equal(r.status, 'passed', JSON.stringify(r.problems));
    assert.ok(r.warnings.find((w) => w.kind === 'external_embed'));
    assert.ok(r.warnings.find((w) => w.kind === 'external_link' && w.target === '/book'));
  } finally {
    server.close();
    other.close();
  }
});

test('review must-fix 1 and should-fix 7: only the site own script errors count; text in the log carries no workflow command', () => {
  const site = 'https://s.dev';
  assert.equal(ownScriptError('x is not defined', 'ReferenceError\n    at https://s.dev/app.js:1:2', site), true);
  assert.equal(ownScriptError('x is not defined', 'at https://maps.example.com/m.js:1:2', site), false);
  assert.equal(ownScriptError('ResizeObserver loop completed with undelivered notifications.', '', site), false);
  assert.equal(ownScriptError('boom', '', site), true);
  assert.equal(logSafe('::error::x\nnext'), ': :error: :x next');
});

test('re-check should-fix 1: a site whose home page goes to another address (bare domain to www) is checked there, so broken links still count', async () => {
  const www = await serve({ '/': { body: '<a href="/missing">m</a>' } });
  const bare = http.createServer((req, res) => {
    res.writeHead(301, { location: base(www) + req.url });
    res.end();
  });
  await new Promise((r) => bare.listen(0, '127.0.0.1', r));
  try {
    const r = await runCheck(env(bare, { PAGES: '/' }));
    assert.equal(r.status, 'problems', JSON.stringify(r));
    assert.equal(r.site_url, base(www));
    assert.ok(r.warnings.find((w) => w.kind === 'site_moved'));
  } finally {
    bare.close();
    www.close();
  }
});

test('re-check should-fix: a home page that goes to an unrelated site is could_not_check; only www. differences switch', async () => {
  const other = await serve({ '/': { body: '<p>someone else</p>' } });
  const otherUrl = base(other).replace('127.0.0.1', 'localhost');
  const away = http.createServer((req, res) => {
    res.writeHead(302, { location: otherUrl + '/' });
    res.end();
  });
  await new Promise((r) => away.listen(0, '127.0.0.1', r));
  try {
    const r = await runCheck(env(away, { PAGES: '/' }));
    assert.equal(r.status, 'could_not_check');
    assert.equal(r.warnings[0].kind, 'site_redirected_away');
  } finally {
    away.close();
    other.close();
  }
  assert.equal(sameSiteHost('https://www.cce.com/', 'https://cce.com'), true);
  assert.equal(sameSiteHost('https://cce.com/', 'https://www.cce.com'), true);
  assert.equal(sameSiteHost('https://login.cloudflareaccess.com/', 'https://preview.cce.com'), false);
});
