export type { FindingSeverity } from '../../types';

/**
 * Multi-tenant ownership context attached to every Commerce Protection record.
 * All backend queries and persistence mutations enforce workspaceId as the primary tenant boundary.
 */
export interface ProtectionTenantContext {
  workspaceId: string;
  storeId: string;
}

/**
 * Canonical provenance source for catalog protection observations.
 * Mirrors real acquisition channels without inventing synthetic sources.
 */
export type ProtectionDataSource =
  | 'shopify_webhook'
  | 'shopify_admin_sync'
  | 'shopify_reconciliation'
  | 'storefront_verification'
  | 'catalog_audit'
  | 'manual_import'
  | 'operator_action';

/**
 * Explicit tri-state/multi-state representation distinguishing genuinely missing data
 * from unavailable API scopes, unverified values, or null fields.
 */
export type ProtectionFieldAvailability =
  | 'present'
  | 'missing'
  | 'null_value'
  | 'unavailable_scope'
  | 'unavailable_source';

/**
 * Structured value envelope for before/after and expected/actual comparisons.
 * Never coerces missing/unavailable data into empty strings or false zeros.
 */
export type ProtectionPrimitiveValue = string | number | boolean | null;

export type ProtectionJsonValue =
  | ProtectionPrimitiveValue
  | ProtectionJsonValue[]
  | { [key: string]: ProtectionJsonValue };

export type ProtectionJsonObject = Record<string, ProtectionJsonValue>;

/**
 * Explicit provenance wrapper separating a deterministic risk score from verified financial data.
 * No financial impact claim may be fabricated without verified external revenue/order data.
 */
export type FinancialImpactStatus =
  | 'not_measured'
  | 'insufficient_data'
  | 'verified_external_data';

export interface VerifiedFinancialImpact {
  status: FinancialImpactStatus;
  /** Strictly null unless status === 'verified_external_data' backed by real order/revenue evidence. */
  amountMinorUnits: number | null;
  currency: string | null;
  evidenceSource: string | null;
  measurementWindowStart: string | null;
  measurementWindowEnd: string | null;
}

/**
 * Safe pagination / query window options shared across protection history queries.
 */
export interface ProtectionHistoryQueryOptions {
  storeId?: string;
  productId?: string;
  variantId?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

/**
 * Normalized protection error codes for repository and database boundary enforcement.
 */
export type ProtectionErrorCode =
  | 'TENANT_ISOLATION_VIOLATION'
  | 'INVALID_TENANT_CONTEXT'
  | 'RECORD_NOT_FOUND'
  | 'DUPLICATE_EVENT'
  | 'INVALID_RECOVERY_TRANSITION'
  | 'RECOVERY_EVIDENCE_REQUIRED';

export class ProtectionStoreError extends Error {
  public readonly code: ProtectionErrorCode;
  public readonly statusCode: number;

  constructor(code: ProtectionErrorCode, message: string, statusCode?: number) {
    super(message);
    this.name = 'ProtectionStoreError';
    this.code = code;
    this.statusCode =
      statusCode ??
      (code === 'RECORD_NOT_FOUND'
        ? 404
        : code === 'TENANT_ISOLATION_VIOLATION'
        ? 403
        : code === 'DUPLICATE_EVENT'
        ? 409
        : 400);
  }
}

/**
 * Optional additive subscription capability envelope reserved for Commerce Protection features.
 * Undefined/null fields mean "not yet configured / defer to authoritative base plan entitlement"
 * so existing Free ($0), Starter ($49), Growth ($149), and Enterprise ($499) behavior is preserved.
 */
export type ProtectionMonitoringFrequency =
  | 'manual_only'
  | 'weekly'
  | 'daily'
  | 'hourly'
  | 'custom';

export interface ProtectionPlanCapabilityLimits {
  /** Max products / variants covered by protection monitoring (null = unconfigured/unlimited per tier). */
  maxMonitoredProducts?: number | null;
  maxMonitoredVariants?: number | null;
  /** Scheduled monitoring cadence; never inferred without explicit tier policy. */
  monitoringFrequency?: ProtectionMonitoringFrequency | null;
  /** Storefront verification run allowance per billing period. */
  monthlyVerificationRunsLimit?: number | null;
  /** Historical snapshot & change event retention window in days. */
  historicalRetentionDays?: number | null;
  /** Allowed alert features (e.g. 'in_app', 'email', 'webhook'). */
  alertChannels?: string[] | null;
  alertDeduplicationEnabled?: boolean | null;
  /** Max connected stores allowed under this workspace subscription. */
  maxStores?: number | null;
}
