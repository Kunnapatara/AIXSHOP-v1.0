import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import {
  createUnmeasuredFinancialImpact,
  ProtectionStoreError,
  type ProductSnapshotData,
} from './index';
import {
  PROTECTION_COLUMN_SPECIFIC_SET_NULL_FKS,
  PROTECTION_FK_FIX_MIGRATION_FILE,
  PROTECTION_MIGRATION_FILE,
  PROTECTION_REQUIRED_MIGRATIONS,
  PROTECTION_REQUIRED_TABLES,
} from '../../server/db/protectionRepository';
import { ProtectionMemoryStore } from '../../server/db/protectionMemoryStore';
import { ProtectionPostgresStore } from '../../server/db/protectionPostgresStore';
import { MemoryRepository } from '../../server/db/memoryRepository';
import { PostgresRepository } from '../../server/db/postgresRepository';
import {
  AUTHORITATIVE_REQUIRED_MIGRATIONS,
  computeMigrationChecksum,
  getDefaultMigrationsDir,
} from '../../server/db/migrate';
import { AUTHORITATIVE_PLANS } from '../../server/billing/types';
import {
  getCommercialPlanSummary,
  resolveProtectionCapabilityExtension,
  resolveWorkspacePlanEntitlement,
} from '../../server/services/entitlementService';
import type { StoreProfile } from '../../types';

function makeSnapshotData(overrides: Partial<ProductSnapshotData> = {}): ProductSnapshotData {
  return {
    title: 'Pro Running Shoe',
    status: 'active',
    brand: 'Acme Athletics',
    category: 'Footwear',
    handle: 'pro-running-shoe',
    onlineStoreUrl: 'https://example.myshopify.com/products/pro-running-shoe',
    currency: 'USD',
    price: 100,
    compareAtPrice: 120,
    availability: 'in_stock',
    sku: 'RUN-001',
    barcode: '012345678905',
    inventoryQuantity: null,
    inventoryAvailability: 'unavailable_scope',
    variantCount: 2,
    structuredDataPresent: true,
    ...overrides,
  };
}

function makeStoreProfile(overrides: Partial<StoreProfile> = {}): StoreProfile {
  return {
    name: 'Test Store',
    domain: 'test-store.myshopify.com',
    currency: 'USD',
    tier: 'Starter',
    skuCount: 20,
    skuLimit: 250,
    connectors: [],
    catalogCompletenessAvg: 80,
    truthBoundaryStrictness: 'strict',
    ...overrides,
  };
}

