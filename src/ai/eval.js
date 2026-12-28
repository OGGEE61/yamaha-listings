/**
 * Evaluate the colour check against your own reviews (cv_labels).
 *
 * Runs the current check (vision.js) on every listing you reviewed, using the archived copies
 * of its photos (cv_photos) when there are any, else the live OLX photos. Prints how often it
 * agrees with you, next to the check that produced the stored verdicts, and how well its
 * confidence predicts being right. Saves each result in cv_eval (only there: verdicts shown on
 * the site are untouched), which the Review page's "In question" list uses.
 *
 *   node src/ai/eval.js                 # every reviewed listing
 *   node src/ai/eval.js --limit 20      # the first 20
 *   node src/ai/eval.js --out file.json # also write every result to a file
 *   node src/ai/eval.js --no-save       # do not store the results in cv_eval
 *
 * Uses Gemini quota: two requests per listing.
 */

try { process.loadEnvFile(); } catch (_) { /* no .env file – rely on real env */ }

const fs = require('fs');
const { analyzeListing, workerApi } = require('./vision');

const WORKER_URL = process.env.WORKER_URL || 'https://yamaha-listings.maxgustaw.workers.dev';
const arg = (name) => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');

function photoSource(label) {
  if (!label.archived) return label; // live photos: image + images
  const urls = Array.from({ length: label.archived }, (_, i) => `${WORKER_URL}/api/cv/photo/${encodeURIComponent(label.id)}/${i}`);
  return { ...label, image: urls[0], images: JSON.stringify(urls.slice(1)) };
}

async function main() {
  const limit = parseInt(arg('--limit') || '0', 10);
  let { labels } = await workerApi('/api/cv/labels');
  if (limit) labels = labels.slice(0, limit);
  console.log(`[Eval] ${labels.length} reviewed listing(s), ${labels.filter(l => l.archived).length} with archived photos`);

  const rows = [];
  for (const [i, label] of labels.entries()) {
    try {
      const r = await analyzeListing(photoSource(label));
      if (r.model === 'none') { console.log(`[Eval] ${i + 1}. no photos left: ${label.title.slice(0, 50)}`); continue; }
      const row = { id: label.id, title: label.title, human: label.human_verdict, old: label.model_verdict, oldModel: label.model, ...r };
      rows.push(row);
      const mark = r.iconic_blue === (label.human_verdict === 1) ? '✓' : '✗';
      console.log(`[Eval] ${i + 1}. ${mark} you ${label.human_verdict ? 'blue' : 'not'} · new ${r.iconic_blue ? 'blue' : 'not'} ${Math.round(r.confidence * 100)}% · ${label.title.slice(0, 45)}`);
    } catch (err) {
      console.warn(`[Eval] ${i + 1}. failed (${err.message}): ${label.title.slice(0, 50)}`);
      if (/quota exhausted on all/i.test(err.message)) break;
    }
  }

  const right = (r) => r.iconic_blue === (r.human === 1);
  const withOld = rows.filter(r => r.old != null);
  console.log('\n── Agreement with you ──');
  console.log(`new check : ${rows.filter(right).length}/${rows.length} (${pct(rows.filter(right).length, rows.length)})`);
  console.log(`old check : ${withOld.filter(r => r.old === r.human).length}/${withOld.length} (${pct(withOld.filter(r => r.old === r.human).length, withOld.length)}) on the same listings`);
  const missed = rows.filter(r => r.human === 1 && !r.iconic_blue).length;
  const extra = rows.filter(r => r.human === 0 && r.iconic_blue).length;
  console.log(`new check : ${missed} blue bike(s) missed, ${extra} wrongly flagged`);

  console.log('\n── Confidence vs being right ──');
  for (const [lo, hi] of [[0.9, 1.01], [0.75, 0.9], [0.6, 0.75], [0, 0.6]]) {
    const b = rows.filter(r => r.confidence >= lo && r.confidence < hi);
    console.log(`${lo.toFixed(2)}–${Math.min(hi, 1).toFixed(2)}: ${b.filter(right).length}/${b.length} right (${pct(b.filter(right).length, b.length)})`);
  }

  console.log('\n── Each model on its own ──');
  const perModel = new Map();
  for (const r of rows) for (const v of r.votes.votes) {
    const m = perModel.get(v.model) || { ok: 0, n: 0, inconsistent: 0 };
    m.n++; if (v.blue === (r.human === 1)) m.ok++; if (!v.consistent) m.inconsistent++;
    perModel.set(v.model, m);
  }
  for (const [model, m] of perModel) console.log(`${model}: ${m.ok}/${m.n} (${pct(m.ok, m.n)}), answer contradicted its own colours ${m.inconsistent}×`);
  const split = rows.filter(r => r.votes.votes.length > 1 && r.votes.votes[0].blue !== r.votes.votes[1].blue);
  console.log(`models disagreed on ${split.length} listing(s)`);

  // What if a blue graphics kit counted too? (Most voting models saw Icon Blue in stickers/graphics)
  const graphics = (r) => { const v = r.votes.votes; return v.filter(x => x.blueGraphics).length * 2 > v.length; };
  const withGraphics = (r) => (r.iconic_blue || graphics(r)) === (r.human === 1);
  console.log(`\nif blue graphics counted: ${rows.filter(withGraphics).length}/${rows.length} (${pct(rows.filter(withGraphics).length, rows.length)})`);

  const wrong = rows.filter(r => !right(r));
  if (wrong.length) {
    console.log('\n── Wrong ──');
    for (const r of wrong) console.log(`you ${r.human ? 'blue' : 'not'} · new ${r.iconic_blue ? 'blue' : 'not'} ${Math.round(r.confidence * 100)}%${graphics(r) ? ' · blue graphics' : ''} · ${r.title.slice(0, 60)}\n   ${r.reason}`);
  }

  if (!process.argv.includes('--no-save') && rows.length) {
    const { saved } = await workerApi('/api/cv/eval', { method: 'POST', body: { results: rows } });
    console.log(`\n[Eval] ${saved} result(s) stored for the Review page`);
  }

  const out = arg('--out');
  if (out) { fs.writeFileSync(out, JSON.stringify(rows, null, 2)); console.log(`\n[Eval] results saved to ${out}`); }
}

main().catch(err => { console.error('[Eval] Fatal:', err); process.exit(1); });
