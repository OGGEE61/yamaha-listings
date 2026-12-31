console.log("[DEBUG] scraper.js started");

/**
 * YZ250 2-Stroke Listing Scraper
 * 
 * Scrapes OLX.pl for Yamaha YZ250 2-stroke listings.
 * Critically filters OUT any YZ250F (4-stroke) results.
 */

const cheerio = require('cheerio');
const { checkListingActive } = require('./active_checker');
const { announceNewListings, announceCheaperWatched } = require('./discord');
const { execFileSync } = require('child_process');
const { matchModel, displacementFor, describe } = require('../models/registry');

// ──────────────────────────────────────────────
// FILTER LOGIC
// ──────────────────────────────────────────────

function determineYamahaModel(title, description = '') {
  if (!title) return null;
  // Sellers append SEO tag spam like "(nie sx sxf tc fc kx ...)"; drop it so it doesn't count as competing brands
  const fold = x => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const t = fold(title)
    .replace(/\(\s*nie\b[^)]*(\)|$)/g, ' ')
    // brackets stuffed with 2+ bare model codes are SEO tag spam too, e.g. "( yz kx sx rm exc)"
    .replace(/\([^)]*\)/g, m => (m.match(/\b(sx|sxf|exc|excf|rm|rmz|kx|kxf|cr|crf|tc|te|tx|mc|mcf|fc|ec|ecf|xc|fe|wr|yzf|yz)\b/g) || []).length >= 2 ? ' ' : m)
    .replace(/\s+/g, ' ').trim();
  const d = fold(description).replace(/\s+/g, ' ').trim().substring(0, 400); // Only check the first 400 chars of desc

  const hasYamaha = /\byamaha\b/.test(t);
  
  // 1. Aggressively filter out tag spam and competing brands
  const competingBrands = ['ktm', 'honda', 'suzuki', 'kawasaki', 'husqvarna', 'gasgas', 'beta', 'aprilia', 'sherco', 'derbi', 'rieju', 'keeway', 'peugeot', 'motorhispania', 'tm', 'husaberg', 'bmw', 'triumph', 'ducati',
    'fantic', 'stark', 'ossa', 'montesa', 'mondial', 'cfmoto', 'benelli', 'romet', 'junak', 'zipp', 'barton', 'kymco', 'piaggio', 'vespa', 'harley', 'royal enfield',
    // brands that surface through the short DT/XT/TT/IT vintage tokens (Kayo TT 140, Moto Guzzi V85 TT, Jawa DT 500)
    'jawa', 'kayo', 'mrf', 'guzzi', 'loncin', 'zongshen'];
  
  const firstWord = t.split(' ')[0];
  if (competingBrands.includes(firstWord)) {
      return null; // Actual bike is likely a competing brand
  }

  let brandCount = hasYamaha ? 1 : 0;
  for (const b of competingBrands) {
    if (new RegExp('\\b' + b + '\\b', 'i').test(t)) brandCount++;
  }
  
  if (brandCount >= 2) return null; // Tag spam (mentions multiple brands)
  if (brandCount === 1 && !hasYamaha) return null; // Mentions only a competing brand
  
  // Reject typical competing models
  if (/\b(sx|sxf|exc|rm|rmz|kx|kxf|cr|crf|tc|te|tx|senda|rr|mh10)\b/i.test(t)) {
      return null;
  }

  const model = matchModel(t, d);
  return model ? model.name : null;
}

