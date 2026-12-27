/**
 * Discord alerts: announce newly found YZ 250 two-strokes on one channel through a webhook.
 *
 * DISCORD_WEBHOOK_URL (GitHub Actions secret) is the channel's webhook. Without it nothing is sent, so
 * local runs and forks stay quiet. Which listings count as "new" is decided by the Worker (it knows what
 * was already in the database) and comes back from /api/sync-listings as `newIds`.
 */

// YZ 250 2T and its enduro sibling YZ 250X. More models or events are a backlog idea (docs/BACKLOG.md).
const WATCHED_MODEL = /^YZ 250/;
// Discord allows 10 embeds per message. A burst bigger than this is more likely a database reset than
// ten genuinely new bikes, so the rest is summarised instead of flooding the channel.
const MAX_ALERTS_PER_RUN = 10;
const BLUE = 0x1e4fc8;

function alertEmbed(l) {
  const facts = [
    l.price != null ? `**${Number(l.price).toLocaleString('pl-PL')} PLN**` : '**Price on request**',
    l.location,
    l.year,
    l.is_parts ? 'parts bike' : null,
  ].filter(Boolean);
  const embed = {
    title: String(l.title).slice(0, 250),
    url: l.url,
    description: facts.join(' · '),
    color: BLUE,
    footer: { text: `${l.model} · ${l.source || 'OLX.pl'}` },
  };
  if (l.image) embed.image = { url: l.image.replace(':443', '').replace(/;s=[^/]*$/, '') + ';s=800x600' };
  return embed;
}

async function post(webhookUrl, body, retried = false) {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 429 && !retried) {
    const wait = Math.min(((await res.json().catch(() => ({}))).retry_after || 2) * 1000, 15000);
    await new Promise(r => setTimeout(r, wait));
    return post(webhookUrl, body, true);
  }
  if (!res.ok) throw new Error(`Discord webhook HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function announceNewListings(listings, newIds, webhookUrl = process.env.DISCORD_WEBHOOK_URL) {
  const fresh = listings.filter(l => newIds.has(l.id) && WATCHED_MODEL.test(l.model || ''));
  if (!fresh.length) return { announced: 0 };
  if (!webhookUrl) {
    console.log(`[Discord] ${fresh.length} new YZ 250 listing(s), but DISCORD_WEBHOOK_URL is not set – nothing sent`);
    return { announced: 0, skipped: true };
  }
  const shown = fresh.slice(0, MAX_ALERTS_PER_RUN);
  const more = fresh.length - shown.length;
  await post(webhookUrl, {
    content: shown.length === 1 ? 'New YZ 250 listing' : `${fresh.length} new YZ 250 listings${more ? ` (showing ${shown.length})` : ''}`,
    embeds: shown.map(alertEmbed),
  });
  console.log(`[Discord] announced ${shown.length} new YZ 250 listing(s)${more ? `, ${more} more not shown` : ''}`);
  return { announced: shown.length };
}

// A starred (watchlist) listing got cheaper. The Worker compares prices during the sync and returns
// `cheaperWatched: [{ id, oldPrice, newPrice }]`; any model counts, since the bike was starred on purpose.
async function announceCheaperWatched(listings, drops, webhookUrl = process.env.DISCORD_WEBHOOK_URL) {
  const byId = new Map(listings.map(l => [l.id, l]));
  const found = drops.filter(d => byId.has(d.id));
  if (!found.length) return { announced: 0 };
  if (!webhookUrl) {
    console.log(`[Discord] ${found.length} watched listing(s) got cheaper, but DISCORD_WEBHOOK_URL is not set – nothing sent`);
    return { announced: 0, skipped: true };
  }
  const pln = n => `${Number(n).toLocaleString('pl-PL')} PLN`;
  const shown = found.slice(0, MAX_ALERTS_PER_RUN);
  await post(webhookUrl, {
    content: shown.length === 1 ? 'A watched bike got cheaper' : `${found.length} watched bikes got cheaper`,
    embeds: shown.map(d => {
      const embed = alertEmbed(byId.get(d.id));
      const rest = embed.description.split(' · ').slice(1);
      embed.description = [`~~${pln(d.oldPrice)}~~ → **${pln(d.newPrice)}** (−${pln(d.oldPrice - d.newPrice)})`, ...rest].join(' · ');
      return embed;
    }),
  });
  console.log(`[Discord] announced ${shown.length} watched listing price drop(s)`);
  return { announced: shown.length };
}

module.exports = { announceNewListings, announceCheaperWatched, alertEmbed };
