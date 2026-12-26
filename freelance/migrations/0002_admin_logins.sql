-- The email and password each admin chose. Without a row, Samuel's come from the server secrets.
CREATE TABLE admin_logins (
  key TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  set_at TEXT NOT NULL
);
-- One-time links for choosing them. The choice waits here until the emailed code proves the address.
CREATE TABLE admin_links (
  token_hash TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  phone_ok INTEGER NOT NULL DEFAULT 0,
  email TEXT,
  password_hash TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
