import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Pool, PoolConfig } from 'pg';
import { getPostgresPoolConfig } from './index';
import { checkMigrationStatus, runMigrations } from './migrate';
import { PostgresRepository } from './postgresRepository';
import { ProtectionPostgresStore } from './protectionPostgresStore';
import {
  PROTECTION_FK_FIX_MIGRATION_FILE,
  PROTECTION_MIGRATION_FILE,
  PROTECTION_REQUIRED_TABLES,
} from './protectionRepository';
import { ProtectionStoreError } from '../../domain/protection';

const PG_CONFIG = getPostgresPoolConfig();
const SKIP_REASON = PG_CONFIG
  ? undefined
  : 'Live PostgreSQL environment (DATABASE_URL / SQL_HOST / PGHOST) is not configured';

const PROT_DB_PREFIX = 'aixshop_prot_test_';

function buildTempDbName(): string {
  const candidate = `${PROT_DB_PREFIX}${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  if (!/^aixshop_prot_test_[a-z0-9_]+$/.test(candidate) || candidate.length > 63) {
    throw new Error(`Invalid temporary PostgreSQL database identifier: ${candidate}`);
  }
  return candidate;
}

function buildDatabasePoolConfig(baseConfig: PoolConfig, targetDbName: string): PoolConfig {
  if (baseConfig.connectionString) {
    const parsed = new URL(baseConfig.connectionString);
    parsed.pathname = `/${targetDbName}`;
    return {
      ...baseConfig,
      connectionString: parsed.toString(),
    };
  }
  return {
    ...baseConfig,
    database: targetDbName,
  };
}

describe('Commerce Protection Foundation — Live PostgreSQL 16 Integration', () => {
  it(
    'runs Migrations 001–024, verifies readiness/checksums, executes all 14 CRUD/isolation/rollback scenarios, and verifies Migration 024 composite FK delete semantics',
    { skip: SKIP_REASON },
    async () => {
      assert.ok(PG_CONFIG);
      const dbName = buildTempDbName();
      const adminPool = new Pool(PG_CONFIG);
      let isolatedPool: Pool | null = null;
      let secondPool: Pool | null = null;
      let dbCreated = false;
      let originalDbName = '';
      let testFailed = false;

      try {
        // Use a disposable temporary database (matching migrate.test.ts and postgresEntitlements.test.ts)
        // instead of a sibling schema so Migrations 008/009 information_schema.columns checks
        // never collide with tables already migrated in public.
        const origRes = await adminPool.query<{ db: string }>('SELECT current_database() AS db');
        originalDbName = origRes.rows[0]?.db || '';
        assert.ok(originalDbName, 'Administrative connection must resolve current_database()');
        assert.notEqual(dbName, originalDbName, 'Temporary database name must differ from original database');

        await adminPool.query(`CREATE DATABASE "${dbName}"`);
        dbCreated = true;

        isolatedPool = new Pool(buildDatabasePoolConfig(PG_CONFIG, dbName));
        secondPool = new Pool(buildDatabasePoolConfig(PG_CONFIG, dbName));

        const dbCheck = await isolatedPool.query<{ db: string }>('SELECT current_database() AS db');
        assert.equal(dbCheck.rows[0]?.db, dbName);

        // 0. Apply all migrations including 023 and 024 on a clean PostgreSQL 16 database
        const migResult = await runMigrations(isolatedPool);
        assert.ok(migResult.applied.includes(PROTECTION_MIGRATION_FILE));
        assert.ok(migResult.applied.includes(PROTECTION_FK_FIX_MIGRATION_FILE));

        const migStatus = await checkMigrationStatus(isolatedPool);
        assert.equal(migStatus.isUpToDate, true);
        assert.equal(migStatus.integrityVerified, true);
        assert.deepEqual(migStatus.pendingMigrations, []);
        assert.deepEqual(migStatus.checksumMismatches, []);

        const repoA = new PostgresRepository(isolatedPool);
        const repoB = new PostgresRepository(secondPool);

        // 13. Verify schema readiness, all 7 Protection tables, and migration checksum integrity
        const overallReady = await repoA.checkSchemaReadiness();
        assert.equal(overallReady.isReady, true, overallReady.error);

        const protReady = await repoA.protection.checkProtectionSchemaReadiness();
        assert.equal(protReady.isReady, true, protReady.error);
        assert.equal(protReady.checksumVerified, true);
        assert.deepEqual(protReady.missingTables, []);

        const tableCheck = await isolatedPool.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables
           WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
          [[...PROTECTION_REQUIRED_TABLES]]
        );
        assert.equal(tableCheck.rows.length, PROTECTION_REQUIRED_TABLES.length);

        // Seed two isolated tenant workspaces and stores
        await isolatedPool.query(
          `INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)`,
          ['ws_int_a', 'Workspace A', `ws-int-a-${dbName}`, 'ws_int_b', 'Workspace B', `ws-int-b-${dbName}`]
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

        // 14. Rollback behavior inside a real PostgreSQL BEGIN/ROLLBACK transaction.
        // Note: PostgresRepository.withWorkspaceLock() only acquires a session advisory lock
        // (inTransaction: false); it does not open a SQL transaction on its own.
        const rollbackEventId = 'evt_pg_rollback_1';
        const rollbackIssueDedup = 'risk_pg_rollback_1';
        const rollbackAlertDedup = 'alert_pg_rollback_1';
        const txClient = await isolatedPool.connect();
        try {
          const txStore = new ProtectionPostgresStore({
            queryFn: (sql, params) => txClient.query(sql, params) as any,
          });
          await txClient.query('BEGIN');
          await txStore.createChangeEvent({
            workspaceId: 'ws_int_a',
            storeId: 'store_int_a',
            eventId: rollbackEventId,
            productId: 'prod_1',
            changeType: 'title_changed',
            previousValue: 'Old',
            currentValue: 'New',
            source: 'shopify_webhook',
          });
          const rbIssue = await txStore.createRiskIssue({
            workspaceId: 'ws_int_a',
            storeId: 'store_int_a',
            dedupKey: rollbackIssueDedup,
            productId: 'prod_1',
            issueType: 'product_price_mismatch',
            severity: 'medium',
            priorityScore: 50,
            priorityReason: 'Rollback verification issue',
          });
          await txStore.createAlert({
            workspaceId: 'ws_int_a',
            storeId: 'store_int_a',
            issueId: rbIssue.issue.id,
            dedupKey: rollbackAlertDedup,
            alertType: 'risk_detected',
            severity: 'medium',
            title: 'Rollback Alert',
            summary: 'Must not persist after ROLLBACK',
          });

          // Separate connection must not observe uncommitted writes (PostgreSQL MVCC)
          assert.equal(
            (await repoB.protection.getChangeEvents('ws_int_a')).some((e) => e.eventId === rollbackEventId),
            false
          );

          throw new Error('Intentional rollback trigger');
        } catch (err) {
          await txClient.query('ROLLBACK');
          assert.match(err instanceof Error ? err.message : String(err), /Intentional rollback trigger/);
        } finally {
          txClient.release();
        }
        const afterRollbackEvents = await repoB.protection.getChangeEvents('ws_int_a');
        assert.equal(afterRollbackEvents.some((e) => e.eventId === rollbackEventId), false);
        assert.equal(afterRollbackEvents.length, 1);
        assert.equal(afterRollbackEvents[0].eventId, 'evt_pg_int_1');
        assert.equal((await repoB.protection.getRiskIssues('ws_int_a')).length, 1);
        assert.equal((await repoB.protection.getAlertHistory('ws_int_a')).length, 1);

        // Migration 024 composite FK delete semantics (all 4 nullable FKs; workspace_id NEVER nulled!)
        await isolatedPool.query(
          `DELETE FROM catalog_product_snapshots WHERE workspace_id = $1 AND id = $2`,
          ['ws_int_a', snap1.snapshot.id]
        );
        const [changeAfterPrevSnapDelete] = await repoB.protection.getChangeEvents('ws_int_a');
        assert.equal(changeAfterPrevSnapDelete.workspaceId, 'ws_int_a');
        assert.equal(changeAfterPrevSnapDelete.previousSnapshotId, null);
        assert.equal(changeAfterPrevSnapDelete.currentSnapshotId, snap2.snapshot.id);

        await isolatedPool.query(
          `DELETE FROM catalog_product_snapshots WHERE workspace_id = $1 AND id = $2`,
          ['ws_int_a', snap2.snapshot.id]
        );
        const [changeAfterCurrSnapDelete] = await repoB.protection.getChangeEvents('ws_int_a');
        assert.equal(changeAfterCurrSnapDelete.workspaceId, 'ws_int_a');
        assert.equal(changeAfterCurrSnapDelete.previousSnapshotId, null);
        assert.equal(changeAfterCurrSnapDelete.currentSnapshotId, null);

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

        // Tampered checksum MUST fail both Protection readiness and overall schema readiness
        await isolatedPool.query(
          `UPDATE schema_migrations SET checksum = $2 WHERE id = $1`,
          [PROTECTION_MIGRATION_FILE, 'a'.repeat(64)]
        );
        const tamperedReady = await repoA.protection.checkProtectionSchemaReadiness();
        assert.equal(tamperedReady.isReady, false);
        assert.equal(tamperedReady.checksumVerified, false);

        const tamperedOverall = await repoA.checkSchemaReadiness();
        assert.equal(tamperedOverall.isReady, false);

        // Parent workspace/store CASCADE deletion succeeds cleanly
        await isolatedPool.query(`DELETE FROM workspaces WHERE id = $1`, ['ws_int_a']);
        const remainingAlerts = await isolatedPool.query(
          `SELECT COUNT(*)::int AS cnt FROM merchant_alerts WHERE workspace_id = $1`,
          ['ws_int_a']
        );
        assert.equal(remainingAlerts.rows[0].cnt, 0);
      } catch (err) {
        testFailed = true;
        throw err;
      } finally {
        await isolatedPool?.end().catch(() => {});
        await secondPool?.end().catch(() => {});
        if (dbCreated && dbName.startsWith(PROT_DB_PREFIX) && dbName !== originalDbName) {
          try {
            const verRes = await adminPool.query<{ ver: string }>('SHOW server_version_num');
            const serverVersionNum = parseInt(verRes.rows[0]?.ver || '0', 10);
            if (serverVersionNum >= 130000) {
              await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
            } else {
              await adminPool.query(
                `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
                [dbName]
              );
              await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
            }
          } catch (dropErr) {
            if (!testFailed) throw dropErr;
          }
        }
        await adminPool.end().catch(() => {});
      }
    }
  );
});
