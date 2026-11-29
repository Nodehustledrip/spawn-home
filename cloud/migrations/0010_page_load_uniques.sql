-- Daily HTML document loads (created in production ahead of this migration) plus unique visitors.
-- Unique rows store only SHA-256(daily salt + IP + UA). The salt is for the current day only.
CREATE TABLE IF NOT EXISTS page_loads (
  day TEXT NOT NULL,
  host TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, host)
);
CREATE INDEX IF NOT EXISTS page_loads_day_idx ON page_loads (day);

CREATE TABLE IF NOT EXISTS page_load_salts (
  day TEXT PRIMARY KEY,
  salt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS page_load_visitors (
  day TEXT NOT NULL,
  host TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (day, host, hash)
);
CREATE INDEX IF NOT EXISTS page_load_visitors_day_idx ON page_load_visitors (day);
