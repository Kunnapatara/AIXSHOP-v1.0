-- AIXSHOP v1.0 — Migration 021: Account Email Verification & Mandatory Shopify GDPR Compliance Events
-- Forward-only additive schema evolution preserving all applied history in Migrations 001–020.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS email_verification_tokens (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(128) UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  requested_ip VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_user_expires
  ON email_verification_tokens(user_id, expires_at);

CREATE TABLE IF NOT EXISTS shopify_compliance_events (
  id VARCHAR(128) PRIMARY KEY,
  topic VARCHAR(64) NOT NULL,
  shop_domain VARCHAR(255) NOT NULL,
  workspace_id VARCHAR(64),
  delivery_id VARCHAR(128),
  event_key VARCHAR(255) NOT NULL,
  customer_id VARCHAR(128),
  orders_requested_count INTEGER NOT NULL DEFAULT 0,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  action_taken VARCHAR(128) NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (shop_domain, topic, event_key)
);

CREATE INDEX IF NOT EXISTS idx_shopify_compliance_events_shop
  ON shopify_compliance_events(shop_domain, topic, processed_at DESC);

ALTER TABLE shopify_webhook_events
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_shopify_webhook_events_recovery
  ON shopify_webhook_events(status, next_retry_at, updated_at);
