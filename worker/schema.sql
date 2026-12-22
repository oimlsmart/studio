-- SMART Studio backend — D1 schema.

CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1',
  source TEXT,
  sha256 TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  title TEXT,
  content_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  author_sub TEXT,
  author_email TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  sha256 TEXT,
  validation_json TEXT NOT NULL DEFAULT '{}',
  review_notes TEXT
);

CREATE TABLE IF NOT EXISTS draft_revisions (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  content_key TEXT NOT NULL,
  sha256 TEXT,
  created_at TEXT NOT NULL,
  author_sub TEXT
);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drafts_model ON drafts(model_id);
CREATE INDEX IF NOT EXISTS idx_drafts_status ON drafts(status);
CREATE INDEX IF NOT EXISTS idx_revisions_draft ON draft_revisions(draft_id);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_events(created_at);
