<p align="center">
  <img src="public/Yamaha_Motor_Racing_logo.svg" alt="Yamaha" width="100%"/>
</p>

# Yamaha Listings Tracker

> Automated scraper and dashboard for Yamaha motorcycle listings on OLX.pl — focused on lightweight 2-stroke and 4-stroke off-road bikes.

---

## What it tracks

| Model | Type | Notes |
|---|---|---|
| **YZ 250 2T** | 2T Motocross | Core target |
| **YZ 250X** | 2T Enduro | Enduro version of the YZ250 |
| **WR 250F** | 4T Enduro | |
| **WR 450F** | 4T Enduro | |
| **Yamaha Vintage** | 2T/4T | DT, IT (2T) · XT, TT (4T) |
| **Ténéré 700** | 4T Adventure | Hidden by default, toggleable |

Models live in one registry, [src/models/registry.js](src/models/registry.js): match patterns, category, engine, displacement and knowledge file per model. Add or rework a bike there, apply `migrations/0006_engine_category.sql`, then run `node scripts/reclassify.js --apply` to re-label stored listings.

**Excluded:** Super Ténéré (XT1200Z), competing brands (KTM, Beta, Honda…), spam listings.

---

## Dashboard

Hosted on **Cloudflare Workers** with **Cloudflare D1 SQL Database** — zero physical database files in the Git repository.

- **Card Grid View:** Interactive card grid with live price distribution histogram
- **Table List View (`/list`):** High-density table list view directly querying Cloudflare D1
- **Iconic Blue Verification (`/verify.html`):** Human-in-the-loop review interface for AI color detection
- Filter by engine type (2T / 4T) and bike category (Motocross, Enduro, Supermoto, Adventure, Naked, Classic)
- Filter by exact model
- Real-time price range & full-text search
- Toggle to hide Ténéré 700 listings

---

## How it works

```
GitHub Actions (runs every hour)
  └─ node src/scraper/scraper.js
       ├─ fetches OLX.pl listings via Puppeteer
       ├─ verifies each listing (title + description)
       ├─ classifies the exact Yamaha model
       └─ syncs directly to Cloudflare D1 via Worker API (POST /api/sync-listings)

Cloudflare Worker (yamaha-listings)
  ├─ serves static frontend via Cloudflare Assets (public/)
  └─ executes real-time SQL queries against Cloudflare D1 (env.DB)
       ├─ GET /api/listings (paginated, SQL-filtered)
       ├─ GET /api/stats (live aggregates)
       ├─ GET /api/price-history/:id
       └─ POST /api/verify-blue
```

No data files are committed to Git — the Git repository contains purely application code, while all listing records and price history are managed directly in Cloudflare D1.

---

## Discord alerts

After each sync the scraper posts newly found **YZ 250** listings (2T and 250X) to one Discord channel. The Worker says which listings were new (`newIds` in the `/api/sync-listings` response), so a bike is announced once. At most 10 are shown per run.

Setup: create a webhook in the channel (Channel settings → Integrations → Webhooks) and add it as the GitHub Actions secret `DISCORD_WEBHOOK_URL`. Without the secret nothing is sent. To show the "Get new YZ 250 listings on Discord" link in the dashboard footer, put the server invite in `#discordJoin` in `public/index.html` and remove `hidden`.

---

## Iconic Blue Detection (Computer Vision / AI)

Each listing is checked for the characteristic Yamaha "Iconic Blue" / "Racing Blue" colour, counted only on plastics or wheels.

- **Pipeline:** `src/ai/vision.js` runs after every scrape. It pulls the queue from D1 (`GET /api/cv/queue`), downloads up to 6 photos per listing, ranks them by a cheap HSV blue-pixel share, and sends the best 3 to Gemini in a single request. Gemini returns a verdict, a **confidence**, a one-line **reason** and the **photo that decided it**; results go back via `POST /api/cv/results`.
- **Source of truth is D1.** Nothing depends on a local database, so it works unchanged inside GitHub Actions.
- **Human-in-the-Loop (`/verify.html`):** only listings the model is *not* confident about (< 85%) land in the queue, least confident first. Confident results are accepted automatically; a toggle shows them too. Human-verified listings are never re-analysed or overwritten.
- **Label log:** every human verdict is stored in `cv_labels` next to what the model said (verdict, confidence, model). That's the eval set for prompt changes and, later, training data for a local model.
- **Why HSV only ranks photos and never skips them:** calibrated on 125 human-verified labels, a hard single-photo HSV gate would have hidden 12–25% of truly blue bikes. `CV_GATE_MIN_SHARE` enables a gate if you re-measure and trust it.

```bash
node src/ai/vision.js --dry --limit 10   # analyse, print, don't write
```

---

## Data Model

The data is stored in a local SQLite database (`listings.db`) which contains the following tables:

1. **`listings`**: The core table containing all motorcycles.
   - `id`: Unique identifier (usually extracted from the OLX URL).
   - `title`, `model`, `price`, `currency`, `location`, `url`, `image`, `cc`, `source`: Basic details about the bike.
   - `first_seen` & `last_seen`: Timestamps to track when the listing appeared and when it was last verified.
   - `is_active`: Boolean (`1` or `0`) indicating if the listing is still live on the marketplace.

2. **`price_history`**: Tracks price drops/increases for each listing.
   - `listing_id`: Foreign key to the listing.
   - `price` & `recorded_at`: The price at a given time.

3. **`scrape_runs`**: Metadata about the scraper's execution.
   - `started_at`, `finished_at`, `total_found`, `new_listings`, `updated`: Stats for each run.

When the scraper finishes, it queries the `listings` table and exports everything to `public/listings.json` for the Cloudflare Pages dashboard to consume.

---

## Project structure

```
src/
  worker/    Cloudflare Worker (API + D1)      -> wrangler "main"
  scraper/   OLX/Autoplac scraper, Puppeteer fetcher, active-listing checker
  ai/        Gemini vision (Iconic Blue), Bielik analysis, model knowledge base
  server/    Local Express dev server + local SQLite (listings.db)
public/      Dashboard (index / list / verify pages, admin.js, styles)
migrations/  D1 schema migrations
docs/        Backlog and notes
```

**Admin key:** destructive actions (verify, reject) need `ADMIN_SYNC_SECRET`. The UI asks for it once and keeps it in your browser only.

---

## Local development

```bash
npm install
node src/scraper/scraper.js       # run scraper once, generates public/listings.json
npx serve public/     # preview the static dashboard locally
```

Or run the local server (the only place Bielik / Ollama analysis works, since Ollama runs on your machine):

```bash
npm start             # http://localhost:3000  (live data from the Worker)
```

While it runs, this server also starts a scrape and colour check every 30 minutes, so stop it when you're done.

Worker runtime preview: `npm run worker:dev`.

---

## GitHub Actions

The workflow at [`.github/workflows/scrape.yml`](.github/workflows/scrape.yml) runs automatically.
You can also trigger it manually: **Actions → Scrape Yamaha Listings → Run workflow**.

---

## Stack

- **Scraper:** Node.js + Puppeteer (headless Chrome)
- **Frontend:** Vanilla HTML/CSS/JS — zero dependencies
- **Hosting:** Cloudflare Pages (free tier)
- **CI:** GitHub Actions
