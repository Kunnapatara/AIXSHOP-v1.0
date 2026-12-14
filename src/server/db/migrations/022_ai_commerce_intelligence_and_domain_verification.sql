-- AIXSHOP v1.0 — Migration 022: AI Commerce Store Knowledge, Domain Verification Challenges,
-- Product Intelligence Snapshots, Feed Platform Lifecycle Statuses, and Enhanced Visibility Citations
-- Forward-only additive schema evolution preserving all applied history in Migrations 001–021.

CREATE TABLE IF NOT EXISTS store_knowledge_profiles (
  id VARCHAR(128) PRIMARY KEY,
  workspace_id VARCHAR(64) NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ai_provider_status VARCHAR(32) NOT NULL DEFAULT 'not_configured',
  last_analyzed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_store_knowledge_profiles_ws
  ON store_knowledge_profiles(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS domain_verification_challenges (
  id VARCHAR(128) PRIMARY KEY,
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  domain VARCHAR(255) NOT NULL,
  method VARCHAR(32) NOT NULL,
  token VARCHAR(255) NOT NULL,
  txt_record_host VARCHAR(255) NOT NULL,
  txt_record_value VARCHAR(255) NOT NULL,
  well_known_url TEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  failure_reason TEXT,
  evidence_json JSONB,
  expires_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_domain_verification_challenges_ws_created
  ON domain_verification_challenges(workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_domain_verification_challenges_ws_domain
  ON domain_verification_challenges(workspace_id, domain, status);

CREATE TABLE IF NOT EXISTS product_intelligence_snapshots (
  id VARCHAR(128) PRIMARY KEY,
  workspace_id VARCHAR(64) NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ai_provider_status VARCHAR(32) NOT NULL DEFAULT 'not_configured',
  products_analyzed INTEGER NOT NULL DEFAULT 0,
  variants_analyzed INTEGER NOT NULL DEFAULT 0,
  avg_confidence_score INTEGER NOT NULL DEFAULT 0,
  conflicts_count INTEGER NOT NULL DEFAULT 0,
  analyzed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_product_intelligence_snapshots_ws
  ON product_intelligence_snapshots(workspace_id, analyzed_at DESC);

CREATE TABLE IF NOT EXISTS feed_platform_statuses (
  id VARCHAR(128) PRIMARY KEY,
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  platform VARCHAR(64) NOT NULL,
  lifecycle_status VARCHAR(32) NOT NULL DEFAULT 'not_connected',
  last_validated_at TIMESTAMPTZ,
  last_exported_at TIMESTAMPTZ,
  last_submitted_at TIMESTAMPTZ,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, platform)
);

CREATE INDEX IF NOT EXISTS idx_feed_platform_statuses_ws
  ON feed_platform_statuses(workspace_id, updated_at DESC);

ALTER TABLE ai_visibility_metrics
  ADD COLUMN IF NOT EXISTS citation_url TEXT,
  ADD COLUMN IF NOT EXISTS mention_context TEXT,
  ADD COLUMN IF NOT EXISTS position_rank INTEGER,
  ADD COLUMN IF NOT EXISTS mentioned_products_json JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE ai_visibility_observation_history
  ADD COLUMN IF NOT EXISTS citation_url TEXT,
  ADD COLUMN IF NOT EXISTS mention_context TEXT,
  ADD COLUMN IF NOT EXISTS position_rank INTEGER,
  ADD COLUMN IF NOT EXISTS mentioned_products_json JSONB NOT NULL DEFAULT '[]'::jsonb;