// Bikes sold for spares ("na części", donor bike, breaker) or part-only ads ("Plastiki Yamaha YZ"),
// which we want to rank last. Titles are short and deliberate, so the whole phrase list applies there. Descriptions
// are long and chatty ("stare części do wglądu", "części do kupienia osobno" on a complete bike), so only the
// phrases that unambiguously say "this bike is being sold for spares" count, and a leading "nie" negates them.
function detectParts(title, desc = '') {
  const fold = x => (x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');
  const t = fold(title).replace(/\s+/g, ' ').trim();
  const d = fold(desc).replace(/\s+/g, ' ').trim().substring(0, 500);
  const notNegated = '(?<!\\bnie )(?<!\\bnie na )(?<!\\bnie jest )(?<!\\bnie nadaje sie )';
  const titlePhrases = new RegExp(notNegated + '\\b(na (czesci|czesc)|dawca|do rozbiorki|rozbiorka|szrot|czesci zamienne|tylko czesci|czesci do)\\b');
  const descPhrases  = new RegExp(notNegated + '\\b(sprzedam na (czesci|czesc)|na (czesci|czesc) (sprzedam|sprzedaje)|motocykl na (czesci|czesc)|dawca|do rozbiorki|szrot)\\b');
  const partOnly = /^(yamaha )?(plastiki|owiewki|rama|silnik|cylinder|tlok|wahacz|amortyzator|lagi|zawieszenie|zbiornik|blotnik|felgi?|kolo|kola|naklejki|zestaw)\b/;
  return titlePhrases.test(t) || partOnly.test(t) || descPhrases.test(d);
}

// Model year from the title, then the description: "2019", or a two-digit "22r". Newest plausible year wins
// over nothing, but the first match is kept so "2005 (jak 2019)" stays 2005.
function extractYear(title, desc = '') {
  const max = new Date().getFullYear() + 1;
  for (const text of [title, (desc || '').substring(0, 500)]) {
    const t = (text || '').toLowerCase();
    const full = t.match(/(?<![\d.,])(19[6-9]\d|20[0-3]\d)(?![\d])(?!\s?(?:cc|ccm|km|mth|zl|zł|kw))/);
    if (full && +full[1] <= max) return +full[1];
    const short = t.match(/(?<![\d.,])(\d{2})\s?r\b(?!\w)/);
    if (short) { const y = +short[1] + (+short[1] <= max - 2000 ? 2000 : 1900); if (y >= 1965 && y <= max) return y; }
  }
  return null;
}

function extractCC(title, desc, model) {
  const known = displacementFor(model);
  if (known) return known;

  const t = title.toLowerCase();
  const match = t.match(/\b(50|80|85|125|175|200|225|250|350|400|426|450|500|600|650|660|700)[a-z]*\b/);
  if (match) return parseInt(match[1], 10);
  
  return 0;
}

// engine (2T/4T) and category (Motocross, Enduro, ...) come from the model registry; vintage resolves per sub-family
function modelTraits(title, model) {
  const { engine, category } = describe(model, title);
  return { engine, category };
}

// Safety cap on pagination per search query
const MAX_PAGES_PER_QUERY = 8;
// New listings need a detail-page visit (~8s each). Cap per run so a backlog can't blow the job timeout;
// anything over the cap is simply picked up by the next run.
const MAX_NEW_DETAILS_PER_RUN = 60;
const MAX_DETAIL_RETRIES_PER_RUN = 5; // known listings saved without a description get their detail page fetched again

// The CI job is killed at 30 min and nothing is synced if that happens, so every slow phase watches
// a shared wall-clock budget and hands leftovers (details, liveness checks, colour checks) to the next run.
const RUN_STARTED = Date.now();
const RUN_BUDGET_MS = (parseFloat(process.env.RUN_BUDGET_MINUTES) || 25) * 60 * 1000;
const pastBudget = (fraction = 1) => Date.now() - RUN_STARTED > RUN_BUDGET_MS * fraction;
const DETAILS_BUDGET = 0.6;   // new-listing detail pages stop here, leaving room for liveness checks + sync
const LIVENESS_BUDGET = 0.75; // "is it gone?" checks stop here, then sync runs

const SOURCES = {
  olx: {
    name: 'OLX.pl',
    baseUrl: 'https://www.olx.pl',
    searchUrls: [
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-yz-250/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-yz250/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/cross/q-yz-250/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-wr-250/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-wr250/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-wr-250x/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-wr-250-x/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-wr-450/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-wr450/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-dt/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-xt/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-tt/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-it/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-tenere-700/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-t7/',
      'https://www.olx.pl/motoryzacja/motocykle-skutery/q-yamaha-xj6/'
    ],
    scrape: scrapeOLX
  },
  autoplac: {
    name: 'Autoplac',
    baseUrl: 'https://autoplac.pl',
    searchUrls: [
      'https://autoplac.pl/oferty/motocykle/yamaha'
    ],
    scrape: scrapeAutoplac
  }
};

// ──────────────────────────────────────────────
// PUPPETEER FETCHER (Bypasses Datadome JS Challenge)
// ──────────────────────────────────────────────
function fetchWithPuppeteer(url) {
  try {
    const scriptPath = require('path').join(__dirname, 'puppeteer_fetcher.js');
    
    // Call the puppeteer script. Arguments go straight to the process (no shell), so a URL can never be interpreted as a command
    const html = execFileSync(process.execPath, [scriptPath, url], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 10, // 10MB buffer for large HTML
      timeout: 90000 // a hung browser must not eat the whole run budget
    });

    if (html.includes('datadome') || html.includes('Just a moment...') || html.includes('px-captcha')) {
      throw new Error('BOT PROTECTION DETECTED');
    }

    return html;
  } catch (err) {
    console.error(`Puppeteer fetch error for ${url}:`, err.message);
    if (err.message.includes('BOT PROTECTION')) {
      console.error('[WARNING] Scraper was blocked by bot protection. Skipping this URL to protect database.');
      return null;
    }
    return null;
  }
}

