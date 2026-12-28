/* ============================================
   Yamaha Listings Tracker — D1-Powered Dashboard
   Fetches & filters directly from Cloudflare D1
   ============================================ */

const PAGE_SIZE = 24;
let currentPage = 0;
let debounceTimer = null;
let priceChart = null;

// "Since your last visit": a visit is a session; a new one starts after 3 h without opening the page.
// lastVisit = when the previous session ended (ISO), or null on the very first visit.
const VISIT_GAP_MS = 3 * 36e5;
const lastVisit = (() => {
  try {
    const now = Date.now();
    const seenAt = Number(localStorage.getItem('yl.seenAt')) || 0;
    let since = Number(localStorage.getItem('yl.since')) || 0;
    if (seenAt && now - seenAt > VISIT_GAP_MS) {
      since = seenAt;
      localStorage.setItem('yl.since', String(since));
    }
    localStorage.setItem('yl.seenAt', String(now));
    return since ? new Date(since).toISOString() : null;
  } catch (_) {
    return null; // storage blocked: no summary
  }
})();

// ──────────────────────────────────────────────
// INIT
// ──────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  await loadListings(0);
  // Fair-price chips need the guide; draw the cards again once it is in (it is cached for the session)
  loadPriceGuide().then(() => renderListings(currentRenderedListings));
});

// ──────────────────────────────────────────────
// DATA FETCHING & FILTERING (via Cloudflare D1 API)
// ──────────────────────────────────────────────

// Query string for the current sidebar state (also used to count what a relaxed filter would show)
function buildParams() {
  const val = (id) => document.getElementById(id)?.value.trim() || '';
  const on = (id) => document.getElementById(id)?.checked || false;
  const params = new URLSearchParams();
  if (val('filterSearch')) params.set('search', val('filterSearch'));
  if (val('filterMin')) params.set('minPrice', val('filterMin'));
  if (val('filterMax')) params.set('maxPrice', val('filterMax'));
  if (val('filterModel')) params.set('model', val('filterModel'));
  if (on('filterTwoStroke')) params.set('engine', '2T');
  if (val('filterCategory')) params.set('category', val('filterCategory'));
  if (val('filterSource')) params.set('source', val('filterSource'));
  if (on('excludeTenere')) params.set('excludeTenere', 'true');
  if (on('showInactive')) params.set('activeOnly', 'false');
  if (on('filterGone')) params.set('gone', 'true');
  if (on('filterIconicBlue')) params.set('iconicBlue', 'true');
  if (on('filterHitl')) params.set('hitlOnly', 'true');
  if (on('filterHideParts')) params.set('hideParts', 'true');
  if (on('filterPriceDropped')) params.set('priceDropped', 'true');
  if (on('filterWatchlist')) params.set('watchlist', 'true');
  if (lastVisit) {
    params.set('since', lastVisit);
    if (on('filterChanged')) params.set('changedSince', 'true');
  }
  const sortBy = val('sortBy');
  if (sortBy && sortBy !== 'recommended') params.set('sort', sortBy);
  return params;
}

