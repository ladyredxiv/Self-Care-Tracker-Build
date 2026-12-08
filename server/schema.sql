-- One snapshot per household member.
--
-- `ns` is SHA-256 of the household's sync key, so the table holds no secret
-- that would let anyone read a household they don't already have the key for.
-- The primary key is what makes each device a single writer of its own row.
CREATE TABLE IF NOT EXISTS snapshots (
  ns        TEXT NOT NULL,
  memberId  TEXT NOT NULL,
  payload   TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  PRIMARY KEY (ns, memberId)
);

-- Every read is "all snapshots for this household, oldest first", which is the
-- order the client must apply them in for last-write-wins to mean anything.
CREATE INDEX IF NOT EXISTS idx_snapshots_ns_updated ON snapshots (ns, updatedAt);
