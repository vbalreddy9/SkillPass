CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  district TEXT,
  centre_id TEXT,
  candidate_id TEXT,
  on_leave BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS centres (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  district TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS courses (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS course_rule_versions (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id),
  version INTEGER NOT NULL,
  min_attendance INTEGER NOT NULL,
  min_marks INTEGER NOT NULL,
  requires_practical BOOLEAN NOT NULL DEFAULT FALSE,
  min_practical_marks INTEGER,
  large_batch_threshold INTEGER NOT NULL DEFAULT 50,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS course_rule_version_idx ON course_rule_versions (course_id, version);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  batch_code TEXT NOT NULL UNIQUE,
  course_id TEXT NOT NULL REFERENCES courses(id),
  centre_id TEXT NOT NULL REFERENCES centres(id),
  district TEXT NOT NULL,
  rule_version_id TEXT REFERENCES course_rule_versions(id),
  rule_version INTEGER,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  version INTEGER NOT NULL DEFAULT 1,
  assigned_officer_id TEXT,
  sla_deadline TIMESTAMPTZ,
  escalated_at TIMESTAMPTZ,
  return_reason TEXT,
  submitted_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS batch_candidates (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL,
  roll_number TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  attendance INTEGER NOT NULL,
  marks INTEGER NOT NULL,
  practical_marks INTEGER,
  qualified BOOLEAN NOT NULL DEFAULT FALSE,
  evaluation_reason TEXT NOT NULL DEFAULT 'Pending evaluation',
  rule_version INTEGER,
  overridden BOOLEAN NOT NULL DEFAULT FALSE,
  override_reason TEXT,
  overridden_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS batch_candidate_roll_idx ON batch_candidates (batch_id, roll_number);

CREATE TABLE IF NOT EXISTS batch_approvals (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  officer_id TEXT NOT NULL,
  acted_on_behalf_of TEXT,
  decision TEXT NOT NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS batch_stage_officer_idx ON batch_approvals (batch_id, stage, officer_id);

CREATE TABLE IF NOT EXISTS officer_handovers (
  id TEXT PRIMARY KEY,
  from_officer_id TEXT NOT NULL,
  to_officer_id TEXT NOT NULL,
  district TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS correction_requests (
  id TEXT PRIMARY KEY,
  certificate_number TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  batch_id TEXT,
  current_name TEXT NOT NULL,
  requested_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  reviewed_by TEXT,
  review_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  details JSONB NOT NULL,
  correlation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
