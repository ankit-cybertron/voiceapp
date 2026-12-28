-- GapShap schema: moderation records only.
--
-- There are no user accounts. Every identifier below is the SHA-256 hash of
-- an anonymous per-connection session id, so rows can be correlated within
-- one connection's lifetime (a report, its block) but never traced back to
-- a person, and a fresh connection always gets a fresh hash. Timestamps are
-- epoch milliseconds.

-- One row per report filed during a call.
CREATE TABLE IF NOT EXISTS reports (
  id            TEXT PRIMARY KEY,
  reporter_hash TEXT NOT NULL,
  reported_hash TEXT NOT NULL,
  room_id       TEXT,
  reason        TEXT,
  created_at    INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open'
);

CREATE INDEX IF NOT EXISTS idx_reports_reported_hash ON reports (reported_hash);
CREATE INDEX IF NOT EXISTS idx_reports_created_at ON reports (created_at);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports (status);

-- Pairs that must never be matched again (written alongside a report).
CREATE TABLE IF NOT EXISTS blocks (
  id           TEXT PRIMARY KEY,
  blocker_hash TEXT NOT NULL,
  blocked_hash TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  UNIQUE (blocker_hash, blocked_hash)
);

CREATE INDEX IF NOT EXISTS idx_blocks_blocker_hash ON blocks (blocker_hash);
CREATE INDEX IF NOT EXISTS idx_blocks_blocked_hash ON blocks (blocked_hash);

-- Manual bans, applied by an operator after reviewing reports. expires_at
-- is NULL for a permanent ban. Because subject_hash is per-connection, a
-- ban only bites for the remainder of that connection unless a future
-- version adds a stronger (still anonymous) identity signal.
CREATE TABLE IF NOT EXISTS bans (
  id           TEXT PRIMARY KEY,
  subject_hash TEXT NOT NULL,
  reason       TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_bans_subject_hash ON bans (subject_hash);
