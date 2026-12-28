-- Latest result of src/ai/eval.js per reviewed listing: what the current colour check says about it,
-- so the Review page can show where it disagrees with you. Re-running the evaluation overwrites it.
-- Production: apply with `wrangler d1 execute --remote --file` (see 0008).
CREATE TABLE IF NOT EXISTS cv_eval (
  listing_id   TEXT PRIMARY KEY,
  verdict      INTEGER NOT NULL,
  confidence   REAL,
  model        TEXT,
  reason       TEXT,
  votes        TEXT,
  photo        TEXT,
  evaluated_at TEXT NOT NULL
);
