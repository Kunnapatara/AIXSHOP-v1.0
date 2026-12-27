import crypto from 'node:crypto';
import {
  AlertDeliveryAttemptRecord,
  AlertQueryOptions,
  AlertStatus,
  CatalogChangeEventRecord,
  ChangeEventQueryOptions,
  CreateAlertResult,
  CreateCatalogChangeEventInput,
  CreateChangeEventResult,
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
  VerifiedFinancialImpact,
  createUnmeasuredFinancialImpact,
} from '../../domain/protection';

export interface ProtectionSchemaReadinessResult {
  isReady: boolean;
  migrationId: string;
  migrationApplied: boolean;
  checksumVerified: boolean;
  missingTables: string[];
  appliedMigrations?: string[];
  pendingMigrations?: string[];
  invalidForeignKeys?: string[];
  error?: string;
}

export const PROTECTION_MIGRATION_FILE = '023_commerce_protection_foundation.sql';
export const PROTECTION_FK_FIX_MIGRATION_FILE = '024_protection_composite_fk_delete_semantics.sql';

export const PROTECTION_REQUIRED_MIGRATIONS: readonly string[] = [
  PROTECTION_MIGRATION_FILE,
  PROTECTION_FK_FIX_MIGRATION_FILE,
];

export const PROTECTION_COLUMN_SPECIFIC_SET_NULL_FKS: readonly {
  table: string;
  constraintName: string;
  nullableColumn: string;
}[] = [
  {
    table: 'catalog_change_events',
    constraintName: 'fk_protection_change_events_prev_snap_ws',
    nullableColumn: 'previous_snapshot_id',
  },
  {
    table: 'catalog_change_events',
    constraintName: 'fk_protection_change_events_curr_snap_ws',
    nullableColumn: 'current_snapshot_id',
  },
  {
    table: 'merchant_alerts',
    constraintName: 'fk_protection_alerts_issue_ws',
    nullableColumn: 'issue_id',
  },
  {
    table: 'recovery_workflow_events',
    constraintName: 'fk_protection_recovery_verif_ws',
    nullableColumn: 'verification_run_id',
  },
];

export const PROTECTION_REQUIRED_TABLES: readonly string[] = [
  'catalog_product_snapshots',
  'catalog_change_events',
  'storefront_verification_runs',
  'protection_risk_issues',
  'merchant_alerts',
  'alert_delivery_attempts',
  'recovery_workflow_events',
];

export type RiskIssueSortField = 'priority_score' | 'detected_at' | 'updated_at';
export type RiskIssueSortOrder = 'asc' | 'desc';

export interface RiskIssueListQueryOptions extends RiskIssueQueryOptions {
  sortBy?: RiskIssueSortField;
  sortOrder?: RiskIssueSortOrder;
}

export interface RiskIssueSummaryCounts {
  totalActive: number;
  criticalActive: number;
  highActive: number;
  mediumActive: number;
  lowActive: number;
  resolvedCount: number;
  openCount: number;
  acknowledgedCount: number;
  inProgressCount: number;
  verificationFailedCount: number;
  reopenedCount: number;
  totalCount: number;
}

export interface RiskIssueListResult {
  items: RiskIssueRecord[];
  total: number;
  summary: RiskIssueSummaryCounts;
}

/**
 * Modular persistence interface for Commerce Protection foundation records.
 * Kept separate from core DatabaseRepository methods so existing APIs and mocks remain untouched.
 * Every operation requires explicit workspaceId tenant scoping.
 */
export interface ProtectionRepository {
  getBackendType(): 'postgres' | 'memory';
  checkProtectionSchemaReadiness(): Promise<ProtectionSchemaReadinessResult>;
  resolveStoreId?(workspaceId: string): Promise<string | null>;

  // Product / Variant Historical Snapshots
  createSnapshot(input: CreateProductSnapshotInput): Promise<CreateSnapshotResult>;
  getSnapshots(workspaceId: string, options?: SnapshotQueryOptions): Promise<ProductSnapshotRecord[]>;
  getLatestSnapshot(
    workspaceId: string,
    storeId: string,
    productId: string,
    variantId?: string | null
  ): Promise<ProductSnapshotRecord | null>;

  // Catalog Change Events
  createChangeEvent(input: CreateCatalogChangeEventInput): Promise<CreateChangeEventResult>;
  getChangeEvents(workspaceId: string, options?: ChangeEventQueryOptions): Promise<CatalogChangeEventRecord[]>;

  // Storefront Verification Runs
  createVerificationRun(input: CreateVerificationRunInput): Promise<CreateVerificationRunResult>;
  getVerificationRunById(
    workspaceId: string,
    verificationRunId: string
  ): Promise<StorefrontVerificationRunRecord | null>;
  getVerificationRuns(
    workspaceId: string,
    options?: VerificationRunQueryOptions
  ): Promise<StorefrontVerificationRunRecord[]>;

