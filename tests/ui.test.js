// The browser helpers in public/ui.js, loaded into a sandbox with a stub document
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = vm.createContext({ document: { addEventListener() {} }, console, Intl, Date, Math, Number, String });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/ui.js'), 'utf8') + '\nthis.api = { fairPrice, isDealerNew, setGuide: (g) => { priceGuide = g; } };', ctx);
const { fairPrice, isDealerNew, setGuide } = ctx.api;
const thisYear = new Date().getFullYear();

test('dealer-new titles are recognised', () => {
  for (const title of [
    'Yamaha Yz 250 Monster Model 2027! Dealer WWA!',
    'NOWOŚĆ Yamaha Tenere 700 model 2026 Salon Yamaha Bielsko-Biała',
    'Yamaha Ténéré 700 2026 | NOWA | 5 LAT GWARANCJI | FV 23%',
    'Yamaha WR 250F Nowy Model 2026! Power Tuner',
    'Tenere 700 * Nowa 2026 * Kufer',
    'YAMAHA Tenere 700 World Ride od ręki !!!',
    'Yamaha Ténéré 700 World Raid – POJAZD DEMO NOWA CENA !!',
    'Yamaha XT 125 * 2008 * 58 km * FABRYCZNIE NOWA !',
    'Tenere 700 World Ride FV 23% Salon Poznań',
  ]) assert.equal(isDealerNew({ title }), true, title);
  assert.equal(isDealerNew({ title: 'Yamaha WR 450F', year: thisYear + 1 }), true);
});

test('used bikes are not taken for dealer-new', () => {
  for (const title of [
    'Yamaha Yz 250 2T Jak nowa 2025R',
    'Yamaha Ténéré 700 2023 salon PL 14 900 km',
    'Tenere 700 Salon Polska 2025',
    'Yamaha XTZ 700 Tenere T7 26r 4600km gwarancja',
    'Yamaha WR450 2021r, 1 właściciel salon polska, 80mth',
    'Yamaha XT 125 nowe opony',
  ]) assert.equal(isDealerNew({ title, year: thisYear - 1 }), false, title);
});

test('fairPrice: median of the same model within ±2 years, dealer-new excluded', () => {
  const row = (id, year, price, title = 'Yamaha YZ 250') => ({ id, model: 'YZ 250 2T', year, price, title });
  setGuide([
    row('a', 2020, 20000), row('b', 2021, 22000), row('c', 2022, 24000), row('d', 2019, 26000),
    row('far', 2010, 9000),                                  // outside ±2 years
    row('new', 2022, 40000, 'Yamaha YZ 250 Dealer WWA!'),     // dealer-new: not counted
    { id: 'wr', model: 'WR 450F', year: 2021, price: 30000, title: 'WR' }, // other model
  ]);
  const f = fairPrice({ id: 'x', model: 'YZ 250 2T', year: 2021, price: 20700, title: 'Yamaha YZ 250 2021' });
  assert.equal(f.count, 4);
  assert.equal(f.median, 23000);
  assert.equal(f.diffPct, -10);
  // too few comparables, parts bikes and dealer-new listings get no verdict
  assert.equal(fairPrice({ id: 'y', model: 'YZ 250 2T', year: 2010, price: 9000, title: '' }), null);
  assert.equal(fairPrice({ id: 'z', model: 'YZ 250 2T', year: 2021, price: 9000, title: '', is_parts: 1 }), null);
  assert.equal(fairPrice({ id: 'n', model: 'YZ 250 2T', year: 2021, price: 40000, title: 'Nowy model Dealer' }), null);
});
