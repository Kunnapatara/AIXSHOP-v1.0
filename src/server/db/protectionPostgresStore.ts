import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import {
  AlertDeliveryAttemptRecord,
  AlertQueryOptions,
  CatalogChangeEventRecord,
  ChangeEventQueryOptions,
  CreateAlertResult,
  CreateCatalogChangeEventInput,
  CreateChangeEventResult,
  CreateMerchantAlertInput,
  CreateProductSnapshotInput,
  CreateRecoveryEventInput,
  CreateRecoveryEventResult,
  CreateRiskIssueInput,
  CreateRiskIssueResult,
  CreateSnapshotResult,
  CreateVerificationRunInput,
  CreateVerificationRunResult,
  MerchantAlertRecord,
  ProductSnapshotRecord,
  ProtectionJsonObject,
  ProtectionJsonValue,
  ProtectionStoreError,
  RecoveryHistoryQueryOptions,
  RecoveryStatus,
  RecoveryWorkflowEventRecord,
  RecordAlertDeliveryAttemptInput,
  RiskIssueQueryOptions,
  RiskIssueRecord,
  SnapshotQueryOptions,
  StorefrontVerificationRunRecord,
  VerificationRunQueryOptions,
} from '../../domain/protection';
import { computeMigrationChecksum, getDefaultMigrationsDir, sanitizeDiagnosticMessage } from './migrate';
import {
  assertRecoveryResolutionEvidence,
  assertValidPriorityScore,
  assertValidTenantContext,
  assertValidWorkspaceId,
  clampQueryLimit,
  clampQueryOffset,
  generateProtectionId,
  normalizeAndValidateFinancialImpact,
  normalizeIsoTimestamp,
  PROTECTION_COLUMN_SPECIFIC_SET_NULL_FKS,
  PROTECTION_FK_FIX_MIGRATION_FILE,
  PROTECTION_MIGRATION_FILE,
  PROTECTION_REQUIRED_MIGRATIONS,
  PROTECTION_REQUIRED_TABLES,
  ProtectionRepository,
  ProtectionSchemaReadinessResult,
  RiskIssueListQueryOptions,
  RiskIssueListResult,
  RiskIssueSortField,
  RiskIssueSortOrder,
  RiskIssueSummaryCounts,
} from './protectionRepository';

export type ProtectionPgQueryFn = <T = Record<string, unknown>>(
  sql: string,
  params?: unknown[]
) => Promise<{ rows: T[]; rowCount: number | null }>;

export interface ProtectionPostgresStoreOptions {
  pool?: Pool;
  queryFn?: ProtectionPgQueryFn;
}

function parseJsonValue(raw: unknown): ProtectionJsonValue {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as ProtectionJsonValue;
    } catch {
      return raw;
    }
  }
  return raw as ProtectionJsonValue;
}

function parseJsonObject(raw: unknown): ProtectionJsonObject {
  if (raw === null || raw === undefined) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as ProtectionJsonObject)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as ProtectionJsonObject;
  }
  return {};
}

function toIso(raw: unknown): string {
  if (raw instanceof Date) return raw.toISOString();
  if (typeof raw === 'string' && raw) return new Date(raw).toISOString();
  return new Date(0).toISOString();
}

function toNullableIso(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  return toIso(raw);
}

function mapSnapshotRow(r: Record<string, unknown>): ProductSnapshotRecord {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    storeId: String(r.store_id),
    entityType: r.entity_type === 'variant' ? 'variant' : 'product',
    productId: String(r.product_id),
    variantId: r.variant_id ? String(r.variant_id) : null,
    source: String(r.source) as ProductSnapshotRecord['source'],
    capturedAt: toIso(r.captured_at),
    sourceVersion: r.source_version ? String(r.source_version) : null,
    snapshotData: parseJsonObject(r.snapshot_data_json),
    contentHash: String(r.content_hash),
    createdAt: toIso(r.created_at),
  };
}

function mapChangeEventRow(r: Record<string, unknown>): CatalogChangeEventRecord {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    storeId: String(r.store_id),
    eventId: String(r.event_id),
    productId: String(r.product_id),
    variantId: r.variant_id ? String(r.variant_id) : null,
    changeType: String(r.change_type) as CatalogChangeEventRecord['changeType'],
    fieldPath: r.field_path ? String(r.field_path) : null,
    previousValue: parseJsonValue(r.previous_value_json),
    currentValue: parseJsonValue(r.current_value_json),
    previousAvailability: String(r.previous_availability) as CatalogChangeEventRecord['previousAvailability'],
    currentAvailability: String(r.current_availability) as CatalogChangeEventRecord['currentAvailability'],
    source: String(r.source) as CatalogChangeEventRecord['source'],
    sourceEventRef: r.source_event_ref ? String(r.source_event_ref) : null,
    previousSnapshotId: r.previous_snapshot_id ? String(r.previous_snapshot_id) : null,
    currentSnapshotId: r.current_snapshot_id ? String(r.current_snapshot_id) : null,
    detectedAt: toIso(r.detected_at),
    createdAt: toIso(r.created_at),
  };
}

function mapVerificationRow(r: Record<string, unknown>): StorefrontVerificationRunRecord {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    storeId: String(r.store_id),
    idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
    productId: String(r.product_id),
    variantId: r.variant_id ? String(r.variant_id) : null,
    verificationType: String(r.verification_type) as StorefrontVerificationRunRecord['verificationType'],
    targetUrl: r.target_url ? String(r.target_url) : null,
    finalUrl: r.final_url ? String(r.final_url) : null,
    httpStatus: typeof r.http_status === 'number' ? r.http_status : null,
    fetchStatus: r.fetch_status ? (String(r.fetch_status) as StorefrontVerificationRunRecord['fetchStatus']) : null,
    expectedValue: parseJsonValue(r.expected_value_json),
    actualValue: parseJsonValue(r.actual_value_json),
    mismatchType: String(r.mismatch_type) as StorefrontVerificationRunRecord['mismatchType'],
    verificationStatus: String(r.verification_status) as StorefrontVerificationRunRecord['verificationStatus'],
    evidence: parseJsonObject(r.evidence_json),
    checkedAt: toIso(r.checked_at),
    createdAt: toIso(r.created_at),
  };
}

