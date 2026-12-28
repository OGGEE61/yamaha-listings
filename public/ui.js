/**
 * Small shared UI behaviours (no data logic):
 *  - filter sidebar (drawer on phones) and the removable active-filter chips
 *  - formatting helpers, price-drop badge and the fair-price hint shared by Cards, Table and the details window
 *  - pick the OLX photo size to display
 */

function toggleSidebar(force) {
  const open = document.body.classList.toggle('sidebar-open', force);
  const button = document.getElementById('toolbarToggle');
  if (button) button.setAttribute('aria-expanded', String(open));
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleSidebar(false); });

// Chips for every filter that differs from its page default; clicking one resets just that filter.
function renderActiveFilters() {
  const box = document.getElementById('activeFilters');
  if (!box) return;
  const reload = typeof loadListings === 'function' ? () => loadListings(0) : () => fetchTableListings(0);
  const chips = [];
  document.querySelectorAll('#sidebar input, #sidebar select').forEach((el) => {
    let label = '';
    if (el.type === 'checkbox') {
      if (el.checked === el.defaultChecked) return;
      const name = el.closest('label').querySelector('.toggle-label').textContent.trim();
      label = el.checked ? name : (el.dataset.offLabel || `Not: ${name}`);
    } else if (el.value) {
      label = el.tagName === 'SELECT' ? el.options[el.selectedIndex].text
        : el.type === 'number' ? `${el.id === 'filterMin' ? 'From' : 'To'} ${el.value} PLN`
        : `“${el.value}”`;
    } else return;
    chips.push({ el, label });
  });
  box.replaceChildren(...chips.map(({ el, label }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'filter-chip';
    b.textContent = label;
    b.title = 'Remove filter';
    b.addEventListener('click', () => {
      if (el.type === 'checkbox') el.checked = el.defaultChecked; else el.value = '';
      reload();
    });
    return b;
  }));
  const count = document.getElementById('filtersCount');
  if (count) count.textContent = chips.length || '';
}

document.addEventListener('DOMContentLoaded', () => {
  // On phones the tab strip scrolls sideways; make sure the current page's tab is in view.
  const activeTab = document.querySelector('.nav-tab.active');
  if (activeTab) activeTab.scrollIntoView({ inline: 'center', block: 'nearest' });

});

// Overflow menus on cards: close when clicking anywhere else
document.addEventListener('click', (event) => {
  document.querySelectorAll('.card-menu[open]').forEach((menu) => {
    if (!menu.contains(event.target)) menu.removeAttribute('open');
  });
});

// Only one overflow menu open at a time
document.addEventListener('toggle', (event) => {
  if (!event.target.matches || !event.target.matches('.card-menu') || !event.target.open) return;
  document.querySelectorAll('.card-menu[open]').forEach((menu) => { if (menu !== event.target) menu.removeAttribute('open'); });
}, true);

// OLX picks the rendition from the URL. Its default caps height at 700px, which leaves vertical phone
// photos soft on high-density screens, so ask for up to 1000px on the long side.
function sizedPhoto(src) {
  if (!src || !src.includes('olxcdn.com')) return src;
  return src.replace(/;s=[^/]*$/, '') + ';s=1000x1000';
}

// ── Formatting ──

function showToast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}


function formatPrice(n) {
  if (!n && n !== 0) return '—';
  return n.toLocaleString('en-GB') + ' PLN';
}

function formatLocalDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB');
}

function formatLocalDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
}

// Short "when we first saw it": the hour matters now that we check every 30 min.
function formatSeen(iso) {
  const d = new Date(iso);
  if (!iso || isNaN(d.getTime())) return '—';
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  if (days === 0) return `today ${time}`;
  if (days === 1) return `yesterday ${time}`;
  return formatLocalDate(iso);
}

// Footer "Last scraped …" line; re-rendered every minute so an open tab doesn't show a stale "5 min ago".
let lastScrapedAt = null;
function showLastScraped(iso) {
  if (!iso) return;
  const render = () => setText('lastUpdated', `Last scraped ${timeAgo(lastScrapedAt)} (${formatSeen(lastScrapedAt)})`);
  if (!lastScrapedAt) setInterval(render, 60_000);
  lastScrapedAt = iso;
  render();
}

