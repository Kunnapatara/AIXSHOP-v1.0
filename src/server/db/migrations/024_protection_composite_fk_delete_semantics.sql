-- AIXSHOP — Migration 024: Protection Composite FK Delete Semantics (024_protection_composite_fk_delete_semantics.sql)
-- Forward-only corrective migration fixing the four nullable composite foreign keys introduced in Migration 023.
--
-- Root cause:
--   Migration 023 declared composite foreign keys:
--     FOREIGN KEY (workspace_id, <nullable_id>) REFERENCES <parent>(workspace_id, id) ON DELETE SET NULL
--   Because workspace_id is NOT NULL, PostgreSQL attempts to set BOTH columns (including workspace_id) to NULL
--   when a referenced child row is deleted, raising a NOT NULL constraint violation (23502).
--
-- Fix (PostgreSQL 15+ / 16 column-specific SET NULL):
--   Use ON DELETE SET NULL (<nullable_column>) so ONLY the nullable reference column is cleared while
--   workspace_id stays intact, tenant isolation is strictly preserved, immutable historical evidence rows
--   remain intact, and parent workspace/store ON DELETE CASCADE deletions succeed without conflict.
--
-- Strictly additive/forward-only: Migration 023 file contents remain untouched.

-- 1. catalog_change_events.previous_snapshot_id -> catalog_product_snapshots(workspace_id, id)
ALTER TABLE catalog_change_events
  DROP CONSTRAINT IF EXISTS fk_protection_change_events_prev_snap_ws;

ALTER TABLE catalog_change_events
  ADD CONSTRAINT fk_protection_change_events_prev_snap_ws
  FOREIGN KEY (workspace_id, previous_snapshot_id)
  REFERENCES catalog_product_snapshots (workspace_id, id)
  ON DELETE SET NULL (previous_snapshot_id);

-- 2. catalog_change_events.current_snapshot_id -> catalog_product_snapshots(workspace_id, id)
ALTER TABLE catalog_change_events
  DROP CONSTRAINT IF EXISTS fk_protection_change_events_curr_snap_ws;

ALTER TABLE catalog_change_events
  ADD CONSTRAINT fk_protection_change_events_curr_snap_ws
  FOREIGN KEY (workspace_id, current_snapshot_id)
  REFERENCES catalog_product_snapshots (workspace_id, id)
  ON DELETE SET NULL (current_snapshot_id);

-- 3. merchant_alerts.issue_id -> protection_risk_issues(workspace_id, id)
ALTER TABLE merchant_alerts
  DROP CONSTRAINT IF EXISTS fk_protection_alerts_issue_ws;

ALTER TABLE merchant_alerts
  ADD CONSTRAINT fk_protection_alerts_issue_ws
  FOREIGN KEY (workspace_id, issue_id)
  REFERENCES protection_risk_issues (workspace_id, id)
  ON DELETE SET NULL (issue_id);

-- 4. recovery_workflow_events.verification_run_id -> storefront_verification_runs(workspace_id, id)
ALTER TABLE recovery_workflow_events
  DROP CONSTRAINT IF EXISTS fk_protection_recovery_verif_ws;

ALTER TABLE recovery_workflow_events
  ADD CONSTRAINT fk_protection_recovery_verif_ws
  FOREIGN KEY (workspace_id, verification_run_id)
  REFERENCES storefront_verification_runs (workspace_id, id)
  ON DELETE SET NULL (verification_run_id);
