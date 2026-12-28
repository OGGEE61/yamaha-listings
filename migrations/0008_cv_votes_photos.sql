-- Colour check v3: every model's answer behind a verdict, and a copy of the photos you reviewed.
-- Production: apply with `wrangler d1 execute --remote --file`: its migration log is empty, so `migrations apply` would re-run 0001.

-- JSON {v, votes: [{model, blue, confidence, p, parts: [{part, hex, base, counts}]}], blueShare}
ALTER TABLE listings ADD COLUMN iconic_blue_votes TEXT;
ALTER TABLE cv_labels ADD COLUMN model_votes TEXT;

-- OLX deletes photos, which would empty the set of reviewed examples over time.
-- idx 0 is the photo that decided the verdict, then the listing's other photos.
CREATE TABLE IF NOT EXISTS cv_photos (
  listing_id  TEXT NOT NULL,
  idx         INTEGER NOT NULL,
  source_url  TEXT,
  mime        TEXT NOT NULL,
  data        BLOB NOT NULL,
  archived_at TEXT NOT NULL,
  PRIMARY KEY (listing_id, idx)
);
