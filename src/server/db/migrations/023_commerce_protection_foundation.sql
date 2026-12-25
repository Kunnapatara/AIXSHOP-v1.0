-- AIXSHOP — Migration 023: Commerce Protection Foundation (023_commerce_protection_foundation.sql)
-- Forward-only additive schema introducing multi-tenant tables for:
--   1. catalog_product_snapshots (Product / Variant Historical Snapshots)
--   2. catalog_change_events (Catalog Change Events with Before/After & Idempotency)
--   3. storefront_verification_runs (Storefront Truth Verification Runs & Evidence)
--   4. protection_risk_issues (Risk Issues separating Risk Score from Financial Impact)
--   5. merchant_alerts (Merchant Alerts with Deduplication & Acknowledgement)
--   6. alert_delivery_attempts (Notification Provider Delivery Attempts & Evidence)
--   7. recovery_workflow_events (Read-only Verified Recovery Workflow Audit Log)
--
-- Strictly additive: does NOT alter, drop, or rewrite any table created in Migrations 001–022.
-- Enforces strict workspace_id tenant isolation via composite PRIMARY KEY (workspace_id, id)
-- and composite FOREIGN KEY constraints referencing (workspace_id, ...).

-- 1. Product / Variant Historical Snapshots
CREATE TABLE IF NOT EXISTS catalog_product_snapshots (
  id VARCHAR(128) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  store_id VARCHAR(64) NOT NULL,
  entity_type VARCHAR(16) NOT NULL DEFAULT 'product',
  product_id VARCHAR(128) NOT NULL,
  variant_id VARCHAR(128),
  source VARCHAR(64) NOT NULL,
  source_version VARCHAR(128),
  snapshot_data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  content_hash VARCHAR(64) NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT fk_protection_snapshots_store_ws
    FOREIGN KEY (workspace_id, store_id)
    REFERENCES stores (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT chk_protection_snapshots_entity_type
    CHECK (entity_type IN ('product', 'variant')),
  CONSTRAINT chk_protection_snapshots_hash_len
    CHECK (char_length(content_hash) >= 16)
);

CREATE INDEX IF NOT EXISTS idx_protection_snapshots_ws_store_time
  ON catalog_product_snapshots(workspace_id, store_id, captured_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_snapshots_ws_product_time
  ON catalog_product_snapshots(workspace_id, product_id, captured_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_snapshots_ws_product_variant_time
  ON catalog_product_snapshots(workspace_id, store_id, product_id, (COALESCE(variant_id, '__product__')), captured_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_protection_snapshots_source_version
  ON catalog_product_snapshots(workspace_id, store_id, product_id, (COALESCE(variant_id, '__product__')), content_hash, source_version)
  WHERE source_version IS NOT NULL;

-- 2. Catalog Change Events
CREATE TABLE IF NOT EXISTS catalog_change_events (
  id VARCHAR(128) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  store_id VARCHAR(64) NOT NULL,
  event_id VARCHAR(192) NOT NULL,
  product_id VARCHAR(128) NOT NULL,
  variant_id VARCHAR(128),
  change_type VARCHAR(64) NOT NULL,
  field_path VARCHAR(255),
  previous_value_json JSONB,
  current_value_json JSONB,
  previous_availability VARCHAR(32) NOT NULL DEFAULT 'present',
  current_availability VARCHAR(32) NOT NULL DEFAULT 'present',
  source VARCHAR(64) NOT NULL,
  source_event_ref VARCHAR(192),
  previous_snapshot_id VARCHAR(128),
  current_snapshot_id VARCHAR(128),
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT uq_protection_change_events_ws_event_id
    UNIQUE (workspace_id, event_id),
  CONSTRAINT fk_protection_change_events_store_ws
    FOREIGN KEY (workspace_id, store_id)
    REFERENCES stores (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT fk_protection_change_events_prev_snap_ws
    FOREIGN KEY (workspace_id, previous_snapshot_id)
    REFERENCES catalog_product_snapshots (workspace_id, id) ON DELETE SET NULL,
  CONSTRAINT fk_protection_change_events_curr_snap_ws
    FOREIGN KEY (workspace_id, current_snapshot_id)
    REFERENCES catalog_product_snapshots (workspace_id, id) ON DELETE SET NULL,
  CONSTRAINT chk_protection_change_prev_avail
    CHECK (previous_availability IN ('present', 'missing', 'null_value', 'unavailable_scope', 'unavailable_source')),
  CONSTRAINT chk_protection_change_curr_avail
    CHECK (current_availability IN ('present', 'missing', 'null_value', 'unavailable_scope', 'unavailable_source'))
);

CREATE INDEX IF NOT EXISTS idx_protection_change_events_ws_store_time
  ON catalog_change_events(workspace_id, store_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_change_events_ws_product_time
  ON catalog_change_events(workspace_id, product_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_change_events_ws_type_time
  ON catalog_change_events(workspace_id, change_type, detected_at DESC);

-- 3. Storefront Verification Runs
CREATE TABLE IF NOT EXISTS storefront_verification_runs (
  id VARCHAR(128) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  store_id VARCHAR(64) NOT NULL,
  idempotency_key VARCHAR(192),
  product_id VARCHAR(128) NOT NULL,
  variant_id VARCHAR(128),
  verification_type VARCHAR(64) NOT NULL,
  target_url TEXT,
  final_url TEXT,
  http_status INTEGER,
  fetch_status VARCHAR(64),
  expected_value_json JSONB,
  actual_value_json JSONB,
  mismatch_type VARCHAR(64) NOT NULL DEFAULT 'none',
  verification_status VARCHAR(32) NOT NULL,
  evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT fk_protection_verifications_store_ws
    FOREIGN KEY (workspace_id, store_id)
    REFERENCES stores (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT chk_protection_verification_status
    CHECK (verification_status IN (
      'verified_match',
      'incorrect_data',
      'missing_data',
      'page_unavailable',
      'verification_failed',
      'skipped_rate_limited'
    ))
);

CREATE INDEX IF NOT EXISTS idx_protection_verifications_ws_store_time
  ON storefront_verification_runs(workspace_id, store_id, checked_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_verifications_ws_product_time
  ON storefront_verification_runs(workspace_id, product_id, checked_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_verifications_ws_status_time
  ON storefront_verification_runs(workspace_id, verification_status, checked_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_protection_verifications_ws_idem
  ON storefront_verification_runs(workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 4. Risk Issues
CREATE TABLE IF NOT EXISTS protection_risk_issues (
  id VARCHAR(128) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  store_id VARCHAR(64) NOT NULL,
  dedup_key VARCHAR(255),
  product_id VARCHAR(128),
  variant_id VARCHAR(128),
  issue_type VARCHAR(64) NOT NULL,
  severity VARCHAR(16) NOT NULL,
  priority_score INTEGER NOT NULL,
  priority_reason TEXT NOT NULL,
  evidence_references_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommendations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  financial_impact_status VARCHAR(32) NOT NULL DEFAULT 'not_measured',
  financial_impact_amount_minor BIGINT,
  financial_impact_currency VARCHAR(10),
  financial_impact_source TEXT,
  financial_impact_window_start TIMESTAMPTZ,
  financial_impact_window_end TIMESTAMPTZ,
  status VARCHAR(32) NOT NULL DEFAULT 'open',
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT fk_protection_risk_issues_store_ws
    FOREIGN KEY (workspace_id, store_id)
    REFERENCES stores (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT chk_protection_risk_severity
    CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  CONSTRAINT chk_protection_risk_priority_range
    CHECK (priority_score >= 0 AND priority_score <= 100),
  CONSTRAINT chk_protection_risk_status
    CHECK (status IN ('open', 'acknowledged', 'in_progress', 'verification_failed', 'resolved', 'reopened')),
  CONSTRAINT chk_protection_risk_financial_status
    CHECK (financial_impact_status IN ('not_measured', 'insufficient_data', 'verified_external_data')),
  CONSTRAINT chk_protection_risk_financial_evidence
    CHECK (
      financial_impact_amount_minor IS NULL
      OR (financial_impact_status = 'verified_external_data' AND financial_impact_source IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_protection_risk_issues_ws_store_time
  ON protection_risk_issues(workspace_id, store_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_risk_issues_ws_product_time
  ON protection_risk_issues(workspace_id, product_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_risk_issues_ws_status_priority
  ON protection_risk_issues(workspace_id, status, priority_score DESC, detected_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_protection_risk_issues_active_dedup
  ON protection_risk_issues(workspace_id, dedup_key)
  WHERE dedup_key IS NOT NULL AND status <> 'resolved';

-- 5. Merchant Alerts
CREATE TABLE IF NOT EXISTS merchant_alerts (
  id VARCHAR(128) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  store_id VARCHAR(64) NOT NULL,
  issue_id VARCHAR(128),
  dedup_key VARCHAR(255),
  alert_type VARCHAR(64) NOT NULL,
  severity VARCHAR(16) NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'open',
  delivery_status VARCHAR(32) NOT NULL DEFAULT 'pending',
  acknowledged_by_user_id VARCHAR(64),
  acknowledged_at TIMESTAMPTZ,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT fk_protection_alerts_store_ws
    FOREIGN KEY (workspace_id, store_id)
    REFERENCES stores (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT fk_protection_alerts_issue_ws
    FOREIGN KEY (workspace_id, issue_id)
    REFERENCES protection_risk_issues (workspace_id, id) ON DELETE SET NULL,
  CONSTRAINT chk_protection_alerts_severity
    CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  CONSTRAINT chk_protection_alerts_status
    CHECK (status IN ('open', 'acknowledged', 'muted', 'resolved')),
  CONSTRAINT chk_protection_alerts_delivery_status
    CHECK (delivery_status IN (
      'pending',
      'queued',
      'sent_confirmed',
      'accepted_by_provider',
      'failed',
      'permanently_failed',
      'skipped_unconfigured',
      'throttled'
    ))
);

CREATE INDEX IF NOT EXISTS idx_protection_alerts_ws_store_time
  ON merchant_alerts(workspace_id, store_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_alerts_ws_issue_time
  ON merchant_alerts(workspace_id, issue_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_alerts_ws_status_time
  ON merchant_alerts(workspace_id, status, delivery_status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_protection_alerts_ws_dedup
  ON merchant_alerts(workspace_id, dedup_key)
  WHERE dedup_key IS NOT NULL;

-- 6. Alert Delivery Attempts
CREATE TABLE IF NOT EXISTS alert_delivery_attempts (
  id VARCHAR(128) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  alert_id VARCHAR(128) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  provider_name VARCHAR(64) NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  delivery_status VARCHAR(32) NOT NULL,
  provider_message_id VARCHAR(255),
  provider_response_evidence_json JSONB,
  error_message TEXT,
  next_retry_at TIMESTAMPTZ,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT uq_protection_alert_attempt_seq
    UNIQUE (workspace_id, alert_id, channel, attempt_number),
  CONSTRAINT fk_protection_delivery_alert_ws
    FOREIGN KEY (workspace_id, alert_id)
    REFERENCES merchant_alerts (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT chk_protection_delivery_channel
    CHECK (channel IN ('in_app', 'email', 'webhook')),
  CONSTRAINT chk_protection_delivery_attempt_positive
    CHECK (attempt_number >= 1),
  CONSTRAINT chk_protection_delivery_status
    CHECK (delivery_status IN (
      'pending',
      'queued',
      'sent_confirmed',
      'accepted_by_provider',
      'failed',
      'permanently_failed',
      'skipped_unconfigured',
      'throttled'
    ))
);

CREATE INDEX IF NOT EXISTS idx_protection_alert_deliveries_ws_alert
  ON alert_delivery_attempts(workspace_id, alert_id, attempted_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_alert_deliveries_retry
  ON alert_delivery_attempts(workspace_id, delivery_status, next_retry_at)
  WHERE next_retry_at IS NOT NULL;

-- 7. Recovery Workflow Events
CREATE TABLE IF NOT EXISTS recovery_workflow_events (
  id VARCHAR(128) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  store_id VARCHAR(64) NOT NULL,
  issue_id VARCHAR(128) NOT NULL,
  idempotency_key VARCHAR(192),
  previous_status VARCHAR(32),
  recovery_status VARCHAR(32) NOT NULL,
  stage VARCHAR(64) NOT NULL,
  actor_user_id VARCHAR(64),
  actor_type VARCHAR(32) NOT NULL DEFAULT 'system',
  verification_run_id VARCHAR(128),
  verification_evidence_json JSONB,
  note TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT fk_protection_recovery_store_ws
    FOREIGN KEY (workspace_id, store_id)
    REFERENCES stores (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT fk_protection_recovery_issue_ws
    FOREIGN KEY (workspace_id, issue_id)
    REFERENCES protection_risk_issues (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT fk_protection_recovery_verif_ws
    FOREIGN KEY (workspace_id, verification_run_id)
    REFERENCES storefront_verification_runs (workspace_id, id) ON DELETE SET NULL,
  CONSTRAINT chk_protection_recovery_prev_status
    CHECK (
      previous_status IS NULL
      OR previous_status IN ('open', 'acknowledged', 'in_progress', 'verification_failed', 'resolved', 'reopened')
    ),
  CONSTRAINT chk_protection_recovery_status
    CHECK (recovery_status IN ('open', 'acknowledged', 'in_progress', 'verification_failed', 'resolved', 'reopened')),
  CONSTRAINT chk_protection_recovery_actor_type
    CHECK (actor_type IN ('merchant', 'system', 'scheduler')),
  CONSTRAINT chk_protection_recovery_resolved_evidence
    CHECK (recovery_status <> 'resolved' OR verification_evidence_json IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_protection_recovery_ws_store_time
  ON recovery_workflow_events(workspace_id, store_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_recovery_ws_issue_time
  ON recovery_workflow_events(workspace_id, issue_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_protection_recovery_ws_status_time
  ON recovery_workflow_events(workspace_id, recovery_status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_protection_recovery_ws_idem
  ON recovery_workflow_events(workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
