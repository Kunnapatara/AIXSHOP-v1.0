import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Pool } from 'pg';
import { getPostgresPoolConfig } from './index';
import { runMigrations } from './migrate';
import { PostgresRepository } from './postgresRepository';
import {
  PROTECTION_FK_FIX_MIGRATION_FILE,
  PROTECTION_MIGRATION_FILE,
} from './protectionRepository';
import { ProtectionStoreError } from '../../domain/protection';

const PG_CONFIG = getPostgresPoolConfig();
const SKIP_REASON = PG_CONFIG
  ? undefined
  : 'Live PostgreSQL environment (DATABASE_URL / SQL_HOST / PGHOST) is not configured';

function withSearchPathConfig(baseConfig: NonNullable<typeof PG_CONFIG>, schemaName: string) {
  return {
    ...baseConfig,
    options: `-c search_path=${schemaName}`,
  };
}

describe('Commerce Protection Foundation — Live PostgreSQL 16 Integration', () => {
  it(
    'runs Migrations 001–024, verifies readiness/checksums, executes all 14 CRUD/isolation/rollback scenarios, and verifies Migration 024 composite FK delete semantics',
    { skip: SKIP_REASON },
    async () => {
      assert.ok(PG_CONFIG);
      const schemaName = `aixshop_prot_${crypto.randomBytes(6).toString('hex')}`;
      const adminPool = new Pool(PG_CONFIG);
      let isolatedPool: Pool | null = null;
      let secondPool: Pool | null = null;

      try {
        await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
        isolatedPool = new Pool(withSearchPathConfig(PG_CONFIG, schemaName));
        secondPool = new Pool(withSearchPathConfig(PG_CONFIG, schemaName));

        // 0. Apply all migrations including 023 and 024 on a clean PostgreSQL 16 schema
        const migResult = await runMigrations(isolatedPool);
        assert.ok(migResult.applied.includes(PROTECTION_MIGRATION_FILE));
        assert.ok(migResult.applied.includes(PROTECTION_FK_FIX_MIGRATION_FILE));

        const repoA = new PostgresRepository(isolatedPool);
        const repoB = new PostgresRepository(secondPool);

        // 13. Verify schema readiness and migration checksum integrity
        const overallReady = await repoA.checkSchemaReadiness();
        assert.equal(overallReady.isReady, true, overallReady.error);

        const protReady = await repoA.protection.checkProtectionSchemaReadiness();
        assert.equal(protReady.isReady, true, protReady.error);
        assert.equal(protReady.checksumVerified, true);
        assert.deepEqual(protReady.missingTables, []);

        // Seed two isolated tenant workspaces and stores
        await isolatedPool.query(
          `INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)`,
          ['ws_int_a', 'Workspace A', `ws-int-a-${schemaName}`, 'ws_int_b', 'Workspace B', `ws-int-b-${schemaName}`]
        );
        await isolatedPool.query(
          `INSERT INTO stores (id, workspace_id, name, domain, currency, tier)
           VALUES ($1, $2, 'Store A', 'store-a.myshopify.com', 'USD', 'Growth'),
                  ($3, $4, 'Store B', 'store-b.myshopify.com', 'USD', 'Growth')`,
          ['store_int_a', 'ws_int_a', 'store_int_b', 'ws_int_b']
        );

        // 1. Create a Snapshot
        const snap1 = await repoA.protection.createSnapshot({
          workspaceId: 'ws_int_a',
          storeId: 'store_int_a',
          productId: 'prod_1',
          source: 'shopify_admin_sync',
          sourceVersion: 'v1',
          contentHash: '11111111111111111111111111111111',
          snapshotData: {
            title: 'Live PG Product',
            status: 'active',
            brand: 'Test',
            category: 'Apparel',
            handle: 'live-pg-product',
            onlineStoreUrl: 'https://store-a.myshopify.com/products/live-pg-product',
            currency: 'USD',
            price: 100,
            compareAtPrice: null,
            availability: 'in_stock',
            sku: 'LIVE-1',
            barcode: null,
            inventoryQuantity: null,
            inventoryAvailability: 'unavailable_scope',
            variantCount: 1,
            structuredDataPresent: true,
          },
        });
        assert.equal(snap1.deduplicated, false);

        const snap2 = await repoA.protection.createSnapshot({
          workspaceId: 'ws_int_a',
          storeId: 'store_int_a',
          productId: 'prod_1',
          source: 'shopify_webhook',
          sourceVersion: 'v2',
          contentHash: '22222222222222222222222222222222',
          snapshotData: {
            title: 'Live PG Product',
            status: 'active',
            brand: 'Test',
            category: 'Apparel',
            handle: 'live-pg-product',
            onlineStoreUrl: 'https://store-a.myshopify.com/products/live-pg-product',
            currency: 'USD',
            price: 80,
            compareAtPrice: null,
            availability: 'in_stock',
            sku: 'LIVE-1',
            barcode: null,
            inventoryQuantity: null,
            inventoryAvailability: 'unavailable_scope',
            variantCount: 1,
            structuredDataPresent: true,
          },
        });
        assert.equal(snap2.deduplicated, false);

        // 2. Retrieve Snapshot by Workspace (from a second connection pool)
        const snapsA = await repoB.protection.getSnapshots('ws_int_a', { storeId: 'store_int_a', productId: 'prod_1' });
        assert.equal(snapsA.length, 2);

        // 3. Create a Change Event
        const changeRes = await repoA.protection.createChangeEvent({
          workspaceId: 'ws_int_a',
          storeId: 'store_int_a',
          eventId: 'evt_pg_int_1',
          productId: 'prod_1',
          changeType: 'price_changed',
          fieldPath: 'price',
          previousValue: 100,
          currentValue: 80,
          source: 'shopify_webhook',
          previousSnapshotId: snap1.snapshot.id,
          currentSnapshotId: snap2.snapshot.id,
        });
        assert.equal(changeRes.duplicate, false);

        // 4. Reject / deduplicate duplicate event IDs
        const dupChangeRes = await repoB.protection.createChangeEvent({
          workspaceId: 'ws_int_a',
          storeId: 'store_int_a',
          eventId: 'evt_pg_int_1',
          productId: 'prod_1',
          changeType: 'price_changed',
          fieldPath: 'price',
          previousValue: 100,
          currentValue: 80,
          source: 'shopify_webhook',
        });
        assert.equal(dupChangeRes.duplicate, true);
        assert.equal(dupChangeRes.event.id, changeRes.event.id);

        // 5. Create a Verification Run
        const verifRes = await repoA.protection.createVerificationRun({
          workspaceId: 'ws_int_a',
          storeId: 'store_int_a',
          idempotencyKey: 'verif_pg_int_1',
          productId: 'prod_1',
          verificationType: 'displayed_price',
          expectedValue: 80,
          actualValue: 100,
          mismatchType: 'price_mismatch',
          verificationStatus: 'incorrect_data',
          evidence: { httpStatus: 200, url: 'https://store-a.myshopify.com/products/live-pg-product' },
        });
        assert.equal(verifRes.duplicate, false);

        // 6. Create a Risk Issue
        const issueRes = await repoA.protection.createRiskIssue({
          workspaceId: 'ws_int_a',
          storeId: 'store_int_a',
          dedupKey: 'risk_pg_int_1',
          productId: 'prod_1',
          issueType: 'product_price_mismatch',
          severity: 'high',
          priorityScore: 85,
          priorityReason: 'Displayed price differs from authoritative Shopify Admin price.',
        });
        assert.equal(issueRes.duplicate, false);

        // 7. Create an Alert
        const alertRes = await repoA.protection.createAlert({
          workspaceId: 'ws_int_a',
          storeId: 'store_int_a',
          issueId: issueRes.issue.id,
          dedupKey: 'alert_pg_int_1',
          alertType: 'risk_detected',
          severity: 'high',
          title: 'Price Mismatch Detected',
          summary: 'Storefront shows 100 instead of 80.',
        });
        assert.equal(alertRes.duplicate, false);

        // 8. Record Alert Delivery Attempt
        const attemptRes = await repoA.protection.recordAlertDeliveryAttempt({
          workspaceId: 'ws_int_a',
          alertId: alertRes.alert.id,
          channel: 'email',
          providerName: 'smtp',
          deliveryStatus: 'skipped_unconfigured',
        });
        assert.equal(attemptRes.attemptNumber, 1);

        // 9. Create Recovery Event
        const recRes = await repoA.protection.createRecoveryEvent({
          workspaceId: 'ws_int_a',
          storeId: 'store_int_a',
          issueId: issueRes.issue.id,
          idempotencyKey: 'rec_pg_int_1',
          previousStatus: 'open',
          recoveryStatus: 'resolved',
          stage: 'verified_resolved',
          verificationRunId: verifRes.verification.id,
          verificationEvidence: { verificationOutcome: 'verified_match', verificationRunId: verifRes.verification.id },
        });
        assert.equal(recRes.duplicate, false);

        // 10. Retrieve complete history
        assert.equal((await repoB.protection.getChangeEvents('ws_int_a')).length, 1);
        assert.equal((await repoB.protection.getVerificationRuns('ws_int_a')).length, 1);
        assert.equal((await repoB.protection.getRiskIssues('ws_int_a')).length, 1);
        assert.equal((await repoB.protection.getAlertHistory('ws_int_a')).length, 1);
        assert.equal((await repoB.protection.getAlertDeliveryAttempts('ws_int_a', alertRes.alert.id)).length, 1);
        assert.equal((await repoB.protection.getRecoveryHistory('ws_int_a')).length, 1);

        // 11. Cross-workspace access rejected
        assert.equal((await repoB.protection.getSnapshots('ws_int_b')).length, 0);
        assert.equal((await repoB.protection.getChangeEvents('ws_int_b')).length, 0);
        assert.equal(await repoB.protection.getRiskIssueById('ws_int_b', issueRes.issue.id), null);
        assert.equal(await repoB.protection.getAlertById('ws_int_b', alertRes.alert.id), null);
        await assert.rejects(
          () => repoB.protection.acknowledgeAlert('ws_int_b', alertRes.alert.id, 'user_b'),
          (err: unknown) => err instanceof ProtectionStoreError && err.code === 'RECORD_NOT_FOUND'
        );
        await assert.rejects(
          () =>
            repoB.protection.createAlert({
              workspaceId: 'ws_int_b',
              storeId: 'store_int_b',
              issueId: issueRes.issue.id, // belongs to ws_int_a!
              alertType: 'risk_detected',
              severity: 'high',
              title: 'Cross-tenant FK',
              summary: 'Must be blocked by composite FK',
            })
        );

        // 12. Invalid FK references rejected
        await assert.rejects(() =>
          repoA.protection.createSnapshot({
            workspaceId: 'ws_int_a',
            storeId: 'store_does_not_exist',
            productId: 'prod_1',
            source: 'shopify_admin_sync',
            contentHash: '33333333333333333333333333333333',
            snapshotData: {},
          })
        );

        // 14. Rollback behavior via AsyncLocalStorage transaction context inside withWorkspaceLock
        const rollbackEventId = 'evt_pg_rollback_1';
        await assert.rejects(() =>
          repoA.withWorkspaceLock('ws_int_a', async () => {
            await repoA.protection.createChangeEvent({
              workspaceId: 'ws_int_a',
              storeId: 'store_int_a',
              eventId: rollbackEventId,
              productId: 'prod_1',
              changeType: 'title_changed',
              previousValue: 'Old',
              currentValue: 'New',
              source: 'shopify_webhook',
            });
            throw new Error('Intentional rollback trigger');
          })
        );
        const afterRollback = await repoB.protection.getChangeEvents('ws_int_a');
        assert.equal(afterRollback.some((e) => e.eventId === rollbackEventId), false);

        // Migration 024 composite FK delete semantics (workspace_id NEVER nulled!)
        await isolatedPool.query(
          `DELETE FROM catalog_product_snapshots WHERE workspace_id = $1 AND id = $2`,
          ['ws_int_a', snap1.snapshot.id]
        );
        const [changeAfterSnapDelete] = await repoB.protection.getChangeEvents('ws_int_a');
        assert.equal(changeAfterSnapDelete.workspaceId, 'ws_int_a');
        assert.equal(changeAfterSnapDelete.previousSnapshotId, null);
        assert.equal(changeAfterSnapDelete.currentSnapshotId, snap2.snapshot.id);

        await isolatedPool.query(
          `DELETE FROM storefront_verification_runs WHERE workspace_id = $1 AND id = $2`,
          ['ws_int_a', verifRes.verification.id]
        );
        const [recAfterVerifDelete] = await repoB.protection.getRecoveryHistory('ws_int_a');
        assert.equal(recAfterVerifDelete.workspaceId, 'ws_int_a');
        assert.equal(recAfterVerifDelete.verificationRunId, null);
        assert.ok(recAfterVerifDelete.verificationEvidence);

        await isolatedPool.query(
          `DELETE FROM protection_risk_issues WHERE workspace_id = $1 AND id = $2`,
          ['ws_int_a', issueRes.issue.id]
        );
        const alertAfterIssueDelete = await repoB.protection.getAlertById('ws_int_a', alertRes.alert.id);
        assert.ok(alertAfterIssueDelete);
        assert.equal(alertAfterIssueDelete.workspaceId, 'ws_int_a');
        assert.equal(alertAfterIssueDelete.issueId, null);

        // Tampered checksum MUST fail readiness
        await isolatedPool.query(
          `UPDATE schema_migrations SET checksum = $2 WHERE id = $1`,
          [PROTECTION_MIGRATION_FILE, 'a'.repeat(64)]
        );
        const tamperedReady = await repoA.protection.checkProtectionSchemaReadiness();
        assert.equal(tamperedReady.isReady, false);
        assert.equal(tamperedReady.checksumVerified, false);

        // Parent workspace/store CASCADE deletion succeeds cleanly
        await isolatedPool.query(`DELETE FROM workspaces WHERE id = $1`, ['ws_int_a']);
        const remainingAlerts = await isolatedPool.query(
          `SELECT COUNT(*)::int AS cnt FROM merchant_alerts WHERE workspace_id = $1`,
          ['ws_int_a']
        );
        assert.equal(remainingAlerts.rows[0].cnt, 0);
      } finally {
        await isolatedPool?.end().catch(() => {});
        await secondPool?.end().catch(() => {});
        await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => {});
        await adminPool.end().catch(() => {});
      }
    }
  );
});
