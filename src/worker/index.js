/**
 * Yamaha Listings - Cloudflare Worker
 * Direct SQL queries and filtering on Cloudflare D1 (env.DB)
 * Static assets served via Cloudflare Assets (env.ASSETS)
 */

function isAuthorized(request, env) {
  const header = request.headers.get('x-sync-secret') || request.headers.get('authorization');
  const secret = env.ADMIN_SYNC_SECRET;
  return Boolean(secret) && (header === secret || header === `Bearer ${secret}`);
}

// Site password. Visitors get a login page asking only for the password, which must equal
// SITE_PASSWORD (if it is not set, nobody gets in). The right password sets a session cookie for
// 30 days; the cookie holds a hash of the site and password, so changing SITE_PASSWORD logs
// everyone out. Scripts may send the password as Basic auth instead (any username).
// 4 wrong passwords within 24 hours lock that connection (IP, or IPv6 /64) out of this site for
// 24 hours, even with the right password. Counts live in the GUARD D1 database (shared by the
// Nexopel sites, keyed by site and hashed IP). If GUARD is unreachable, the password is still
// required; only the lockout pauses.
const MAX_WRONG_PASSWORDS = 4;
const LOCK_MS = 24 * 60 * 60 * 1000;
const LOGIN_PATH = '/site-login';
const SESSION_COOKIE = 'site_session';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60;

// Returns a Response to send instead of the page, or null when the visitor may continue.
async function sitePasswordGate(request, env, site, title) {
  const url = new URL(request.url);
  const isLogin = url.pathname === LOGIN_PATH && request.method === 'POST';
  const session = env.SITE_PASSWORD ? await sha256Hex(`${site}:${env.SITE_PASSWORD}`) : null;
  if (!isLogin && session && cookieValue(request, SESSION_COOKIE) === session) return null;

  const header = request.headers.get('authorization') || '';
  if (!isLogin && !header.startsWith('Basic ')) return loginPage(title, url.pathname + url.search);

  const form = isLogin ? await request.formData().catch(() => null) : null;
  const next = isLogin ? safeNext(form?.get('next')) : url.pathname + url.search;
  const given = isLogin ? String(form?.get('password') ?? '') : basicPassword(header);

  const key = await connectionKey(site, request);
  const now = Date.now();
  const state = await env.GUARD.prepare('SELECT locked_until FROM login_failures WHERE key = ?1')
    .bind(key).first().catch(logGuardError);
  if (state?.locked_until > now) return lockedOut(title, next, state.locked_until);

  if (env.SITE_PASSWORD && given === env.SITE_PASSWORD) {
    if (state) await env.GUARD.prepare('DELETE FROM login_failures WHERE key = ?1').bind(key).run().catch(logGuardError);
    if (!isLogin) return null;
    return new Response(null, {
      status: 303,
      headers: {
        Location: next,
        'Set-Cookie': `${SESSION_COOKIE}=${session}; Max-Age=${SESSION_MAX_AGE}; Path=/; HttpOnly; Secure; SameSite=Lax`,
      },
    });
  }

  const counted = await env.GUARD.prepare(
    `INSERT INTO login_failures (key, failures, first_failure_at) VALUES (?1, 1, ?2)
     ON CONFLICT (key) DO UPDATE SET
       failures = CASE WHEN first_failure_at > ?2 - ?3 THEN failures + 1 ELSE 1 END,
       first_failure_at = CASE WHEN first_failure_at > ?2 - ?3 THEN first_failure_at ELSE ?2 END,
       locked_until = CASE WHEN first_failure_at > ?2 - ?3 AND failures + 1 >= ?4 THEN ?2 + ?3 END
     RETURNING locked_until`,
  ).bind(key, now, LOCK_MS, MAX_WRONG_PASSWORDS).first().catch(logGuardError);
  return counted?.locked_until
    ? lockedOut(title, next, counted.locked_until)
    : loginPage(title, next, 'Wrong password. Try again.');
}

function basicPassword(header) {
  try {
    const decoded = atob(header.slice(6));
    return decoded.slice(decoded.indexOf(':') + 1);
  } catch {
    return '';
  }
}

function cookieValue(request, name) {
  for (const part of (request.headers.get('cookie') || '').split(/;\s*/)) {
    const eq = part.indexOf('=');
    if (part.slice(0, eq) === name) return part.slice(eq + 1);
  }
  return null;
}

async function sha256Hex(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Hashed so the table never stores visitors' IP addresses
async function connectionKey(site, request) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const network = ip.includes(':') ? ipv6Network(ip) : ip;
  return `${site}:${await sha256Hex(network)}`;
}

