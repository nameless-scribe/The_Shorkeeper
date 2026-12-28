-- Only newly marked public messages can be selected. Existing messages receive no eligibility rows.
ALTER TABLE sessions ADD COLUMN orbit_private INTEGER NOT NULL DEFAULT 0 CHECK (orbit_private IN (0, 1));

CREATE TABLE orbit_sync_sessions (
  share_id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'closing', 'closed', 'conflict')),
  cursor INTEGER NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  last_success INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_orbit_one_selection ON orbit_sync_sessions ((1)) WHERE state <> 'closed';
CREATE INDEX idx_orbit_local_session ON orbit_sync_sessions (session_id, created_at);

-- No text or bearer is duplicated. A selected desktop row with no revision is the durable outbox.
CREATE TABLE orbit_public_messages (
  message_id TEXT NOT NULL PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  wire_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('desktop', 'web')),
  share_id TEXT REFERENCES orbit_sync_sessions(share_id) ON DELETE CASCADE,
  revision INTEGER CHECK (revision > 0),
  CHECK (origin = 'desktop' OR (share_id IS NOT NULL AND revision IS NOT NULL)),
  UNIQUE (share_id, wire_id),
  UNIQUE (share_id, revision)
);
CREATE INDEX idx_orbit_pending ON orbit_public_messages (session_id, share_id, revision);
