-- Public site content mirrored from alleds.com (published posts/pages only).
CREATE TABLE IF NOT EXISTS site_content (
  slug        TEXT PRIMARY KEY,           -- permalink path without slashes, e.g. "google-review-notifications" or "zh/pricing"
  kind        TEXT NOT NULL,              -- post | page
  lang        TEXT NOT NULL DEFAULT 'en', -- en | zh
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  topic       TEXT NOT NULL DEFAULT '',   -- primary category name
  url         TEXT NOT NULL,
  md_url      TEXT NOT NULL,
  body        TEXT NOT NULL,              -- Markdown
  published   TEXT,                       -- YYYY-MM-DD
  modified    TEXT,                       -- YYYY-MM-DD
  synced_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_content_topic ON site_content(topic);
CREATE INDEX IF NOT EXISTS idx_content_modified ON site_content(modified DESC);

-- Anonymous usage log: no IPs, no personal data.
CREATE TABLE IF NOT EXISTS mcp_calls (
  id          TEXT PRIMARY KEY,
  method      TEXT NOT NULL,              -- initialize | tools/call | tools/list
  tool        TEXT,
  query       TEXT,
  results     INTEGER,
  client      TEXT,                       -- clientInfo name/version (initialize) or user agent
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_calls_created ON mcp_calls(created_at DESC);
