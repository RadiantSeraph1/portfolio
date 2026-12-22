-- Money is stored as whole pesewas (GHS 1.00 = 100). Timestamps are UTC ISO strings;
-- Ghana is on UTC all year, so calendar dates need no conversion.

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL);

CREATE TABLE clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  company TEXT,
  email TEXT,
  phone TEXT,                         -- E.164, also used for WhatsApp
  status TEXT NOT NULL DEFAULT 'prospect' CHECK (status IN ('prospect','active','archived')),
  source TEXT,
  need TEXT,
  preferred_channel TEXT NOT NULL DEFAULT 'email' CHECK (preferred_channel IN ('email','sms','whatsapp')),
  wa_opt_in_at TEXT,
  wa_last_inbound_at TEXT,
  reminders TEXT,                     -- JSON; null means use the default schedule
  reminders_paused INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- A login address must identify exactly one client.
CREATE UNIQUE INDEX clients_email ON clients (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX clients_phone ON clients (phone) WHERE phone IS NOT NULL;

CREATE TABLE notes (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id),
  kind TEXT NOT NULL CHECK (kind IN ('note','call','reply')),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX notes_client ON notes (client_id, created_at);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','on_hold','cancelled','completed')),
  handover_ready_at TEXT,
  handover_confirmed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX projects_client ON projects (client_id);

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL CHECK (kind IN ('quote','agreement')),
  number TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','ready','sent','accepted','declined','void')),
  draft TEXT NOT NULL,                -- JSON working copy
  version_id TEXT,                    -- the frozen version clients see
  decline_reason TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, kind)
);
CREATE TABLE document_versions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id),
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (document_id, version)
);
CREATE TABLE acceptances (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL UNIQUE REFERENCES documents(id),
  version_id TEXT NOT NULL REFERENCES document_versions(id),
  client_id TEXT NOT NULL REFERENCES clients(id),
  signer_name TEXT NOT NULL,
  signer_contact TEXT NOT NULL,       -- the address the signer proved control of at login
  statement TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  pdf_key TEXT NOT NULL,
  pdf_sha256 TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  accepted_at TEXT NOT NULL
);

CREATE TABLE milestones (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  position INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('milestone','final')),
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','in_progress','submitted','changes','approved')),
  submitted_note TEXT,
  submitted_at TEXT,
  feedback TEXT,
  approved_at TEXT,
  approved_by TEXT,
  UNIQUE (project_id, position)
);

CREATE TABLE maintenance_plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  description TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  interval TEXT NOT NULL CHECK (interval IN ('monthly','annual')),
  starts_on TEXT NOT NULL,
  periods_billed INTEGER NOT NULL DEFAULT 0,
  next_on TEXT NOT NULL,
  ends_on TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  created_at TEXT NOT NULL
);

CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  number TEXT UNIQUE,
  client_id TEXT NOT NULL REFERENCES clients(id),
  project_id TEXT REFERENCES projects(id),
  kind TEXT NOT NULL CHECK (kind IN ('deposit','milestone','final','maintenance','passthrough','other')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','issued','paid','disputed','void')),
  currency TEXT NOT NULL DEFAULT 'GHS',
  items TEXT NOT NULL,                -- JSON [{description, qty, unit, passthrough}]
  total INTEGER NOT NULL CHECK (total > 0),
  due_days INTEGER NOT NULL DEFAULT 7,
  due_on TEXT,
  allow_partial INTEGER NOT NULL DEFAULT 1,
  milestone_id TEXT REFERENCES milestones(id),
  plan_id TEXT REFERENCES maintenance_plans(id),
  dedupe_key TEXT UNIQUE,             -- one automatic invoice per workflow event
  void_reason TEXT,
  issued_at TEXT,
  paid_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX invoices_client ON invoices (client_id);
CREATE INDEX invoices_project ON invoices (project_id);
CREATE INDEX invoices_status ON invoices (status, due_on);

CREATE TABLE checkouts (              -- Paystack transactions we started
  reference TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','failed')),
  checked_at TEXT,                    -- when we last asked Paystack
  created_at TEXT NOT NULL
);
CREATE INDEX checkouts_status ON checkouts (status, created_at);

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id),
  invoice_id TEXT NOT NULL REFERENCES invoices(id),  -- what the payer meant to pay
  method TEXT NOT NULL CHECK (method IN ('paystack','momo','bank')),
  reference TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  fee INTEGER NOT NULL DEFAULT 0 CHECK (fee >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending','confirmed','rejected')),
  note TEXT,
  created_at TEXT NOT NULL,
  confirmed_at TEXT
);
-- The same money can never be recorded twice, however many times a webhook arrives.
CREATE UNIQUE INDEX payments_reference ON payments (method, upper(reference)) WHERE status != 'rejected';
CREATE INDEX payments_invoice ON payments (invoice_id);
CREATE INDEX payments_status ON payments (status);