// ──────────────────────────────────────────────
// OLX SCRAPER
// ──────────────────────────────────────────────


// OLX's JSON-LD names only the district for big cities ("Bemowo"), so searching "Warszawa" missed them.
// The page's prerendered state has the full place: build "Warszawa, Bemowo" from it, keyed by listing URL.
function olxPlaces(html) {
  const places = new Map();
  const m = html.match(/window\.__PRERENDERED_STATE__\s*=\s*("(?:[^"\\]|\\.)*")/);
  if (!m) return places;
  try {
    const ads = JSON.parse(JSON.parse(m[1]))?.listing?.listing?.ads || [];
    for (const ad of ads) {
      const loc = ad.location || {};
      if (!ad.url || !loc.cityName) continue;
      places.set(ad.url.split('?')[0], loc.districtName ? `${loc.cityName}, ${loc.districtName}` : loc.cityName);
    }
  } catch (err) {
    console.warn('[OLX] Could not read places from the page state:', err.message);
  }
  return places;
}

async function scrapeOLX(pageNum = 1, searchUrl) {
  const url = pageNum === 1
    ? searchUrl
    : `${searchUrl}?page=${pageNum}`;

  const html = fetchWithPuppeteer(url);
  if (!html) {
    console.error(`[OLX] Failed to fetch page ${pageNum}`);
    return { listings: [], hasMore: false };
  }

  const listings = [];
  let hasMore = false;
  const placeByUrl = olxPlaces(html);

  // ── Parse JSON-LD schema (most reliable) ──
  const jsonLdRegex = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = jsonLdRegex.exec(html)) !== null) {
    try {
      const data = JSON.parse(match[1]);
      if (data['@type'] === 'Product' && data.offers && data.offers.offers) {
        for (const offer of data.offers.offers) {
          const title = cleanTitle(offer.name);
          const modelName = determineYamahaModel(title);
          if (!modelName) continue;

          const cleanUrl = offer.url ? offer.url.split('?')[0] : '';
          const location = placeByUrl.get(cleanUrl) || (offer.areaServed ? (offer.areaServed.name || '') : '');

          listings.push({
            id: cleanUrl ? cleanUrl.split('/').filter(Boolean).pop() : null,
            title,
            is_parts: detectParts(title) ? 1 : undefined,
            year: extractYear(title),
            model: modelName,
            ...modelTraits(title, modelName),
            cc: extractCC(title, '', modelName),
            price: offer.price || null,
            currency: offer.priceCurrency || 'PLN',
            location,
            url: offer.url || '',
            image: realPhoto(offer.image && offer.image[0]),
            source: 'OLX.pl',
            searchUrl: searchUrl,
            scrapedAt: new Date().toISOString(),
            validUntil: offer.priceValidUntil || null,
          });
        }
      }
    } catch (_) {}
  }

  // ── Parse HTML ──
  const $ = cheerio.load(html);
  const seen = new Set(listings.map(l => l.url));

  $('[data-testid="l-card"]').each((_, el) => {
    const $el = $(el);
    // OLX renamed the title element over time; accept the current and previous markup, then any <h4>
    const title = cardTitle($, $el);
    const modelName = determineYamahaModel(title);
    if (!modelName) return;

    let href = $el.find('a[href]').first().attr('href') || '';
    if (href && !href.startsWith('http')) href = SOURCES.olx.baseUrl + href;
    href = href.split('?')[0];
    // OLX search also surfaces otomoto.pl cross-posts; we only track OLX offers
    if (!href.includes('olx.pl/d/oferta/')) return;
    if (seen.has(href)) return;

    const priceText = $el.find('[data-testid="ad-price"]').text().trim();
    const price = parsePrice(priceText);
    const location = $el.find('[data-testid="location-date"]').text().trim().split('-')[0].trim();
    const img = realPhoto($el.find('img').first().attr('src'));

    seen.add(href);
    listings.push({
      id: href.split('/').filter(Boolean).pop(),
      title,
      is_parts: detectParts(title) ? 1 : undefined,
      year: extractYear(title),
      model: modelName,
      ...modelTraits(title, modelName),
      cc: extractCC(title, '', modelName),
      price,
      currency: 'PLN',
      location,
      url: href,
      image: img,
      source: 'OLX.pl',
      searchUrl: searchUrl,
      scrapedAt: new Date().toISOString(),
      validUntil: null,
    });
  });

  // OLX links the next page as ".../?page=N"; the old pagination-forward element no longer exists.
  hasMore = $(`a[href*="page=${pageNum + 1}"]`).length > 0 ||
            $('[data-testid="pagination-forward"]').length > 0 ||
            $('a[data-cy="pagination-forward"]').length > 0;

  // Filter listings based on title alone first, to save requests
  const preliminaryListings = listings.filter(l => determineYamahaModel(l.title, ''));
  console.log(`[OLX] Page ${pageNum}: found ${preliminaryListings.length} preliminary matches`);
  return { listings: preliminaryListings, hasMore };
}