describe('Commerce Protection Foundation — Domain & Store Contracts', () => {
  it('createUnmeasuredFinancialImpact defaults to explicit not_measured with null amount', () => {
    const impact = createUnmeasuredFinancialImpact();
    assert.equal(impact.status, 'not_measured');
    assert.equal(impact.amountMinorUnits, null);
    assert.equal(impact.currency, null);
    assert.equal(impact.evidenceSource, null);
    assert.equal(impact.measurementWindowStart, null);
    assert.equal(impact.measurementWindowEnd, null);
  });

  it('MemoryStore deduplicates consecutive identical snapshots while preserving genuine price reverts ($100 -> $80 -> $100)', async () => {
    const store = new ProtectionMemoryStore();
    const base = { workspaceId: 'ws_a', storeId: 'store_a', productId: 'prod_1', source: 'shopify_admin_sync' as const };

    const first = await store.createSnapshot({
      ...base,
      snapshotData: makeSnapshotData({ price: 100 }),
      contentHash: 'hash_100',
      sourceVersion: 'v1',
      capturedAt: '2026-12-01T00:00:00.000Z',
    });
    assert.equal(first.deduplicated, false);

    // Consecutive identical contentHash is deduplicated
    const dupConsecutive = await store.createSnapshot({
      ...base,
      snapshotData: makeSnapshotData({ price: 100 }),
      contentHash: 'hash_100',
      sourceVersion: 'v2',
      capturedAt: '2026-12-01T01:00:00.000Z',
    });
    assert.equal(dupConsecutive.deduplicated, true);
    assert.equal(dupConsecutive.snapshot.id, first.snapshot.id);

    // Price drops to $80 -> new snapshot
    const drop = await store.createSnapshot({
      ...base,
      snapshotData: makeSnapshotData({ price: 80 }),
      contentHash: 'hash_80',
      sourceVersion: 'v3',
      capturedAt: '2026-12-01T02:00:00.000Z',
    });
    assert.equal(drop.deduplicated, false);
    assert.notEqual(drop.snapshot.id, first.snapshot.id);

    // Price reverts to $100 with a new sourceVersion -> new snapshot MUST be recorded
    const revert = await store.createSnapshot({
      ...base,
      snapshotData: makeSnapshotData({ price: 100 }),
      contentHash: 'hash_100',
      sourceVersion: 'v4',
      capturedAt: '2026-12-01T03:00:00.000Z',
    });
    assert.equal(revert.deduplicated, false);
    assert.notEqual(revert.snapshot.id, first.snapshot.id);

    // Replay of an older sourceVersion + contentHash is suppressed
    const replay = await store.createSnapshot({
      ...base,
      snapshotData: makeSnapshotData({ price: 100 }),
      contentHash: 'hash_100',
      sourceVersion: 'v1',
      capturedAt: '2026-12-01T04:00:00.000Z',
    });
    assert.equal(replay.deduplicated, true);

    const history = await store.getSnapshots('ws_a', { storeId: 'store_a', productId: 'prod_1' });
    assert.equal(history.length, 3);
    const latest = await store.getLatestSnapshot('ws_a', 'store_a', 'prod_1');
    assert.equal(latest?.id, revert.snapshot.id);
    assert.equal((latest?.snapshotData as ProductSnapshotData).inventoryAvailability, 'unavailable_scope');
    assert.equal((latest?.snapshotData as ProductSnapshotData).inventoryQuantity, null);

    // Returned object mutation must not corrupt internal store state
    (latest!.snapshotData as ProductSnapshotData).price = 99999;
    const latestAgain = await store.getLatestSnapshot('ws_a', 'store_a', 'prod_1');
    assert.equal((latestAgain?.snapshotData as ProductSnapshotData).price, 100);
  });

  it('MemoryStore enforces change event idempotency and links snapshots', async () => {
    const store = new ProtectionMemoryStore();
    const s1 = await store.createSnapshot({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      productId: 'prod_1',
      source: 'shopify_webhook',
      snapshotData: makeSnapshotData({ price: 100 }),
      contentHash: 'h1',
    });
    const s2 = await store.createSnapshot({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      productId: 'prod_1',
      source: 'shopify_webhook',
      snapshotData: makeSnapshotData({ price: 85 }),
      contentHash: 'h2',
    });

    const created = await store.createChangeEvent({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      eventId: 'evt_price_1',
      productId: 'prod_1',
      changeType: 'price_changed',
      fieldPath: 'variants[0].price',
      previousValue: 100,
      currentValue: 85,
      previousAvailability: 'present',
      currentAvailability: 'present',
      source: 'shopify_webhook',
      previousSnapshotId: s1.snapshot.id,
      currentSnapshotId: s2.snapshot.id,
    });
    assert.equal(created.duplicate, false);

    const dup = await store.createChangeEvent({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      eventId: 'evt_price_1',
      productId: 'prod_1',
      changeType: 'price_changed',
      fieldPath: 'variants[0].price',
      previousValue: 100,
      currentValue: 85,
      source: 'shopify_webhook',
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.event.id, created.event.id);

    const events = await store.getChangeEvents('ws_a', { productId: 'prod_1' });
    assert.equal(events.length, 1);
  });

  it('MemoryStore preserves explicit verification statuses and idempotency', async () => {
    const store = new ProtectionMemoryStore();
    const statuses = [
      'verified_match',
      'incorrect_data',
      'missing_data',
      'page_unavailable',
      'verification_failed',
    ] as const;

    for (const status of statuses) {
      const res = await store.createVerificationRun({
        workspaceId: 'ws_a',
        storeId: 'store_a',
        idempotencyKey: `ver_${status}`,
        productId: 'prod_1',
        verificationType: 'displayed_price',
        expectedValue: 100,
        actualValue: status === 'verified_match' ? 100 : null,
        verificationStatus: status,
        mismatchType: status === 'incorrect_data' ? 'price_mismatch' : 'none',
        evidence: {
          url: 'https://example.myshopify.com/products/pro-running-shoe',
          finalUrl: null,
          httpStatus: status === 'page_unavailable' ? 404 : 200,
          fetchStatus: null,
          redirectChain: [],
          rawSnippet: null,
          schemaBlockCount: null,
          notes: status,
        },
      });
      assert.equal(res.duplicate, false);
      assert.equal(res.verification.verificationStatus, status);
    }

    const dup = await store.createVerificationRun({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      idempotencyKey: 'ver_missing_data',
      productId: 'prod_1',
      verificationType: 'displayed_price',
      expectedValue: 100,
      actualValue: null,
      verificationStatus: 'missing_data',
      evidence: {},
    });
    assert.equal(dup.duplicate, true);

    const onlyMissing = await store.getVerificationRuns('ws_a', { verificationStatus: 'missing_data' });
    assert.equal(onlyMissing.length, 1);
    const onlyUnavailable = await store.getVerificationRuns('ws_a', { verificationStatus: 'page_unavailable' });
    assert.equal(onlyUnavailable.length, 1);
  });

  it('MemoryStore enforces risk scoring bounds, financial impact evidence invariant, alerts, and evidence-backed recovery', async () => {
    const store = new ProtectionMemoryStore();

    // Reject out-of-range priorityScore
    await assert.rejects(
      () =>
        store.createRiskIssue({
          workspaceId: 'ws_a',
          storeId: 'store_a',
          issueType: 'product_price_mismatch',
          severity: 'high',
          priorityScore: 150,
          priorityReason: 'Invalid test score',
        }),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'INVALID_TENANT_CONTEXT'
    );

    // Reject fabricated financial impact without verified_external_data + evidenceSource
    await assert.rejects(
      () =>
        store.createRiskIssue({
          workspaceId: 'ws_a',
          storeId: 'store_a',
          issueType: 'product_price_mismatch',
          severity: 'high',
          priorityScore: 80,
          priorityReason: 'Price mismatch',
          financialImpact: {
            status: 'not_measured',
            amountMinorUnits: 50000,
            currency: 'USD',
            evidenceSource: null,
            measurementWindowStart: null,
            measurementWindowEnd: null,
          },
        }),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'INVALID_TENANT_CONTEXT'
    );

    const issueRes = await store.createRiskIssue({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      dedupKey: 'issue_price_1',
      productId: 'prod_1',
      issueType: 'product_price_mismatch',
      severity: 'high',
      priorityScore: 85,
      priorityReason: 'Storefront displayed price differs from authoritative Shopify Admin price.',
    });
    assert.equal(issueRes.duplicate, false);
    assert.equal(issueRes.issue.financialImpact.status, 'not_measured');
    assert.equal(issueRes.issue.financialImpact.amountMinorUnits, null);

    const dupIssue = await store.createRiskIssue({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      dedupKey: 'issue_price_1',
      productId: 'prod_1',
      issueType: 'product_price_mismatch',
      severity: 'high',
      priorityScore: 85,
      priorityReason: 'Duplicate event',
    });
    assert.equal(dupIssue.duplicate, true);
    assert.equal(dupIssue.issue.id, issueRes.issue.id);

    // Alert + dedup + delivery attempts + acknowledge
    const alertRes = await store.createAlert({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      issueId: issueRes.issue.id,
      dedupKey: 'alert_price_1',
      alertType: 'risk_detected',
      severity: 'high',
      title: 'Price mismatch detected',
      summary: 'Displayed price does not match Shopify Admin price.',
    });
    assert.equal(alertRes.duplicate, false);

    const alertDup = await store.createAlert({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      issueId: issueRes.issue.id,
      dedupKey: 'alert_price_1',
      alertType: 'risk_detected',
      severity: 'high',
      title: 'Duplicate alert',
      summary: 'Duplicate summary',
    });
    assert.equal(alertDup.duplicate, true);

    const attempt1 = await store.recordAlertDeliveryAttempt({
      workspaceId: 'ws_a',
      alertId: alertRes.alert.id,
      channel: 'email',
      providerName: 'smtp',
      deliveryStatus: 'skipped_unconfigured',
    });
    assert.equal(attempt1.attemptNumber, 1);

    const acked = await store.acknowledgeAlert('ws_a', alertRes.alert.id, 'user_1');
    assert.equal(acked.status, 'acknowledged');
    assert.equal(acked.acknowledgedByUserId, 'user_1');
    assert.ok(acked.acknowledgedAt);

    // Cannot resolve risk issue without verification evidence
    await assert.rejects(
      () => store.updateRiskIssueStatus('ws_a', issueRes.issue.id, 'resolved'),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'RECOVERY_EVIDENCE_REQUIRED'
    );

    await assert.rejects(
      () =>
        store.createRecoveryEvent({
          workspaceId: 'ws_a',
          storeId: 'store_a',
          issueId: issueRes.issue.id,
          recoveryStatus: 'resolved',
          stage: 'verified_resolved',
          verificationEvidence: null,
        }),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'RECOVERY_EVIDENCE_REQUIRED'
    );

    // Positive verification run allows verified resolution
    const verifyRun = await store.createVerificationRun({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      productId: 'prod_1',
      verificationType: 'displayed_price',
      expectedValue: 100,
      actualValue: 100,
      verificationStatus: 'verified_match',
      evidence: { httpStatus: 200 },
    });

    const resolvedEvent = await store.createRecoveryEvent({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      issueId: issueRes.issue.id,
      idempotencyKey: 'rec_resolve_1',
      previousStatus: 'open',
      recoveryStatus: 'resolved',
      stage: 'verified_resolved',
      actorType: 'system',
      verificationRunId: verifyRun.verification.id,
      verificationEvidence: {
        verificationRunId: verifyRun.verification.id,
        beforeEvidenceRef: null,
        afterEvidenceRef: verifyRun.verification.id,
        verifiedAt: new Date().toISOString(),
        verificationOutcome: 'verified_match',
        summary: 'Storefront price verified to match Shopify Admin price.',
      },
    });
    assert.equal(resolvedEvent.duplicate, false);

    const dupRec = await store.createRecoveryEvent({
      workspaceId: 'ws_a',
      storeId: 'store_a',
      issueId: issueRes.issue.id,
      idempotencyKey: 'rec_resolve_1',
      previousStatus: 'open',
      recoveryStatus: 'resolved',
      stage: 'verified_resolved',
      verificationEvidence: { verificationOutcome: 'verified_match' },
    });
    assert.equal(dupRec.duplicate, true);
  });

  it('enforces strict tenant isolation between Workspace A and Workspace B', async () => {
    const store = new ProtectionMemoryStore();

    // Workspace B records
    const snapB = await store.createSnapshot({
      workspaceId: 'ws_b',
      storeId: 'store_b',
      productId: 'prod_b1',
      source: 'shopify_admin_sync',
      snapshotData: makeSnapshotData({ title: 'Secret B Product' }),
      contentHash: 'hash_b1',
    });
    const eventB = await store.createChangeEvent({
      workspaceId: 'ws_b',
      storeId: 'store_b',
      eventId: 'evt_b1',
      productId: 'prod_b1',
      changeType: 'price_changed',
      previousValue: 50,
      currentValue: 40,
      source: 'shopify_webhook',
      currentSnapshotId: snapB.snapshot.id,
    });
    const verB = await store.createVerificationRun({
      workspaceId: 'ws_b',
      storeId: 'store_b',
      productId: 'prod_b1',
      verificationType: 'displayed_price',
      expectedValue: 40,
      actualValue: 50,
      verificationStatus: 'incorrect_data',
      mismatchType: 'price_mismatch',
      evidence: { httpStatus: 200 },
    });
    const issueB = await store.createRiskIssue({
      workspaceId: 'ws_b',
      storeId: 'store_b',
      productId: 'prod_b1',
      issueType: 'product_price_mismatch',
      severity: 'critical',
      priorityScore: 95,
      priorityReason: 'Workspace B mismatch',
    });
    const alertB = await store.createAlert({
      workspaceId: 'ws_b',
      storeId: 'store_b',
      issueId: issueB.issue.id,
      alertType: 'risk_detected',
      severity: 'critical',
      title: 'Workspace B Alert',
      summary: 'Confidential',
    });
    await store.recordAlertDeliveryAttempt({
      workspaceId: 'ws_b',
      alertId: alertB.alert.id,
      channel: 'in_app',
      providerName: 'internal',
      deliveryStatus: 'sent_confirmed',
    });
    await store.createRecoveryEvent({
      workspaceId: 'ws_b',
      storeId: 'store_b',
      issueId: issueB.issue.id,
      recoveryStatus: 'open',
      stage: 'detected',
    });

    // Cross-workspace reads MUST return empty or null
    assert.equal((await store.getSnapshots('ws_a')).length, 0);
    assert.equal(await store.getLatestSnapshot('ws_a', 'store_b', 'prod_b1'), null);
    assert.equal((await store.getChangeEvents('ws_a')).length, 0);
    assert.equal(await store.getVerificationRunById('ws_a', verB.verification.id), null);
    assert.equal((await store.getVerificationRuns('ws_a')).length, 0);
    assert.equal(await store.getRiskIssueById('ws_a', issueB.issue.id), null);
    assert.equal((await store.getRiskIssues('ws_a')).length, 0);
    assert.equal(await store.getAlertById('ws_a', alertB.alert.id), null);
    assert.equal((await store.getAlertHistory('ws_a')).length, 0);
    assert.equal((await store.getAlertDeliveryAttempts('ws_a', alertB.alert.id)).length, 0);
    assert.equal((await store.getRecoveryHistory('ws_a', { issueId: issueB.issue.id })).length, 0);

    // Cross-workspace mutations & foreign-key references MUST be rejected
    await assert.rejects(
      () =>
        store.createChangeEvent({
          workspaceId: 'ws_a',
          storeId: 'store_a',
          eventId: 'evt_cross_1',
          productId: 'prod_a1',
          changeType: 'price_changed',
          previousValue: 10,
          currentValue: 20,
          source: 'shopify_admin_sync',
          previousSnapshotId: snapB.snapshot.id,
        }),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'TENANT_ISOLATION_VIOLATION'
    );
    await assert.rejects(
      () =>
        store.createAlert({
          workspaceId: 'ws_a',
          storeId: 'store_a',
          issueId: issueB.issue.id,
          alertType: 'risk_detected',
          severity: 'high',
          title: 'Cross-tenant alert',
          summary: 'Must fail',
        }),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'TENANT_ISOLATION_VIOLATION'
    );
    await assert.rejects(
      () => store.acknowledgeAlert('ws_a', alertB.alert.id, 'attacker'),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'RECORD_NOT_FOUND'
    );
    await assert.rejects(
      () =>
        store.recordAlertDeliveryAttempt({
          workspaceId: 'ws_a',
          alertId: alertB.alert.id,
          channel: 'email',
          providerName: 'smtp',
          deliveryStatus: 'failed',
        }),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'RECORD_NOT_FOUND'
    );
    await assert.rejects(
      () => store.updateRiskIssueStatus('ws_a', issueB.issue.id, 'acknowledged'),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'RECORD_NOT_FOUND'
    );
    await assert.rejects(
      () =>
        store.createRecoveryEvent({
          workspaceId: 'ws_a',
          storeId: 'store_a',
          issueId: issueB.issue.id,
          recoveryStatus: 'acknowledged',
          stage: 'merchant_reviewed',
        }),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'TENANT_ISOLATION_VIOLATION'
    );
    await assert.rejects(
      () =>
        store.createRecoveryEvent({
          workspaceId: 'ws_b',
          storeId: 'store_b',
          issueId: issueB.issue.id,
          recoveryStatus: 'resolved',
          stage: 'verified_resolved',
          verificationRunId: 'ver_nonexistent',
          verificationEvidence: { verificationOutcome: 'verified_match' },
        }),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'TENANT_ISOLATION_VIOLATION'
    );

    // Invalid/empty tenant context rejected
    await assert.rejects(
      () => store.getSnapshots('   '),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'INVALID_TENANT_CONTEXT'
    );
    await assert.rejects(
      () => store.getLatestSnapshot('ws_a', '', 'prod_a1'),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'INVALID_TENANT_CONTEXT'
    );

    // Verify Workspace B records remain untouched
    assert.equal(eventB.event.workspaceId, 'ws_b');
    assert.equal((await store.getAlertById('ws_b', alertB.alert.id))?.status, 'open');
  });

  it('ProtectionPostgresStore query-contract test (mock queryFn — NOT live PostgreSQL)', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const checksums = new Map(
      PROTECTION_REQUIRED_MIGRATIONS.map((id) => [
        id,
        computeMigrationChecksum(fs.readFileSync(path.join(getDefaultMigrationsDir(), id), 'utf8')),
      ])
    );

    let simulateMissing024 = false;
    let simulateNullConfdelsetcols = false;
    let simulateBadChecksum = false;

    const store = new ProtectionPostgresStore({
      queryFn: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes('information_schema.tables')) {
          return {
            rows: [...PROTECTION_REQUIRED_TABLES, 'schema_migrations'].map((table_name) => ({ table_name })) as T[],
            rowCount: PROTECTION_REQUIRED_TABLES.length + 1,
          };
        }
        if (sql.includes('schema_migrations')) {
          const rows = PROTECTION_REQUIRED_MIGRATIONS.filter(
            (id) => !(simulateMissing024 && id === PROTECTION_FK_FIX_MIGRATION_FILE)
          ).map((id) => ({
            id,
            checksum: simulateBadChecksum && id === PROTECTION_MIGRATION_FILE ? 'f'.repeat(64) : checksums.get(id),
          }));
          return {
            rows: rows as T[],
            rowCount: rows.length,
          };
        }
        if (sql.includes('pg_constraint') && sql.includes('confdelsetcols')) {
          const rows = PROTECTION_COLUMN_SPECIFIC_SET_NULL_FKS.map((f, idx) => ({
            table_name: f.table,
            constraint_name: f.constraintName,
            confdeltype: 'n',
            delete_set_cols: simulateNullConfdelsetcols && idx === 0 ? null : f.nullableColumn,
          }));
          return {
            rows: rows as T[],
            rowCount: rows.length,
          };
        }
        if (sql.includes('INSERT INTO catalog_change_events')) {
          return {
            rows: [
              {
                id: 'chg_1',
                workspace_id: 'ws_pg',
                store_id: 'store_pg',
                event_id: 'evt_pg_1',
                product_id: 'prod_1',
                variant_id: null,
                change_type: 'price_changed',
                field_path: 'price',
                previous_value_json: 100,
                current_value_json: 90,
                previous_availability: 'present',
                current_availability: 'present',
                source: 'shopify_webhook',
                source_event_ref: null,
                previous_snapshot_id: null,
                current_snapshot_id: null,
                detected_at: '2026-12-01T00:00:00.000Z',
                created_at: '2026-12-01T00:00:00.000Z',
              },
            ] as T[],
            rowCount: 1,
          };
        }
        return { rows: [] as T[], rowCount: 0 };
      },
    });

    const readiness = await store.checkProtectionSchemaReadiness();
    assert.equal(readiness.isReady, true);
    assert.equal(readiness.migrationId, PROTECTION_FK_FIX_MIGRATION_FILE);
    assert.equal(readiness.checksumVerified, true);
    assert.deepEqual(readiness.missingTables, []);
    assert.deepEqual(readiness.pendingMigrations, []);

    simulateMissing024 = true;
    const missing024 = await store.checkProtectionSchemaReadiness();
    assert.equal(missing024.isReady, false);
    assert.deepEqual(missing024.pendingMigrations, [PROTECTION_FK_FIX_MIGRATION_FILE]);
    simulateMissing024 = false;

    simulateBadChecksum = true;
    const badChecksum = await store.checkProtectionSchemaReadiness();
    assert.equal(badChecksum.isReady, false);
    assert.equal(badChecksum.checksumVerified, false);
    simulateBadChecksum = false;

    simulateNullConfdelsetcols = true;
    const badFk = await store.checkProtectionSchemaReadiness();
    assert.equal(badFk.isReady, false);
    assert.ok(badFk.invalidForeignKeys && badFk.invalidForeignKeys.length === 1);
    simulateNullConfdelsetcols = false;

    const change = await store.createChangeEvent({
      workspaceId: 'ws_pg',
      storeId: 'store_pg',
      eventId: 'evt_pg_1',
      productId: 'prod_1',
      changeType: 'price_changed',
      fieldPath: 'price',
      previousValue: 100,
      currentValue: 90,
      source: 'shopify_webhook',
    });
    assert.equal(change.duplicate, false);
    assert.equal(change.event.workspaceId, 'ws_pg');

    await store.getRiskIssues('ws_pg', { status: 'open', limit: 25 });
    const riskQuery = calls.find((c) => c.sql.includes('FROM protection_risk_issues'));
    assert.ok(riskQuery);
    assert.match(riskQuery.sql, /WHERE workspace_id = \$1/);
    assert.equal(riskQuery.params?.[0], 'ws_pg');
  });

  it('Migration 023 is strictly forward-only, defines all 7 tables with composite tenant keys, and does not touch mockData', () => {
    const filePath = path.join(getDefaultMigrationsDir(), PROTECTION_MIGRATION_FILE);
    assert.equal(fs.existsSync(filePath), true);
    const sql = fs.readFileSync(filePath, 'utf8');
    const checksum = computeMigrationChecksum(sql);
    assert.match(checksum, /^[a-f0-9]{64}$/);

    // All 7 protection tables present
    for (const table of PROTECTION_REQUIRED_TABLES) {
      assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${table}\\b`, 'i'));
    }

    // Must be forward-only and never alter/drop/truncate existing migrations' tables
    assert.doesNotMatch(sql, /\bDROP\s+TABLE\b/i);
    assert.doesNotMatch(sql, /\bTRUNCATE\s+TABLE\b/i);
    assert.doesNotMatch(sql, /\bALTER\s+TABLE\b/i);

    // Composite tenant primary keys & FK to stores(workspace_id, id) (excluding SQL comments)
    const sqlWithoutComments = sql.replace(/--.*$/gm, '');
    const pkMatches = sqlWithoutComments.match(/PRIMARY KEY\s*\(\s*workspace_id\s*,\s*id\s*\)/gi) ?? [];
    assert.equal(pkMatches.length, 7);
    assert.match(sqlWithoutComments, /REFERENCES\s+stores\s*\(\s*workspace_id\s*,\s*id\s*\)/i);

    // No mockData imports in protection modules
    const protectionDir = path.resolve(process.cwd(), 'src/domain/protection');
    for (const file of fs.readdirSync(protectionDir)) {
      if (file.endsWith('.test.ts')) continue;
      const content = fs.readFileSync(path.join(protectionDir, file), 'utf8');
      assert.doesNotMatch(content, /mockData/);
    }
  });

  it('Migration 024 fixes all 4 nullable composite FKs with column-specific ON DELETE SET NULL and is registered in AUTHORITATIVE_REQUIRED_MIGRATIONS', () => {
    const mig024Path = path.join(getDefaultMigrationsDir(), PROTECTION_FK_FIX_MIGRATION_FILE);
    assert.equal(fs.existsSync(mig024Path), true);
    const sql024 = fs.readFileSync(mig024Path, 'utf8');
    assert.match(computeMigrationChecksum(sql024), /^[a-f0-9]{64}$/);

    for (const fk of PROTECTION_COLUMN_SPECIFIC_SET_NULL_FKS) {
      assert.match(sql024, new RegExp(`DROP CONSTRAINT IF EXISTS\\s+${fk.constraintName}\\b`, 'i'));
      assert.match(
        sql024,
        new RegExp(`ON DELETE SET NULL\\s*\\(\\s*${fk.nullableColumn}\\s*\\)`, 'i')
      );
    }

    assert.doesNotMatch(sql024, /\bDROP\s+TABLE\b/i);
    assert.doesNotMatch(sql024, /\bTRUNCATE\s+TABLE\b/i);

    assert.ok(AUTHORITATIVE_REQUIRED_MIGRATIONS.includes(PROTECTION_MIGRATION_FILE));
    assert.ok(AUTHORITATIVE_REQUIRED_MIGRATIONS.includes(PROTECTION_FK_FIX_MIGRATION_FILE));
    assert.equal(
      AUTHORITATIVE_REQUIRED_MIGRATIONS[AUTHORITATIVE_REQUIRED_MIGRATIONS.length - 1],
      PROTECTION_FK_FIX_MIGRATION_FILE
    );
  });

  it('preserves existing billing plan prices and adds unconfigured protection capability extension points', () => {
    assert.equal(AUTHORITATIVE_PLANS['free_audit'].priceCents, 0);
    assert.equal(AUTHORITATIVE_PLANS['starter'].priceCents, 4900);
    assert.equal(AUTHORITATIVE_PLANS['growth'].priceCents, 14900);
    assert.equal(AUTHORITATIVE_PLANS['enterprise'].priceCents, 49900);

    const summary = getCommercialPlanSummary();
    assert.deepEqual(
      summary.map((p) => ({ tier: p.tier, priceCents: p.priceCents })),
      [
        { tier: 'Free Audit', priceCents: 0 },
        { tier: 'Starter', priceCents: 4900 },
        { tier: 'Growth', priceCents: 14900 },
        { tier: 'Enterprise', priceCents: 49900 },
      ]
    );

    const profile = makeStoreProfile({ tier: 'Growth', skuLimit: 2500 });
    const base = resolveWorkspacePlanEntitlement(profile);
    assert.equal(base.tier, 'Growth');
    assert.equal(base.skuLimit, 2500);
    assert.equal(base.protectionCapabilities, undefined);

    const extDefault = resolveProtectionCapabilityExtension(profile);
    assert.equal(extDefault.configured, false);
    assert.equal(extDefault.baseEntitlement.tier, 'Growth');
    assert.equal(extDefault.capabilities.maxMonitoredProducts, null);
    assert.equal(extDefault.capabilities.monitoringFrequency, null);
    assert.equal(extDefault.capabilities.historicalRetentionDays, null);

    const extConfigured = resolveProtectionCapabilityExtension(profile, null, {
      growth: {
        monitoringFrequency: 'daily',
        historicalRetentionDays: 90,
        alertChannels: ['in_app', 'email'],
      },
    });
    assert.equal(extConfigured.configured, true);
    assert.equal(extConfigured.capabilities.monitoringFrequency, 'daily');
    assert.equal(extConfigured.capabilities.historicalRetentionDays, 90);
    assert.deepEqual(extConfigured.capabilities.alertChannels, ['in_app', 'email']);
    assert.equal(extConfigured.capabilities.maxMonitoredProducts, null);
  });

  it('delegates protection repository cleanly from MemoryRepository and PostgresRepository', () => {
    const memoryRepo = new MemoryRepository(false);
    assert.equal(memoryRepo.protection.getBackendType(), 'memory');

    const fakePool = {
      query: async () => ({ rows: [], rowCount: 0 }),
      end: async () => {},
    } as unknown as Pool;
    const pgRepo = new PostgresRepository(fakePool);
    assert.equal(pgRepo.protection.getBackendType(), 'postgres');
  });
});
