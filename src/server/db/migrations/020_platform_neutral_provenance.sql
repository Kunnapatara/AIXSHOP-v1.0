-- AIXSHOP v1.0 — Migration 020: Platform-Neutral Server-Owned Product Provenance
-- Forward-only additive schema evolution preserving all applied history in Migrations 001–019.

CREATE TABLE IF NOT EXISTS product_provenance (
  workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  product_id VARCHAR(64) NOT NULL,
  platform VARCHAR(64) NOT NULL,
  source_classification VARCHAR(64) NOT NULL,
  external_product_id VARCHAR(255),
  external_updated_at VARCHAR(64),
  is_gift_card BOOLEAN NOT NULL DEFAULT FALSE,
  is_virtual BOOLEAN NOT NULL DEFAULT FALSE,
  is_downloadable BOOLEAN NOT NULL DEFAULT FALSE,
  gtin_exempt BOOLEAN NOT NULL DEFAULT FALSE,
  gtin_exempt_reason TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_product_provenance_workspace_platform
  ON product_provenance(workspace_id, platform);

CREATE INDEX IF NOT EXISTS idx_product_provenance_workspace_gtin_exempt
  ON product_provenance(workspace_id, gtin_exempt);

-- Idempotently backfill existing Shopify provenance rows while preserving shopify_product_provenance intact
INSERT INTO product_provenance (
  workspace_id,
  product_id,
  platform,
  source_classification,
  external_product_id,
  external_updated_at,
  is_gift_card,
  is_virtual,
  is_downloadable,
  gtin_exempt,
  gtin_exempt_reason,
  metadata_json,
  verified_at,
  created_at,
  updated_at
)
SELECT
  spp.workspace_id,
  spp.product_id,
  'shopify',
  'shopify_oauth',
  spp.shopify_product_id,
  spp.shopify_updated_at,
  spp.is_gift_card,
  FALSE,
  FALSE,
  spp.is_gift_card,
  CASE WHEN spp.is_gift_card THEN 'Shopify Admin Gift Card' ELSE NULL END,
  jsonb_build_object(
    'shopDomain', spp.shop_domain,
    'shopifyGid', spp.shopify_gid,
    'sourceType', spp.source_type
  ),
  spp.verified_at,
  spp.created_at,
  spp.updated_at
FROM shopify_product_provenance spp
ON CONFLICT (workspace_id, product_id) DO NOTHING;