// ──────────────────────────────────────────────
// AUTOPLAC SCRAPER
// ──────────────────────────────────────────────

async function scrapeAutoplac(pageNum = 1, searchUrl) {
  const url = pageNum === 1
    ? searchUrl
    : `${searchUrl}?page=${pageNum}`;

  const html = fetchWithPuppeteer(url);
  if (!html) {
    console.error(`[Autoplac] Failed to fetch page ${pageNum}`);
    return { listings: [], hasMore: false };
  }

  const listings = [];
  let hasMore = false;
  const $ = cheerio.load(html);
  const seen = new Set();
  
  $('a[href*="/oferta/"]').each((_, el) => {
    const $el = $(el);
    const href = $el.attr('href');
    if (!href) return;
    
    const title = $el.find('h2, h3, [class*="title"]').first().text().trim();
    if (!title) return;
    
    const modelName = determineYamahaModel(title);
    if (!modelName) return;

    let fullUrl = href.startsWith('http') ? href : 'https://autoplac.pl' + href;
    fullUrl = fullUrl.split('?')[0];
    if (seen.has(fullUrl)) return;
    seen.add(fullUrl);

    const id = fullUrl.split('/').filter(Boolean).pop();
    
    const priceText = $el.find('[class*="price"]').first().text().trim();
    const price = parsePrice(priceText);
    
    const img = $el.find('img').first().attr('src') || null;
    
    listings.push({
      id,
      title,
      model: modelName,
      ...modelTraits(title, modelName),
      cc: extractCC(title, '', modelName),
      price,
      currency: 'PLN',
      location: '',
      url: fullUrl,
      image: img,
      source: 'Autoplac',
      searchUrl: searchUrl,
      scrapedAt: new Date().toISOString(),
      validUntil: null,
    });
  });

  hasMore = html.includes(`page=${pageNum + 1}`);

  const preliminaryListings = listings.filter(l => determineYamahaModel(l.title, ''));
  console.log(`[Autoplac] Page ${pageNum}: found ${preliminaryListings.length} preliminary matches`);
  return { listings: preliminaryListings, hasMore };
}

// OLX (emotion) injects an inline <style>.css-xxx{...}</style> inside the title element, so a plain .text()
// returns CSS followed by the real title. Read the heading's own text nodes and drop any leftover rule blocks.
function cardTitle($, $el) {
  const $t = $el.find('[data-testid="ad-card-title"], [data-testid="ad-title"]').first();
  const $h = $t.find('h1, h2, h3, h4, h5, h6').first();
  const $src = ($h.length ? $h : $t.length ? $t : $el.find('h4').first()).clone();
  $src.find('style, script').remove();
  return cleanTitle($src.text());
}

function cleanTitle(text) {
  // Splitting on the rules keeps the title as the first real segment; the wrapper also holds
  // "30 900 zł" / "do negocjacji" in the segments that follow.
  const parts = (text || '').split(/\.css-[\w-]+[^{}]*\{[^}]*\}/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return parts[0] || '';
}

