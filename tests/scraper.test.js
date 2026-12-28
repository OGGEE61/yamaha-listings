// node --test tests/   (no network: OLX pages and liveness checks are stubbed)
const test = require('node:test');
const assert = require('node:assert/strict');

// Stub the liveness checker before the scraper grabs it
const checker = require('../src/scraper/active_checker');
const liveness = new Map();
checker.checkListingActive = (url) => ({ isActive: liveness.has(url) ? liveness.get(url) : null });

const scraper = require('../src/scraper/scraper');
const { determineYamahaModel, detectParts, extractYear } = scraper;
const { olxPlaces, confirmGone } = scraper.__test;

test('tracked models are recognised from the title', () => {
  assert.equal(determineYamahaModel('Yamaha Yz 250 Monster Model 2027! Dealer WWA!'), 'YZ 250 2T');
  assert.equal(determineYamahaModel('Yamaha Ténéré 700 2023 salon PL 14 900 km'), 'Tenere 700');
  assert.equal(determineYamahaModel('Yamaha WR450F 2026 | Nowy'), 'WR 450F');
  assert.equal(determineYamahaModel('Yamaha XT 600 E - 2001 rok'), 'Yamaha Vintage');
  assert.equal(determineYamahaModel('Yamaha XT 700 Tenere XTZ Niemcy 2024r. Tylko 14 Tkm'), 'Tenere 700');
  assert.equal(determineYamahaModel('Yamaha XTZ 690 Tenere 2021'), 'Tenere 700');
  assert.equal(determineYamahaModel('Yamaha XT 600 Tenere 1985'), 'Yamaha Vintage');
});

test('untracked bikes, quads and other brands are rejected', () => {
  assert.equal(determineYamahaModel('Yamaha YZ 250F 2021'), null);
  assert.equal(determineYamahaModel('Yamaha YZ 125 2019'), null);
  assert.equal(determineYamahaModel('Yamaha Grizzly 700 quad'), null);
  assert.equal(determineYamahaModel('Yamaha YZ250 2T 2022 zamiana na quad'), null);
  assert.equal(determineYamahaModel('Jawa 250 i Yamaha'), null);
});

test('year and parts detection', () => {
  assert.equal(extractYear('Yamaha XT 600 E - 2001 rok'), 2001);
  assert.equal(extractYear('Yamaha Tenere 700'), null);
  assert.equal(detectParts('Yamaha dt 125 do odbudowy lub na części'), true);
  assert.equal(detectParts('Yamaha YZ 250 2T 2022 bdb stan'), false);
});

test('olxPlaces reads "City, District" from the prerendered page state', () => {
  const state = { listing: { listing: { ads: [
    { url: 'https://www.olx.pl/d/oferta/yz-250-ID1.html?reason=x', location: { cityName: 'Warszawa', districtName: 'Bemowo' } },
    { url: 'https://www.olx.pl/d/oferta/tenere-ID2.html', location: { cityName: 'Gdynia' } },
    { url: 'https://www.olx.pl/d/oferta/no-city-ID3.html', location: {} },
  ] } } };
  const html = `<script>window.__PRERENDERED_STATE__= ${JSON.stringify(JSON.stringify(state))};</script>`;
  const places = olxPlaces(html);
  assert.equal(places.get('https://www.olx.pl/d/oferta/yz-250-ID1.html'), 'Warszawa, Bemowo');
  assert.equal(places.get('https://www.olx.pl/d/oferta/tenere-ID2.html'), 'Gdynia');
  assert.equal(places.size, 2);
  assert.equal(olxPlaces('<html>no state</html>').size, 0);
});

test('confirmGone checks the longest-unconfirmed listings first and reports live ones', () => {
  liveness.clear();
  liveness.set('u-old', false).set('u-mid', true); // u-new and u-unknown answer "unknown"
  const missing = [
    { url: 'u-new', last_seen: '2026-12-26T10:00:00Z' },
    { url: 'u-old', last_seen: '2026-11-01T10:00:00Z' },
    { url: 'u-mid', last_seen: '2026-12-01T10:00:00Z' },
  ];
  const { gone, live } = confirmGone(missing, 2);
  assert.deepEqual(gone, ['u-old']);
  assert.deepEqual(live, ['u-mid']);
  assert.equal(liveness.size, 2);
});

test('confirmGone checks listings first seen in the last 3 days before everything else', () => {
  liveness.clear();
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  liveness.set('u-fresh', false).set('u-stale', false);
  const missing = [
    { url: 'u-stale', first_seen: iso(90 * 864e5), last_seen: iso(30 * 864e5) },
    { url: 'u-fresh', first_seen: iso(5 * 3600e3), last_seen: iso(1 * 3600e3) }, // listed 5 h ago, just vanished
  ];
  assert.deepEqual(confirmGone(missing, 1).gone, ['u-fresh']);
});

test('Discord: a watched listing that got cheaper is posted with old → new price', async () => {
  const { announceCheaperWatched } = require('../src/scraper/discord');
  const listings = [{ id: 'a1', title: 'Yamaha Tenere 700', url: 'https://www.olx.pl/a1', price: 30500, location: 'Kraków', year: 2021, model: 'Tenere 700' }];
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { sent.push(JSON.parse(opts.body)); return { ok: true, status: 204 }; };
  try {
    assert.deepEqual(await announceCheaperWatched(listings, [], 'https://hook'), { announced: 0 });
    assert.deepEqual(await announceCheaperWatched(listings, [{ id: 'a1', oldPrice: 37000, newPrice: 30500 }], undefined), { announced: 0, skipped: true });
    const r = await announceCheaperWatched(listings, [{ id: 'a1', oldPrice: 37000, newPrice: 30500 }, { id: 'unknown', oldPrice: 1, newPrice: 0 }], 'https://hook');
    assert.equal(r.announced, 1);
  } finally { global.fetch = realFetch; }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, 'A watched bike got cheaper');
  assert.match(sent[0].embeds[0].description, /^~~37\s000 PLN~~ → \*\*30\s500 PLN\*\* \(−6\s?500 PLN\) · Kraków · 2021$/);
});