CREATE TABLE allocations (
  payment_id TEXT NOT NULL REFERENCES payments(id),
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (payment_id, invoice_id)
);
CREATE INDEX allocations_invoice ON allocations (invoice_id);

CREATE TABLE refunds (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  reference TEXT NOT NULL UNIQUE,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE receipts (
  id TEXT PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  payment_id TEXT NOT NULL UNIQUE REFERENCES payments(id),
  balance_after INTEGER NOT NULL,
  issued_at TEXT NOT NULL
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id),
  project_id TEXT REFERENCES projects(id),
  purpose TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email','sms','whatsapp')),
  recipient TEXT NOT NULL,
  subject TEXT,
  body TEXT NOT NULL,
  params TEXT,                        -- JSON template variables, WhatsApp only
  version_id TEXT REFERENCES document_versions(id),
  invoice_id TEXT REFERENCES invoices(id),
  invoice_balance INTEGER,            -- what the text says is owed
  milestone_id TEXT REFERENCES milestones(id),
  payment_id TEXT REFERENCES payments(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','sending','sent','delivered','failed','cancelled')),
  approved_hash TEXT,
  approved_at TEXT,
  send_after TEXT,
  sending_at TEXT,
  sent_at TEXT,
  provider_id TEXT,
  by_hand INTEGER NOT NULL DEFAULT 0,
  units INTEGER NOT NULL DEFAULT 0,   -- SMS parts or WhatsApp messages charged
  error TEXT,
  checked_at TEXT,                    -- when we last asked for a delivery report
  dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX messages_status ON messages (status, send_after);
CREATE INDEX messages_invoice ON messages (invoice_id);
CREATE INDEX messages_provider ON messages (provider_id);
CREATE INDEX messages_client ON messages (client_id, created_at);

-- Approval belongs to an exact message. Any change to it takes the approval away,
-- even if application code forgets to.
CREATE TRIGGER messages_edit_revokes_approval
AFTER UPDATE OF channel, recipient, subject, body, params, version_id, invoice_id, invoice_balance ON messages
WHEN OLD.status IN ('approved','failed') AND (
  NEW.channel IS NOT OLD.channel OR NEW.recipient IS NOT OLD.recipient OR NEW.subject IS NOT OLD.subject OR
  NEW.body IS NOT OLD.body OR NEW.params IS NOT OLD.params OR NEW.version_id IS NOT OLD.version_id OR
  NEW.invoice_id IS NOT OLD.invoice_id OR NEW.invoice_balance IS NOT OLD.invoice_balance)
BEGIN
  UPDATE messages SET status = 'pending', approved_hash = NULL, approved_at = NULL WHERE id = NEW.id;
END;
CREATE TRIGGER messages_sent_are_final
BEFORE UPDATE OF channel, recipient, subject, body, params, version_id, invoice_id ON messages
WHEN OLD.status IN ('sending','sent','delivered')
BEGIN SELECT RAISE(ABORT, 'a sent message cannot be edited'); END;

CREATE TABLE auth_sends (             -- sign-in codes: counted, never mixed with business messages
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  units INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  type TEXT NOT NULL,
  result TEXT,
  received_at TEXT NOT NULL,
  PRIMARY KEY (provider, event_id)
);

CREATE TABLE login_codes (
  id TEXT PRIMARY KEY,
  client_id TEXT REFERENCES clients(id),   -- null when the address matched nobody
  contact TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  link_hash TEXT UNIQUE,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('admin','client')),
  client_id TEXT REFERENCES clients(id),
  contact TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, resets_at TEXT NOT NULL);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  uploaded_by TEXT NOT NULL CHECK (uploaded_by IN ('admin','client')),
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  key TEXT NOT NULL,
  shared INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX files_project ON files (project_id);

CREATE TABLE checklist (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  list TEXT NOT NULL CHECK (list IN ('onboarding','handover')),
  position INTEGER NOT NULL,
  label TEXT NOT NULL,
  answer TEXT,
  done_at TEXT
);
CREATE INDEX checklist_project ON checklist (project_id, list, position);

CREATE TABLE costs (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  description TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('domain','hosting','software','contractor','other')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  spent_on TEXT NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX audit_entity ON audit_log (entity, entity_id);

CREATE TABLE mock_outbox (            -- where messages go when a provider is in mock mode
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Records that must never change once written.
CREATE TRIGGER versions_no_update BEFORE UPDATE ON document_versions BEGIN SELECT RAISE(ABORT, 'document versions are immutable'); END;
CREATE TRIGGER versions_no_delete BEFORE DELETE ON document_versions BEGIN SELECT RAISE(ABORT, 'document versions are immutable'); END;
CREATE TRIGGER acceptances_no_update BEFORE UPDATE ON acceptances BEGIN SELECT RAISE(ABORT, 'acceptances are immutable'); END;
CREATE TRIGGER acceptances_no_delete BEFORE DELETE ON acceptances BEGIN SELECT RAISE(ABORT, 'acceptances are immutable'); END;
CREATE TRIGGER receipts_no_update BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT, 'receipts are immutable'); END;
CREATE TRIGGER receipts_no_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT, 'receipts are immutable'); END;
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER invoices_issued_are_final
BEFORE UPDATE OF number, client_id, project_id, kind, currency, items, total, due_on, issued_at ON invoices
WHEN OLD.status != 'draft'
BEGIN SELECT RAISE(ABORT, 'an issued invoice cannot be edited'); END;
CREATE TRIGGER invoices_issued_not_deleted BEFORE DELETE ON invoices WHEN OLD.status != 'draft'
BEGIN SELECT RAISE(ABORT, 'an issued invoice cannot be deleted'); END;

CREATE VIEW invoice_view AS
SELECT i.*, c.name AS client_name, p.name AS project_name, p.status AS project_status,
  COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.invoice_id = i.id), 0) AS paid,
  CASE WHEN i.status IN ('issued','disputed')
    THEN i.total - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.invoice_id = i.id), 0)
    ELSE 0 END AS balance
FROM invoices i JOIN clients c ON c.id = i.client_id LEFT JOIN projects p ON p.id = i.project_id;

CREATE VIEW payment_view AS
SELECT y.*, c.name AS client_name, i.number AS invoice_number, i.status AS invoice_status, r.id AS receipt_id, r.number AS receipt_number,
  COALESCE((SELECT SUM(amount) FROM refunds WHERE payment_id = y.id), 0) AS refunded,
  CASE WHEN y.status = 'confirmed' THEN MAX(0, y.amount
    - COALESCE((SELECT SUM(amount) FROM allocations WHERE payment_id = y.id), 0)
    - COALESCE((SELECT SUM(amount) FROM refunds WHERE payment_id = y.id), 0)) ELSE 0 END AS unallocated
FROM payments y JOIN clients c ON c.id = y.client_id JOIN invoices i ON i.id = y.invoice_id
LEFT JOIN receipts r ON r.payment_id = y.id;