// OLX lazy-loads card photos: until they scroll into view the <img> src is a relative
// "/app/static/media/no_thumbnail.*.svg" placeholder, which is a broken image on our own origin.
// Cards that did load point at a tiny rendition (".../image;s=216x152;q=50"); without the suffix the CDN serves its standard size, and public/ui.js picks the display size from there.
function realPhoto(src) {
  if (!src || !/^https?:\/\//.test(src) || /no_thumbnail|placeholder/.test(src)) return null;
  return src.replace(/;s=[^/]*$/, '');
}

async function fetchDetails(url) {
  const html = fetchWithPuppeteer(url);
  if (!html) return { desc: '', image: null, images: [] };
  const $ = cheerio.load(html);
  
  let desc = '';
  let image = null;
  let images = [];

  // Try JSON-LD for description and image
  const jsonLdRegex = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = jsonLdRegex.exec(html)) !== null) {
    try {
      const data = JSON.parse(match[1]);
      if (data.description) desc = data.description;
      if (!image && data.image) {
        if (Array.isArray(data.image) && data.image.length > 0) image = data.image[0];
        else if (typeof data.image === 'string') image = data.image;
      }
      if (!images.length && data.image) {
        images = (Array.isArray(data.image) ? data.image : [data.image])
          .filter(u => typeof u === 'string' && u.startsWith('http'));
      }
    } catch(e) {}
  }
  
  // Try meta tag if JSON-LD fails
  if (!desc) {
    desc = $('meta[name="description"]').attr('content') || '';
  }
  
  // Try div if meta tag fails
  if (!desc) {
    desc = $('div[data-cy="ad_description"] > div').text().trim();
  }
  
  // Fallback to og:image if JSON-LD had no image
  if (!image) {
    const ogImg = $('meta[property="og:image"]').attr('content');
    if (ogImg && !ogImg.includes('fb-image') && !ogImg.includes('placeholder')) {
      image = ogImg;
    }
  }

  // Fallback to gallery / photo HTML
  if (!image) {
    const galleryImg = $('img[src*="apollo.olxcdn.com"]').first().attr('src');
    if (galleryImg) image = galleryImg;
  }
  
  if (!images.length && image) images = [image];
  return { desc, image, images };
}

function parsePrice(text) {
  if (!text) return null;
  const firstPart = text.split(/zł|pln|\n/i)[0];
  const cleaned = firstPart.replace(/[^\d]/g, '');
  const num = parseInt(cleaned, 10);
  return isNaN(num) ? null : num;
}

// ──────────────────────────────────────────────
// MAIN SCRAPE FUNCTION
// ──────────────────────────────────────────────