// One device can switch freely between addresses inside its IPv6 /64
function ipv6Network(ip) {
  const [head, tail] = ip.split('::');
  const before = head ? head.split(':') : [];
  const after = tail ? tail.split(':') : [];
  const groups = tail === undefined ? before : [...before, ...Array(8 - before.length - after.length).fill('0'), ...after];
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

// Only same-site paths, so the form cannot send visitors elsewhere
function safeNext(value) {
  const next = String(value ?? '/');
  return next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';
}

function lockedOut(title, next, until) {
  return loginPage(title, next, `Too many wrong passwords from your connection. Try again after ${new Date(until).toUTCString()}.`, 429, {
    'Retry-After': String(Math.ceil((until - Date.now()) / 1000)),
  });
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function loginPage(title, next, error = '', status = 401, headers = {}) {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { --bg: #000; --text: #fff; --muted: #888; --border: #222; --error: #f87171; }
    @media (prefers-color-scheme: light) {
      :root { --bg: #fff; --text: #000; --muted: #666; --border: #e5e5e5; --error: #b91c1c; }
    }
    * { box-sizing: border-box; margin: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg);
      color: var(--text); min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; line-height: 1.6; }
    main { width: 100%; max-width: 360px; }
    h1 { font-size: 1.25rem; font-weight: 600; letter-spacing: -0.02em; margin-bottom: 0.35rem; }
    p { color: var(--muted); font-size: 0.93rem; margin-bottom: 1.5rem; }
    label { display: block; font-size: 0.82rem; color: var(--muted); margin-bottom: 0.4rem; }
    input, button { width: 100%; font: inherit; padding: 0.65rem 0.8rem; border-radius: 6px; }
    input { background: var(--bg); color: var(--text); border: 1px solid var(--border); margin-bottom: 0.75rem; }
    input:focus-visible, button:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
    button { background: var(--text); color: var(--bg); border: 0; font-weight: 600; cursor: pointer; }
    .sr-only { position: absolute; left: -9999px; width: 1px; height: 1px; opacity: 0; margin: 0; padding: 0; }
    .error { color: var(--error); font-size: 0.85rem; margin: -0.25rem 0 0.75rem; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p>This demo is password-protected.</p>
    <form method="post" action="${LOGIN_PATH}">
      <input type="hidden" name="next" value="${escapeHtml(next)}">
      <!-- Password managers need a username to save and fill a login without asking for one themselves.
           Off-screen rather than hidden: browsers skip fields they cannot see. -->
      <input class="sr-only" type="text" name="username" value="${escapeHtml(title)}" autocomplete="username" tabindex="-1" aria-hidden="true">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus
        ${error ? 'aria-invalid="true" aria-describedby="error"' : ''}>
      ${error ? `<div class="error" id="error" role="alert">${escapeHtml(error)}</div>` : ''}
      <button type="submit">Enter</button>
    </form>
  </main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function logGuardError(error) {
  console.error('[site password] lockout check failed', error);
  return null;
}

// Watchlist state for a listings row (correlated on listings.id)
const WATCH_FIELDS = `EXISTS (SELECT 1 FROM watchlist w WHERE w.listing_id = listings.id) AS watched,
  (SELECT w.note FROM watchlist w WHERE w.listing_id = listings.id) AS watch_note`;

// GitHub repository whose "scrape.yml" workflow the cron starts
const SCRAPER_REPO = 'OGGEE61/yamaha-listings';

// Image proxy only fetches from the marketplaces we scrape (prevents use as an open proxy)
const ALLOWED_IMAGE_HOSTS = ['olxcdn.com', 'olx.pl', 'autoplac.pl'];

// ── Colour check photo archive (cv_photos) ──
// OLX deletes photos; a copy of what you reviewed keeps the set of reviewed examples usable.
const ARCHIVE_PHOTOS = 3;
const ARCHIVE_MAX_BYTES = 1_500_000; // D1 rows hold at most 2 MB

function photoList(row) {
  let gallery = [];
  try { gallery = JSON.parse(row.images || '[]'); } catch (_) {}
  return [...new Set([row.iconic_blue_photo, row.image, ...gallery].filter(Boolean))].slice(0, ARCHIVE_PHOTOS);
}

// 640×480 is plenty to judge a colour and keeps each copy around 50-100 kB
function archiveSize(src) {
  return src.includes('olxcdn.com') ? src.replace(':443', '').replace(/;s=[^/]*$/, '') + ';s=640x480' : src;
}

// Stores the listing's photos unless they are already archived. Returns how many were stored.
async function archivePhotos(env, row) {
  const have = await env.DB.prepare('SELECT COUNT(*) AS n FROM cv_photos WHERE listing_id = ?').bind(row.id).first();
  if (have?.n) return 0;
  const now = new Date().toISOString();
  const writes = [];
  for (const src of photoList(row)) {
    const idx = writes.length; // numbered 0, 1, 2… without gaps, even when a photo is already gone
    try {
      const res = await fetch(archiveSize(src), { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } });
      const mime = (res.headers.get('content-type') || '').split(';')[0];
      if (!res.ok || !mime.startsWith('image/')) continue;
      const data = await res.arrayBuffer();
      if (data.byteLength > ARCHIVE_MAX_BYTES) continue;
      writes.push(env.DB.prepare(
        'INSERT OR IGNORE INTO cv_photos (listing_id, idx, source_url, mime, data, archived_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(row.id, idx, src, mime, data, now));
    } catch (_) { /* a dead photo is skipped, the others are still kept */ }
  }
  if (writes.length) await env.DB.batch(writes);
  return writes.length;
}

const PHOTO_ROW = 'SELECT id, image, images, iconic_blue_photo FROM listings WHERE id = ?';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;

    // CORS headers for API requests
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-sync-secret',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // Scripts (GitHub scraper, AI jobs) carry ADMIN_SYNC_SECRET instead of the site password.
    if (!isAuthorized(request, env)) {
      const blocked = await sitePasswordGate(request, env, 'yamaha-listings', 'Yamaha Listings');
      if (blocked) return blocked;
    }

    try {
      // ──────────────────────────────────────────────
      // API: /api/listings (Direct SQL filtering in Cloudflare D1)
      // ──────────────────────────────────────────────
      if (pathname === '/api/listings') {
        const source        = searchParams.get('source');
        const minPrice      = searchParams.get('minPrice') ? parseInt(searchParams.get('minPrice'), 10) : null;
        const maxPrice      = searchParams.get('maxPrice') ? parseInt(searchParams.get('maxPrice'), 10) : null;
        const search        = searchParams.get('search');
        const model         = searchParams.get('model');
        const engine        = searchParams.get('engine');
        const category      = searchParams.get('category');
        const excludeTenere = searchParams.get('excludeTenere') === 'true';
        const activeOnly    = searchParams.get('activeOnly') !== 'false';
        // "Recently gone": only sold / removed listings, most recently gone first (last_seen = last time it was listed)
        const goneOnly      = searchParams.get('gone') === 'true';
        const iconicBlue    = searchParams.get('iconicBlue') === 'true';
        const hitlOnly      = searchParams.get('hitlOnly') === 'true';
        const hideParts     = searchParams.get('hideParts') === 'true';
        const sort          = searchParams.get('sort') || 'recommended';
        const priceDropped  = searchParams.get('priceDropped') === 'true';
        // ISO time of the visitor's previous visit: counts (and optionally filters) what changed since then
        const sinceRaw      = searchParams.get('since');
        const since         = sinceRaw && !isNaN(Date.parse(sinceRaw)) ? new Date(sinceRaw).toISOString() : null;
        const changedOnly   = since && searchParams.get('changedSince') === 'true';
        const limit         = Math.min(parseInt(searchParams.get('limit') || '24', 10), 500);
        const offset        = Math.max(parseInt(searchParams.get('offset') || '0', 10), 0);

        const where = [];
        const params = [];

        // Price-history expressions (correlated on listings.id)
        const PEAK_PRICE = '(SELECT MAX(h.price) FROM price_history h WHERE h.listing_id = listings.id)';
        const PRICE_AT_SINCE = '(SELECT h.price FROM price_history h WHERE h.listing_id = listings.id AND h.recorded_at <= ? ORDER BY h.recorded_at DESC, h.id DESC LIMIT 1)';
        const IS_NEW_SINCE = 'first_seen > ?';
        const IS_CHEAPER_SINCE = `price < ${PRICE_AT_SINCE}`;

        if (priceDropped) {
          where.push(`price < ${PEAK_PRICE}`);
        }
        if (searchParams.get('watchlist') === 'true') {
          where.push('id IN (SELECT listing_id FROM watchlist)');
        }
        if (source) {
          where.push('source = ?');
          params.push(source);
        }
        if (model) {
          where.push('model = ?');
          params.push(model);
        }
        if (iconicBlue) {
          where.push('iconic_blue = 1');
        }
        if (hitlOnly) {
          where.push('iconic_blue_verified = 1');
        }
        if (hideParts) {
          where.push('COALESCE(is_parts, 0) = 0');
        }
        if (minPrice !== null && !isNaN(minPrice)) {
          where.push('price >= ?');
          params.push(minPrice);
        }
        if (maxPrice !== null && !isNaN(maxPrice)) {
          where.push('price <= ?');
          params.push(maxPrice);
        }
        if (search) {
          // SQLite LOWER() only folds ASCII, so "łódź" would miss "Łódź": also try the capitalised form for places.
          const q = search.toLowerCase();
          const capitalised = q.charAt(0).toUpperCase() + q.slice(1);
          where.push("(LOWER(title) LIKE ? OR LOWER(COALESCE(location, '')) LIKE ? OR location LIKE ?)");
          params.push(`%${q}%`, `%${q}%`, `%${capitalised}%`);
        }

        if (engine === '2T' || engine === '4T') {
          where.push('engine = ?');
          params.push(engine);
        }
        if (category) {
          where.push('category = ?');
          params.push(category);
        }

        if (excludeTenere) {
          where.push(`COALESCE(category, '') NOT IN ('Adventure', 'Naked')`);
        }

        // The "since your last visit" counts use every filter except "active only" (gone listings are
        // inactive) and except "only what changed" itself, so the summary stays the same when that is on.
        const filterClause = where.join(' AND ');
        const filterParams = [...params];
        if (changedOnly) {
          where.push(`(${IS_NEW_SINCE} OR ${IS_CHEAPER_SINCE})`);
          params.push(since, since);
        }
        if (goneOnly) where.unshift('is_active = 0');
        else if (activeOnly) where.unshift('is_active = 1');
        const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

        // Sort order is chosen from a fixed whitelist (never interpolated from user input).
        // Active listings always come first, then whole bikes before parts bikes; listings without a price sort last.
        const SORTS = {
          recommended: 'cc DESC, year IS NULL, year DESC, first_seen DESC',
          newest:      'first_seen DESC',
          oldest:      'first_seen ASC',
          price_asc:   'price IS NULL, price ASC',
          price_desc:  'price IS NULL, price DESC',
          cc_desc:     'cc DESC, year IS NULL, year DESC, first_seen DESC',
          year_desc:   'year IS NULL, year DESC, cc DESC, first_seen DESC',
          price_drop:  'COALESCE(peak_price - price, 0) DESC, first_seen DESC',
          // Shortest time between first and last sighting: with "Recently gone", the bikes that sold fastest
          gone_fastest: '(julianday(last_seen) - julianday(first_seen)) ASC, last_seen DESC',
        };
        const sortSql = goneOnly && (sort === 'recommended' || !SORTS[sort]) ? 'last_seen DESC' : (SORTS[sort] || SORTS.recommended);
        const orderBy = `is_active DESC, COALESCE(is_parts, 0) ASC, ${sortSql}`;

        // Query listings for current page
        // peak_price / price_points let the cards show "was X, now Y" without a request per listing.
        const sqlListings = `SELECT *, ${PEAK_PRICE} AS peak_price,
            (SELECT COUNT(*) FROM price_history h WHERE h.listing_id = listings.id) AS price_points,
            ${WATCH_FIELDS}
          FROM listings ${whereClause} ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
        // Query total count
        const sqlTotal = `SELECT COUNT(*) as cnt FROM listings ${whereClause}`;
        // Query price stats for currently filtered set
        const priceWhereClause = where.length ? whereClause + ' AND price IS NOT NULL' : 'WHERE price IS NOT NULL';
        const sqlPriceStats = `SELECT AVG(price) as avg_price, MIN(price) as min_price, MAX(price) as max_price FROM listings ${priceWhereClause}`;
        // Query prices array for histogram chart
        const sqlPrices = `SELECT price FROM listings ${priceWhereClause} ORDER BY price ASC`;

        const todayPrefix = new Date().toISOString().slice(0, 10) + '%';
        const newTodayWhere = where.length ? whereClause + ' AND first_seen LIKE ?' : 'WHERE first_seen LIKE ?';
        const sqlNewToday = `SELECT COUNT(*) as cnt FROM listings ${newTodayWhere}`;

        // "Since your last visit": new and cheaper among the filtered active set, plus those that went away.
        const andFilters = filterClause ? ` AND ${filterClause}` : '';
        const sqlSince = since ? `SELECT
            SUM(CASE WHEN is_active = 1 AND ${IS_NEW_SINCE} THEN 1 ELSE 0 END) AS new_count,
            SUM(CASE WHEN is_active = 1 AND ${IS_CHEAPER_SINCE} THEN 1 ELSE 0 END) AS cheaper_count,
            SUM(CASE WHEN is_active = 0 AND last_seen > ? THEN 1 ELSE 0 END) AS gone_count
          FROM listings WHERE 1 = 1${andFilters}` : null;

        const [listingsRes, totalRes, priceStatsRes, pricesRes, newTodayRes, lastRunRes, sinceRes] = await Promise.all([
          env.DB.prepare(sqlListings).bind(...params, limit, offset).all(),
          env.DB.prepare(sqlTotal).bind(...params).first(),
          env.DB.prepare(sqlPriceStats).bind(...params).first(),
          env.DB.prepare(sqlPrices).bind(...params).all(),
          env.DB.prepare(sqlNewToday).bind(...params, todayPrefix).first(),
          env.DB.prepare('SELECT finished_at, started_at FROM scrape_runs ORDER BY id DESC LIMIT 1').first(),
          sqlSince ? env.DB.prepare(sqlSince).bind(since, since, since, ...filterParams).first() : null,
        ]);

        const total = totalRes ? totalRes.cnt : 0;
        const prices = (pricesRes.results || []).map(r => r.price).filter(p => p != null);

        return new Response(JSON.stringify({
          listings: listingsRes.results || [],
          total,
          stats: {
            total,
            avgPrice: priceStatsRes && priceStatsRes.avg_price ? Math.round(priceStatsRes.avg_price) : 0,
            minPrice: priceStatsRes ? priceStatsRes.min_price : null,
            maxPrice: priceStatsRes ? priceStatsRes.max_price : null,
            newToday: newTodayRes ? newTodayRes.cnt : 0,
            prices,
          },
          sinceLastVisit: sinceRes ? {
            since,
            newCount: sinceRes.new_count || 0,
            cheaperCount: sinceRes.cheaper_count || 0,
            goneCount: sinceRes.gone_count || 0,
          } : null,
          updatedAt: lastRunRes?.finished_at || lastRunRes?.started_at || (listingsRes.results?.[0]?.last_seen) || new Date().toISOString(),
        }), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=15, s-maxage=30',
            ...corsHeaders,
          }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/stats
      // ──────────────────────────────────────────────
      if (pathname === '/api/stats') {
        const todayPrefix = new Date().toISOString().slice(0, 10) + '%';

        const [
          totalActiveRow,
          totalAllRow,
          priceStatsRow,
          newTodayRow,
          bySourceRows,
          byModelRows,
          lastRunRow
        ] = await Promise.all([
          env.DB.prepare('SELECT COUNT(*) as cnt FROM listings WHERE is_active = 1').first(),
          env.DB.prepare('SELECT COUNT(*) as cnt FROM listings').first(),
          env.DB.prepare('SELECT AVG(price) as avg, MIN(price) as min, MAX(price) as max FROM listings WHERE is_active = 1 AND price IS NOT NULL').first(),
          env.DB.prepare('SELECT COUNT(*) as cnt FROM listings WHERE first_seen LIKE ?').bind(todayPrefix).first(),
          env.DB.prepare('SELECT source, COUNT(*) as count FROM listings WHERE is_active = 1 GROUP BY source').all(),
          env.DB.prepare('SELECT model, COUNT(*) as count FROM listings WHERE is_active = 1 GROUP BY model').all(),
          env.DB.prepare('SELECT * FROM scrape_runs ORDER BY id DESC LIMIT 1').first(),
        ]);

        return new Response(JSON.stringify({
          totalActive: totalActiveRow ? totalActiveRow.cnt : 0,
          totalAll: totalAllRow ? totalAllRow.cnt : 0,
          avgPrice: priceStatsRow && priceStatsRow.avg ? Math.round(priceStatsRow.avg) : 0,
          minPrice: priceStatsRow ? priceStatsRow.min : null,
          maxPrice: priceStatsRow ? priceStatsRow.max : null,
          newToday: newTodayRow ? newTodayRow.cnt : 0,
          bySource: bySourceRows.results || [],
          byModel: byModelRows.results || [],
          lastRun: lastRunRow || null,
        }), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=60, s-maxage=120',
            ...corsHeaders,
          }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/listing/:id (Fetch single listing with price history)
      // ──────────────────────────────────────────────
      if (pathname.startsWith('/api/listing/')) {
        const id = decodeURIComponent(pathname.replace('/api/listing/', ''));
        const [listing, priceHistoryRes] = await Promise.all([
          env.DB.prepare(`SELECT *, ${WATCH_FIELDS} FROM listings WHERE id = ?`).bind(id).first(),
          env.DB.prepare('SELECT * FROM price_history WHERE listing_id = ? ORDER BY recorded_at ASC').bind(id).all()
        ]);

        if (!listing) {
          return new Response(JSON.stringify({ error: 'Listing not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }

        return new Response(JSON.stringify({
          listing,
          priceHistory: priceHistoryRes ? (priceHistoryRes.results || []) : []
        }), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=30, s-maxage=60',
            ...corsHeaders
          }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/price-history/:id
      // ──────────────────────────────────────────────
      if (pathname.startsWith('/api/price-history/')) {
        const id = decodeURIComponent(pathname.replace('/api/price-history/', ''));
        const { results } = await env.DB.prepare(
          'SELECT * FROM price_history WHERE listing_id = ? ORDER BY recorded_at ASC'
        ).bind(id).all();

        return new Response(JSON.stringify(results || []), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/watchlist  POST { id, note?, remove? }: follow / unfollow a listing, or update its note
      // ──────────────────────────────────────────────
      if (pathname === '/api/watchlist' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        const id = body && typeof body.id === 'string' ? body.id : '';
        if (!id) {
          return new Response(JSON.stringify({ error: 'id is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        if (body.remove) {
          await env.DB.prepare('DELETE FROM watchlist WHERE listing_id = ?').bind(id).run();
          return new Response(JSON.stringify({ watched: false }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const exists = await env.DB.prepare('SELECT 1 FROM listings WHERE id = ?').bind(id).first();
        if (!exists) {
          return new Response(JSON.stringify({ error: 'Listing not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const note = typeof body.note === 'string' ? body.note.slice(0, 2000) : null;
        // Keep the original added_at; only overwrite the note when one was sent.
        await env.DB.prepare(`INSERT INTO watchlist (listing_id, note, added_at) VALUES (?, ?, ?)
          ON CONFLICT(listing_id) DO UPDATE SET note = COALESCE(excluded.note, watchlist.note)`)
          .bind(id, note, new Date().toISOString()).run();
        return new Response(JSON.stringify({ watched: true, note }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }

      // ──────────────────────────────────────────────
      // API: /api/price-guide: model / year / price of every whole bike we have seen (active or not),
      // so the page can show "typical asking price" for similar bikes.
      // ──────────────────────────────────────────────
      if (pathname === '/api/price-guide') {
        const { results } = await env.DB.prepare(
          `SELECT id, model, year, price, title FROM listings
           WHERE price IS NOT NULL AND year IS NOT NULL AND COALESCE(is_parts, 0) = 0`
        ).all();
        return new Response(JSON.stringify(results || []), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300, s-maxage=600', ...corsHeaders },
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/cv/queue (scraper: listings that still need a colour check)
      // ──────────────────────────────────────────────
      if (pathname === '/api/cv/queue' && request.method === 'GET') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const limit = Math.min(parseInt(searchParams.get('limit') || '100', 10), 500);
        const { results } = await env.DB.prepare(`
          SELECT id, title, image, images FROM listings
          WHERE is_active = 1 AND COALESCE(iconic_blue_verified, 0) = 0
            AND image IS NOT NULL AND image != ''
            AND (iconic_blue_checked_at IS NULL OR iconic_blue_image IS NULL OR iconic_blue_image != image)
          ORDER BY first_seen DESC LIMIT ?
        `).bind(limit).all();
        return new Response(JSON.stringify({ queue: results || [] }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/cv/results (scraper: store model verdicts; never overwrites human-verified rows)
      // ──────────────────────────────────────────────
      if (pathname === '/api/cv/results' && request.method === 'POST') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const { results = [] } = await request.json();
        const now = new Date().toISOString();
        const stmt = env.DB.prepare(`
          UPDATE listings SET
            iconic_blue = ?, iconic_blue_parts = ?, iconic_blue_image = ?, iconic_blue_checked_at = ?,
            iconic_blue_confidence = ?, iconic_blue_reason = ?, iconic_blue_model = ?, iconic_blue_photo = ?,
            iconic_blue_votes = ?
          WHERE id = ? AND COALESCE(iconic_blue_verified, 0) = 0
        `);
        const statements = results.map(r => stmt.bind(
          r.iconic_blue ? 1 : 0,
          JSON.stringify(r.parts || []),
          r.image || null,
          now,
          typeof r.confidence === 'number' ? r.confidence : null,
          r.reason || null,
          r.model || null,
          r.photo || null,
          r.votes ? JSON.stringify(r.votes) : null,
          r.id
        ));
        for (let i = 0; i < statements.length; i += 50) {
          await env.DB.batch(statements.slice(i, i + 50));
        }
        return new Response(JSON.stringify({ success: true, updated: statements.length }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/cv/archive (backfill: copy the photos of reviewed listings; skips ones already archived)
      // ──────────────────────────────────────────────
      if (pathname === '/api/cv/archive' && request.method === 'POST') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const { ids = [] } = await request.json();
        // A Worker may make 50 outgoing requests; 3 photos each keeps 10 listings well inside that
        let archived = 0;
        for (const id of ids.slice(0, 10)) {
          const row = await env.DB.prepare(PHOTO_ROW).bind(id).first();
          if (row) archived += await archivePhotos(env, row);
        }
        return new Response(JSON.stringify({ archived }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/cv/photo/:listingId/:idx (an archived photo)
      // ──────────────────────────────────────────────
      const photoMatch = pathname.match(/^\/api\/cv\/photo\/(.+)\/(\d+)$/);
      if (photoMatch && request.method === 'GET') {
        const row = await env.DB.prepare('SELECT mime, data FROM cv_photos WHERE listing_id = ? AND idx = ?')
          .bind(decodeURIComponent(photoMatch[1]), Number(photoMatch[2])).first();
        if (!row) return new Response('Not archived', { status: 404, headers: corsHeaders });
        return new Response(new Uint8Array(row.data), {
          headers: { 'Content-Type': row.mime, 'Cache-Control': 'private, max-age=604800', ...corsHeaders },
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/cv/labels (evaluation: your latest verdict per listing, with its photos)
      // ──────────────────────────────────────────────
      if (pathname === '/api/cv/labels' && request.method === 'GET') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const { results } = await env.DB.prepare(`
          SELECT c.listing_id AS id, c.human_verdict, c.model_verdict, c.model_confidence, c.model, c.tag,
                 l.title, l.image, l.images, l.iconic_blue_photo,
                 (SELECT COUNT(*) FROM cv_photos p WHERE p.listing_id = c.listing_id) AS archived
          FROM cv_labels c JOIN listings l ON l.id = c.listing_id
          WHERE c.id = (SELECT MAX(id) FROM cv_labels c2 WHERE c2.listing_id = c.listing_id)
          ORDER BY c.labeled_at
        `).all();
        return new Response(JSON.stringify({ labels: results || [] }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/cv/eval (src/ai/eval.js: store what the current check says about each reviewed listing)
      // ──────────────────────────────────────────────
      if (pathname === '/api/cv/eval' && request.method === 'POST') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const { results = [] } = await request.json();
        const now = new Date().toISOString();
        const stmt = env.DB.prepare(`
          INSERT INTO cv_eval (listing_id, verdict, confidence, model, reason, votes, photo, evaluated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(listing_id) DO UPDATE SET verdict = excluded.verdict, confidence = excluded.confidence,
            model = excluded.model, reason = excluded.reason, votes = excluded.votes, photo = excluded.photo,
            evaluated_at = excluded.evaluated_at
        `);
        const statements = results.filter(r => r.id).map(r => stmt.bind(
          r.id, r.iconic_blue ? 1 : 0, typeof r.confidence === 'number' ? r.confidence : null, r.model || null,
          r.reason || null, r.votes ? JSON.stringify(r.votes) : null, r.photo || null, r.evaluated_at || now
        ));
        for (let i = 0; i < statements.length; i += 50) await env.DB.batch(statements.slice(i, i + 50));
        return new Response(JSON.stringify({ saved: statements.length }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/cv/questions (Review "In question": listings where an AI verdict differs from yours)
      // The old verdict is the one your first review was made against; the new one is the latest evaluation.
      // ──────────────────────────────────────────────
      if (pathname === '/api/cv/questions' && request.method === 'GET') {
        const { results } = await env.DB.prepare(`
          SELECT * FROM (
            SELECT c.listing_id AS id, c.human_verdict, c.tag, c.labeled_at,
                   (SELECT COUNT(*) FROM cv_labels n WHERE n.listing_id = c.listing_id) AS reviews,
                   f.model_verdict AS old_verdict, f.model_confidence AS old_confidence, f.model AS old_model,
                   e.verdict AS new_verdict, e.confidence AS new_confidence, e.model AS new_model,
                   e.reason AS new_reason, e.votes AS new_votes, e.photo AS new_photo, e.evaluated_at,
                   l.title, l.url, l.image, l.images, l.iconic_blue_photo, l.iconic_blue_reason AS old_reason,
                   l.is_active, l.model AS bike, l.year,
                   (SELECT COUNT(*) FROM cv_photos p WHERE p.listing_id = c.listing_id) AS archived
            FROM cv_labels c
            JOIN listings l ON l.id = c.listing_id
            JOIN cv_labels f ON f.id = (SELECT MIN(id) FROM cv_labels f2 WHERE f2.listing_id = c.listing_id)
            LEFT JOIN cv_eval e ON e.listing_id = c.listing_id
            WHERE c.id = (SELECT MAX(id) FROM cv_labels c2 WHERE c2.listing_id = c.listing_id)
          )
          WHERE (old_verdict IS NOT NULL AND old_verdict != human_verdict)
             OR (new_verdict IS NOT NULL AND new_verdict != human_verdict)
          ORDER BY reviews ASC, labeled_at ASC
        `).all();
        return new Response(JSON.stringify({ questions: results || [] }), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/cv/stats (Review page: which AI models checked the photos, and how often you agreed)
      // ──────────────────────────────────────────────
      if (pathname === '/api/cv/stats' && request.method === 'GET') {
        const [checkedRes, labelRes] = await Promise.all([
          env.DB.prepare(`SELECT iconic_blue_model AS model, iconic_blue_votes AS votes, is_active,
                                 COALESCE(iconic_blue_verified, 0) AS verified
                          FROM listings WHERE iconic_blue_checked_at IS NOT NULL`).all(),
          env.DB.prepare(`SELECT model, model_verdict, model_votes, human_verdict FROM cv_labels c
                          WHERE c.id = (SELECT MAX(id) FROM cv_labels c2 WHERE c2.listing_id = c.listing_id)
                            AND model_verdict IS NOT NULL`).all(),
        ]);
        const parseVotes = (json) => { try { return JSON.parse(json || 'null')?.votes || null; } catch (_) { return null; } };
        const stats = new Map();
        const entry = (model) => {
          if (!stats.has(model)) stats.set(model, { model, checked: 0, active: 0, reviewed: 0, agreed: 0 });
          return stats.get(model);
        };
        for (const r of checkedRes.results || []) {
          // A v3 verdict names every model that voted ("a + b"); older ones a single model or 'hsv-gate'
          const models = parseVotes(r.votes)?.map(v => v.model) || [r.model || 'unknown'];
          for (const m of new Set(models)) {
            const e = entry(m);
            e.checked++;
            if (r.is_active === 1) e.active++;
          }
        }
        for (const r of labelRes.results || []) {
          const votes = parseVotes(r.model_votes);
          const answers = votes ? votes.map(v => [v.model, v.blue ? 1 : 0]) : [[r.model || 'unknown', r.model_verdict]];
          for (const [m, verdict] of answers) {
            const e = entry(m);
            e.reviewed++;
            if (verdict === r.human_verdict) e.agreed++;
          }
        }
        const models = [...stats.values()].sort((a, b) => b.checked - a.checked);
        return new Response(JSON.stringify({ models }), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=60', ...corsHeaders },
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/bielik/save (local Bielik runner: store description + analysis)
      // ──────────────────────────────────────────────
      if (pathname === '/api/bielik/save' && request.method === 'POST') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const { id, summary, verdict, analysis, description, is_parts, year } = await request.json();
        if (!id) {
          return new Response(JSON.stringify({ error: 'Missing id' }), {
            status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        await env.DB.prepare(`
          UPDATE listings SET
            bielik_summary = ?, bielik_verdict = ?, bielik_analysis = ?, bielik_checked_at = ?,
            description = COALESCE(?, description),
            is_parts = COALESCE(?, is_parts),
            year = COALESCE(?, year)
          WHERE id = ?
        `).bind(
          summary || null, verdict || null,
          analysis ? (typeof analysis === 'string' ? analysis : JSON.stringify(analysis)) : null,
          new Date().toISOString(),
          description ? String(description).slice(0, 20000) : null,
          is_parts ?? null,
          Number.isInteger(year) && year >= 1950 && year <= 2100 ? year : null,
          id
        ).run();
        return new Response(JSON.stringify({ success: true, id }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/verify-blue
      // ──────────────────────────────────────────────
      if (pathname === '/api/verify-blue' && request.method === 'POST') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const body = await request.json();
        const { id, isBlue, tag } = body;
        if (!id || isBlue === undefined) {
          return new Response(JSON.stringify({ error: 'Missing id or isBlue' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }

        const prev = await env.DB.prepare(
          'SELECT id, image, images, iconic_blue_photo, iconic_blue, iconic_blue_confidence, iconic_blue_model, iconic_blue_checked_at, iconic_blue_votes FROM listings WHERE id = ?'
        ).bind(id).first();

        const writes = [
          env.DB.prepare(`
            UPDATE listings SET
              iconic_blue = ?,
              iconic_blue_verified = 1,
              iconic_blue_tag = ?
            WHERE id = ?
          `).bind(isBlue ? 1 : 0, tag || null, id),
        ];
        // Log what the model said next to the human verdict (only when the model actually produced one).
        if (prev) {
          writes.push(env.DB.prepare(`
            INSERT INTO cv_labels (listing_id, image_url, model_verdict, model_confidence, model, human_verdict, tag, labeled_at, model_votes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            id, prev.image, prev.iconic_blue_checked_at ? prev.iconic_blue : null,
            prev.iconic_blue_confidence ?? null, prev.iconic_blue_model || null,
            isBlue ? 1 : 0, tag || null, new Date().toISOString(), prev.iconic_blue_votes || null
          ));
        }
        await env.DB.batch(writes);
        // Keep a copy of the photos you just judged (after the response; a failure only skips the copy)
        if (prev) ctx.waitUntil(archivePhotos(env, prev).catch(() => {}));

        return new Response(JSON.stringify({ success: true, id, isBlue, tag }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/reject-listing (Blacklist & delete from D1)
      // ──────────────────────────────────────────────
      if (pathname === '/api/reject-listing' && request.method === 'POST') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const body = await request.json();
        const { id, reason } = body;
        if (!id) {
          return new Response(JSON.stringify({ error: 'Missing id' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }

        const listing = await env.DB.prepare('SELECT url, title FROM listings WHERE id = ?').bind(id).first();
        const url = listing?.url || '';
        const title = listing?.title || '';
        const now = new Date().toISOString();

        await env.DB.batch([
          env.DB.prepare(
            'INSERT OR REPLACE INTO rejected_listings (id, url, title, reason, rejected_at) VALUES (?, ?, ?, ?, ?)'
          ).bind(id, url, title, reason || 'Rejected manually', now),
          env.DB.prepare('DELETE FROM price_history WHERE listing_id = ?').bind(id),
          env.DB.prepare('DELETE FROM listings WHERE id = ?').bind(id),
        ]);

        return new Response(JSON.stringify({ success: true, id, url, title, reason, rejected_at: now }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/rejected-listings (List blacklisted items)
      // ──────────────────────────────────────────────
      if (pathname === '/api/rejected-listings') {
        const { results } = await env.DB.prepare('SELECT * FROM rejected_listings ORDER BY rejected_at DESC').all();
        return new Response(JSON.stringify(results || []), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/proxy-image (CORS-friendly image proxy)
      // ──────────────────────────────────────────────
      if (pathname === '/api/proxy-image') {
        const imageUrl = searchParams.get('url');
        if (!imageUrl) {
          return new Response('Missing url', { status: 400, headers: corsHeaders });
        }
        let parsed;
        try { parsed = new URL(imageUrl); } catch (_) { parsed = null; }
        if (!parsed || parsed.protocol !== 'https:' || !ALLOWED_IMAGE_HOSTS.some(h => parsed.hostname === h || parsed.hostname.endsWith('.' + h))) {
          return new Response('Host not allowed', { status: 403, headers: corsHeaders });
        }
        try {
          const upstream = await fetch(imageUrl, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
              'Accept': 'image/*,*/*'
            }
          });
          if (!upstream.ok) {
            return new Response('Upstream error', { status: upstream.status, headers: corsHeaders });
          }
          const contentType = upstream.headers.get('content-type') || 'image/jpeg';
          return new Response(upstream.body, {
            headers: {
              'Content-Type': contentType,
              'Cache-Control': 'public, max-age=604800, s-maxage=604800, immutable',
              ...corsHeaders
            }
          });
        } catch (e) {
          return new Response(e.message, { status: 500, headers: corsHeaders });
        }
      }

      // ──────────────────────────────────────────────
      // API: /api/reclassify (re-derive model/engine/category/parts/year for existing rows; touches nothing else,
      // so is_active / last_seen are left alone, unlike a sync upsert)
      // ──────────────────────────────────────────────
      if (pathname === '/api/reclassify' && request.method === 'POST') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const { updates = [] } = await request.json();
        const stmts = updates.filter(u => u && u.id).map(u => env.DB.prepare(`
          UPDATE listings SET
            model = COALESCE(?, model), cc = COALESCE(?, cc), engine = ?, category = ?,
            is_parts = COALESCE(?, is_parts), year = COALESCE(?, year)
          WHERE id = ?
        `).bind(u.model ?? null, u.cc ?? null, u.engine ?? null, u.category ?? null, u.is_parts ?? null, u.year ?? null, u.id));
        for (let i = 0; i < stmts.length; i += 80) await env.DB.batch(stmts.slice(i, i + 80));
        return new Response(JSON.stringify({ success: true, updated: stmts.length }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/refresh-images (scraper: swap in new photo URLs for listings whose old ones expired.
      // Touches only image / images, so last_seen and is_active stay as they are. The colour check
      // re-queues a listing by itself once its image differs from the one it analysed.)
      // ──────────────────────────────────────────────
      if (pathname === '/api/refresh-images' && request.method === 'POST') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const { updates = [] } = await request.json();
        const stmts = updates.filter(u => u && u.id && u.image).map(u => env.DB.prepare(
          'UPDATE listings SET image = ?, images = COALESCE(?, images) WHERE id = ?'
        ).bind(u.image, Array.isArray(u.images) && u.images.length ? JSON.stringify(u.images) : null, u.id));
        for (let i = 0; i < stmts.length; i += 80) await env.DB.batch(stmts.slice(i, i + 80));
        return new Response(JSON.stringify({ success: true, updated: stmts.length }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // API: /api/sync-listings (Admin batch upsert from scraper)
      // ──────────────────────────────────────────────
      if (pathname === '/api/sync-listings' && request.method === 'POST') {
        if (!isAuthorized(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }

        const payload = await request.json();
        const { listings = [], run, inactiveUrls, confirmedUrls } = payload;
        const now = new Date().toISOString();

        // Fetch rejected listings so we NEVER re-insert them into D1
        const rejectedRows = await env.DB.prepare('SELECT id, url FROM rejected_listings').all();
        const rejectedIds = new Set((rejectedRows.results || []).map(r => r.id));
        const rejectedUrls = new Set((rejectedRows.results || []).map(r => r.url));

        // Listings the table has not seen yet, reported back so the scraper can announce them (Discord).
        // D1 allows 100 bound parameters per query, hence the chunks.
        const incomingIds = [...new Set(listings.map(i => i.id || i.url.split('/').filter(Boolean).pop()))];
        const knownIds = new Set();
        for (let i = 0; i < incomingIds.length; i += 90) {
          const chunk = incomingIds.slice(i, i + 90);
          const { results } = await env.DB.prepare(`SELECT id FROM listings WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
          for (const r of results || []) knownIds.add(r.id);
        }
        const newIds = [];

        // Watched listings whose asking price drops in this sync, reported back for a Discord alert
        const { results: watchedRows } = await env.DB.prepare(
          'SELECT l.id, l.price FROM watchlist w JOIN listings l ON l.id = w.listing_id WHERE l.price IS NOT NULL'
        ).all();
        const watchedPrice = new Map((watchedRows || []).map(r => [r.id, r.price]));
        const cheaperWatched = [];

        const statements = [];

        // 1. Record scrape run if provided
        if (run && run.started_at) {
          statements.push(
            env.DB.prepare(
              'INSERT INTO scrape_runs (started_at, finished_at, total_found, new_listings, updated) VALUES (?, ?, ?, ?, ?)'
            ).bind(run.started_at, run.finished_at || now, run.total_found || listings.length, run.new_listings || 0, run.updated || 0)
          );
        }

        // 2. Upsert listings in batches
        for (const item of listings) {
          const id = item.id || item.url.split('/').filter(Boolean).pop();
          if (rejectedIds.has(id) || (item.url && rejectedUrls.has(item.url))) {
            continue; // Skip blacklisted listing
          }
          if (!knownIds.has(id) && !newIds.includes(id)) newIds.push(id);
          if (item.price != null && watchedPrice.has(id) && item.price < watchedPrice.get(id)) {
            cheaperWatched.push({ id, oldPrice: watchedPrice.get(id), newPrice: item.price });
            watchedPrice.delete(id); // a listing seen twice in one run is reported once
          }
          statements.push(
            env.DB.prepare(`
              INSERT INTO listings (
                id, title, model, price, currency, location, url, image, cc, source, first_seen, last_seen, valid_until, is_active,
                iconic_blue, iconic_blue_parts, iconic_blue_image, iconic_blue_checked_at, iconic_blue_verified, iconic_blue_title, search_url, images, description, is_parts, year, engine, category
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                model = CASE WHEN excluded.model != 'Unknown' THEN excluded.model ELSE listings.model END,
                price = CASE WHEN excluded.price IS NOT NULL THEN excluded.price ELSE listings.price END,
                location = excluded.location,
                image = CASE WHEN excluded.image IS NOT NULL THEN excluded.image ELSE listings.image END,
                images = CASE WHEN excluded.images IS NOT NULL THEN excluded.images ELSE listings.images END,
                description = CASE WHEN excluded.description IS NOT NULL AND excluded.description != '' THEN excluded.description ELSE listings.description END,
                cc = CASE WHEN excluded.cc > 0 THEN excluded.cc ELSE listings.cc END,
                is_parts = CASE WHEN excluded.is_parts IS NOT NULL THEN excluded.is_parts ELSE listings.is_parts END,
                year = CASE WHEN excluded.year IS NOT NULL THEN excluded.year ELSE listings.year END,
                engine = CASE WHEN excluded.engine IS NOT NULL THEN excluded.engine ELSE listings.engine END,
                category = CASE WHEN excluded.category IS NOT NULL THEN excluded.category ELSE listings.category END,
                last_seen = excluded.last_seen,
                valid_until = excluded.valid_until,
                is_active = 1,
                iconic_blue = CASE WHEN excluded.iconic_blue IS NOT NULL THEN excluded.iconic_blue ELSE listings.iconic_blue END,
                iconic_blue_parts = CASE WHEN excluded.iconic_blue_parts IS NOT NULL THEN excluded.iconic_blue_parts ELSE listings.iconic_blue_parts END,
                iconic_blue_image = CASE WHEN excluded.iconic_blue_image IS NOT NULL THEN excluded.iconic_blue_image ELSE listings.iconic_blue_image END,
                iconic_blue_checked_at = CASE WHEN excluded.iconic_blue_checked_at IS NOT NULL THEN excluded.iconic_blue_checked_at ELSE listings.iconic_blue_checked_at END,
                iconic_blue_verified = CASE WHEN excluded.iconic_blue_verified = 1 THEN 1 ELSE listings.iconic_blue_verified END
            `).bind(
              id,
              item.title,
              item.model || 'Unknown',
              item.price ?? null,
              item.currency || 'PLN',
              item.location || '',
              item.url,
              item.image || null,
              item.cc || 0,
              item.source || 'Unknown',
              item.first_seen || now,
              item.last_seen || now,
              item.valid_until || null,
              item.iconic_blue ?? null,
              item.iconic_blue_parts || null,
              item.iconic_blue_image || null,
              item.iconic_blue_checked_at || null,
              item.iconic_blue_verified ? 1 : 0,
              item.iconic_blue_title || null,
              item.search_url || null,
              Array.isArray(item.images) && item.images.length ? JSON.stringify(item.images) : null,
              item.description ? String(item.description).slice(0, 20000) : null,
              item.is_parts ?? null,
              item.year ?? null,
              item.engine || null,
              item.category || null
            )
          );

          if (item.price !== null && item.price !== undefined) {
            // Record the price only when it differs from the latest recorded one, so a return to an
            // earlier price (10000 -> 9000 -> 10000) is logged too. -1 stands for "no history yet".
            statements.push(
              env.DB.prepare(`
                INSERT INTO price_history (listing_id, price, recorded_at)
                SELECT ?, ?, ?
                WHERE COALESCE((
                  SELECT price FROM price_history
                  WHERE listing_id = ?
                  ORDER BY recorded_at DESC, id DESC LIMIT 1
                ), -1) != CAST(? AS REAL)
              `).bind(id, item.price, now, id, item.price)
            );
          }
        }

        // 3. Deactivate missing URLs if provided
        if (inactiveUrls && Array.isArray(inactiveUrls) && inactiveUrls.length > 0) {
          const placeholders = inactiveUrls.map(() => '?').join(',');
          statements.push(
            env.DB.prepare(`
              UPDATE listings SET is_active = 0
              WHERE url IN (${placeholders})
            `).bind(...inactiveUrls)
          );
        }

        // Deactivation is driven only by inactiveUrls (listings the scraper confirmed gone on OLX).
        // A listing merely missing from a run may just have slid to a later search page.

        // 4. Listings missing from the search results but confirmed live on their own page: they were seen now
        if (Array.isArray(confirmedUrls)) {
          const urls = confirmedUrls.filter(u => typeof u === 'string');
          for (let i = 0; i < urls.length; i += 90) {
            const chunk = urls.slice(i, i + 90);
            statements.push(
              env.DB.prepare(`UPDATE listings SET last_seen = ? WHERE is_active = 1 AND url IN (${chunk.map(() => '?').join(',')})`).bind(now, ...chunk)
            );
          }
        }

        // Cloudflare D1 batch execution
        const chunkSize = 80;
        for (let i = 0; i < statements.length; i += chunkSize) {
          const chunk = statements.slice(i, i + chunkSize);
          await env.DB.batch(chunk);
        }

        return new Response(JSON.stringify({ success: true, processed: listings.length, newIds, cheaperWatched }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      // ──────────────────────────────────────────────
      // COMPATIBILITY: /listings.json (Dynamically generated from D1)
      // ──────────────────────────────────────────────
      if (pathname === '/listings.json') {
        const [listingsRes, lastRunRes] = await Promise.all([
          env.DB.prepare('SELECT * FROM listings ORDER BY is_active DESC, cc DESC, first_seen DESC').all(),
          env.DB.prepare('SELECT finished_at, started_at FROM scrape_runs ORDER BY id DESC LIMIT 1').first(),
        ]);

        const listings = listingsRes.results || [];
        const updatedAt = lastRunRes?.finished_at || lastRunRes?.started_at || (listings[0]?.last_seen) || new Date().toISOString();

        return new Response(JSON.stringify({ listings, updatedAt }, null, 2), {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, max-age=30',
            ...corsHeaders,
          }
        });
      }

      // ──────────────────────────────────────────────
      // STATIC ASSETS: Serve HTML, CSS, client JS from public/
      // ──────────────────────────────────────────────
      if (env.ASSETS) {
        const asset = await env.ASSETS.fetch(request);
        // Pages must be revalidated, or a browser keeps showing yesterday's page after a deploy
        // (scripts and styles are versioned with ?v=, so they can stay cached)
        if ((asset.headers.get('content-type') || '').startsWith('text/html')) {
          const fresh = new Response(asset.body, asset);
          fresh.headers.set('Cache-Control', 'no-cache');
          return fresh;
        }
        return asset;
      }

      return new Response('Yamaha Listings Worker is running without static assets binding.', {
        status: 200,
        headers: { 'Content-Type': 'text/plain', ...corsHeaders }
      });

    } catch (err) {
      return new Response(JSON.stringify({ error: err.message, stack: err.stack }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...corsHeaders }
      });
    }
  },

  // Cron (wrangler.jsonc, every 30 min): start the scraper on GitHub. GitHub's own schedule drifts to one run
  // every ~6 h, so a bike sold within hours was never seen leaving; a manual ("workflow_dispatch") start runs
  // straight away. Needs GITHUB_DISPATCH_TOKEN (fine-grained token: this repository, Actions read and write);
  // without it nothing happens and GitHub's schedule stays the only trigger.
  async scheduled(event, env, ctx) {
    if (!env.GITHUB_DISPATCH_TOKEN) {
      console.log('[Cron] GITHUB_DISPATCH_TOKEN is not set; scrape not started');
      return;
    }
    const res = await fetch(`https://api.github.com/repos/${SCRAPER_REPO}/actions/workflows/scrape.yml/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'yamaha-listings-cron',
      },
      body: JSON.stringify({ ref: 'main' }),
    });
    // 204 = started. A run already in progress makes this one wait (the workflow's concurrency group).
    if (res.status !== 204) console.error(`[Cron] GitHub refused to start the scrape: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  },
};