async function loadListings(page = 0) {
  currentPage = page;
  const params = buildParams();
  params.set('limit', PAGE_SIZE);
  params.set('offset', page * PAGE_SIZE);

  try {
    const res = await fetch(`/api/listings?${params.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    const listings = data.listings || [];
    const total = data.total || 0;
    const stats = data.stats || { total, avgPrice: 0, minPrice: null, maxPrice: null, newToday: 0, prices: [] };

    // Update status & timestamps
    if (data.updatedAt) {
      setText('lastUpdated', `Last scraped ${timeAgo(data.updatedAt)}`);
      const statusPill = document.getElementById('scrapeStatus');
      if (statusPill) {
        statusPill.innerHTML = `<span class="status-dot idle"></span><span class="status-label">Up to date</span>`;
      }
    }

    renderStats(stats);
    const chartPrices = (stats.prices && stats.prices.length > 0) ? stats.prices : (listings ? listings.map(l => l.price).filter(Boolean) : []);
    renderPriceChart(chartPrices);
    renderSinceVisit(data.sinceLastVisit);
    renderListings(listings);
    if (!listings.length) suggestRelaxedFilters();
    renderPagination(total, page);
    renderActiveFilters();

  } catch (err) {
    console.warn('[Dashboard] Listings API failed, trying /listings.json fallback...', err);
    await fallbackFetchAll(page);
  }
}

// Fallback in case /api/listings is unavailable
let cachedFallbackListings = null;
async function fallbackFetchAll(page = 0) {
  try {
    if (!cachedFallbackListings) {
      const res = await fetch('./listings.json');
      if (!res.ok) throw new Error('listings.json not found');
      const data = await res.json();
      cachedFallbackListings = data.listings || [];
    }

    const search        = document.getElementById('filterSearch').value.trim().toLowerCase();
    const minPrice      = parseInt(document.getElementById('filterMin').value) || 0;
    const maxPrice      = parseInt(document.getElementById('filterMax').value) || Infinity;
    const model         = document.getElementById('filterModel').value;
    const engine        = document.getElementById('filterTwoStroke').checked ? '2T' : '';
    const category      = document.getElementById('filterCategory').value;
    const source        = document.getElementById('filterSource').value;
    const excludeTenere = document.getElementById('excludeTenere').checked;
    const showInactive  = document.getElementById('showInactive')?.checked || false;
    const iconicBlue    = document.getElementById('filterIconicBlue') ? document.getElementById('filterIconicBlue').checked : true;
    const hitlOnly      = document.getElementById('filterHitl')?.checked || false;
    const hideParts     = document.getElementById('filterHideParts')?.checked || false;

    const filtered = cachedFallbackListings.filter(l => {
      if (!showInactive && l.is_active === 0) return false;
      if (source && l.source !== source) return false;
      if (model  && l.model  !== model)  return false;
      if (iconicBlue && l.iconic_blue !== 1) return false;
      if (hitlOnly && l.iconic_blue_verified !== 1) return false;
      if (hideParts && l.is_parts === 1) return false;
      if (engine && l.engine !== engine) return false;
      if (category && l.category !== category) return false;
      if (excludeTenere && (l.category === 'Adventure' || l.category === 'Naked')) return false;
      if (l.price && minPrice && l.price < minPrice) return false;
      if (l.price && maxPrice < Infinity && l.price > maxPrice) return false;
      if (search && !l.title.toLowerCase().includes(search)) return false;
      return true;
    });

    const sortBy = document.getElementById('sortBy').value;
    const byPrice = dir => (a, b) => {
      if (a.price == null && b.price == null) return 0;
      if (a.price == null) return 1;
      if (b.price == null) return -1;
      return dir * (a.price - b.price);
    };
    const bySeen = dir => (a, b) => dir * (new Date(a.first_seen || 0) - new Date(b.first_seen || 0));
    // Newest model year first; listings without a year go last
    const byYear = (a, b) => (a.year == null) - (b.year == null) || (b.year || 0) - (a.year || 0);
    const comparators = {
      newest: bySeen(-1), oldest: bySeen(1), price_asc: byPrice(1), price_desc: byPrice(-1),
      cc_desc: (a, b) => (b.cc || 0) - (a.cc || 0) || byYear(a, b) || bySeen(-1)(a, b),
      year_desc: (a, b) => byYear(a, b) || (b.cc || 0) - (a.cc || 0) || bySeen(-1)(a, b),
      recommended: (a, b) => (b.cc || 0) - (a.cc || 0) || byYear(a, b) || bySeen(-1)(a, b),
    };
    const cmp = comparators[sortBy] || comparators.recommended;
    // Active listings always come first
    filtered.sort((a, b) => ((b.is_active ?? 1) - (a.is_active ?? 1)) || ((a.is_parts || 0) - (b.is_parts || 0)) || cmp(a, b));

    const total = filtered.length;
    const slice = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    const prices = filtered.map(l => l.price).filter(Boolean);

    renderStats({
      total,
      avgPrice: prices.length ? Math.round(prices.reduce((a,b)=>a+b,0)/prices.length) : 0,
      minPrice: prices.length ? Math.min(...prices) : null,
      maxPrice: prices.length ? Math.max(...prices) : null,
      newToday: filtered.filter(l => l.first_seen && new Date(l.first_seen).toDateString() === new Date().toDateString()).length,
    });
    renderPriceChart(prices);
    setText('listingMeta', `Showing ${slice.length} of ${total} listings`);
    renderListings(slice);
    renderPagination(total, page);

  } catch (e) {
    document.getElementById('listingsGrid').innerHTML =
      '<div class="empty-state"><p>Could not load listings. Please try again in a moment.</p></div>';
  }
}

function applyAndRender(page = 0) {
  loadListings(page);
}

function debounceLoad() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => loadListings(0), 300);
}

function resetFilters() {
  document.querySelectorAll('#sidebar input, #sidebar select').forEach((el) => {
    if (el.type === 'checkbox') el.checked = el.defaultChecked;
    else el.value = '';
  });
  document.getElementById('sortBy').value = 'recommended';
  loadListings(0);
}

function onModelChange() {
  const model = document.getElementById('filterModel').value;
  if (model) {
    document.getElementById('filterTwoStroke').checked = false; // All engines
    document.getElementById('filterCategory').value = "";
    document.getElementById('excludeTenere').checked = false; // Uncheck hide toggle
  }
  loadListings(0);
}

// ──────────────────────────────────────────────
// STATS
// ──────────────────────────────────────────────

function renderSinceVisit(info) {
  const box = document.getElementById('sinceVisit');
  if (!box) return;
  const toggle = document.getElementById('filterChanged');
  const changed = info ? info.newCount + info.cheaperCount : 0;
  if (!info || (!changed && !info.goneCount)) {
    box.hidden = true;
    return;
  }
  const parts = [];
  if (info.newCount) parts.push(`<b>${info.newCount}</b> new`);
  if (info.cheaperCount) parts.push(`<b>${info.cheaperCount}</b> cheaper`);
  if (info.goneCount) parts.push(`<button type="button" class="since-link" title="Show the listings that went away"><b>${info.goneCount}</b> gone</button>`);
  const when = new Date(info.since).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  box.innerHTML = `<span>Since your last visit <span class="since-when">(${when})</span>: ${parts.join(' · ')}</span>`
    + (changed ? `<button type="button" class="since-btn">${toggle.checked ? 'Show all' : 'Show what changed'}</button>` : '');
  box.hidden = false;
  const btn = box.querySelector('.since-btn');
  if (btn) btn.onclick = () => { toggle.checked = !toggle.checked; loadListings(0); };
  const goneLink = box.querySelector('.since-link');
  if (goneLink) goneLink.onclick = () => { document.getElementById('filterGone').checked = true; loadListings(0); };
}

// When nothing matches, say which switched-on filter is hiding bikes and offer to turn it off.
async function suggestRelaxedFilters() {
  const box = document.querySelector('#listingsGrid .empty-state');
  if (!box) return;
  const candidates = [...document.querySelectorAll('#sidebar input[type="checkbox"]:checked')]
    .filter((el) => el.id !== 'showInactive');
  if (!candidates.length) return;

  // Count with the given switches turned off (restored straight after building the query)
  const countWithout = async (els) => {
    els.forEach((el) => { el.checked = false; });
    const params = buildParams();
    els.forEach((el) => { el.checked = true; });
    params.set('limit', '1');
    try {
      return (await fetch(`/api/listings?${params}`).then((r) => r.json())).total || 0;
    } catch (_) {
      return 0;
    }
  };
  const nameOf = (el) => el.closest('label').querySelector('.toggle-label').textContent.trim();

  // One switch at a time first; if none is enough on its own, offer turning them all off.
  let options = (await Promise.all(candidates.map(async (el) => ({ els: [el], count: await countWithout([el]) }))))
    .filter((o) => o.count > 0);
  if (!options.length && candidates.length > 1) {
    const count = await countWithout(candidates);
    if (count > 0) options = [{ els: candidates, count }];
  }
  if (!options.length || !box.isConnected) return;

  const list = document.createElement('div');
  list.className = 'empty-suggestions';
  options.forEach(({ els, count }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'empty-suggestion';
    const names = els.map((el) => `“${nameOf(el)}”`).join(', ');
    b.textContent = `Turn off ${names} → ${count} listing${count === 1 ? '' : 's'}`;
    b.onclick = () => { els.forEach((el) => { el.checked = false; }); loadListings(0); };
    list.appendChild(b);
  });
  box.querySelector('p').textContent = options[0].els.length > 1
    ? 'These switches together are hiding listings:'
    : 'These switches are hiding listings:';
  box.appendChild(list);
}

function renderStats(stats) {
  const parts = [`${stats.total || 0} listings`];
  if (stats.avgPrice) parts.push(`avg ${formatPrice(stats.avgPrice)}`);
  if (stats.newToday) parts.push(`${stats.newToday} new today`);
  setText('listingMeta', parts.join(' · '));
}

function renderPriceChart(rawPrices) {
  const canvas = document.getElementById('priceChartCanvas');
  const container = document.getElementById('priceChartContainer');

  const prices = (rawPrices || [])
    .map(p => Number(p))
    .filter(p => !isNaN(p) && p > 0);

  if (!prices || prices.length === 0) {
    if (priceChart) { priceChart.destroy(); priceChart = null; }
    canvas.style.display = 'none';
    if (!document.getElementById('noChartData')) {
      const msg = document.createElement('div');
      msg.id = 'noChartData';
      msg.className = 'chart-loading';
      msg.textContent = 'No price data for current filters';
      msg.style.position = 'absolute';
      msg.style.top = '50%';
      msg.style.left = '50%';
      msg.style.transform = 'translate(-50%, -50%)';
      container.appendChild(msg);
    }
    return;
  }
  
  canvas.style.display = 'block';
  const noDataMsg = document.getElementById('noChartData');
  if (noDataMsg) noDataMsg.remove();

  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const step = Math.ceil((max - min) / 8 / 1000) * 1000 || 1000;
  
  const buckets = {};
  for (let s = Math.floor(min/step)*step; s <= max; s += step) {
    buckets[s] = 0;
  }
  prices.forEach(p => {
    const bucket = Math.floor(p / step) * step;
    buckets[bucket] = (buckets[bucket] || 0) + 1;
  });

  const labels = Object.keys(buckets).map(k => {
    const startK = Math.round(k/1000);
    const endK = Math.round((parseInt(k)+step)/1000);
    return `${startK}k - ${endK}k PLN`;
  });
  const data = Object.values(buckets);

  if (priceChart) {
    priceChart.data.labels = labels;
    priceChart.data.datasets[0].data = data;
    priceChart.update();
    if (typeof priceChart.resize === 'function') priceChart.resize();
  } else {
    const ctx = canvas.getContext('2d');
    
    // Yamaha Racing Blue gradient
    const gradient = ctx.createLinearGradient(0, 0, 0, 260);
    gradient.addColorStop(0, '#0032a0');
    gradient.addColorStop(1, 'rgba(0, 50, 160, 0.55)');

    Chart.defaults.color = '#111111';
    Chart.defaults.font.family = 'Inter, sans-serif';

    priceChart = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: labels,
        datasets: [{
          label: 'Listings',
          data: data,
          backgroundColor: gradient,
          borderColor: '#0032a0',
          borderWidth: 1,
          borderRadius: 6,
          borderSkipped: false,
          hoverBackgroundColor: '#000000'
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        layout: {
          padding: {
            top: 10,
            bottom: 12,
            left: 6,
            right: 6
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: 'rgba(0, 0, 0, 0.95)',
            titleColor: '#ffffff',
            bodyColor: '#ffffff',
            titleFont: { size: 13, weight: 'bold' },
            bodyFont: { size: 14 },
            padding: 12,
            borderColor: 'rgba(255, 255, 255, 0.4)',
            borderWidth: 1,
            displayColors: false,
            callbacks: {
              label: function(context) {
                return context.parsed.y + ' listing(s)';
              }
            }
          }
        },
        scales: {
          y: {
            beginAtZero: true,
            display: false,
            ticks: {
              stepSize: 1,
              precision: 0,
              color: '#94a3b8',
              font: { family: 'Inter, sans-serif', size: 12 }
            },
            grid: { display: false },
            border: { display: false }
          },
          x: {
            ticks: {
              // A label on about every 5th bar (bar start, in thousands); the tooltip gives the exact bracket.
              callback(value, index, ticks) {
                if (index % Math.ceil(ticks.length / 5) !== 0) return '';
                return String(this.getLabelForValue(value)).split(' - ')[0];
              },
              color: '#111111',
              font: { family: 'Inter, sans-serif', size: 11, weight: '500' },
              maxRotation: 0,
              autoSkip: false
            },
            grid: { display: false },
            border: { display: false }
          }
        },
        animation: { duration: 400 }
      }
    });
  }
}

let currentRenderedListings = [];

function renderListings(listings) {
  const grid = document.getElementById('listingsGrid');
  currentRenderedListings = listings || [];

  if (!listings || listings.length === 0) {
    grid.innerHTML = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
        </svg>
        <h3>No listings found</h3>
        <p>Try adjusting your filters.</p>
      </div>`;
    return;
  }

  const today = new Date().toDateString();
  grid.innerHTML = listings.map(l => {
    const isNew = l.first_seen && new Date(l.first_seen).toDateString() === today;
    const priceHtml = l.price
      ? `<div class="listing-price-tag">${formatPrice(l.price)}</div>${priceDropBadge(l)}`
      : `<div class="listing-price-tag is-muted">Price on request</div>`;

    const imgHtml = l.image
      ? `<img class="listing-img" src="${escHtml(sizedPhoto(l.image))}" alt="${escHtml(l.title)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" /><div class="listing-img-placeholder" style="display:none">${motorcycleIcon()}</div>`
      : `<div class="listing-img-placeholder">${motorcycleIcon()}</div>`;

    const location = l.location ? `
      <span class="listing-chip">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/>
        </svg>
        ${escHtml(l.location)}
      </span>` : '';

    const dateChip = l.first_seen ? `
      <span class="listing-chip" title="First seen: ${formatLocalDate(l.first_seen)} (${timeAgo(l.first_seen)})">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
        </svg>
        ${formatLocalDate(l.first_seen)}
      </span>` : '';

    // Freshness: when we last confirmed this listing on the marketplace
    let freshChip = '';
    if (l.is_active !== 0 && l.last_seen) {
      const hours = (Date.now() - new Date(l.last_seen).getTime()) / 36e5;
      const tone = hours <= 6 ? 'fresh' : hours <= 24 ? 'aging' : 'stale';
      freshChip = `<span class="listing-chip listing-fresh is-${tone}" title="Last confirmed on the marketplace: ${formatLocalDate(l.last_seen)} (${timeAgo(l.last_seen)})"><i></i>Checked ${timeAgo(l.last_seen)}</span>`;
    }

    // Inactive aging calculation
    let cardClass = 'listing-card' + (isNew ? ' new' : '') + (l.is_parts === 1 ? ' is-parts' : '');
    let cardStyle = '';
    let inactiveBadge = '';
    if (l.is_active === 0) {
      cardClass += ' is-inactive';
      const aging = window.cvHeatmapEngine
        ? window.cvHeatmapEngine.getInactiveAging(l.last_seen || l.first_seen)
        : { grayscale: 85, opacity: 0.52, days: 30, label: 'long ago' };
      // In the "Recently gone" view every card is gone, so fading them all would only make the page dull
      if (!document.getElementById('filterGone')?.checked) cardStyle = `filter: grayscale(${aging.grayscale}%); opacity: ${aging.opacity};`;
      const onMarket = timeOnMarket(l);
      const title = `Last listed ${formatLocalDate(l.last_seen || l.first_seen)}${l.price ? `, last asking price ${formatPrice(l.price)}` : ''}`;
      inactiveBadge = onMarket?.fast
        ? `<span class="listing-inactive-badge is-fast" title="${title}">${goneAfterText(onMarket)}</span>`
        : `<span class="listing-inactive-badge" title="${title}">Gone ${timeAgo(l.last_seen || l.first_seen)}${onMarket ? ` · was for sale ${onMarket.label}` : ''}</span>`;
    }

    // Colour-check result: one badge pinned to the photo (parts live in its tooltip)
    let cvBadge = '';
    if (l.iconic_blue === 1) {
      let parts = [];
      try {
        parts = Array.isArray(l.iconic_blue_parts) ? l.iconic_blue_parts : JSON.parse(l.iconic_blue_parts || '[]');
      } catch (_) {}
      const partsText = parts.length ? ` (${parts.map(partLabel).join(', ')})` : '';
      const open = `event.stopPropagation(); inspectCvListing('${escHtml(l.id)}')`;

      cvBadge = l.iconic_blue_verified === 1
        ? `<button type="button" class="media-badge is-verified" onclick="${open}" title="Confirmed by a human reviewer: Iconic Blue${escHtml(partsText)}">
             <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>
             Iconic Blue
           </button>`
        : `<button type="button" class="media-badge is-ai" onclick="${open}" title="AI prediction, awaiting human review: Iconic Blue${escHtml(partsText)}">
             <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>
             AI · Iconic Blue
           </button>`;
    }

    // Chips: one consistent pill style
    const chips = [];
    chips.push(`<span class="chip chip--model">${escHtml(l.model || 'Unknown')}</span>`);
    if (l.cc) chips.push(`<span class="chip">${l.cc} cc</span>`);
    if (l.year) chips.push(`<span class="chip">${l.year}</span>`);
    if (l.source && l.source !== 'OLX.pl') chips.push(`<span class="chip chip--muted">${escHtml(l.source)}</span>`);
    if (l.iconic_blue_tag) {
      chips.push(`<span class="chip chip--muted" style="cursor:pointer" onclick="event.stopPropagation(); inspectCvListing('${escHtml(l.id)}')" title="Review tag: ${escHtml(l.iconic_blue_tag)}">${escHtml(l.iconic_blue_tag)}</span>`);
    }
    if (l.bielik_verdict) {
      const tone = { 'verdict-positive': 'chip--ok', 'verdict-warning': 'chip--warn', 'verdict-danger': 'chip--bad' }[getVerdictClass(l.bielik_verdict)] || '';
      chips.push(`<span class="chip ${tone}" style="cursor:pointer" onclick="event.stopPropagation(); openDetails('${escHtml(l.id)}')" title="Bielik AI verdict: ${escHtml(l.bielik_summary || l.bielik_verdict)}">${escHtml(l.bielik_verdict)}</span>`);
    }
    const fairChip = fairPriceChip(l);
    if (fairChip) chips.push(fairChip);
    if (l.is_parts === 1) chips.push(`<span class="chip chip--warn" title="Sold for spares or a parts-only ad">Parts bike</span>`);
    if (inactiveBadge) chips.push(inactiveBadge);

    return `
      <article class="${cardClass}" id="card-${escHtml(l.id)}" data-id="${escHtml(l.id)}" style="${cardStyle}" onclick="handleCardClick(event, '${escHtml(l.id)}')">
        <div class="listing-media">
          ${imgHtml}
          ${cvBadge}
          <button type="button" class="media-star${l.watched ? ' is-on' : ''}" onclick="event.stopPropagation(); toggleCardWatch('${escHtml(l.id)}')"
            aria-pressed="${l.watched ? 'true' : 'false'}" title="${l.watched ? 'On your watchlist' + (l.watch_note ? ': ' + escHtml(l.watch_note) : '') : 'Add to watchlist'}">${l.watched ? '★' : '☆'}</button>
          <div class="listing-price-fade">${priceHtml}</div>
        </div>
        <div class="listing-body">
          <h3 class="listing-title">${escHtml(l.title)}</h3>
          <div class="listing-facts">
            ${location}
            ${dateChip}
            ${freshChip}
          </div>
          <div class="chip-row">${chips.join('')}</div>
          ${l.watched && l.watch_note ? `<p class="card-note" title="Your note">“${escHtml(l.watch_note)}”</p>` : ''}
        </div>
        <div class="listing-footer">
          <button class="btn-card-details" onclick="event.stopPropagation(); openDetails('${escHtml(l.id)}')" title="Open listing details">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
            Details
          </button>
          <a class="listing-link" href="${escHtml(l.url)}" target="_blank" rel="noopener" onclick="event.stopPropagation();">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3"/></svg>
            Open listing
          </a>
          <details class="card-menu" onclick="event.stopPropagation()">
            <summary aria-label="More actions" title="More actions">⋯</summary>
            <div class="card-menu-panel">
              <button type="button" class="card-menu-item" onclick="rejectListingFromCard('${escHtml(l.id)}', this)">Reject listing…</button>
            </div>
          </details>
        </div>
      </article>`;
  }).join('');
}

function inspectCvListing(id) {
  const item = currentRenderedListings.find(l => l.id === id) || (cachedFallbackListings && cachedFallbackListings.find(l => l.id === id));
  if (item && window.cvHeatmapEngine) {
    window.cvHeatmapEngine.openModal(item);
  }
}
window.inspectCvListing = inspectCvListing;

async function rejectListingFromCard(id, btnEl) {
  if (!id) return;
  const card = btnEl ? btnEl.closest('.listing-card') : null;
  const titleEl = card ? card.querySelector('.listing-title') : null;
  const title = titleEl ? titleEl.textContent.trim() : id;

  if (!confirm(`Reject this listing and add it to the blacklist?\n\n"${title}"\n\nIt will be permanently removed from the database and the scraper will never fetch it again.`)) {
    return;
  }

  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = '…';
  }

  try {
    const res = await fetch('/api/reject-listing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, reason: 'Rejected from card' })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    if (card) {
      card.style.transition = 'all 0.35s ease';
      card.style.opacity = '0';
      card.style.transform = 'scale(0.85)';
      setTimeout(() => {
        card.remove();
        currentRenderedListings = currentRenderedListings.filter(l => l.id !== id);
      }, 350);
    }
  } catch (err) {
    alert('Error rejecting listing: ' + err.message);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = 'Reject listing…';
    }
  }
}
window.rejectListingFromCard = rejectListingFromCard;

