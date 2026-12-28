-- iconic_blue_tag (your review tag, e.g. "blue graphics") was added to production by hand before migrations
-- recorded it. Production already has it: do NOT run this there. For new or local databases only.
ALTER TABLE listings ADD COLUMN iconic_blue_tag TEXT;