async function scrapeAll() {
  console.log('[Scraper] Starting scrape run...');
  const allListings = [];
  
  for (const [key, source] of Object.entries(SOURCES)) {
    console.log(`[Scraper] Scraping ${source.name}...`);
    
    // Iterate over all search URLs for this source
    for (const searchUrl of source.searchUrls) {
      console.log(`[Scraper] Using query: ${searchUrl}`);
      let page = 1;
      let hasMore = true;

      while (hasMore && page <= MAX_PAGES_PER_QUERY) {
        const { listings, hasMore: more } = await source.scrape(page, searchUrl);
        allListings.push(...listings);
        hasMore = more;
        page++;
        
        if (hasMore) {
          // Break it down into smaller pieces: take a longer 10-second pause every 5 pages
          if (page % 5 === 0) {
            console.log(`[Scraper] Reached page ${page}, taking a longer 10s break to avoid bot protection...`);
            await delay(10000);
          } else {
            await delay(2000);
          }
        }
      }
    }
  }

  const seen = new Set();
  let unique = allListings.filter(l => {
    if (!l.url || seen.has(l.url)) return false;
    seen.add(l.url);
    return true;
  });

  // Blacklisted / rejected listings (kept in D1) are never fetched or kept
  const { ids: rejectedIds, urls: rejectedUrls } = await fetchRejected();

  // Listings already in D1 passed verification before; don't reopen their detail pages every run
  const knownById = new Map((await fetchActiveListings()).map(l => [l.id, l]));
  const knownIds = new Set(knownById.keys());

  console.log(`[Scraper] Found ${unique.length} unique candidates (${rejectedUrls.size} permanently blacklisted, ${knownIds.size} already known). Verifying new ones...`);
  const verifiedListings = [];
  let newDetailCount = 0;
  let deferred = 0;
  let healedDetails = 0;
  
  for (const listing of unique) {
    const id = listing.id || listing.url.split('/').filter(Boolean).pop();
    if (rejectedIds.has(id) || rejectedUrls.has(listing.url)) {
      console.log(`[Scraper] ⏭️ Skipping permanently blacklisted listing: ${listing.url}`);
      continue;
    }

    if (knownIds.has(id)) {
      const known = knownById.get(id);
      // The detail page failed when we first saw it (OLX hiccup), so the row was saved from the search card alone,
      // without description or gallery. Try it again; the sync keeps existing values when these come back empty.
      if (!known.description && healedDetails < MAX_DETAIL_RETRIES_PER_RUN && !pastBudget(DETAILS_BUDGET)) {
        healedDetails++;
        const details = await fetchDetails(listing.url);
        if (details.desc) {
          listing.description = details.desc;
          listing.is_parts = detectParts(listing.title, details.desc) ? 1 : 0;
          listing.year = extractYear(listing.title, details.desc) || listing.year || null;
        }
        if (details.images && details.images.length) listing.images = details.images.slice(0, 8);
        if (!listing.image) listing.image = realPhoto(details.image) || null;
        console.log(`[Scraper] Retried details for ${listing.title.substring(0, 40)}: ${details.desc ? 'description found' : 'still no description'}`);
        await delay(500);
      }
      // Heal rows an earlier run saved with a thumbnail or placeholder photo: upgrade it, else fall back to the first gallery image
      if (!listing.image) {
        let gallery = known.images;
        if (typeof gallery === 'string') { try { gallery = JSON.parse(gallery); } catch (_) { gallery = []; } }
        listing.image = realPhoto(known.image) || (gallery || []).map(realPhoto).find(Boolean) || null;
      }
      verifiedListings.push(listing);
      continue;
    }

    if (++newDetailCount > MAX_NEW_DETAILS_PER_RUN || pastBudget(DETAILS_BUDGET)) {
      deferred++;
      continue;
    }

    console.log(`[Scraper] Checking details for: ${listing.title.substring(0, 40)}...`);
    const details = await fetchDetails(listing.url);
    if (details.images && details.images.length) {
      listing.images = details.images.slice(0, 8);
    }
    listing.image = realPhoto(details.image) || realPhoto(listing.image) || (listing.images || []).map(realPhoto).find(Boolean) || null;
    if (details.desc) {
      listing.description = details.desc;
    }
    const finalModel = determineYamahaModel(listing.title, details.desc);
    if (finalModel) {
      listing.model = finalModel;
      Object.assign(listing, modelTraits(listing.title, finalModel));
      listing.cc = extractCC(listing.title, details.desc, finalModel);
      listing.is_parts = detectParts(listing.title, details.desc) ? 1 : 0;
      listing.year = extractYear(listing.title, details.desc) || listing.year || null;
      verifiedListings.push(listing);
    } else {
      console.log(`[Scraper] ❌ REJECTED based on description: ${listing.url}`);
    }
    await delay(500); // Politeness delay between fetching items
  }

  if (deferred) console.log(`[Scraper] ${deferred} new listings deferred to the next run (per-run detail cap / time budget)`);
  console.log(`[Scraper] Done. Total VERIFIED Yamaha listings: ${verifiedListings.length}`);
  return verifiedListings;
}

const WORKER_URL = process.env.WORKER_URL || 'https://yamaha-listings.maxgustaw.workers.dev';

// Everything currently marked active in D1 (public read endpoint). D1 bills rows read, so this is fetched once
// per run and shared by the "already known?" check and the "missing from the run" check.
let activeListingsPromise = null;
function fetchActiveListings() {
  if (!activeListingsPromise) {
    activeListingsPromise = (async () => {
      try {
        const all = [];
        for (let offset = 0; ; offset += 500) { // the API returns at most 500 rows per page
          const res = await fetch(`${WORKER_URL}/api/listings?limit=500&offset=${offset}&sort=newest&source=${encodeURIComponent('OLX.pl')}`, { headers: { 'x-sync-secret': process.env.ADMIN_SYNC_SECRET || '' } });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const page = (await res.json()).listings || [];
          all.push(...page);
          if (page.length < 500) return all;
        }
      } catch (err) {
        console.warn('[Scraper] Could not load active listings from D1:', err.message);
        activeListingsPromise = null; // allow a retry rather than caching the failure
        return [];
      }
    })();
  }
  return activeListingsPromise;
}

