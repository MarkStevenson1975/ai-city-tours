// middleware.js
// Server-side SEO for the tours site, on the Edge (no serverless function, so it
// does not touch the Vercel Hobby function cap). Three jobs:
//   1. /sitemap.xml  → a sitemap built from the live tours (self-updating)
//   2. /             → a tours index built from the live tours (self-updating)
//   3. /:slug        → inject title, meta, Open Graph, JSON-LD and crawlable
//                      stop content into the static tour shell
//
// It also picks WHICH tour template a tour is served (see pickTemplate):
//   cities.tour_version = 'current' → tour.html       (today's tour)
//   cities.tour_version = 'next'    → tour-next.html  (the next design phase)
// An admin test link, /<slug>?preview=next, shows any tour on the next
// template without promoting it (and ?preview=current forces today's). Test
// link visits are never indexed and are left out of visitor stats (track.js).
//
// FAIL-OPEN by design: any error or empty result returns nothing, so Vercel
// serves the normal static file (the static sitemap.xml, the static index.html,
// or the client-rendered tour) exactly as before. It cannot break a live tour.
import { injectSeo, buildSitemap, buildIndex } from './lib/seo.js';

export const config = {
  // Bare, single-segment paths (tour slugs) and the root, plus the sitemap.
  // Dotted paths (assets, tour.html), the API and framework internals are
  // excluded so we never intercept our own shell fetch.
  matcher: ['/((?!api/|_next/|tour$|tour-next$|.*\\.).*)', '/sitemap.xml'],
};

const SLUG = /^[a-z0-9-]{1,60}$/;

// The static shell file for each tour template.
const SHELL = { current: '/tour.html', next: '/tour-next.html' };

// Which template this request gets. A test link (?preview=next|current) wins;
// otherwise it is the tour's own setting. Anything unexpected means 'current',
// so a bad value can never take a tour off today's template.
function pickTemplate(row, url) {
  const p = url.searchParams.get('preview');
  if (p === 'next' || p === 'current') return p;
  return row && row.tour_version === 'next' ? 'next' : 'current';
}

async function supa(path) {
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !KEY) return null;
  const r = await fetch(SUPABASE_URL + path, {
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, Accept: 'application/json' },
  });
  if (!r.ok) return null;
  return r.json();
}

// Live, non-example tours for the sitemap and index. Returns [] on any problem
// so callers fail open to the static files.
async function liveTours() {
  try {
    const rows = await supa(
      '/rest/v1/cities?published_at=not.is.null&unpublished_at=is.null&deleted_at=is.null' +
        '&select=slug,published_at,city:published_config->>city&order=published_at.desc'
    );
    if (!Array.isArray(rows)) return [];
    return rows
      .filter((r) => r.slug && !/^example-/.test(r.slug))
      .map((r) => ({ slug: r.slug, name: r.city || r.slug, publishedAt: r.published_at }));
  } catch {
    return [];
  }
}

// Fetch a tour template from this same site. Returns its HTML, or null if it
// could not be fetched or is not actually the tour (for example a sign-in page
// on a protected preview deployment), so we never inject a tour's details into
// the wrong page. The visitor's cookies are passed along so that a protected
// preview deployment lets its own template through.
const SHELL_SIGNATURE = 'id="screen-splash"';
async function fetchShell(template, url, request) {
  try {
    const headers = {};
    const cookie = request.headers.get('cookie');
    if (cookie) headers.cookie = cookie;
    const r = await fetch(new URL(SHELL[template], url.origin), { headers });
    if (!r.ok) return null;
    const html = await r.text();
    return html.includes(SHELL_SIGNATURE) ? html : null;
  } catch {
    return null;
  }
}

function send(body, type, sMaxAge, tag) {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': type,
      'cache-control': `public, s-maxage=${sMaxAge}, stale-while-revalidate=86400`,
      'x-sd-seo': tag,
    },
  });
}

// A tour page. Unlike the sitemap and index it must never be served stale:
// when a tour is promoted or rolled back, the very next visit has to get the
// right template. Test-link visits are not stored anywhere and not indexed.
function sendTour(body, template, isPreview) {
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': isPreview ? 'no-store' : 'public, max-age=0, s-maxage=60',
    'x-sd-seo': '1',
    'x-sd-template': template,
  };
  if (isPreview) headers['x-robots-tag'] = 'noindex, nofollow';
  return new Response(body, { status: 200, headers });
}

export default async function middleware(request) {
  try {
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Self-updating sitemap.
    if (path === '/sitemap.xml') {
      const tours = await liveTours();
      if (tours.length) return send(buildSitemap(tours), 'application/xml; charset=utf-8', 3600, 'sitemap');
      return; // fail open to the static sitemap.xml
    }

    // 2. Self-updating tours index.
    if (path === '/' || path === '') {
      const tours = await liveTours();
      if (tours.length) return send(buildIndex(tours), 'text/html; charset=utf-8', 600, 'index');
      return; // fail open to the static index.html
    }

    // 3. Individual tour: inject SEO into the shell.
    const slug = path.replace(/^\/+|\/+$/g, '');
    if (!slug || !SLUG.test(slug)) return;

    const rows = await supa(
      `/rest/v1/cities?slug=eq.${encodeURIComponent(slug)}` +
        `&select=published_config,published_at,unpublished_at,deleted_at,tour_version`
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || !row.published_config || row.deleted_at || row.unpublished_at) return;
    const cfg = row.published_config;
    if (!Array.isArray(cfg.stops) || cfg.stops.length === 0) return;

    // Fetch the template this tour is on. If the next template cannot be
    // fetched for any reason, fall back to today's so the tour still opens.
    let template = pickTemplate(row, url);
    let html = await fetchShell(template, url, request);
    if (html === null && template !== 'current') {
      template = 'current';
      html = await fetchShell('current', url, request);
    }
    if (html === null) return;

    return sendTour(injectSeo(html, cfg, slug), template, url.searchParams.has('preview'));
  } catch (e) {
    return; // fail-open: serve the normal static asset / tour
  }
}
