/**
 * Listing details window, shared by Cards (index.html) and Table (list.html).
 *
 * openListingDetailModal(id, listing?) opens it straight away with whatever row the page already has,
 * then fills in the full record (description, price history, watchlist note) from /api/listing/:id.
 * Pages may set window.onListingChanged(listing) to re-render their own row after a watchlist change.
 *
 * Needs ui.js (escHtml, formatPrice, formatLocalDate, timeAgo, sizedPhoto, showToast, fair-price helpers).
 */

let currentModalListing = null;
let modalPhotos = [];
let modalPhotoIndex = 0;

const LISTING_MODAL_HTML = `
<dialog id="listingModal" class="listing-modal" aria-labelledby="modalListingTitle">
  <div class="modal-card">
    <div class="modal-header">
      <div class="modal-header-info">
        <div class="modal-badge-row">
          <span class="modal-badge-model" id="modalListingModel"></span>
          <span class="modal-badge-engine" id="modalListingEngine"></span>
          <span class="modal-badge-verdict" id="modalListingVerdict" hidden></span>
        </div>
        <h2 class="modal-title" id="modalListingTitle"></h2>
      </div>
      <button type="button" class="modal-btn-close" aria-label="Close" onclick="closeListingModal()">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>

    <div class="modal-body">
      <div class="modal-grid">
        <div class="modal-col-left">
          <div class="gallery">
            <div class="gallery-main">
              <img id="modalListingImg" class="gallery-img" src="" alt="" />
              <button type="button" class="gallery-nav is-prev" aria-label="Previous photo" onclick="stepModalPhoto(-1)">‹</button>
              <button type="button" class="gallery-nav is-next" aria-label="Next photo" onclick="stepModalPhoto(1)">›</button>
              <span class="gallery-count" id="modalPhotoCount"></span>
            </div>
            <div class="gallery-thumbs" id="modalThumbs"></div>
          </div>

          <div class="modal-desc-card">
            <h3 class="modal-section-heading">Description</h3>
            <div class="modal-desc-body" id="modalDescBody"></div>
          </div>
        </div>

        <div class="modal-col-right">
          <div class="modal-price-card">
            <div class="modal-price-row">
              <span class="modal-price" id="modalListingPrice"></span>
              <span id="modalPriceDrop"></span>
            </div>
            <div class="modal-fair" id="modalFairPrice"></div>
          </div>

          <div class="modal-actions-row">
            <a id="modalExternalLink" href="#" target="_blank" rel="noopener" class="btn-modal-primary">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3"/></svg>
              Open listing
            </a>
            <button type="button" id="modalWatchBtn" class="btn-modal-secondary" onclick="toggleModalWatch()"></button>
          </div>

          <div class="modal-note" id="modalNoteBox" hidden>
            <label class="modal-section-heading" for="modalNote">Your note</label>
            <textarea id="modalNote" rows="3" maxlength="2000" placeholder="e.g. called, will take 14k, papers OK"></textarea>
            <div class="modal-note-foot"><span id="modalNoteStatus"></span><button type="button" class="btn-note-save" onclick="saveModalNote()">Save note</button></div>
          </div>

          <div class="modal-specs-card">
            <h3 class="modal-section-heading">Details</h3>
            <div class="modal-specs-list" id="modalSpecsList"></div>
          </div>

          <div class="modal-price-history-card">
            <h3 class="modal-section-heading">Price history</h3>
            <div class="modal-price-history-list" id="modalPriceHistoryList"></div>
          </div>

          <div class="modal-bielik-card" id="modalBielik" hidden>
            <h3 class="modal-section-heading">Bielik AI analysis</h3>
            <p class="bielik-summary-text" id="bielikSummaryText"></p>
            <div class="bielik-badges-grid" id="bielikBadgesGrid"></div>
            <ul class="bielik-highlights-list" id="bielikHighlightsList"></ul>
            <div id="bielikCheckpointsBox" hidden>
              <div class="bielik-box-label">Check when viewing:</div>
              <ul class="bielik-checkpoints-list" id="bielikCheckpointsList"></ul>
            </div>
            <span class="bielik-subtitle" id="bielikModelSubtitle"></span>
          </div>

          <button type="button" id="modalInspectCvBtn" class="btn-modal-link">Iconic Blue heatmap (CV) →</button>
        </div>
      </div>
    </div>
  </div>
</dialog>`;