// Rejected listings live in D1; the sync skips them too, this only saves fetching their detail pages.
async function fetchRejected() {
  try {
    const res = await fetch(`${WORKER_URL}/api/rejected-listings`, { headers: { 'x-sync-secret': process.env.ADMIN_SYNC_SECRET || '' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = await res.json();
    return { ids: new Set(rows.map(r => r.id)), urls: new Set(rows.map(r => r.url).filter(Boolean)) };
  } catch (err) {
    console.warn('[Scraper] Could not load the blacklist from D1:', err.message);
    return { ids: new Set(), urls: new Set() };
  }
}

// A listing that is missing from a run is NOT necessarily gone (it may just have slid to a later
// search page). Only deactivate when the live page itself confirms the offer was removed.
// Listings first seen in the last 3 days go first, every run: a bike that sells within hours ("zeszło na pniu")
// is marked gone on the next run, so its time on the market is accurate. The rest go oldest-confirmed first: a
// listing confirmed live gets last_seen bumped by the sync, so it moves to the back and every one gets its turn.
const YOUNG_LISTING_MS = 3 * 24 * 3600 * 1000;
function confirmGone(missing, cap = 40) {
  const gone = [];
  const live = [];
  const young = (l) => (l.first_seen && Date.now() - Date.parse(l.first_seen) < YOUNG_LISTING_MS ? 1 : 0);
  const queue = [...missing].sort((a, b) =>
    young(b) - young(a) || String(a.last_seen || '').localeCompare(String(b.last_seen || '')));
  let checked = 0;
  for (const { url } of queue.slice(0, cap)) {
    if (pastBudget(LIVENESS_BUDGET)) { console.log('[Scraper] Time budget reached; remaining liveness checks wait for the next run'); break; }
    const r = checkListingActive(url);
    checked++;
    console.log(`[Scraper] Liveness check (${r.isActive === true ? 'LIVE' : r.isActive === false ? 'GONE' : 'unknown'}): ${url}`);
    if (r.isActive === false) gone.push(url);
    if (r.isActive === true) live.push(url);
  }
  if (queue.length > checked) console.log(`[Scraper] ${queue.length - checked} more missing listings will be checked next run`);
  return { gone, live };
}

// OLX deletes a listing's old photo files when the seller re-uploads, and answers 404 with a grey placeholder.
// A listing that no longer shows up in search results never gets its new photo from the search cards, so look
// for dead photo URLs among the stored ones and fetch the current photos from the listing page.
const MAX_PHOTO_REFRESH_PER_RUN = 15;

async function photoIsGone(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
    await res.body?.cancel();
    return res.status === 404 || res.status === 410;
  } catch (_) {
    return false; // network trouble says nothing about the photo
  }
}

async function refreshBrokenPhotos(seenUrls = new Set()) {
  // Listings seen in this run already had their photo replaced by the sync
  const candidates = (await fetchActiveListings()).filter(l => l.image && l.url && !seenUrls.has(l.url));
  const gone = [];
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < candidates.length) {
      const l = candidates[next++];
      if (await photoIsGone(l.image)) gone.push(l);
    }
  }));
  if (!gone.length) return { broken: 0, refreshed: 0 };

  const updates = [];
  for (const l of gone.slice(0, MAX_PHOTO_REFRESH_PER_RUN)) {
    if (pastBudget(LIVENESS_BUDGET)) break;
    const details = await fetchDetails(l.url);
    // Only real listing photos: a removed offer's page falls back to OLX's own artwork
    const photo = u => { const p = realPhoto(u); return p && /olxcdn\.com[^/]*\/v1\/files\//.test(p) ? p : null; };
    const image = photo(details.image);
    if (!image || image === realPhoto(l.image)) continue;
    updates.push({ id: l.id, image, images: (details.images || []).map(photo).filter(Boolean).slice(0, 8) });
    await delay(500);
  }
  console.log(`[Photos] ${gone.length} stored photo(s) are gone from OLX; refreshing ${updates.length} (cap ${MAX_PHOTO_REFRESH_PER_RUN}/run)`);
  if (!updates.length) return { broken: gone.length, refreshed: 0 };

  const secret = process.env.ADMIN_SYNC_SECRET;
  if (!secret) throw new Error('ADMIN_SYNC_SECRET env var is required to refresh photos');
  const res = await fetch(`${WORKER_URL}/api/refresh-images`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-sync-secret': secret },
    body: JSON.stringify({ updates }),
  });
  if (!res.ok) throw new Error(`Photo refresh failed: HTTP ${res.status}`);
  return { broken: gone.length, refreshed: updates.length };
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function syncListingsToD1(listings, runStats, inactiveUrls = [], confirmedUrls = []) {
  const workerUrl = process.env.WORKER_URL || 'https://yamaha-listings.maxgustaw.workers.dev';
  const secret = process.env.ADMIN_SYNC_SECRET;
  if (!secret) throw new Error('ADMIN_SYNC_SECRET env var is required for D1 sync');

  console.log(`[D1 Sync] Syncing ${listings.length} listings to Cloudflare D1 via ${workerUrl}/api/sync-listings...`);
  const nodeFetch = global.fetch || require('node-fetch');
  const res = await nodeFetch(`${workerUrl}/api/sync-listings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-sync-secret': secret,
    },
    body: JSON.stringify({
      // The Worker reads snake_case column names; the scraper builds these two in camelCase
      listings: listings.map(l => ({ ...l, search_url: l.searchUrl || null, valid_until: l.validUntil || null })),
      run: runStats,
      inactiveUrls,
      confirmedUrls,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error(`[D1 Sync] Error response: ${text}`);
    throw new Error(`D1 sync failed: HTTP ${res.status}`);
  }
  const result = await res.json();
  console.log('[D1 Sync] Cloudflare D1 updated successfully:', result);
  return result;
}

module.exports = { scrapeAll, determineYamahaModel, detectParts, cleanTitle, extractYear, extractCC, modelTraits, syncListingsToD1, __test: { scrapeOLX, fetchDetails, photoIsGone, refreshBrokenPhotos, confirmGone, olxPlaces } };

if (require.main === module) {
  (async () => {
    try {
      const startedAt = new Date().toISOString();
      console.log(`[CLI] Scrape run started at ${startedAt}`);

      const listings = await scrapeAll();

      const olxUrls = listings.filter(l => l.source === 'OLX.pl').map(l => l.url);
      let inactiveUrls = [];
      let confirmedUrls = [];
      // Only trust "missing" signals after a healthy run (a blocked/partial scrape finds very little)
      if (listings.length >= 30) {
        const seen = new Set(olxUrls);
        const missing = (await fetchActiveListings()).filter(l => l.url && !seen.has(l.url));
        console.log(`[CLI] ${missing.length} active listings not seen in this run; confirming on OLX...`);
        ({ gone: inactiveUrls, live: confirmedUrls } = confirmGone(missing));
      }

      // Sync directly to Cloudflare D1
      const runStats = {
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        total_found: listings.length,
        new_listings: 0,
        updated: listings.length
      };

      // A failed sync fails the GitHub run (non-zero exit) so it shows up red, but the steps below still run
      let syncResult = null;
      try {
        syncResult = await syncListingsToD1(listings, runStats, inactiveUrls, confirmedUrls);
      } catch (err) {
        console.error('[CLI] D1 sync failed:', err.message);
        process.exitCode = 1;
      }

      // Optional local SQLite sync if db exists
      try {
        const db = require('../server/db');
        const { newCount, updatedCount } = db.upsertListings(listings);
        db.finishScrapeRun(db.recordScrapeRun(startedAt), {
          totalFound: listings.length,
          newListings: newCount,
          updated: updatedCount
        });
      } catch (_) {}

      // Tell the Discord channel about newly found YZ 250s (a failure here must not fail the run)
      try {
        await announceNewListings(listings, new Set(syncResult?.newIds || []));
        await announceCheaperWatched(listings, syncResult?.cheaperWatched || []);
      } catch (err) {
        console.error('[CLI] Discord alert failed (scrape results kept):', err.message);
      }

      // Replace photos OLX has deleted, before the colour check so it sees the current ones
      try {
        console.log('[Photos] Done:', await refreshBrokenPhotos(new Set(olxUrls)));
      } catch (err) {
        console.error('[CLI] Photo refresh failed (scrape results kept):', err.message);
      }

      // Post-processing: Iconic Blue detection on listing photos (Gemini vision)
      try {
        await require('../ai/vision').runColorCheck({ deadline: RUN_STARTED + RUN_BUDGET_MS });
      } catch (err) {
        console.error('[CLI] Iconic Blue check failed (scrape results kept):', err.message);
      }
    } catch (err) {
      console.error('[CLI] Scrape error:', err);
      process.exit(1);
    }
  })();
}