function timeAgo(iso) {
  if (!iso) return 'unknown';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return 'unknown';
  const secs = Math.floor((Date.now() - d.getTime()) / 1000);
  if (secs < 60)     return 'just now';
  if (secs < 3600)   return `${Math.floor(secs / 60)} min ago`;
  if (secs < 86400)  return `${Math.floor(secs / 3600)} h ago`;
  const days = Math.floor(secs / 86400);
  if (days === 1)    return 'yesterday';
  if (days < 7)      return `${days} days ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5)     return weeks === 1 ? '1 week ago' : `${weeks} wk ago`;
  const months = Math.floor(days / 30);
  return months === 1 ? '1 month ago' : `${months} months ago`;
}

function escHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

// How long the listing was up, from the first to the last time we saw it: "9 h" under two days, else
// "12 days". fast = gone within two days ("zeszło na pniu"). null without both dates.
function timeOnMarket(l) {
  if (!l.first_seen || !l.last_seen) return null;
  const hours = Math.max(0, (new Date(l.last_seen) - new Date(l.first_seen)) / 36e5);
  // Seen in a single scrape: we only know it was gone by the next one, not how many hours it lasted.
  const once = hours < 0.1;
  return { label: hours < 48 ? `${Math.max(1, Math.round(hours))} h` : `${Math.round(hours / 24)} days`, fast: hours < 48, once };
}

function goneAfterText(t) {
  return t.once ? 'Gone by the next check' : `Gone after ${t.label}`;
}

// "↓ 4,000 PLN (−11%)" when the asking price is below the highest price we recorded
function priceDropBadge(l) {
  if (!l.price || !l.peak_price || l.peak_price <= l.price) return '';
  const drop = l.peak_price - l.price;
  const pct = Math.round((drop / l.peak_price) * 100);
  return `<span class="price-drop" title="Was ${formatPrice(l.peak_price)} at its highest, now ${formatPrice(l.price)}">↓ ${formatPrice(drop)}${pct ? ` (−${pct}%)` : ''}</span>`;
}

// ── New from a dealer: priced from the dealer's list, not the used market ──
// Next year's model, or a title that says new / dealer / demo / 5-year warranty / "od ręki" (in stock).
// "jak nowa" (like new), "salon PL" (first sold in Poland) and a plain "gwarancja" describe used bikes.
const DEALER_NEW = [
  /\bdealer\b/i,
  /nowość/i,
  /fabrycznie\s+now/i,
  /\bod\s+ręki\b/i,
  /\bdemo\b|demonstracyjn/i,
  /\b5\s+lat\s+(gw|gwarancji)\b/i,
  /\bsalon\s+(?!pl\b|polska\b)[a-ząćęłńóśźż]/i,
  /(?<!jak\s)(?<![a-ząćęłńóśźż])now[ya](?=\s*(model|\d{4}|yamaha|[|!*,.)–-]|$))/i,
];

function isDealerNew(l) {
  if (l.year && Number(l.year) > new Date().getFullYear()) return true;
  return DEALER_NEW.some((re) => re.test(l.title || ''));
}

// ── Fair price: median asking price of similar used bikes (same model, model year within ±2) ──
// Uses every whole bike we have recorded, sold ones included; needs at least 4 to say anything.
// Dealer-new bikes are neither priced against nor counted in the used market.

let priceGuide = null;
let priceGuidePromise = null;

function loadPriceGuide() {
  if (!priceGuidePromise) {
    priceGuidePromise = fetch('/api/price-guide')
      .then((r) => (r.ok ? r.json() : []))
      .then((rows) => { priceGuide = rows; })
      .catch(() => { priceGuide = []; });
  }
  return priceGuidePromise;
}

function fairPrice(l) {
  if (!priceGuide || !l.price || !l.year || !l.model || l.is_parts === 1 || isDealerNew(l)) return null;
  const year = Number(l.year);
  const prices = priceGuide
    .filter((r) => r.id !== l.id && r.model === l.model && Math.abs(Number(r.year) - year) <= 2 && !isDealerNew(r))
    .map((r) => r.price)
    .sort((a, b) => a - b);
  if (prices.length < 4) return null;
  const mid = Math.floor(prices.length / 2);
  const median = prices.length % 2 ? prices[mid] : Math.round((prices[mid - 1] + prices[mid]) / 2);
  return { median, count: prices.length, from: year - 2, to: year + 2, diffPct: Math.round(((l.price - median) / median) * 100) };
}

function fairPriceSentence(l, f) {
  const where = f.diffPct <= -5 ? `<b class="is-down">${-f.diffPct}% below</b>` : f.diffPct >= 5 ? `<b class="is-up">${f.diffPct}% above</b>` : '<b>about</b>';
  return `${where} the typical asking price of ${formatPrice(f.median)} for a ${escHtml(l.model)} from ${f.from}–${f.to} (${f.count} listings seen).`;
}

// Card chip, only when the gap is big enough to matter
function fairPriceChip(l) {
  if (isDealerNew(l)) return '<span class="chip chip--muted" title="Looks new from a dealer (from the title or model year), so it is not compared with used-bike prices">New from dealer</span>';
  const f = fairPrice(l);
  if (!f || Math.abs(f.diffPct) < 10) return '';
  const below = f.diffPct < 0;
  return `<span class="chip ${below ? 'chip--ok' : 'chip--muted'}" title="Typical asking price for a ${escHtml(l.model)} from ${f.from}–${f.to}: ${formatPrice(f.median)} (${f.count} listings)">${Math.abs(f.diffPct)}% ${below ? 'below' : 'above'} typical</span>`;
}