function mapRiskIssueRow(r: Record<string, unknown>): RiskIssueRecord {
  const rawRefs = r.evidence_references_json;
  const rawRecs = r.recommendations_json;
  const evidenceReferences = Array.isArray(rawRefs)
    ? (rawRefs as RiskIssueRecord['evidenceReferences'])
    : typeof rawRefs === 'string'
    ? (JSON.parse(rawRefs) as RiskIssueRecord['evidenceReferences'])
    : [];
  const recommendations = Array.isArray(rawRecs)
    ? (rawRecs as RiskIssueRecord['recommendations'])
    : typeof rawRecs === 'string'
    ? (JSON.parse(rawRecs) as RiskIssueRecord['recommendations'])
    : [];

  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    storeId: String(r.store_id),
    dedupKey: r.dedup_key ? String(r.dedup_key) : null,
    productId: r.product_id ? String(r.product_id) : null,
    variantId: r.variant_id ? String(r.variant_id) : null,
    issueType: String(r.issue_type) as RiskIssueRecord['issueType'],
    severity: String(r.severity) as RiskIssueRecord['severity'],
    priorityScore: Number(r.priority_score),
    priorityReason: String(r.priority_reason),
    evidenceReferences,
    recommendations,
    financialImpact: {
      status: String(r.financial_impact_status) as RiskIssueRecord['financialImpact']['status'],
      amountMinorUnits:
        r.financial_impact_amount_minor !== null && r.financial_impact_amount_minor !== undefined
          ? Number(r.financial_impact_amount_minor)
          : null,
      currency: r.financial_impact_currency ? String(r.financial_impact_currency) : null,
      evidenceSource: r.financial_impact_source ? String(r.financial_impact_source) : null,
      measurementWindowStart: toNullableIso(r.financial_impact_window_start),
      measurementWindowEnd: toNullableIso(r.financial_impact_window_end),
    },
    status: String(r.status) as RiskIssueRecord['status'],
    detectedAt: toIso(r.detected_at),
    lastSeenAt: toIso(r.last_seen_at),
    resolvedAt: toNullableIso(r.resolved_at),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapAlertRow(r: Record<string, unknown>): MerchantAlertRecord {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    storeId: String(r.store_id),
    issueId: r.issue_id ? String(r.issue_id) : null,
    dedupKey: r.dedup_key ? String(r.dedup_key) : null,
    alertType: String(r.alert_type) as MerchantAlertRecord['alertType'],
    severity: String(r.severity) as MerchantAlertRecord['severity'],
    title: String(r.title),
    summary: String(r.summary),
    status: String(r.status) as MerchantAlertRecord['status'],
    deliveryStatus: String(r.delivery_status) as MerchantAlertRecord['deliveryStatus'],
    acknowledgedByUserId: r.acknowledged_by_user_id ? String(r.acknowledged_by_user_id) : null,
    acknowledgedAt: toNullableIso(r.acknowledged_at),
    metadata: parseJsonObject(r.metadata_json),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapDeliveryAttemptRow(r: Record<string, unknown>): AlertDeliveryAttemptRecord {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    alertId: String(r.alert_id),
    channel: String(r.channel) as AlertDeliveryAttemptRecord['channel'],
    providerName: String(r.provider_name),
    attemptNumber: Number(r.attempt_number),
    deliveryStatus: String(r.delivery_status) as AlertDeliveryAttemptRecord['deliveryStatus'],
    providerMessageId: r.provider_message_id ? String(r.provider_message_id) : null,
    providerResponseEvidence:
      r.provider_response_evidence_json === null || r.provider_response_evidence_json === undefined
        ? null
        : parseJsonObject(r.provider_response_evidence_json),
    errorMessage: r.error_message ? String(r.error_message) : null,
    nextRetryAt: toNullableIso(r.next_retry_at),
    attemptedAt: toIso(r.attempted_at),
    createdAt: toIso(r.created_at),
  };
}

function mapRecoveryRow(r: Record<string, unknown>): RecoveryWorkflowEventRecord {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    storeId: String(r.store_id),
    issueId: String(r.issue_id),
    idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
    previousStatus: r.previous_status ? (String(r.previous_status) as RecoveryStatus) : null,
    recoveryStatus: String(r.recovery_status) as RecoveryStatus,
    stage: String(r.stage) as RecoveryWorkflowEventRecord['stage'],
    actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
    actorType: String(r.actor_type) as RecoveryWorkflowEventRecord['actorType'],
    verificationRunId: r.verification_run_id ? String(r.verification_run_id) : null,
    verificationEvidence:
      r.verification_evidence_json === null || r.verification_evidence_json === undefined
        ? null
        : parseJsonObject(r.verification_evidence_json),
    note: r.note ? String(r.note) : null,
    resolvedAt: toNullableIso(r.resolved_at),
    createdAt: toIso(r.created_at),
  };
}

/**
 * Modular PostgreSQL store for Commerce Protection foundation tables (Migration 023).
 * Uses parameterized SQL exclusively and enforces workspace_id scoping in every query.
 */
export class ProtectionPostgresStore implements ProtectionRepository {
  private readonly queryFn: ProtectionPgQueryFn;

  constructor(options: ProtectionPostgresStoreOptions) {
    if (options.queryFn) {
      this.queryFn = options.queryFn;
    } else if (options.pool) {
      const pool = options.pool;
      this.queryFn = (sql, params) => pool.query(sql, params) as Promise<{ rows: never[]; rowCount: number | null }>;
    } else {
      throw new Error('ProtectionPostgresStore requires either a PostgreSQL Pool or a queryFn.');
    }
  }

  getBackendType(): 'postgres' {
    return 'postgres';
  }

  async resolveStoreId(workspaceId: string): Promise<string | null> {
    const ws = assertValidWorkspaceId(workspaceId);
    const res = await this.queryFn<{ id: string }>(
      `SELECT id FROM stores WHERE workspace_id = $1 LIMIT 1`,
      [ws]
    );
    return res.rows.length > 0 && res.rows[0].id ? String(res.rows[0].id) : null;
  }