document.addEventListener('DOMContentLoaded', () => {
  document.body.insertAdjacentHTML('beforeend', LISTING_MODAL_HTML);
  const modal = document.getElementById('listingModal');
  modal.addEventListener('click', (e) => { if (e.target === modal) closeListingModal(); }); // backdrop
  modal.addEventListener('keydown', (e) => {
    if (e.target.closest('textarea')) return;
    if (e.key === 'ArrowLeft') stepModalPhoto(-1);
    if (e.key === 'ArrowRight') stepModalPhoto(1);
  });
});

function getVerdictClass(verdict) {
  const v = (verdict || '').toLowerCase();
  if (v.includes('warto') || v.includes('kupuj') || v.includes('dobr')) return 'verdict-positive';
  if (v.includes('ostrożnie') || v.includes('dopytaj') || v.includes('uwaga')) return 'verdict-warning';
  if (v.includes('błędny') || v.includes('odrzuć') || v.includes('nie')) return 'verdict-danger';
  return 'verdict-positive';
}

async function openListingDetailModal(id, listing) {
  if (!id) return;
  const modal = document.getElementById('listingModal');
  currentModalListing = listing || { id, title: 'Loading…' };
  renderListingModal(currentModalListing, null);
  if (!modal.open) modal.showModal();
  // A dialog keeps its scroll position between openings: start each listing at the top (only works once shown)
  modal.querySelectorAll('.modal-body').forEach((el) => { el.scrollTop = 0; });

  try {
    const res = await fetch(`/api/listing/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.listing && currentModalListing.id === id) {
      currentModalListing = { ...currentModalListing, ...data.listing };
      renderListingModal(currentModalListing, data.priceHistory || []);
    }
  } catch (err) {
    console.warn('[Modal] Could not load the full listing:', err);
    if (currentModalListing.id === id) {
      document.getElementById('modalPriceHistoryList').innerHTML = '<span class="modal-muted">Could not load the price history.</span>';
      if (!currentModalListing.description) setText('modalDescBody', 'Could not load the description.');
    }
  }
}

function closeListingModal() {
  const modal = document.getElementById('listingModal');
  if (modal && modal.open) modal.close();
}

// priceHistory: null while the full record is still loading
function renderListingModal(l, priceHistory) {
  setText('modalListingTitle', l.title || '');
  setText('modalListingModel', l.model || 'Unknown model');
  setText('modalListingEngine', l.engine === '2T' ? '2-stroke' : l.engine === '4T' ? '4-stroke' : '');
  document.getElementById('modalListingEngine').hidden = !l.engine;
  const verdictEl = document.getElementById('modalListingVerdict');
  verdictEl.hidden = !l.bielik_verdict;
  if (l.bielik_verdict) {
    verdictEl.textContent = l.bielik_verdict;
    verdictEl.className = `modal-badge-verdict ${getVerdictClass(l.bielik_verdict)}`;
  }

  // Photos: the stored gallery, falling back to the cover photo
  let photos = [];
  try { photos = Array.isArray(l.images) ? l.images : JSON.parse(l.images || '[]'); } catch (_) {}
  photos = photos.filter(Boolean);
  if (!photos.length && l.image) photos = [l.image];
  const samePhotos = photos.length === modalPhotos.length && photos.every((p, i) => p === modalPhotos[i]);
  if (!samePhotos) {
    modalPhotos = photos;
    modalPhotoIndex = 0;
    document.getElementById('modalThumbs').innerHTML = photos.length > 1
      ? photos.map((p, i) => `<button type="button" class="gallery-thumb" onclick="showModalPhoto(${i})" aria-label="Photo ${i + 1}"><img src="${escHtml(p)}" alt="" loading="lazy"></button>`).join('')
      : '';
    showModalPhoto(0);
  }

  // Price, drop, fair price
  setText('modalListingPrice', l.price ? formatPrice(l.price) : 'Price on request');
  document.getElementById('modalPriceDrop').innerHTML = priceDropBadge(l);
  document.getElementById('modalFairPrice').innerHTML = '';
  loadPriceGuide().then(() => {
    if (currentModalListing.id !== l.id) return;
    const fair = fairPrice(l);
    document.getElementById('modalFairPrice').innerHTML = isDealerNew(l)
      ? 'Looks <b>new from a dealer</b>, so it is not compared with used-bike prices.'
      : fair ? fairPriceSentence(l, fair) : '';
  });

  document.getElementById('modalExternalLink').href = l.url || '#';
  renderModalWatch(l);

  // Details
  const rows = [
    ['Model', l.model],
    ['Year', l.year],
    ['Engine', l.cc ? `${l.cc} cm³` : null],
    ['Category', l.category],
    ['Location', l.location],
    ['Source', l.source],
    ['First seen', l.first_seen ? `${formatLocalDateTime(l.first_seen)} (${timeAgo(l.first_seen)})` : null],
    ['Last confirmed', l.is_active === 0 ? `Gone, last seen listed ${formatLocalDateTime(l.last_seen)}` : l.last_seen ? timeAgo(l.last_seen) : null],
    ['On the market', timeOnMarket(l) ? `${l.is_active === 0 && timeOnMarket(l).once ? 'seen in one check only' : timeOnMarket(l).label}${l.is_active === 0 ? (timeOnMarket(l).fast ? ' (went fast)' : '') + (l.price ? `, last asking ${formatPrice(l.price)}` : '') : ' so far'}` : null],
    ['Iconic Blue', l.iconic_blue === 1 ? (l.iconic_blue_verified === 1 ? 'Yes (checked by you)' : 'Yes (AI)') : 'No'],
    ['Colour checked by', l.iconic_blue_model ? `${l.iconic_blue_model}${typeof l.iconic_blue_confidence === 'number' ? ` · ${Math.round(l.iconic_blue_confidence * 100)}% sure` : ''}` : null],
    ['Parts bike', l.is_parts === 1 ? 'Yes' : null],
  ].filter(([, v]) => v !== null && v !== undefined && v !== '');
  document.getElementById('modalSpecsList').innerHTML = rows.map(([k, v]) =>
    `<div class="modal-spec-item"><span class="modal-spec-label">${k}</span><span class="modal-spec-value">${escHtml(v)}</span></div>`).join('');

  // Price history, newest first
  const historyEl = document.getElementById('modalPriceHistoryList');
  if (!priceHistory) {
    historyEl.innerHTML = '<span class="modal-muted">Loading…</span>';
  } else if (priceHistory.length > 1) {
    const sorted = [...priceHistory].sort((a, b) => new Date(b.recorded_at) - new Date(a.recorded_at));
    historyEl.innerHTML = sorted.map((ph, i) => {
      const earlier = sorted[i + 1];
      const diff = earlier ? ph.price - earlier.price : 0;
      const diffHtml = diff ? ` <span class="${diff < 0 ? 'is-down' : 'is-up'}">(${diff > 0 ? '+' : ''}${diff.toLocaleString('en-GB')})</span>` : '';
      return `<div class="modal-price-history-row"><span class="modal-price-history-date">${formatLocalDate(ph.recorded_at)}</span><span class="modal-price-history-val">${formatPrice(ph.price)}${diffHtml}</span></div>`;
    }).join('');
  } else {
    historyEl.innerHTML = '<span class="modal-muted">Unchanged since first seen.</span>';
  }

  // Description
  const descEl = document.getElementById('modalDescBody');
  if (l.description && l.description.trim()) {
    descEl.innerHTML = formatDescription(l.description.trim());
  } else {
    descEl.innerHTML = `<span class="modal-muted">${priceHistory ? 'No description saved yet; it is fetched on the next scrape.' : 'Loading…'}</span>`;
  }

  let analysis = null;
  try { analysis = l.bielik_analysis ? JSON.parse(l.bielik_analysis) : null; } catch (_) {}
  renderModalBielik(analysis);

  document.getElementById('modalInspectCvBtn').onclick = () => {
    window.lastOpenedListingModalId = l.id; // cv-heatmap.js reopens this listing when its window closes
    closeListingModal();
    if (window.cvHeatmapEngine) window.cvHeatmapEngine.openModal(l);
  };
}

function showModalPhoto(i) {
  const img = document.getElementById('modalListingImg');
  const total = modalPhotos.length;
  document.querySelectorAll('#listingModal .gallery-nav').forEach((b) => { b.hidden = total < 2; });
  if (!total) {
    img.removeAttribute('src');
    img.alt = 'No photo';
    setText('modalPhotoCount', '');
    return;
  }
  modalPhotoIndex = (i + total) % total;
  img.src = sizedPhoto(modalPhotos[modalPhotoIndex]);
  img.alt = `Photo ${modalPhotoIndex + 1} of ${total}`;
  setText('modalPhotoCount', total > 1 ? `${modalPhotoIndex + 1} / ${total}` : '');
  document.querySelectorAll('#modalThumbs .gallery-thumb').forEach((t, n) => t.classList.toggle('is-active', n === modalPhotoIndex));
  const active = document.querySelector('#modalThumbs .gallery-thumb.is-active');
  if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function stepModalPhoto(step) {
  if (modalPhotos.length > 1) showModalPhoto(modalPhotoIndex + step);
}

// Escaped text with readable breaks and tappable phone numbers. OLX descriptions arrive as one line,
// so bullets ("•") and "___" separators become line breaks.
function formatDescription(text) {
  return escHtml(text)
    .replace(/\s*(?:•|_{3,})\s*/g, '<br>• ')
    .replace(/^<br>• /, '• ')
    .replace(/(\+?48[\s-]?)?\b(\d{3})[\s-]?(\d{3})[\s-]?(\d{3})\b/g, (m, cc, a, b, c) =>
      `<a href="tel:+48${a}${b}${c}">${m}</a>`);
}

// ── Watchlist ──

function renderModalWatch(l) {
  const btn = document.getElementById('modalWatchBtn');
  btn.innerHTML = l.watched
    ? '★ On your watchlist'
    : '☆ Add to watchlist';
  btn.classList.toggle('is-watched', !!l.watched);
  document.getElementById('modalNoteBox').hidden = !l.watched;
  const note = document.getElementById('modalNote');
  if (document.activeElement !== note) note.value = l.watch_note || '';
  setText('modalNoteStatus', '');
}

async function toggleModalWatch() {
  const l = currentModalListing;
  if (!l) return;
  const updated = await setWatched(l, !l.watched);
  if (updated && currentModalListing.id === l.id) {
    currentModalListing = { ...currentModalListing, ...updated };
    renderModalWatch(currentModalListing);
    if (currentModalListing.watched) document.getElementById('modalNote').focus();
  }
}

async function saveModalNote() {
  const l = currentModalListing;
  const note = document.getElementById('modalNote').value.trim();
  setText('modalNoteStatus', 'Saving…');
  const updated = await setWatched(l, true, note);
  if (updated) {
    currentModalListing = { ...currentModalListing, ...updated };
    setText('modalNoteStatus', 'Saved');
  } else {
    setText('modalNoteStatus', 'Not saved');
  }
}

// Shared with the card star: returns { watched, watch_note } or null on failure
async function setWatched(listing, watched, note) {
  try {
    const body = watched ? { id: listing.id, ...(note !== undefined ? { note } : {}) } : { id: listing.id, remove: true };
    const res = await fetch('/api/watchlist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const updated = { watched: data.watched ? 1 : 0, watch_note: data.watched ? (note !== undefined ? note : listing.watch_note) : null };
    Object.assign(listing, updated);
    if (typeof window.onListingChanged === 'function') window.onListingChanged(listing);
    return updated;
  } catch (err) {
    showToast(`Watchlist not updated: ${err.message}`, 'error');
    return null;
  }
}

// ── Bielik (results saved by the local analysis job; it cannot run from the hosted site) ──

function renderModalBielik(a) {
  const box = document.getElementById('modalBielik');
  box.hidden = !a;
  if (!a) return;
  setText('bielikSummaryText', a.summary || '');
  const pill = (text, tone = 'feature-neutral') => `<span class="bielik-pill-feature ${tone}">${escHtml(text)}</span>`;
  const badges = [];
  if (a.generation_name) badges.push(pill(a.generation_name, 'feature-positive'));
  if (a.factory_consistency) {
    const warn = /niezgodn|anomali/i.test(a.factory_consistency);
    badges.push(pill(a.factory_consistency, warn ? 'feature-warning' : 'feature-neutral'));
  }
  if (a.has_kayaba_sss === true) badges.push(pill('Kayaba SSS', 'feature-positive'));
  if (a.has_aluminum_frame === true) badges.push(pill('Aluminium frame', 'feature-positive'));
  const hours = a.mileage_total || a.total_hours;
  if (hours) badges.push(pill(`Hours/mileage: ${hours}`));
  const rebuilt = a.mileage_since_rebuild || a.hours_since_rebuild;
  if (rebuilt) badges.push(pill(`Since rebuild: ${rebuilt}`, 'feature-positive'));
  if (a.is_registered === true) badges.push(pill('Registered', 'feature-positive'));
  document.getElementById('bielikBadgesGrid').innerHTML = badges.join('');
  document.getElementById('bielikHighlightsList').innerHTML = (a.highlights || []).map((h) => `<li>${escHtml(h)}</li>`).join('');
  const checks = a.buyer_checkpoints || [];
  document.getElementById('bielikCheckpointsBox').hidden = !checks.length;
  document.getElementById('bielikCheckpointsList').innerHTML = checks.map((c) => `<li>${escHtml(c)}</li>`).join('');
  setText('bielikModelSubtitle', [a.model_used, a.analyzed_at ? formatLocalDate(a.analyzed_at) : null].filter(Boolean).join(' · '));
}

window.openListingDetailModal = openListingDetailModal;
window.closeListingModal = closeListingModal;