  // Risk Issues
  createRiskIssue(input: CreateRiskIssueInput): Promise<CreateRiskIssueResult>;
  getRiskIssueById(workspaceId: string, issueId: string): Promise<RiskIssueRecord | null>;
  getRiskIssues(workspaceId: string, options?: RiskIssueQueryOptions): Promise<RiskIssueRecord[]>;
  queryRiskIssues?(
    workspaceId: string,
    options?: RiskIssueListQueryOptions
  ): Promise<RiskIssueListResult>;
  getRiskIssueSummary?(workspaceId: string, storeId?: string): Promise<RiskIssueSummaryCounts>;
  updateRiskIssueStatus(
    workspaceId: string,
    issueId: string,
    status: RecoveryStatus,
    options?: {
      resolvedAt?: string | null;
      hasVerificationEvidence?: boolean;
      expectedStatus?: RecoveryStatus;
    }
  ): Promise<RiskIssueRecord>;

  // Merchant Alerts & Delivery Attempts
  createAlert(input: import('../../domain/protection').CreateMerchantAlertInput): Promise<CreateAlertResult>;
  getAlertById(workspaceId: string, alertId: string): Promise<MerchantAlertRecord | null>;
  getAlertHistory(workspaceId: string, options?: AlertQueryOptions): Promise<MerchantAlertRecord[]>;
  acknowledgeAlert(
    workspaceId: string,
    alertId: string,
    userId: string
  ): Promise<MerchantAlertRecord>;
  recordAlertDeliveryAttempt(
    input: RecordAlertDeliveryAttemptInput
  ): Promise<AlertDeliveryAttemptRecord>;
  getAlertDeliveryAttempts(
    workspaceId: string,
    alertId: string
  ): Promise<AlertDeliveryAttemptRecord[]>;

  // Recovery Workflow Events
  createRecoveryEvent(input: CreateRecoveryEventInput): Promise<CreateRecoveryEventResult>;
  getRecoveryHistory(
    workspaceId: string,
    options?: RecoveryHistoryQueryOptions
  ): Promise<RecoveryWorkflowEventRecord[]>;
}

export function generateProtectionId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

export function assertValidWorkspaceId(workspaceId: string): string {
  const trimmed = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  if (!trimmed) {
    throw new ProtectionStoreError(
      'INVALID_TENANT_CONTEXT',
      'A non-empty workspaceId is required for all protection storage operations.'
    );
  }
  return trimmed;
}

export function assertValidTenantContext(workspaceId: string, storeId: string): {
  workspaceId: string;
  storeId: string;
} {
  const ws = assertValidWorkspaceId(workspaceId);
  const st = typeof storeId === 'string' ? storeId.trim() : '';
  if (!st) {
    throw new ProtectionStoreError(
      'INVALID_TENANT_CONTEXT',
      'A non-empty storeId is required for store-scoped protection storage operations.'
    );
  }
  return { workspaceId: ws, storeId: st };
}

export function assertValidPriorityScore(priorityScore: number): number {
  if (!Number.isInteger(priorityScore) || priorityScore < 0 || priorityScore > 100) {
    throw new ProtectionStoreError(
      'INVALID_TENANT_CONTEXT',
      `priorityScore must be an integer between 0 and 100 (received ${String(priorityScore)}).`,
      400
    );
  }
  return priorityScore;
}

export function normalizeAndValidateFinancialImpact(
  raw?: VerifiedFinancialImpact
): VerifiedFinancialImpact {
  const impact = raw ?? createUnmeasuredFinancialImpact();
  if (impact.amountMinorUnits !== null) {
    if (impact.status !== 'verified_external_data' || !impact.evidenceSource?.trim()) {
      throw new ProtectionStoreError(
        'INVALID_TENANT_CONTEXT',
        'Financial impact amountMinorUnits may only be stored when status is "verified_external_data" with a non-empty evidenceSource.',
        400
      );
    }
  }
  return impact;
}

export function assertRecoveryResolutionEvidence(
  status: RecoveryStatus,
  evidence: unknown
): void {
  if (status === 'resolved') {
    if (!evidence || typeof evidence !== 'object' || Object.keys(evidence as Record<string, unknown>).length === 0) {
      throw new ProtectionStoreError(
        'RECOVERY_EVIDENCE_REQUIRED',
        'Cannot transition a recovery issue to "resolved" without verificationEvidence.'
      );
    }
  }
}

export function clampQueryLimit(rawLimit?: number, defaultLimit = 50, maxLimit = 500): number {
  if (rawLimit === undefined || !Number.isFinite(rawLimit)) return defaultLimit;
  return Math.max(1, Math.min(Math.trunc(rawLimit), maxLimit));
}

export function clampQueryOffset(rawOffset?: number): number {
  if (rawOffset === undefined || !Number.isFinite(rawOffset)) return 0;
  return Math.max(0, Math.trunc(rawOffset));
}

export function normalizeIsoTimestamp(raw?: string | null): string {
  if (raw && typeof raw === 'string') {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

export type NullableAlertStatus = AlertStatus;
