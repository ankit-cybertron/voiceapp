-- GapShap friends: browser identities, friend edges, pending code requests.
-- Only hashed IDs and public keys are stored. No names, no chat, no calls.
CREATE TABLE IF NOT EXISTS identities (
  user_id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  pubkey TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS friend_edges (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (a, b)
);
CREATE TABLE IF NOT EXISTS friend_requests (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (from_id, to_id)
);
CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests (to_id);