window.addEventListener('hitl-verified', (e) => {
  const { id, isBlue, tag, verified } = e.detail;
  const item = currentRenderedListings.find(l => l.id === id);
  if (item) {
    item.iconic_blue = isBlue ? 1 : 0;
    item.iconic_blue_verified = verified;
    if (tag !== undefined) item.iconic_blue_tag = tag;
    renderListings(currentRenderedListings);
  }
});

function renderPagination(total, page) {
  const container = document.getElementById('pagination');
  const totalPages = Math.ceil(total / PAGE_SIZE);
  if (totalPages <= 1) { container.innerHTML = ''; return; }

  const pages = [];
  pages.push(`<button class="page-btn" onclick="applyAndRender(${page - 1})" ${page === 0 ? 'disabled' : ''}>← Prev</button>`);

  const start = Math.max(0, page - 3);
  const end   = Math.min(totalPages - 1, page + 3);
  if (start > 0) pages.push(`<button class="page-btn" onclick="applyAndRender(0)">1</button>${start > 1 ? '<span style="color:var(--text-muted)">…</span>' : ''}`);
  for (let i = start; i <= end; i++) {
    pages.push(`<button class="page-btn${i === page ? ' active' : ''}" onclick="applyAndRender(${i})">${i + 1}</button>`);
  }
  if (end < totalPages - 1) pages.push(`${end < totalPages - 2 ? '<span style="color:var(--text-muted)">…</span>' : ''}<button class="page-btn" onclick="applyAndRender(${totalPages - 1})">${totalPages}</button>`);
  pages.push(`<button class="page-btn" onclick="applyAndRender(${page + 1})" ${page >= totalPages - 1 ? 'disabled' : ''}>Next →</button>`);

  container.innerHTML = pages.join('');
}