  async checkProtectionSchemaReadiness(): Promise<ProtectionSchemaReadinessResult> {
    try {
      const tableRes = await this.queryFn<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()`
      );
      const existingTables = new Set(tableRes.rows.map((r) => String(r.table_name).toLowerCase()));
      const missingTables = PROTECTION_REQUIRED_TABLES.filter((t) => !existingTables.has(t));

      const appliedMigrations: string[] = [];
      const pendingMigrations: string[] = [];
      let checksumVerified = false;

      if (existingTables.has('schema_migrations')) {
        const migRes = await this.queryFn<{ id: string; checksum: string | null }>(
          `SELECT id, checksum FROM schema_migrations WHERE id = ANY($1::text[])`,
          [[...PROTECTION_REQUIRED_MIGRATIONS]]
        );
        const migMap = new Map(migRes.rows.map((r) => [String(r.id), r.checksum ?? null]));
        const migrationsDir = getDefaultMigrationsDir();

        let allChecksumsMatch = true;
        for (const requiredId of PROTECTION_REQUIRED_MIGRATIONS) {
          if (!migMap.has(requiredId)) {
            pendingMigrations.push(requiredId);
            allChecksumsMatch = false;
            continue;
          }
          appliedMigrations.push(requiredId);
          const recorded = migMap.get(requiredId);
          const migPath = path.join(migrationsDir, requiredId);
          if (!recorded || !fs.existsSync(migPath)) {
            allChecksumsMatch = false;
            continue;
          }
          const diskChecksum = computeMigrationChecksum(fs.readFileSync(migPath, 'utf8'));
          if (recorded !== diskChecksum) {
            allChecksumsMatch = false;
          }
        }
        checksumVerified = pendingMigrations.length === 0 && allChecksumsMatch;
      } else {
        pendingMigrations.push(...PROTECTION_REQUIRED_MIGRATIONS);
      }

      const migrationApplied = pendingMigrations.length === 0;
      const invalidForeignKeys: string[] = [];

      // Verify PostgreSQL 15+/16 column-specific ON DELETE SET NULL (<nullable_col>) so workspace_id is never nulled
      if (missingTables.length === 0 && migrationApplied) {
        const fkRes = await this.queryFn<{
          table_name: string;
          constraint_name: string;
          confdeltype: string;
          delete_set_cols: string | null;
        }>(
          `SELECT
             src_t.relname AS table_name,
             c.conname AS constraint_name,
             c.confdeltype::text AS confdeltype,
             (
               SELECT string_agg(att.attname, ',' ORDER BY u.attpos)
               FROM unnest(c.confdelsetcols) WITH ORDINALITY AS u(attnum, attpos)
               JOIN pg_attribute att ON att.attrelid = c.conrelid AND att.attnum = u.attnum
             ) AS delete_set_cols
           FROM pg_constraint c
           JOIN pg_class src_t ON c.conrelid = src_t.oid
           JOIN pg_namespace src_ns ON src_t.relnamespace = src_ns.oid
           WHERE src_ns.nspname = current_schema()
             AND c.contype = 'f'
             AND c.conname = ANY($1::text[])`,
          [PROTECTION_COLUMN_SPECIFIC_SET_NULL_FKS.map((f) => f.constraintName)]
        );

        const fkMap = new Map(fkRes.rows.map((r) => [String(r.constraint_name), r]));
        for (const expected of PROTECTION_COLUMN_SPECIFIC_SET_NULL_FKS) {
          const actual = fkMap.get(expected.constraintName);
          if (!actual) {
            invalidForeignKeys.push(`${expected.table}.${expected.constraintName} (missing)`);
            continue;
          }
          if (actual.confdeltype !== 'n') {
            invalidForeignKeys.push(
              `${expected.table}.${expected.constraintName} (expected ON DELETE SET NULL, got "${actual.confdeltype}")`
            );
            continue;
          }
          const deleteCols = actual.delete_set_cols
            ? actual.delete_set_cols.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
            : [];
          if (deleteCols.length !== 1 || deleteCols[0] !== expected.nullableColumn) {
            invalidForeignKeys.push(
              `${expected.table}.${expected.constraintName} (expected ON DELETE SET NULL (${expected.nullableColumn}), got [${deleteCols.join(', ') || 'ALL COLUMNS'}])`
            );
          }
        }
      }

      const isReady =
        missingTables.length === 0 &&
        migrationApplied &&
        checksumVerified &&
        invalidForeignKeys.length === 0;
      const latestMigrationId = PROTECTION_FK_FIX_MIGRATION_FILE;

      return {
        isReady,
        migrationId: isReady ? latestMigrationId : (pendingMigrations[0] ?? PROTECTION_MIGRATION_FILE),
        migrationApplied,
        checksumVerified,
        missingTables,
        appliedMigrations,
        pendingMigrations,
        ...(invalidForeignKeys.length > 0 ? { invalidForeignKeys } : {}),
        ...(isReady
          ? {}
          : {
              error:
                missingTables.length > 0
                  ? `Missing protection tables: ${missingTables.join(', ')}. Run "npm run db:migrate".`
                  : !migrationApplied
                  ? `Pending protection migration(s): ${pendingMigrations.join(', ')}. Run "npm run db:migrate".`
                  : !checksumVerified
                  ? `Checksum mismatch or missing migration checksum for protection migrations (${PROTECTION_REQUIRED_MIGRATIONS.join(', ')}).`
                  : `Invalid protection composite FK delete semantics: ${invalidForeignKeys.join('; ')}. Run "npm run db:migrate".`,
            }),
      };
    } catch (err) {
      return {
        isReady: false,
        migrationId: PROTECTION_MIGRATION_FILE,
        migrationApplied: false,
        checksumVerified: false,
        missingTables: [...PROTECTION_REQUIRED_TABLES],
        pendingMigrations: [...PROTECTION_REQUIRED_MIGRATIONS],
        error: sanitizeDiagnosticMessage(err),
      };
    }
  }

  async createSnapshot(input: CreateProductSnapshotInput): Promise<CreateSnapshotResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    const id = input.id?.trim() || generateProtectionId('snap');
    const variantId = input.variantId ?? null;
    const entityType = input.entityType ?? (variantId ? 'variant' : 'product');
    const sourceVersion = input.sourceVersion ?? null;
    const capturedAt = normalizeIsoTimestamp(input.capturedAt);

    if (sourceVersion !== null) {
      const existingByVersion = await this.queryFn(
        `SELECT * FROM catalog_product_snapshots
         WHERE workspace_id = $1 AND store_id = $2 AND product_id = $3
           AND COALESCE(variant_id, '__product__') = COALESCE($4, '__product__')
           AND content_hash = $5 AND source_version = $6
         LIMIT 1`,
        [workspaceId, storeId, input.productId, variantId, input.contentHash, sourceVersion]
      );
      if (existingByVersion.rows.length > 0) {
        return { snapshot: mapSnapshotRow(existingByVersion.rows[0]), deduplicated: true };
      }
    }

    const latest = await this.getLatestSnapshot(workspaceId, storeId, input.productId, variantId);
    if (latest && latest.contentHash === input.contentHash) {
      return { snapshot: latest, deduplicated: true };
    }

    const insertRes = await this.queryFn(
      `INSERT INTO catalog_product_snapshots (
        id, workspace_id, store_id, entity_type, product_id, variant_id,
        source, source_version, snapshot_data_json, content_hash, captured_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::timestamptz)
      ON CONFLICT DO NOTHING
      RETURNING *`,
      [
        id,
        workspaceId,
        storeId,
        entityType,
        input.productId,
        variantId,
        input.source,
        sourceVersion,
        JSON.stringify(input.snapshotData),
        input.contentHash,
        capturedAt,
      ]
    );

    if (insertRes.rows.length > 0) {
      return { snapshot: mapSnapshotRow(insertRes.rows[0]), deduplicated: false };
    }

    const fallback =
      sourceVersion !== null
        ? await this.queryFn(
            `SELECT * FROM catalog_product_snapshots
             WHERE workspace_id = $1 AND store_id = $2 AND product_id = $3
               AND COALESCE(variant_id, '__product__') = COALESCE($4, '__product__')
               AND content_hash = $5 AND source_version = $6
             ORDER BY captured_at DESC
             LIMIT 1`,
            [workspaceId, storeId, input.productId, variantId, input.contentHash, sourceVersion]
          )
        : await this.queryFn(
            `SELECT * FROM catalog_product_snapshots
             WHERE workspace_id = $1 AND store_id = $2 AND product_id = $3
               AND COALESCE(variant_id, '__product__') = COALESCE($4, '__product__')
               AND content_hash = $5
             ORDER BY captured_at DESC
             LIMIT 1`,
            [workspaceId, storeId, input.productId, variantId, input.contentHash]
          );
    if (fallback.rows.length === 0) {
      throw new ProtectionStoreError('DUPLICATE_EVENT', 'Snapshot insert conflicted without an existing visible row.');
    }
    return { snapshot: mapSnapshotRow(fallback.rows[0]), deduplicated: true };
  }

  async getLatestSnapshot(
    workspaceId: string,
    storeId: string,
    productId: string,
    variantId?: string | null
  ): Promise<ProductSnapshotRecord | null> {
    const tenant = assertValidTenantContext(workspaceId, storeId);
    const res = await this.queryFn(
      `SELECT * FROM catalog_product_snapshots
       WHERE workspace_id = $1 AND store_id = $2 AND product_id = $3
         AND COALESCE(variant_id, '__product__') = COALESCE($4, '__product__')
       ORDER BY captured_at DESC, created_at DESC, source_version DESC NULLS LAST, id DESC
       LIMIT 1`,
      [tenant.workspaceId, tenant.storeId, productId, variantId ?? null]
    );
    return res.rows.length > 0 ? mapSnapshotRow(res.rows[0]) : null;
  }

  async getSnapshots(
    workspaceId: string,
    options: SnapshotQueryOptions = {}
  ): Promise<ProductSnapshotRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const clauses: string[] = ['workspace_id = $1'];
    const params: unknown[] = [ws];

    if (options.storeId) {
      params.push(options.storeId);
      clauses.push(`store_id = $${params.length}`);
    }
    if (options.productId) {
      params.push(options.productId);
      clauses.push(`product_id = $${params.length}`);
    }
    if (options.variantId !== undefined) {
      if (options.variantId === null) {
        clauses.push('variant_id IS NULL');
      } else {
        params.push(options.variantId);
        clauses.push(`variant_id = $${params.length}`);
      }
    }
    if (options.entityType) {
      params.push(options.entityType);
      clauses.push(`entity_type = $${params.length}`);
    }
    if (options.source) {
      params.push(options.source);
      clauses.push(`source = $${params.length}`);
    }
    if (options.since) {
      params.push(normalizeIsoTimestamp(options.since));
      clauses.push(`captured_at >= $${params.length}::timestamptz`);
    }
    if (options.until) {
      params.push(normalizeIsoTimestamp(options.until));
      clauses.push(`captured_at <= $${params.length}::timestamptz`);
    }

    params.push(clampQueryLimit(options.limit));
    const limitIdx = params.length;
    params.push(clampQueryOffset(options.offset));
    const offsetIdx = params.length;

    const res = await this.queryFn(
      `SELECT * FROM catalog_product_snapshots
       WHERE ${clauses.join(' AND ')}
       ORDER BY captured_at DESC, created_at DESC, source_version DESC NULLS LAST, id DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params
    );
    return res.rows.map(mapSnapshotRow);
  }

