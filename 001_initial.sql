CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE alliances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE servers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alliance_id UUID REFERENCES alliances(id),
  discord_guild_id VARCHAR(20) UNIQUE NOT NULL,
  name VARCHAR(100),
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  protection_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ
);

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  discord_user_id VARCHAR(20) UNIQUE NOT NULL,
  username VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE staff_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alliance_id UUID REFERENCES alliances(id),
  user_id UUID NOT NULL REFERENCES users(id),
  role VARCHAR(50) NOT NULL,
  permissions JSONB NOT NULL DEFAULT '{}',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(alliance_id, user_id)
);

CREATE TABLE security_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  server_id UUID NOT NULL REFERENCES servers(id),
  module VARCHAR(60) NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  settings JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(server_id, module)
);

CREATE TABLE incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alliance_id UUID REFERENCES alliances(id),
  server_id UUID REFERENCES servers(id),
  discord_guild_id VARCHAR(20),
  incident_type VARCHAR(60) NOT NULL,
  severity VARCHAR(20) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'open',
  confidence NUMERIC(5,2),
  summary TEXT,
  evidence JSONB NOT NULL DEFAULT '{}',
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);

CREATE TABLE incident_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id),
  event_type VARCHAR(60) NOT NULL,
  actor_id VARCHAR(20),
  target_id VARCHAR(20),
  evidence JSONB NOT NULL DEFAULT '{}',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE response_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID REFERENCES incidents(id),
  server_id UUID REFERENCES servers(id),
  action_type VARCHAR(60) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'pending',
  requested_by VARCHAR(20),
  approved_by VARCHAR(20),
  executed_at TIMESTAMPTZ,
  result JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE threat_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alliance_id UUID NOT NULL REFERENCES alliances(id),
  indicator_type VARCHAR(40) NOT NULL,
  indicator_hash VARCHAR(128) NOT NULL,
  confidence NUMERIC(5,2) NOT NULL DEFAULT 0,
  status VARCHAR(30) NOT NULL DEFAULT 'pending_review',
  evidence JSONB NOT NULL DEFAULT '{}',
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(alliance_id, indicator_type, indicator_hash)
);

CREATE TABLE threat_votes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id UUID NOT NULL REFERENCES threat_reports(id),
  user_id UUID NOT NULL REFERENCES users(id),
  decision VARCHAR(20) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(report_id, user_id)
);

CREATE TABLE lockdown_states (
  discord_guild_id VARCHAR(20) PRIMARY KEY,
  reason TEXT NOT NULL,
  previous JSONB NOT NULL DEFAULT '[]',
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE alliance_operations (
  id UUID PRIMARY KEY,
  alliance_id UUID NOT NULL REFERENCES alliances(id),
  source_guild_id VARCHAR(20) NOT NULL,
  operation VARCHAR(60) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'pending',
  requested_by VARCHAR(20) NOT NULL,
  approvals JSONB NOT NULL DEFAULT '[]',
  results JSONB NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alliance_id UUID REFERENCES alliances(id),
  server_id UUID REFERENCES servers(id),
  actor_id VARCHAR(20),
  action VARCHAR(100) NOT NULL,
  details JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_incidents_guild_date ON incidents(discord_guild_id, opened_at DESC);
CREATE INDEX idx_incident_events_incident ON incident_events(incident_id);
CREATE INDEX idx_audit_server_date ON audit_logs(server_id, created_at DESC);
