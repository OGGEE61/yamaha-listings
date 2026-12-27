-- Watchlist: listings the owner is following, with a free-text note ("called, will take 14k").
-- Kept apart from listings so a re-scrape never overwrites it.
CREATE TABLE IF NOT EXISTS watchlist (
  listing_id TEXT PRIMARY KEY,
  note TEXT,
  added_at TEXT NOT NULL
);

-- Blacklist used by /api/reject-listing and the sync. It already exists in production (created by hand);
-- IF NOT EXISTS makes a fresh database match.
CREATE TABLE IF NOT EXISTS rejected_listings (
  id TEXT PRIMARY KEY,
  url TEXT,
  title TEXT,
  reason TEXT,
  rejected_at TEXT
);
