/**
 * Re-derive model, engine, category, parts flag and year for every stored listing from its title + description,
 * using the current registry and detection rules. Run after changing src/models/registry.js or detectParts.
 *
 *   node scripts/reclassify.js            # dry run: prints what would change and what would be removed
 *   node scripts/reclassify.js --apply    # pushes the changes (needs ADMIN_SYNC_SECRET)
 *   node scripts/reclassify.js --reject   # also removes listings the rules no longer accept (needs ADMIN_SYNC_SECRET)
 *
 * A listing the rules no longer recognise at all (a quad, another brand that only matched a short DT/XT/TT/IT
 * token...) is not relabelled: it is listed as "rejected by the rules". --reject deletes those and blacklists
 * them, exactly like the Reject button, so it is permanent. Read the dry-run list first.
 *
 * Rows Bielik has analysed keep their is_parts and year: it read the whole ad, which beats the keyword rules.
 */
const { determineYamahaModel, detectParts, extractCC, extractYear, modelTraits } = require('../src/scraper/scraper');

const WORKER_URL = process.env.WORKER_URL || 'https://yamaha-listings.maxgustaw.workers.dev';
const apply = process.argv.includes('--apply');
const reject = process.argv.includes('--reject');
const secret = process.env.ADMIN_SYNC_SECRET;

async function fetchAllListings() {
  const all = [];
  for (let offset = 0; ; offset += 500) {
    const res = await fetch(`${WORKER_URL}/api/listings?limit=500&offset=${offset}&activeOnly=false`, { headers: { 'x-sync-secret': secret || '' } });
    if (!res.ok) throw new Error(`Could not load listings: HTTP ${res.status}`);
    const { listings } = await res.json();
    all.push(...listings);
    if (listings.length < 500) return all;
  }
}

(async () => {
  const listings = await fetchAllListings();
  const updates = [];
  const rejected = [];

  for (const l of listings) {
    const desc = l.description || '';
    const model = determineYamahaModel(l.title, desc);
    if (!model) { rejected.push(l); continue; }
    const { engine, category } = modelTraits(l.title, model);
    const analysed = !!l.bielik_analysis;
    const next = {
      id: l.id,
      model,
      cc: extractCC(l.title, desc, model) || l.cc,
      engine, category,
      is_parts: analysed ? l.is_parts : (detectParts(l.title, desc) ? 1 : 0),
      year: analysed ? l.year : (extractYear(l.title, desc) || l.year || null),
    };
    const changed = ['model', 'cc', 'engine', 'category', 'is_parts', 'year'].filter(k => (next[k] ?? null) !== (l[k] ?? null));
    if (changed.length) {
      updates.push(next);
      console.log(`${l.id.slice(0, 50)}  ${changed.map(k => `${k}: ${l[k] ?? '-'} → ${next[k] ?? '-'}`).join(', ')}`);
    }
  }

  console.log(`\n${updates.length} of ${listings.length} listings would change`);

  if (rejected.length) {
    console.log(`\nRejected by the rules (${rejected.length}):`);
    for (const l of rejected) {
      const notes = [l.is_active ? 'active' : 'inactive', l.iconic_blue_verified ? 'human-verified' : null, l.bielik_analysis ? 'Bielik-analysed' : null].filter(Boolean);
      console.log(`  ${l.id.slice(0, 50)}  ${l.title.slice(0, 60)}  [${notes.join(', ')}]`);
    }
    console.log(reject
      ? 'Human-verified rows are kept: deleting them would throw away your labels. Reject those by hand if you want them gone.'
      : 'Run with --reject to delete and blacklist these (human-verified rows are kept).');
  }

  if ((apply || reject) && !secret) throw new Error('ADMIN_SYNC_SECRET env var is required with --apply / --reject');

  const removable = rejected.filter(l => !l.iconic_blue_verified);
  if (reject && removable.length) {
    let ok = 0;
    for (const l of removable) {
      const r = await fetch(`${WORKER_URL}/api/reject-listing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sync-secret': secret },
        body: JSON.stringify({ id: l.id, reason: 'Rejected by the current model rules (reclassify)' }),
      });
      if (r.ok) ok++; else console.error(`Reject failed for ${l.id}: HTTP ${r.status}`);
    }
    console.log(`Rejected ${ok} of ${removable.length}`);
  }

  if (!apply || !updates.length) return;

  const out = await fetch(`${WORKER_URL}/api/reclassify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-sync-secret': secret },
    body: JSON.stringify({ updates }),
  });
  if (!out.ok) throw new Error(`Reclassify failed: HTTP ${out.status} ${await out.text()}`);
  console.log('Applied:', await out.json());
})().catch(e => { console.error(e.message); process.exit(1); });