  async createChangeEvent(input: CreateCatalogChangeEventInput): Promise<CreateChangeEventResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    const id = input.id?.trim() || generateProtectionId('chg');
    const detectedAt = normalizeIsoTimestamp(input.detectedAt);

    const insertRes = await this.queryFn(
      `INSERT INTO catalog_change_events (
        id, workspace_id, store_id, event_id, product_id, variant_id,
        change_type, field_path, previous_value_json, current_value_json,
        previous_availability, current_availability, source, source_event_ref,
        previous_snapshot_id, current_snapshot_id, detected_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9::jsonb, $10::jsonb,
        $11, $12, $13, $14,
        $15, $16, $17::timestamptz
      )
      ON CONFLICT (workspace_id, event_id) DO NOTHING
      RETURNING *`,
      [
        id,
        workspaceId,
        storeId,
        input.eventId,
        input.productId,
        input.variantId ?? null,
        input.changeType,
        input.fieldPath ?? null,
        JSON.stringify(input.previousValue),
        JSON.stringify(input.currentValue),
        input.previousAvailability ?? 'present',
        input.currentAvailability ?? 'present',
        input.source,
        input.sourceEventRef ?? null,
        input.previousSnapshotId ?? null,
        input.currentSnapshotId ?? null,
        detectedAt,
      ]
    );

    if (insertRes.rows.length > 0) {
      return { event: mapChangeEventRow(insertRes.rows[0]), duplicate: false };
    }

