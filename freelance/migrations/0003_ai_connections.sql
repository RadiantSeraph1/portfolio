-- Each Claude or ChatGPT an admin has linked. Checked on every request, so Disconnect works at once.
CREATE TABLE ai_connections (
  id TEXT PRIMARY KEY,
  admin TEXT NOT NULL,
  client_id TEXT NOT NULL,
  app TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