// ──────────────────────────────────────────────
// HELPERS
// ──────────────────────────────────────────────

// CV parts are stored with Polish labels; show them in English
function partLabel(p) {
  return ({ plastiki: 'plastics', felgi: 'rims' })[p] || p;
}

function motorcycleIcon() {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1">
    <path d="M5 17H3a2 2 0 01-2-2v-2l3-3 2-4h7l2 4 2-1 2 2v4a2 2 0 01-2 2h-2"/>
    <circle cx="5" cy="17" r="2"/><circle cx="19" cy="17" r="2"/>
  </svg>`;
}

// Global listener for modal rejection
window.addEventListener('listing-rejected', (e) => {
  const { id } = e.detail;
  currentRenderedListings = currentRenderedListings.filter(l => l.id !== id);
  const card = document.getElementById(`card-${id}`);
  if (card) {
    card.style.transition = 'all 0.3s ease';
    card.style.opacity = '0';
    card.style.transform = 'scale(0.85)';
    setTimeout(() => card.remove(), 320);
  }
});

// ──────────────────────────────────────────────
// CARD → DETAILS WINDOW (listing-modal.js)
// ──────────────────────────────────────────────

function findRendered(id) {
  return currentRenderedListings.find((l) => String(l.id) === String(id))
    || (cachedFallbackListings && cachedFallbackListings.find((l) => String(l.id) === String(id)));
}

function handleCardClick(event, id) {
  // Links, menus, badges and buttons inside the card do their own thing
  if (event.target.closest('a, button, details, .chip[onclick]')) return;
  openListingDetailModal(id, findRendered(id));
}

function openDetails(id) {
  openListingDetailModal(id, findRendered(id));
}

async function toggleCardWatch(id) {
  const l = findRendered(id);
  if (l) await setWatched(l, !l.watched);
}

// The details window changed a listing (watchlist): redraw that card in place
window.onListingChanged = (listing) => {
  const i = currentRenderedListings.findIndex((l) => l.id === listing.id);
  if (i === -1) return;
  currentRenderedListings[i] = { ...currentRenderedListings[i], ...listing };
  renderListings(currentRenderedListings);
};