    const existing = await this.queryFn(
      `SELECT * FROM catalog_change_events WHERE workspace_id = $1 AND event_id = $2 LIMIT 1`,
      [workspaceId, input.eventId]
    );
    if (existing.rows.length === 0) {
      throw new ProtectionStoreError('DUPLICATE_EVENT', 'Change event insert conflicted without existing record.');
    }
    return { event: mapChangeEventRow(existing.rows[0]), duplicate: true };
  }

  async getChangeEvents(
    workspaceId: string,
    options: ChangeEventQueryOptions = {}
  ): Promise<CatalogChangeEventRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const clauses: string[] = ['workspace_id = $1'];
    const params: unknown[] = [ws];

    if (options.storeId) {
      params.push(options.storeId);
      clauses.push(`store_id = $${params.length}`);
    }
    if (options.productId) {
      params.push(options.productId);
      clauses.push(`product_id = $${params.length}`);
    }
    if (options.variantId !== undefined) {
      if (options.variantId === null) {
        clauses.push('variant_id IS NULL');
      } else {
        params.push(options.variantId);
        clauses.push(`variant_id = $${params.length}`);
      }
    }
    if (options.changeType) {
      params.push(options.changeType);
      clauses.push(`change_type = $${params.length}`);
    }
    if (options.source) {
      params.push(options.source);
      clauses.push(`source = $${params.length}`);
    }
    if (options.since) {
      params.push(normalizeIsoTimestamp(options.since));
      clauses.push(`detected_at >= $${params.length}::timestamptz`);
    }
    if (options.until) {
      params.push(normalizeIsoTimestamp(options.until));
      clauses.push(`detected_at <= $${params.length}::timestamptz`);
    }

    params.push(clampQueryLimit(options.limit));
    const limitIdx = params.length;
    params.push(clampQueryOffset(options.offset));
    const offsetIdx = params.length;

    const res = await this.queryFn(
      `SELECT * FROM catalog_change_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY detected_at DESC, created_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params
    );
    return res.rows.map(mapChangeEventRow);
  }

  async createVerificationRun(
    input: CreateVerificationRunInput
  ): Promise<CreateVerificationRunResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    const id = input.id?.trim() || generateProtectionId('verif');
    const idempotencyKey = input.idempotencyKey?.trim() || null;
    const checkedAt = normalizeIsoTimestamp(input.checkedAt);

    if (idempotencyKey) {
      const existing = await this.queryFn(
        `SELECT * FROM storefront_verification_runs
         WHERE workspace_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [workspaceId, idempotencyKey]
      );
      if (existing.rows.length > 0) {
        return { verification: mapVerificationRow(existing.rows[0]), duplicate: true };
      }
    }

    const insertRes = await this.queryFn(
      `INSERT INTO storefront_verification_runs (
        id, workspace_id, store_id, idempotency_key, product_id, variant_id,
        verification_type, target_url, final_url, http_status, fetch_status,
        expected_value_json, actual_value_json, mismatch_type, verification_status,
        evidence_json, checked_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11,
        $12::jsonb, $13::jsonb, $14, $15,
        $16::jsonb, $17::timestamptz
      )
      ON CONFLICT DO NOTHING
      RETURNING *`,
      [
        id,
        workspaceId,
        storeId,
        idempotencyKey,
        input.productId,
        input.variantId ?? null,
        input.verificationType,
        input.targetUrl ?? null,
        input.finalUrl ?? null,
        input.httpStatus ?? null,
        input.fetchStatus ?? null,
        JSON.stringify(input.expectedValue),
        JSON.stringify(input.actualValue),
        input.mismatchType ?? 'none',
        input.verificationStatus,
        JSON.stringify(input.evidence),
        checkedAt,
      ]
    );

    if (insertRes.rows.length > 0) {
      return { verification: mapVerificationRow(insertRes.rows[0]), duplicate: false };
    }

    if (idempotencyKey) {
      const existing = await this.queryFn(
        `SELECT * FROM storefront_verification_runs
         WHERE workspace_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [workspaceId, idempotencyKey]
      );
      if (existing.rows.length > 0) {
        return { verification: mapVerificationRow(existing.rows[0]), duplicate: true };
      }
    }

    throw new ProtectionStoreError('DUPLICATE_EVENT', 'Verification run conflict without matching record.');
  }

  async getVerificationRunById(
    workspaceId: string,
    verificationRunId: string
  ): Promise<StorefrontVerificationRunRecord | null> {
    const ws = assertValidWorkspaceId(workspaceId);
    const res = await this.queryFn(
      `SELECT * FROM storefront_verification_runs WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
      [ws, verificationRunId]
    );
    return res.rows.length > 0 ? mapVerificationRow(res.rows[0]) : null;
  }

  async getVerificationRuns(
    workspaceId: string,
    options: VerificationRunQueryOptions = {}
  ): Promise<StorefrontVerificationRunRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const clauses: string[] = ['workspace_id = $1'];
    const params: unknown[] = [ws];

    if (options.storeId) {
      params.push(options.storeId);
      clauses.push(`store_id = $${params.length}`);
    }
    if (options.productId) {
      params.push(options.productId);
      clauses.push(`product_id = $${params.length}`);
    }
    if (options.variantId !== undefined) {
      if (options.variantId === null) {
        clauses.push('variant_id IS NULL');
      } else {
        params.push(options.variantId);
        clauses.push(`variant_id = $${params.length}`);
      }
    }
    if (options.verificationType) {
      params.push(options.verificationType);
      clauses.push(`verification_type = $${params.length}`);
    }
    if (options.verificationStatus) {
      params.push(options.verificationStatus);
      clauses.push(`verification_status = $${params.length}`);
    }
    if (options.mismatchType) {
      params.push(options.mismatchType);
      clauses.push(`mismatch_type = $${params.length}`);
    }
    if (options.since) {
      params.push(normalizeIsoTimestamp(options.since));
      clauses.push(`checked_at >= $${params.length}::timestamptz`);
    }
    if (options.until) {
      params.push(normalizeIsoTimestamp(options.until));
      clauses.push(`checked_at <= $${params.length}::timestamptz`);
    }

    params.push(clampQueryLimit(options.limit));
    const limitIdx = params.length;
    params.push(clampQueryOffset(options.offset));
    const offsetIdx = params.length;

    const res = await this.queryFn(
      `SELECT * FROM storefront_verification_runs
       WHERE ${clauses.join(' AND ')}
       ORDER BY checked_at DESC, created_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params
    );
    return res.rows.map(mapVerificationRow);
  }

  async createRiskIssue(input: CreateRiskIssueInput): Promise<CreateRiskIssueResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    const id = input.id?.trim() || generateProtectionId('risk');
    const dedupKey = input.dedupKey?.trim() || null;
    const priorityScore = assertValidPriorityScore(input.priorityScore);
    const financialImpact = normalizeAndValidateFinancialImpact(input.financialImpact);
    const detectedAt = normalizeIsoTimestamp(input.detectedAt);
    const lastSeenAt = normalizeIsoTimestamp(input.lastSeenAt ?? detectedAt);
    const status = input.status ?? 'open';

    if (dedupKey && status !== 'resolved') {
      const existing = await this.queryFn(
        `SELECT * FROM protection_risk_issues
         WHERE workspace_id = $1 AND dedup_key = $2 AND status <> 'resolved' LIMIT 1`,
        [workspaceId, dedupKey]
      );
      if (existing.rows.length > 0) {
        return { issue: mapRiskIssueRow(existing.rows[0]), duplicate: true };
      }
    }

    const insertRes = await this.queryFn(
      `INSERT INTO protection_risk_issues (
        id, workspace_id, store_id, dedup_key, product_id, variant_id,
        issue_type, severity, priority_score, priority_reason,
        evidence_references_json, recommendations_json,
        financial_impact_status, financial_impact_amount_minor,
        financial_impact_currency, financial_impact_source,
        financial_impact_window_start, financial_impact_window_end,
        status, detected_at, last_seen_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10,
        $11::jsonb, $12::jsonb,
        $13, $14, $15, $16, $17::timestamptz, $18::timestamptz,
        $19, $20::timestamptz, $21::timestamptz
      )
      ON CONFLICT DO NOTHING
      RETURNING *`,
      [
        id,
        workspaceId,
        storeId,
        dedupKey,
        input.productId ?? null,
        input.variantId ?? null,
        input.issueType,
        input.severity,
        priorityScore,
        input.priorityReason,
        JSON.stringify(input.evidenceReferences ?? []),
        JSON.stringify(input.recommendations ?? []),
        financialImpact.status,
        financialImpact.amountMinorUnits,
        financialImpact.currency,
        financialImpact.evidenceSource,
        financialImpact.measurementWindowStart,
        financialImpact.measurementWindowEnd,
        status,
        detectedAt,
        lastSeenAt,
      ]
    );

    if (insertRes.rows.length > 0) {
      return { issue: mapRiskIssueRow(insertRes.rows[0]), duplicate: false };
    }

    if (dedupKey) {
      const existing = await this.queryFn(
        `SELECT * FROM protection_risk_issues
         WHERE workspace_id = $1 AND dedup_key = $2 AND status <> 'resolved' LIMIT 1`,
        [workspaceId, dedupKey]
      );
      if (existing.rows.length > 0) {
        return { issue: mapRiskIssueRow(existing.rows[0]), duplicate: true };
      }
    }

    throw new ProtectionStoreError('DUPLICATE_EVENT', 'Risk issue insert conflicted without matching active issue.');
  }

  async getRiskIssueById(workspaceId: string, issueId: string): Promise<RiskIssueRecord | null> {
    const ws = assertValidWorkspaceId(workspaceId);
    const res = await this.queryFn(
      `SELECT * FROM protection_risk_issues WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
      [ws, issueId]
    );
    return res.rows.length > 0 ? mapRiskIssueRow(res.rows[0]) : null;
  }

  private buildRiskIssueFilterClauses(
    workspaceId: string,
    options: RiskIssueQueryOptions
  ): { clauses: string[]; params: unknown[] } {
    const clauses: string[] = ['workspace_id = $1'];
    const params: unknown[] = [workspaceId];

    if (options.storeId) {
      params.push(options.storeId);
      clauses.push(`store_id = $${params.length}`);
    }
    if (options.productId !== undefined) {
      if (options.productId === null) {
        clauses.push('product_id IS NULL');
      } else {
        params.push(options.productId);
        clauses.push(`product_id = $${params.length}`);
      }
    }
    if (options.variantId !== undefined) {
      if (options.variantId === null) {
        clauses.push('variant_id IS NULL');
      } else {
        params.push(options.variantId);
        clauses.push(`variant_id = $${params.length}`);
      }
    }
    if (options.issueType) {
      params.push(options.issueType);
      clauses.push(`issue_type = $${params.length}`);
    }
    if (options.severity) {
      params.push(options.severity);
      clauses.push(`severity = $${params.length}`);
    }
    if (options.status) {
      params.push(options.status);
      clauses.push(`status = $${params.length}`);
    }
    if (options.since) {
      params.push(normalizeIsoTimestamp(options.since));
      clauses.push(`detected_at >= $${params.length}::timestamptz`);
    }
    if (options.until) {
      params.push(normalizeIsoTimestamp(options.until));
      clauses.push(`detected_at <= $${params.length}::timestamptz`);
    }

    return { clauses, params };
  }

  private buildRiskIssueOrderBy(
    sortBy: RiskIssueSortField = 'priority_score',
    sortOrder: RiskIssueSortOrder = 'desc'
  ): string {
    const dir = sortOrder === 'asc' ? 'ASC' : 'DESC';
    switch (sortBy) {
      case 'updated_at':
        return `updated_at ${dir}, detected_at DESC, id DESC`;
      case 'detected_at':
        return `detected_at ${dir}, id DESC`;
      case 'priority_score':
      default:
        return `priority_score ${dir}, detected_at DESC, id DESC`;
    }
  }

  async getRiskIssues(
    workspaceId: string,
    options: RiskIssueQueryOptions = {}
  ): Promise<RiskIssueRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const { clauses, params } = this.buildRiskIssueFilterClauses(ws, options);

    params.push(clampQueryLimit(options.limit));
    const limitIdx = params.length;
    params.push(clampQueryOffset(options.offset));
    const offsetIdx = params.length;

    const res = await this.queryFn(
      `SELECT * FROM protection_risk_issues
       WHERE ${clauses.join(' AND ')}
       ORDER BY priority_score DESC, detected_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params
    );
    return res.rows.map(mapRiskIssueRow);
  }

  async getRiskIssueSummary(workspaceId: string, storeId?: string): Promise<RiskIssueSummaryCounts> {
    const ws = assertValidWorkspaceId(workspaceId);
    const clauses: string[] = ['workspace_id = $1'];
    const params: unknown[] = [ws];
    if (storeId) {
      params.push(storeId);
      clauses.push(`store_id = $${params.length}`);
    }

    const res = await this.queryFn<Record<string, unknown>>(
      `SELECT
         COUNT(*)::int AS total_count,
         COUNT(*) FILTER (WHERE status <> 'resolved')::int AS total_active,
         COUNT(*) FILTER (WHERE status <> 'resolved' AND severity = 'critical')::int AS critical_active,
         COUNT(*) FILTER (WHERE status <> 'resolved' AND severity = 'high')::int AS high_active,
         COUNT(*) FILTER (WHERE status <> 'resolved' AND severity = 'medium')::int AS medium_active,
         COUNT(*) FILTER (WHERE status <> 'resolved' AND severity = 'low')::int AS low_active,
         COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved_count,
         COUNT(*) FILTER (WHERE status = 'open')::int AS open_count,
         COUNT(*) FILTER (WHERE status = 'acknowledged')::int AS acknowledged_count,
         COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress_count,
         COUNT(*) FILTER (WHERE status = 'verification_failed')::int AS verification_failed_count,
         COUNT(*) FILTER (WHERE status = 'reopened')::int AS reopened_count
       FROM protection_risk_issues
       WHERE ${clauses.join(' AND ')}`,
      params
    );
    const row = res.rows[0] ?? {};
    return {
      totalCount: Number(row.total_count ?? 0),
      totalActive: Number(row.total_active ?? 0),
      criticalActive: Number(row.critical_active ?? 0),
      highActive: Number(row.high_active ?? 0),
      mediumActive: Number(row.medium_active ?? 0),
      lowActive: Number(row.low_active ?? 0),
      resolvedCount: Number(row.resolved_count ?? 0),
      openCount: Number(row.open_count ?? 0),
      acknowledgedCount: Number(row.acknowledged_count ?? 0),
      inProgressCount: Number(row.in_progress_count ?? 0),
      verificationFailedCount: Number(row.verification_failed_count ?? 0),
      reopenedCount: Number(row.reopened_count ?? 0),
    };
  }

  async queryRiskIssues(
    workspaceId: string,
    options: RiskIssueListQueryOptions = {}
  ): Promise<RiskIssueListResult> {
    const ws = assertValidWorkspaceId(workspaceId);
    const { clauses, params } = this.buildRiskIssueFilterClauses(ws, options);
    const whereSql = clauses.join(' AND ');
    const orderBySql = this.buildRiskIssueOrderBy(options.sortBy, options.sortOrder);

    const listParams = [...params];
    listParams.push(clampQueryLimit(options.limit, 25, 100));
    const limitIdx = listParams.length;
    listParams.push(clampQueryOffset(options.offset));
    const offsetIdx = listParams.length;

    const [rowsRes, countRes, summary] = await Promise.all([
      this.queryFn(
        `SELECT * FROM protection_risk_issues
         WHERE ${whereSql}
         ORDER BY ${orderBySql}
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        listParams
      ),
      this.queryFn<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM protection_risk_issues WHERE ${whereSql}`,
        params
      ),
      this.getRiskIssueSummary(ws, options.storeId),
    ]);

    return {
      items: rowsRes.rows.map(mapRiskIssueRow),
      total: Number(countRes.rows[0]?.total ?? 0),
      summary,
    };
  }

  async updateRiskIssueStatus(
    workspaceId: string,
    issueId: string,
    status: RecoveryStatus,
    options: {
      resolvedAt?: string | null;
      hasVerificationEvidence?: boolean;
      expectedStatus?: RecoveryStatus;
    } = {}
  ): Promise<RiskIssueRecord> {
    const ws = assertValidWorkspaceId(workspaceId);
    if (status === 'resolved' && options.hasVerificationEvidence !== true) {
      throw new ProtectionStoreError(
        'RECOVERY_EVIDENCE_REQUIRED',
        'Risk issue cannot be marked "resolved" without verified evidence.'
      );
    }
    const resolvedAt = status === 'resolved' ? normalizeIsoTimestamp(options.resolvedAt) : null;
    if (options.expectedStatus !== undefined) {
      const conditionalRes = await this.queryFn(
        `UPDATE protection_risk_issues
         SET status = $3,
             resolved_at = $4::timestamptz,
             updated_at = NOW()
         WHERE workspace_id = $1 AND id = $2 AND status = $5
         RETURNING *`,
        [ws, issueId, status, resolvedAt, options.expectedStatus]
      );
      if (conditionalRes.rows.length > 0) {
        return mapRiskIssueRow(conditionalRes.rows[0]);
      }
      const existingCheck = await this.queryFn<{ status: string }>(
        `SELECT status FROM protection_risk_issues WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
        [ws, issueId]
      );
      if (existingCheck.rows.length === 0) {
        throw new ProtectionStoreError('RECORD_NOT_FOUND', `Risk issue "${issueId}" not found in workspace.`);
      }
      throw new ProtectionStoreError(
        'INVALID_RECOVERY_TRANSITION',
        `Risk issue status changed concurrently (expected "${options.expectedStatus}", current "${String(existingCheck.rows[0].status)}").`,
        409
      );
    }

    const res = await this.queryFn(
      `UPDATE protection_risk_issues
       SET status = $3,
           resolved_at = $4::timestamptz,
           updated_at = NOW()
       WHERE workspace_id = $1 AND id = $2
       RETURNING *`,
      [ws, issueId, status, resolvedAt]
    );
    if (res.rows.length === 0) {
      throw new ProtectionStoreError('RECORD_NOT_FOUND', `Risk issue "${issueId}" not found in workspace.`);
    }
    return mapRiskIssueRow(res.rows[0]);
  }

  async createAlert(input: CreateMerchantAlertInput): Promise<CreateAlertResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    const id = input.id?.trim() || generateProtectionId('alt');
    const dedupKey = input.dedupKey?.trim() || null;

    if (dedupKey) {
      const existing = await this.queryFn(
        `SELECT * FROM merchant_alerts WHERE workspace_id = $1 AND dedup_key = $2 LIMIT 1`,
        [workspaceId, dedupKey]
      );
      if (existing.rows.length > 0) {
        return { alert: mapAlertRow(existing.rows[0]), duplicate: true };
      }
    }

    const insertRes = await this.queryFn(
      `INSERT INTO merchant_alerts (
        id, workspace_id, store_id, issue_id, dedup_key, alert_type,
        severity, title, summary, status, delivery_status, metadata_json
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
      ON CONFLICT DO NOTHING
      RETURNING *`,
      [
        id,
        workspaceId,
        storeId,
        input.issueId ?? null,
        dedupKey,
        input.alertType,
        input.severity,
        input.title,
        input.summary,
        input.status ?? 'open',
        input.deliveryStatus ?? 'pending',
        JSON.stringify(input.metadata ?? {}),
      ]
    );

    if (insertRes.rows.length > 0) {
      return { alert: mapAlertRow(insertRes.rows[0]), duplicate: false };
    }

    if (dedupKey) {
      const existing = await this.queryFn(
        `SELECT * FROM merchant_alerts WHERE workspace_id = $1 AND dedup_key = $2 LIMIT 1`,
        [workspaceId, dedupKey]
      );
      if (existing.rows.length > 0) {
        return { alert: mapAlertRow(existing.rows[0]), duplicate: true };
      }
    }

    throw new ProtectionStoreError('DUPLICATE_EVENT', 'Alert insert conflicted without matching record.');
  }

  async getAlertById(workspaceId: string, alertId: string): Promise<MerchantAlertRecord | null> {
    const ws = assertValidWorkspaceId(workspaceId);
    const res = await this.queryFn(
      `SELECT * FROM merchant_alerts WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
      [ws, alertId]
    );
    return res.rows.length > 0 ? mapAlertRow(res.rows[0]) : null;
  }

  async getAlertHistory(
    workspaceId: string,
    options: AlertQueryOptions = {}
  ): Promise<MerchantAlertRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const clauses: string[] = ['workspace_id = $1'];
    const params: unknown[] = [ws];

    if (options.storeId) {
      params.push(options.storeId);
      clauses.push(`store_id = $${params.length}`);
    }
    if (options.issueId !== undefined) {
      if (options.issueId === null) {
        clauses.push('issue_id IS NULL');
      } else {
        params.push(options.issueId);
        clauses.push(`issue_id = $${params.length}`);
      }
    }
    if (options.alertType) {
      params.push(options.alertType);
      clauses.push(`alert_type = $${params.length}`);
    }
    if (options.severity) {
      params.push(options.severity);
      clauses.push(`severity = $${params.length}`);
    }
    if (options.status) {
      params.push(options.status);
      clauses.push(`status = $${params.length}`);
    }
    if (options.deliveryStatus) {
      params.push(options.deliveryStatus);
      clauses.push(`delivery_status = $${params.length}`);
    }
    if (options.since) {
      params.push(normalizeIsoTimestamp(options.since));
      clauses.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (options.until) {
      params.push(normalizeIsoTimestamp(options.until));
      clauses.push(`created_at <= $${params.length}::timestamptz`);
    }

    params.push(clampQueryLimit(options.limit));
    const limitIdx = params.length;
    params.push(clampQueryOffset(options.offset));
    const offsetIdx = params.length;

    const res = await this.queryFn(
      `SELECT * FROM merchant_alerts
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params
    );
    return res.rows.map(mapAlertRow);
  }

  async acknowledgeAlert(
    workspaceId: string,
    alertId: string,
    userId: string
  ): Promise<MerchantAlertRecord> {
    const ws = assertValidWorkspaceId(workspaceId);
    const res = await this.queryFn(
      `UPDATE merchant_alerts
       SET status = 'acknowledged',
           acknowledged_by_user_id = $3,
           acknowledged_at = NOW(),
           updated_at = NOW()
       WHERE workspace_id = $1 AND id = $2
       RETURNING *`,
      [ws, alertId, userId]
    );
    if (res.rows.length === 0) {
      throw new ProtectionStoreError('RECORD_NOT_FOUND', `Alert "${alertId}" not found in workspace.`);
    }
    return mapAlertRow(res.rows[0]);
  }

  async recordAlertDeliveryAttempt(
    input: RecordAlertDeliveryAttemptInput
  ): Promise<AlertDeliveryAttemptRecord> {
    const ws = assertValidWorkspaceId(input.workspaceId);
    const alert = await this.getAlertById(ws, input.alertId);
    if (!alert) {
      throw new ProtectionStoreError('RECORD_NOT_FOUND', `Alert "${input.alertId}" not found in workspace.`);
    }

    let attemptNumber = input.attemptNumber;
    if (attemptNumber === undefined) {
      const seqRes = await this.queryFn<{ next_attempt: string | number }>(
        `SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next_attempt
         FROM alert_delivery_attempts
         WHERE workspace_id = $1 AND alert_id = $2 AND channel = $3`,
        [ws, input.alertId, input.channel]
      );
      attemptNumber = Number(seqRes.rows[0]?.next_attempt || 1);
    }

    const id = input.id?.trim() || generateProtectionId('adlv');
    const attemptedAt = normalizeIsoTimestamp(input.attemptedAt);

    const res = await this.queryFn(
      `INSERT INTO alert_delivery_attempts (
        id, workspace_id, alert_id, channel, provider_name, attempt_number,
        delivery_status, provider_message_id, provider_response_evidence_json,
        error_message, next_retry_at, attempted_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::timestamptz, $12::timestamptz)
      RETURNING *`,
      [
        id,
        ws,
        input.alertId,
        input.channel,
        input.providerName,
        attemptNumber,
        input.deliveryStatus,
        input.providerMessageId ?? null,
        input.providerResponseEvidence ? JSON.stringify(input.providerResponseEvidence) : null,
        input.errorMessage ?? null,
        input.nextRetryAt ? normalizeIsoTimestamp(input.nextRetryAt) : null,
        attemptedAt,
      ]
    );

    await this.queryFn(
      `UPDATE merchant_alerts
       SET delivery_status = $3, updated_at = NOW()
       WHERE workspace_id = $1 AND id = $2`,
      [ws, input.alertId, input.deliveryStatus]
    );

    return mapDeliveryAttemptRow(res.rows[0]);
  }

  async getAlertDeliveryAttempts(
    workspaceId: string,
    alertId: string
  ): Promise<AlertDeliveryAttemptRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const res = await this.queryFn(
      `SELECT * FROM alert_delivery_attempts
       WHERE workspace_id = $1 AND alert_id = $2
       ORDER BY attempted_at DESC, attempt_number DESC`,
      [ws, alertId]
    );
    return res.rows.map(mapDeliveryAttemptRow);
  }

  async createRecoveryEvent(
    input: CreateRecoveryEventInput
  ): Promise<CreateRecoveryEventResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    assertRecoveryResolutionEvidence(input.recoveryStatus, input.verificationEvidence);

    const id = input.id?.trim() || generateProtectionId('rec');
    const idempotencyKey = input.idempotencyKey?.trim() || null;
    const resolvedAt =
      input.recoveryStatus === 'resolved'
        ? normalizeIsoTimestamp(input.resolvedAt)
        : input.resolvedAt
        ? normalizeIsoTimestamp(input.resolvedAt)
        : null;

    if (idempotencyKey) {
      const existing = await this.queryFn(
        `SELECT * FROM recovery_workflow_events
         WHERE workspace_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [workspaceId, idempotencyKey]
      );
      if (existing.rows.length > 0) {
        return { event: mapRecoveryRow(existing.rows[0]), duplicate: true };
      }
    }

    const insertRes = await this.queryFn(
      `INSERT INTO recovery_workflow_events (
        id, workspace_id, store_id, issue_id, idempotency_key,
        previous_status, recovery_status, stage, actor_user_id, actor_type,
        verification_run_id, verification_evidence_json, note, resolved_at
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10,
        $11, $12::jsonb, $13, $14::timestamptz
      )
      ON CONFLICT DO NOTHING
      RETURNING *`,
      [
        id,
        workspaceId,
        storeId,
        input.issueId,
        idempotencyKey,
        input.previousStatus ?? null,
        input.recoveryStatus,
        input.stage,
        input.actorUserId ?? null,
        input.actorType ?? 'system',
        input.verificationRunId ?? null,
        input.verificationEvidence ? JSON.stringify(input.verificationEvidence) : null,
        input.note ?? null,
        resolvedAt,
      ]
    );

    if (insertRes.rows.length > 0) {
      return { event: mapRecoveryRow(insertRes.rows[0]), duplicate: false };
    }

    if (idempotencyKey) {
      const existing = await this.queryFn(
        `SELECT * FROM recovery_workflow_events
         WHERE workspace_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [workspaceId, idempotencyKey]
      );
      if (existing.rows.length > 0) {
        return { event: mapRecoveryRow(existing.rows[0]), duplicate: true };
      }
    }

    throw new ProtectionStoreError('DUPLICATE_EVENT', 'Recovery event insert conflicted without matching record.');
  }

  async getRecoveryHistory(
    workspaceId: string,
    options: RecoveryHistoryQueryOptions = {}
  ): Promise<RecoveryWorkflowEventRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const clauses: string[] = ['workspace_id = $1'];
    const params: unknown[] = [ws];

    if (options.storeId) {
      params.push(options.storeId);
      clauses.push(`store_id = $${params.length}`);
    }
    if (options.issueId) {
      params.push(options.issueId);
      clauses.push(`issue_id = $${params.length}`);
    }
    if (options.recoveryStatus) {
      params.push(options.recoveryStatus);
      clauses.push(`recovery_status = $${params.length}`);
    }
    if (options.stage) {
      params.push(options.stage);
      clauses.push(`stage = $${params.length}`);
    }
    if (options.since) {
      params.push(normalizeIsoTimestamp(options.since));
      clauses.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (options.until) {
      params.push(normalizeIsoTimestamp(options.until));
      clauses.push(`created_at <= $${params.length}::timestamptz`);
    }

    params.push(clampQueryLimit(options.limit));
    const limitIdx = params.length;
    params.push(clampQueryOffset(options.offset));
    const offsetIdx = params.length;

    const res = await this.queryFn(
      `SELECT * FROM recovery_workflow_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params
    );
    return res.rows.map(mapRecoveryRow);
  }
}
