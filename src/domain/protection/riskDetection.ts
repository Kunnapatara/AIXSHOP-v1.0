import type { FindingSeverity, Product } from '../../types';
import {
  classifyProductDomain,
  type TrustedGtinVerificationContext,
} from '../audit/categoryApplicability';
import { normalizeDescriptionText } from '../validation/description';
import { validateGtin } from '../validation/gtin';
import type { CatalogChangeEventRecord } from './changeEventTypes';
import type { NormalizeProductOptions } from './changeDetection';
import {
  createUnmeasuredFinancialImpact,
  type CreateRiskIssueInput,
  type RiskEvidenceReference,
  type RiskIssueType,
  type RiskRecommendation,
} from './riskTypes';
import type { ProtectionDataSource, ProtectionFieldAvailability } from './types';

export type CommerceRiskRuleCode =
  | 'PRICE_DROP_TO_ZERO'
  | 'PRICE_DECREASE_CRITICAL'
  | 'PRICE_DECREASE_HIGH'
  | 'PRICE_INCREASE_CRITICAL'
  | 'PRICE_INCREASE_HIGH'
  | 'PRICE_CHANGE_SIGNIFICANT'
  | 'PRICE_REMOVED'
  | 'PRODUCT_DELETED'
  | 'PRODUCT_DEACTIVATED'
  | 'VARIANT_DELETED'
  | 'VARIANT_UNAVAILABLE'
  | 'SKU_CHANGED'
  | 'SKU_REMOVED'
  | 'GTIN_CHANGED'
  | 'GTIN_CHANGED_INVALID'
  | 'GTIN_REMOVED'
  | 'GTIN_INVALID_FORMAT'
  | 'MISSING_TITLE'
  | 'MISSING_DESCRIPTION'
  | 'MISSING_IMAGE'
  | 'MISSING_CATEGORY'
  | 'MISSING_SKU'
  | 'MISSING_GTIN';

export interface RiskDetectionThresholds {
  /** Percentage decrease (0-100) triggering critical severity. Default: 50%. */
  priceDecreaseCriticalPct: number;
  /** Percentage decrease (0-100) triggering high severity. Default: 20%. */
  priceDecreaseHighPct: number;
  /** Percentage increase (0-100) triggering critical severity. Default: 100%. */
  priceIncreaseCriticalPct: number;
  /** Percentage increase (0-100) triggering high severity. Default: 25%. */
  priceIncreaseHighPct: number;
  /** Minimum percentage change (0-100) in either direction triggering medium severity. Default: 15%. */
  priceSignificantMediumPct: number;
  /** Minimum absolute currency change combined with minAbsoluteChangePct triggering medium severity. Default: 20. */
  priceSignificantAbsDelta: number;
  /** Minimum percentage change (0-100) required when using priceSignificantAbsDelta. Default: 10%. */
  priceSignificantAbsMinPct: number;
  /** Minimum trimmed title length for critical data completeness. Default: 3. */
  minTitleLength: number;
  /** Minimum plain-text description length for critical data completeness. Default: 10. */
  minDescriptionLength: number;
}

export const DEFAULT_RISK_DETECTION_THRESHOLDS: Readonly<RiskDetectionThresholds> = Object.freeze({
  priceDecreaseCriticalPct: 50,
  priceDecreaseHighPct: 20,
  priceIncreaseCriticalPct: 100,
  priceIncreaseHighPct: 25,
  priceSignificantMediumPct: 15,
  priceSignificantAbsDelta: 20,
  priceSignificantAbsMinPct: 10,
  minTitleLength: 3,
  minDescriptionLength: 10,
});

export interface RiskSyncContext {
  /** True when the change events come from a partial/incomplete sync batch. */
  isPartialSync?: boolean;
  /** True only when deletions are explicitly confirmed (e.g. webhook/explicit delete API), never inferred. */
  explicitDeletionConfirmed?: boolean;
  /** True if a caller ever flagged deletions as inferred; always suppresses deletion risks. */
  deletionsInferred?: boolean;
}

export interface DetectedRiskCandidate {
  ruleCode: CommerceRiskRuleCode;
  fieldKey: string;
  dedupKey: string;
  /** Canonical pre-image suitable for cryptographic hashing if a caller wants fixed-length storage keys. */
  dedupSeed: string;
  issueType: RiskIssueType;
  severity: FindingSeverity;
  priorityScore: number;
  priorityReason: string;
  productId: string;
  variantId: string | null;
  evidenceReferences: RiskEvidenceReference[];
  recommendations: RiskRecommendation[];
  detectedAt: string;
}

export interface DetectProductDataRisksParams {
  workspaceId: string;
  storeId: string;
  product: Product;
  snapshotId?: string | null;
  source?: ProtectionDataSource;
  sourceEventRef?: string | null;
  observedAt?: string | null;
  normalizeOptions?: NormalizeProductOptions;
  trustedGtinContext?: TrustedGtinVerificationContext;
  thresholds?: Partial<RiskDetectionThresholds>;
  /** Optional hash function (e.g., server sha256Hex). Defaults to a pure deterministic FNV-1a 64-bit pair digest. */
  hashFn?: (input: string) => string;
}

export interface DetectChangeEventRisksParams {
  workspaceId: string;
  storeId: string;
  events: CatalogChangeEventRecord[];
  syncContext?: RiskSyncContext;
  thresholds?: Partial<RiskDetectionThresholds>;
  /** Optional hash function (e.g., server sha256Hex). Defaults to a pure deterministic FNV-1a 64-bit pair digest. */
  hashFn?: (input: string) => string;
}

const GENERIC_CATEGORY_REGEX =
  /^(general merchandise|general|unspecified|misc|miscellaneous|other|uncategorized|default|none)$/i;

const PLACEHOLDER_TITLE_REGEX = /^(untitled product|untitled|new product|n\/a|none)$/i;

const NON_SELLABLE_STATUSES = new Set([
  'draft',
  'archived',
  'inactive',
  'unpublished',
  'discontinued',
]);

const SELLABLE_STATUSES = new Set(['active', 'published', 'live']);

const UNAVAILABLE_AVAILABILITY_VALUES = new Set([
  'out_of_stock',
  'unavailable',
  'discontinued',
  'not_available',
]);

const IN_STOCK_AVAILABILITY_VALUES = new Set(['in_stock', 'available', 'preorder']);

/**
 * Pure runtime-safe deterministic 128-bit hex digest (two independent 64-bit FNV-1a passes + length).
 * Used as a fallback when no crypto SHA-256 hashFn is supplied by server code.
 */
function deterministicDigest(input: string): string {
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x100000001b3n ^ 0x9e3779b97f4a7c15n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;

  for (let i = 0; i < input.length; i++) {
    const code = BigInt(input.charCodeAt(i));
    h1 ^= code;
    h1 = (h1 * prime) & mask;
    h2 ^= code ^ BigInt(i + 1);
    h2 = (h2 * prime) & mask;
  }

  return (
    h1.toString(16).padStart(16, '0') +
    h2.toString(16).padStart(16, '0') +
    input.length.toString(16).padStart(8, '0')
  );
}

function isUnavailableField(availability: ProtectionFieldAvailability | undefined): boolean {
  return availability === 'unavailable_scope' || availability === 'unavailable_source';
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function toNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function roundPct(pct: number): number {
  return Math.round(pct * 100) / 100;
}

function formatMoney(value: number): string {
  return Number.isInteger(value) ? value.toFixed(2) : String(Math.round(value * 100) / 100);
}

function clampPriority(score: number): number {
  return Math.max(0, Math.min(100, Math.round(score)));
}

function buildTenantScopedDedupKey(params: {
  workspaceId: string;
  storeId: string;
  productId: string;
  variantId: string | null;
  issueType: RiskIssueType;
  ruleCode: CommerceRiskRuleCode;
  fieldKey: string;
  eventId?: string | null;
  hashFn?: (input: string) => string;
}): { dedupKey: string; dedupSeed: string } {
  const parts = [
    `ws=${params.workspaceId.trim()}`,
    `st=${params.storeId.trim()}`,
    `prod=${params.productId.trim()}`,
    `var=${params.variantId?.trim() || '__product__'}`,
    `type=${params.issueType}`,
    `rule=${params.ruleCode}`,
    `field=${params.fieldKey}`,
    `evt=${params.eventId?.trim() || '__state__'}`,
  ];
  const dedupSeed = parts.join('|');
  const hasher = params.hashFn ?? deterministicDigest;
  const digest = hasher(dedupSeed).slice(0, 40);
  // Prefix makes rule origin inspectable while staying well below VARCHAR(255).
  const scopePrefix = params.eventId ? 'evt' : 'state';
  const dedupKey = `rk_${scopePrefix}_${params.ruleCode.toLowerCase()}_${digest}`.slice(0, 255);
  return { dedupKey, dedupSeed };
}

function buildEventEvidence(
  event: CatalogChangeEventRecord,
  summary: string
): RiskEvidenceReference[] {
  const refs: RiskEvidenceReference[] = [
    {
      referenceType: 'change_event',
      referenceId: event.eventId,
      summary,
      observedAt: event.detectedAt,
    },
  ];
  if (event.previousSnapshotId) {
    refs.push({
      referenceType: 'snapshot',
      referenceId: event.previousSnapshotId,
      summary: `Before-change snapshot for product ${event.productId}${event.variantId ? ` variant ${event.variantId}` : ''}.`,
      observedAt: event.detectedAt,
    });
  }
  if (event.currentSnapshotId) {
    refs.push({
      referenceType: 'snapshot',
      referenceId: event.currentSnapshotId,
      summary: `After-change snapshot for product ${event.productId}${event.variantId ? ` variant ${event.variantId}` : ''}.`,
      observedAt: event.detectedAt,
    });
  }
  if (event.source === 'shopify_webhook' && event.sourceEventRef) {
    refs.push({
      referenceType: 'shopify_webhook',
      referenceId: event.sourceEventRef,
      summary: `Shopify webhook delivery reference for ${event.changeType}.`,
      observedAt: event.detectedAt,
    });
  }
  return refs;
}

function resolveThresholds(overrides?: Partial<RiskDetectionThresholds>): RiskDetectionThresholds {
  if (!overrides) return { ...DEFAULT_RISK_DETECTION_THRESHOLDS };
  return {
    ...DEFAULT_RISK_DETECTION_THRESHOLDS,
    ...overrides,
  };
}

function evaluatePriceChangeEvent(
  event: CatalogChangeEventRecord,
  thresholds: RiskDetectionThresholds,
  hashFn?: (input: string) => string
): DetectedRiskCandidate | null {
  if (event.changeType !== 'price_changed') return null;
  if (isUnavailableField(event.previousAvailability) || isUnavailableField(event.currentAvailability)) {
    return null;
  }

  const prev = toFiniteNumber(event.previousValue);
  const curr = toFiniteNumber(event.currentValue);
  const entityLabel = event.variantId ? `variant ${event.variantId}` : `product ${event.productId}`;

  // Case: previously present price removed / became null
  if (prev !== null && prev > 0 && curr === null && event.previousAvailability === 'present') {
    const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
      workspaceId: event.workspaceId,
      storeId: event.storeId,
      productId: event.productId,
      variantId: event.variantId,
      issueType: 'product_price_mismatch',
      ruleCode: 'PRICE_REMOVED',
      fieldKey: event.fieldPath || 'price',
      eventId: event.eventId,
      hashFn,
    });
    return {
      ruleCode: 'PRICE_REMOVED',
      fieldKey: event.fieldPath || 'price',
      dedupKey,
      dedupSeed,
      issueType: 'product_price_mismatch',
      severity: 'high',
      priorityScore: 86,
      priorityReason: `Price was removed on ${entityLabel}: changed from ${formatMoney(prev)} to missing/null.`,
      productId: event.productId,
      variantId: event.variantId,
      evidenceReferences: buildEventEvidence(
        event,
        `price_changed (${event.fieldPath || 'price'}): ${formatMoney(prev)} -> null`
      ),
      recommendations: [
        {
          stepOrder: 1,
          action: 'Restore or confirm the authoritative selling price in Shopify Admin.',
          rationale: 'A missing price breaks storefront checkout accuracy, feeds, and schema.org Offer validation.',
          readOnlyGuidance: true,
        },
      ],
      detectedAt: event.detectedAt,
    };
  }

  // Require both before and after numeric values for delta evaluation
  if (prev === null || curr === null) return null;
  if (prev === curr) return null;

  // Never compute percentage division by zero when previous price was 0 (skip or only flag unusual jump)
  if (prev <= 0) return null;

  const delta = curr - prev;
  const absDelta = Math.abs(delta);
  const pctChange = roundPct((delta / prev) * 100);
  const absPct = Math.abs(pctChange);

  let ruleCode: CommerceRiskRuleCode | null = null;
  let severity: FindingSeverity = 'medium';
  let priorityScore = 60;
  let label = '';

  if (curr === 0 && prev > 0) {
    ruleCode = 'PRICE_DROP_TO_ZERO';
    severity = 'critical';
    priorityScore = 95;
    label = 'dropped to 0.00';
  } else if (delta < 0 && absPct >= thresholds.priceDecreaseCriticalPct) {
    ruleCode = 'PRICE_DECREASE_CRITICAL';
    severity = 'critical';
    priorityScore = 92;
    label = `decreased by ${absPct}%`;
  } else if (delta > 0 && absPct >= thresholds.priceIncreaseCriticalPct) {
    ruleCode = 'PRICE_INCREASE_CRITICAL';
    severity = 'critical';
    priorityScore = 90;
    label = `increased by ${absPct}%`;
  } else if (delta < 0 && absPct >= thresholds.priceDecreaseHighPct) {
    ruleCode = 'PRICE_DECREASE_HIGH';
    severity = 'high';
    priorityScore = 82;
    label = `decreased by ${absPct}%`;
  } else if (delta > 0 && absPct >= thresholds.priceIncreaseHighPct) {
    ruleCode = 'PRICE_INCREASE_HIGH';
    severity = 'high';
    priorityScore = 78;
    label = `increased by ${absPct}%`;
  } else if (
    absPct >= thresholds.priceSignificantMediumPct ||
    (absDelta >= thresholds.priceSignificantAbsDelta && absPct >= thresholds.priceSignificantAbsMinPct)
  ) {
    ruleCode = 'PRICE_CHANGE_SIGNIFICANT';
    severity = 'medium';
    priorityScore = 60;
    label = delta < 0 ? `decreased by ${absPct}%` : `increased by ${absPct}%`;
  }

  if (!ruleCode) return null;

  const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
    workspaceId: event.workspaceId,
    storeId: event.storeId,
    productId: event.productId,
    variantId: event.variantId,
    issueType: 'product_price_mismatch',
    ruleCode,
    fieldKey: event.fieldPath || 'price',
    eventId: event.eventId,
    hashFn,
  });

  const signedDelta = delta >= 0 ? `+${formatMoney(delta)}` : formatMoney(delta);
  const signedPct = pctChange >= 0 ? `+${pctChange}%` : `${pctChange}%`;

  return {
    ruleCode,
    fieldKey: event.fieldPath || 'price',
    dedupKey,
    dedupSeed,
    issueType: 'product_price_mismatch',
    severity,
    priorityScore: clampPriority(priorityScore),
    priorityReason: `Abnormal price change on ${entityLabel}: price ${label} (${formatMoney(prev)} -> ${formatMoney(curr)}, ${signedDelta} / ${signedPct}).`,
    productId: event.productId,
    variantId: event.variantId,
    evidenceReferences: buildEventEvidence(
      event,
      `price_changed (${event.fieldPath || 'price'}): ${formatMoney(prev)} -> ${formatMoney(curr)} (${signedPct})`
    ),
    recommendations: [
      {
        stepOrder: 1,
        action: 'Verify whether this price change was intentional in Shopify Admin.',
        rationale: 'Large or sudden price swings can indicate data entry errors, broken sync rules, or accidental discounting.',
        readOnlyGuidance: true,
      },
      {
        stepOrder: 2,
        action: 'Confirm storefront display price, feeds, and structured data match the intended price.',
        rationale: 'Mismatch between merchant intent and published price harms conversion and channel compliance.',
        readOnlyGuidance: true,
      },
    ],
    detectedAt: event.detectedAt,
  };
}

function evaluateAvailabilityEvent(
  event: CatalogChangeEventRecord,
  syncContext: RiskSyncContext | undefined,
  hashFn?: (input: string) => string
): DetectedRiskCandidate | null {
  // Never raise deletion issues from partial syncs or inferred deletion flags.
  const isPartialOrInferred =
    syncContext?.deletionsInferred === true ||
    (syncContext?.isPartialSync === true && syncContext?.explicitDeletionConfirmed !== true);

  if (event.changeType === 'product_deleted') {
    if (isPartialOrInferred) {
      return null;
    }
    if (isUnavailableField(event.previousAvailability)) {
      return null;
    }
    const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
      workspaceId: event.workspaceId,
      storeId: event.storeId,
      productId: event.productId,
      variantId: null,
      issueType: 'product_availability_mismatch',
      ruleCode: 'PRODUCT_DELETED',
      fieldKey: 'product',
      eventId: event.eventId,
      hashFn,
    });
    return {
      ruleCode: 'PRODUCT_DELETED',
      fieldKey: 'product',
      dedupKey,
      dedupSeed,
      issueType: 'product_availability_mismatch',
      severity: 'critical',
      priorityScore: 95,
      priorityReason: `Committed deletion detected for product ${event.productId} (source: ${event.source}).`,
      productId: event.productId,
      variantId: null,
      evidenceReferences: buildEventEvidence(
        event,
        `product_deleted confirmed via ${event.source}${event.previousSnapshotId ? ` (last snapshot ${event.previousSnapshotId} preserved)` : ''}.`
      ),
      recommendations: [
        {
          stepOrder: 1,
          action: 'Confirm the product removal was intentional and configure URL redirects if appropriate.',
          rationale: 'Deleted products cause broken URLs, lost organic traffic, and feed disapprovals if still referenced.',
          readOnlyGuidance: true,
        },
        {
          stepOrder: 2,
          action: 'Remove or update external feed entries and campaigns referencing this product.',
          rationale: 'Prevents dead-link clicks and shopping channel policy issues.',
          readOnlyGuidance: true,
        },
      ],
      detectedAt: event.detectedAt,
    };
  }

  if (event.changeType === 'variant_deleted') {
    if (isPartialOrInferred) {
      return null;
    }
    if (isUnavailableField(event.previousAvailability) || event.previousAvailability === 'missing') {
      return null;
    }
    const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
      workspaceId: event.workspaceId,
      storeId: event.storeId,
      productId: event.productId,
      variantId: event.variantId,
      issueType: 'product_availability_mismatch',
      ruleCode: 'VARIANT_DELETED',
      fieldKey: event.fieldPath || `variants.${event.variantId || 'unknown'}`,
      eventId: event.eventId,
      hashFn,
    });
    return {
      ruleCode: 'VARIANT_DELETED',
      fieldKey: event.fieldPath || `variants.${event.variantId || 'unknown'}`,
      dedupKey,
      dedupSeed,
      issueType: 'product_availability_mismatch',
      severity: 'high',
      priorityScore: 80,
      priorityReason: `Variant ${event.variantId || 'unknown'} was removed from product ${event.productId}.`,
      productId: event.productId,
      variantId: event.variantId,
      evidenceReferences: buildEventEvidence(
        event,
        `variant_deleted (${event.fieldPath || 'variant'}): previously present variant removed via ${event.source}.`
      ),
      recommendations: [
        {
          stepOrder: 1,
          action: 'Verify that removing this variant was intentional in Shopify Admin.',
          rationale: 'Removing active variants breaks SKU/GTIN mappings and removes purchasable options from the storefront.',
          readOnlyGuidance: true,
        },
      ],
      detectedAt: event.detectedAt,
    };
  }

  if (event.changeType === 'product_status_changed') {
    if (isUnavailableField(event.previousAvailability) || isUnavailableField(event.currentAvailability)) {
      return null;
    }
    const prevStatus = toNonEmptyString(event.previousValue)?.toLowerCase() ?? null;
    const currStatus = toNonEmptyString(event.currentValue)?.toLowerCase() ?? null;
    if (!prevStatus || !currStatus || prevStatus === currStatus) return null;

    if (!SELLABLE_STATUSES.has(prevStatus) || !NON_SELLABLE_STATUSES.has(currStatus)) {
      return null;
    }

    const priorityScore = currStatus === 'archived' || currStatus === 'discontinued' ? 85 : 78;
    const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
      workspaceId: event.workspaceId,
      storeId: event.storeId,
      productId: event.productId,
      variantId: null,
      issueType: 'product_availability_mismatch',
      ruleCode: 'PRODUCT_DEACTIVATED',
      fieldKey: event.fieldPath || 'status',
      eventId: event.eventId,
      hashFn,
    });
    return {
      ruleCode: 'PRODUCT_DEACTIVATED',
      fieldKey: event.fieldPath || 'status',
      dedupKey,
      dedupSeed,
      issueType: 'product_availability_mismatch',
      severity: 'high',
      priorityScore,
      priorityReason: `Product ${event.productId} status changed from "${prevStatus}" to non-sellable "${currStatus}".`,
      productId: event.productId,
      variantId: null,
      evidenceReferences: buildEventEvidence(
        event,
        `product_status_changed (status): "${prevStatus}" -> "${currStatus}"`
      ),
      recommendations: [
        {
          stepOrder: 1,
          action: 'Confirm whether deactivating this product was intended.',
          rationale: 'Deactivated products are removed from storefront availability and can impact linked feeds or ads.',
          readOnlyGuidance: true,
        },
      ],
      detectedAt: event.detectedAt,
    };
  }

  if (event.changeType === 'product_availability_changed') {
    if (event.previousAvailability !== 'present' || event.currentAvailability !== 'present') {
      return null;
    }
    const prevAvail = toNonEmptyString(event.previousValue)?.toLowerCase() ?? null;
    const currAvail = toNonEmptyString(event.currentValue)?.toLowerCase() ?? null;
    if (!prevAvail || !currAvail || prevAvail === currAvail) return null;

    if (!IN_STOCK_AVAILABILITY_VALUES.has(prevAvail) || !UNAVAILABLE_AVAILABILITY_VALUES.has(currAvail)) {
      return null;
    }

    const entityLabel = event.variantId
      ? `Variant ${event.variantId} of product ${event.productId}`
      : `Product ${event.productId}`;
    const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
      workspaceId: event.workspaceId,
      storeId: event.storeId,
      productId: event.productId,
      variantId: event.variantId,
      issueType: 'product_availability_mismatch',
      ruleCode: 'VARIANT_UNAVAILABLE',
      fieldKey: event.fieldPath || 'availability',
      eventId: event.eventId,
      hashFn,
    });
    return {
      ruleCode: 'VARIANT_UNAVAILABLE',
      fieldKey: event.fieldPath || 'availability',
      dedupKey,
      dedupSeed,
      issueType: 'product_availability_mismatch',
      severity: 'high',
      priorityScore: 74,
      priorityReason: `${entityLabel} availability changed from "${prevAvail}" to "${currAvail}".`,
      productId: event.productId,
      variantId: event.variantId,
      evidenceReferences: buildEventEvidence(
        event,
        `product_availability_changed (${event.fieldPath || 'availability'}): "${prevAvail}" -> "${currAvail}"`
      ),
      recommendations: [
        {
          stepOrder: 1,
          action: 'Check inventory levels and restock status in Shopify Admin.',
          rationale: 'Transitioning to out_of_stock stops conversions and triggers feed availability updates.',
          readOnlyGuidance: true,
        },
      ],
      detectedAt: event.detectedAt,
    };
  }

  return null;
}

function evaluateIdentifierEvent(
  event: CatalogChangeEventRecord,
  hashFn?: (input: string) => string
): DetectedRiskCandidate | null {
  if (isUnavailableField(event.previousAvailability) || isUnavailableField(event.currentAvailability)) {
    return null;
  }

  if (event.changeType === 'sku_changed') {
    const prevSku = toNonEmptyString(event.previousValue);
    const currSku = toNonEmptyString(event.currentValue);

    // Never treat adding a SKU where none existed before as a risk.
    if (!prevSku) return null;
    if (prevSku === currSku) return null;

    const fieldKey = event.fieldPath || 'sku';
    const entityLabel = event.variantId ? `variant ${event.variantId}` : `product ${event.productId}`;

    if (!currSku) {
      const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
        workspaceId: event.workspaceId,
        storeId: event.storeId,
        productId: event.productId,
        variantId: event.variantId,
        issueType: 'invalid_product_identifiers',
        ruleCode: 'SKU_REMOVED',
        fieldKey,
        eventId: event.eventId,
        hashFn,
      });
      return {
        ruleCode: 'SKU_REMOVED',
        fieldKey,
        dedupKey,
        dedupSeed,
        issueType: 'invalid_product_identifiers',
        severity: 'high',
        priorityScore: 82,
        priorityReason: `SKU was removed on ${entityLabel}: "${prevSku}" -> empty/null.`,
        productId: event.productId,
        variantId: event.variantId,
        evidenceReferences: buildEventEvidence(
          event,
          `sku_changed (${fieldKey}): "${prevSku}" -> null`
        ),
        recommendations: [
          {
            stepOrder: 1,
            action: 'Restore the removed SKU in Shopify Admin or verify the intentional discontinuation.',
            rationale: 'Missing SKUs break fulfillment, ERP/warehouse sync, and historical product matching.',
            readOnlyGuidance: true,
          },
        ],
        detectedAt: event.detectedAt,
      };
    }

    const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
      workspaceId: event.workspaceId,
      storeId: event.storeId,
      productId: event.productId,
      variantId: event.variantId,
      issueType: 'invalid_product_identifiers',
      ruleCode: 'SKU_CHANGED',
      fieldKey,
      eventId: event.eventId,
      hashFn,
    });
    return {
      ruleCode: 'SKU_CHANGED',
      fieldKey,
      dedupKey,
      dedupSeed,
      issueType: 'invalid_product_identifiers',
      severity: 'medium',
      priorityScore: 65,
      priorityReason: `SKU changed on ${entityLabel}: "${prevSku}" -> "${currSku}".`,
      productId: event.productId,
      variantId: event.variantId,
      evidenceReferences: buildEventEvidence(
        event,
        `sku_changed (${fieldKey}): "${prevSku}" -> "${currSku}"`
      ),
      recommendations: [
        {
          stepOrder: 1,
          action: 'Confirm the SKU update is synchronized with fulfillment and external catalog feeds.',
          rationale: 'Unexpected SKU changes can break order routing, analytics continuity, and feed item IDs.',
          readOnlyGuidance: true,
        },
      ],
      detectedAt: event.detectedAt,
    };
  }

  if (event.changeType === 'gtin_changed') {
    const prevGtin = toNonEmptyString(event.previousValue);
    const currGtin = toNonEmptyString(event.currentValue);
    const fieldKey = event.fieldPath || 'barcode';
    const entityLabel = event.variantId ? `variant ${event.variantId}` : `product ${event.productId}`;

    // If GTIN was not present before:
    // - Adding a valid GTIN is healthy (no risk).
    // - Adding a malformed/invalid GTIN is an identifier integrity risk.
    if (!prevGtin) {
      if (!currGtin) return null;
      const check = validateGtin(currGtin);
      if (check.isValid) return null;

      const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
        workspaceId: event.workspaceId,
        storeId: event.storeId,
        productId: event.productId,
        variantId: event.variantId,
        issueType: 'invalid_product_identifiers',
        ruleCode: 'GTIN_INVALID_FORMAT',
        fieldKey,
        eventId: event.eventId,
        hashFn,
      });
      return {
        ruleCode: 'GTIN_INVALID_FORMAT',
        fieldKey,
        dedupKey,
        dedupSeed,
        issueType: 'invalid_product_identifiers',
        severity: 'high',
        priorityScore: 76,
        priorityReason: `Invalid GTIN/barcode added on ${entityLabel}: "${currGtin}" (${check.reason || 'invalid format'}).`,
        productId: event.productId,
        variantId: event.variantId,
        evidenceReferences: buildEventEvidence(
          event,
          `gtin_changed (${fieldKey}): null -> "${currGtin}" (validation failed: ${check.reason || 'invalid'})`
        ),
        recommendations: [
          {
            stepOrder: 1,
            action: 'Verify the barcode against the physical product packaging or manufacturer GS1 record.',
            rationale: 'Invalid GTIN check digits or lengths cause Google Shopping and marketplace rejections.',
            readOnlyGuidance: true,
          },
        ],
        detectedAt: event.detectedAt,
      };
    }

    if (prevGtin === currGtin) return null;

    if (!currGtin) {
      const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
        workspaceId: event.workspaceId,
        storeId: event.storeId,
        productId: event.productId,
        variantId: event.variantId,
        issueType: 'invalid_product_identifiers',
        ruleCode: 'GTIN_REMOVED',
        fieldKey,
        eventId: event.eventId,
        hashFn,
      });
      return {
        ruleCode: 'GTIN_REMOVED',
        fieldKey,
        dedupKey,
        dedupSeed,
        issueType: 'invalid_product_identifiers',
        severity: 'high',
        priorityScore: 84,
        priorityReason: `GTIN/barcode was removed on ${entityLabel}: "${prevGtin}" -> empty/null.`,
        productId: event.productId,
        variantId: event.variantId,
        evidenceReferences: buildEventEvidence(
          event,
          `gtin_changed (${fieldKey}): "${prevGtin}" -> null`
        ),
        recommendations: [
          {
            stepOrder: 1,
            action: 'Restore the authoritative GTIN/UPC/EAN barcode or attach verified exemption evidence.',
            rationale: 'Removing an existing GTIN reduces product identity trust across shopping and AI discovery channels.',
            readOnlyGuidance: true,
          },
        ],
        detectedAt: event.detectedAt,
      };
    }

    const newCheck = validateGtin(currGtin);
    const ruleCode: CommerceRiskRuleCode = newCheck.isValid ? 'GTIN_CHANGED' : 'GTIN_CHANGED_INVALID';
    const severity: FindingSeverity = 'high';
    const priorityScore = newCheck.isValid ? 76 : 86;
    const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
      workspaceId: event.workspaceId,
      storeId: event.storeId,
      productId: event.productId,
      variantId: event.variantId,
      issueType: 'invalid_product_identifiers',
      ruleCode,
      fieldKey,
      eventId: event.eventId,
      hashFn,
    });

    return {
      ruleCode,
      fieldKey,
      dedupKey,
      dedupSeed,
      issueType: 'invalid_product_identifiers',
      severity,
      priorityScore,
      priorityReason: newCheck.isValid
        ? `GTIN/barcode changed on ${entityLabel}: "${prevGtin}" -> "${currGtin}".`
        : `GTIN/barcode changed to an invalid value on ${entityLabel}: "${prevGtin}" -> "${currGtin}" (${newCheck.reason || 'invalid format'}).`,
      productId: event.productId,
      variantId: event.variantId,
      evidenceReferences: buildEventEvidence(
        event,
        newCheck.isValid
          ? `gtin_changed (${fieldKey}): "${prevGtin}" -> "${currGtin}"`
          : `gtin_changed (${fieldKey}): "${prevGtin}" -> "${currGtin}" (validation failed: ${newCheck.reason || 'invalid'})`
      ),
      recommendations: [
        {
          stepOrder: 1,
          action: newCheck.isValid
            ? 'Verify the updated GTIN matches the exact product/variant on manufacturer documentation.'
            : 'Correct the invalid GTIN check digit or format in Shopify Admin.',
          rationale: 'Changing a GTIN alters the canonical product identifier across search, shopping feeds, and marketplaces.',
          readOnlyGuidance: true,
        },
      ],
      detectedAt: event.detectedAt,
    };
  }

  return null;
}

/**
 * Evaluates C1 (Abnormal Price Change), C2 (Product Availability Risk), and C3 (SKU/GTIN Integrity Risk)
 * deterministically from committed Catalog Change Events.
 */
export function detectRisksFromChangeEvents(
  params: DetectChangeEventRisksParams
): DetectedRiskCandidate[] {
  const thresholds = resolveThresholds(params.thresholds);
  const candidates: DetectedRiskCandidate[] = [];

  for (const event of params.events) {
    // Enforce tenant scoping strictly at the domain layer as well as persistence layer.
    if (event.workspaceId !== params.workspaceId || event.storeId !== params.storeId) {
      continue;
    }

    const priceRisk = evaluatePriceChangeEvent(event, thresholds, params.hashFn);
    if (priceRisk) candidates.push(priceRisk);

    const availabilityRisk = evaluateAvailabilityEvent(event, params.syncContext, params.hashFn);
    if (availabilityRisk) candidates.push(availabilityRisk);

    const identifierRisk = evaluateIdentifierEvent(event, params.hashFn);
    if (identifierRisk) candidates.push(identifierRisk);
  }

  return candidates;
}

function buildProductEvidence(params: {
  snapshotId?: string | null;
  source?: ProtectionDataSource;
  sourceEventRef?: string | null;
  summary: string;
  observedAt: string;
}): RiskEvidenceReference[] {
  const refs: RiskEvidenceReference[] = [];
  if (params.snapshotId) {
    refs.push({
      referenceType: 'snapshot',
      referenceId: params.snapshotId,
      summary: params.summary,
      observedAt: params.observedAt,
    });
  } else {
    refs.push({
      referenceType: 'audit_finding',
      referenceId: params.sourceEventRef || 'product_observation',
      summary: params.summary,
      observedAt: params.observedAt,
    });
  }
  if (params.source === 'shopify_webhook' && params.sourceEventRef) {
    refs.push({
      referenceType: 'shopify_webhook',
      referenceId: params.sourceEventRef,
      summary: `Observed from Shopify webhook ${params.sourceEventRef}.`,
      observedAt: params.observedAt,
    });
  }
  return refs;
}

/**
 * Evaluates C4 (Critical Product Data Risk) deterministically from a committed Product record,
 * respecting existing category applicability rules so GTIN is never forced without basis.
 */
export function detectCriticalProductDataRisks(
  params: DetectProductDataRisksParams
): DetectedRiskCandidate[] {
  const { workspaceId, storeId, product } = params;
  const thresholds = resolveThresholds(params.thresholds);
  const availabilityOverrides = params.normalizeOptions?.fieldAvailability;
  const sourceUnavailable = params.normalizeOptions?.sourceUnavailable === true;
  if (sourceUnavailable) return [];

  const observedAt = params.observedAt || new Date().toISOString();
  const candidates: DetectedRiskCandidate[] = [];

  const pushMissing = (input: {
    ruleCode: CommerceRiskRuleCode;
    fieldKey: string;
    variantId: string | null;
    issueType: RiskIssueType;
    severity: FindingSeverity;
    priorityScore: number;
    priorityReason: string;
    evidenceSummary: string;
    action: string;
    rationale: string;
  }) => {
    const { dedupKey, dedupSeed } = buildTenantScopedDedupKey({
      workspaceId,
      storeId,
      productId: product.id,
      variantId: input.variantId,
      issueType: input.issueType,
      ruleCode: input.ruleCode,
      fieldKey: input.fieldKey,
      hashFn: params.hashFn,
    });
    candidates.push({
      ruleCode: input.ruleCode,
      fieldKey: input.fieldKey,
      dedupKey,
      dedupSeed,
      issueType: input.issueType,
      severity: input.severity,
      priorityScore: clampPriority(input.priorityScore),
      priorityReason: input.priorityReason,
      productId: product.id,
      variantId: input.variantId,
      evidenceReferences: buildProductEvidence({
        snapshotId: params.snapshotId,
        source: params.source,
        sourceEventRef: params.sourceEventRef,
        summary: input.evidenceSummary,
        observedAt,
      }),
      recommendations: [
        {
          stepOrder: 1,
          action: input.action,
          rationale: input.rationale,
          readOnlyGuidance: true,
        },
      ],
      detectedAt: observedAt,
    });
  };

  // 1. Product Title
  if (!isUnavailableField(availabilityOverrides?.title)) {
    const title = (product.title ?? '').trim();
    if (!title || title.length < thresholds.minTitleLength || PLACEHOLDER_TITLE_REGEX.test(title)) {
      pushMissing({
        ruleCode: 'MISSING_TITLE',
        fieldKey: 'title',
        variantId: null,
        issueType: 'missing_product_data',
        severity: 'high',
        priorityScore: 82,
        priorityReason: `Critical product field missing or invalid: title is ${title ? `"${title}"` : 'empty'}.`,
        evidenceSummary: `title=${JSON.stringify(product.title ?? null)} (minimum length ${thresholds.minTitleLength}).`,
        action: 'Add a clear, descriptive product title in Shopify Admin.',
        rationale: 'Missing or placeholder titles prevent search indexing, feed approval, and shopper comprehension.',
      });
    }
  }

  // 2. Product Description
  if (!isUnavailableField(availabilityOverrides?.description)) {
    const plainDesc = normalizeDescriptionText(product.description);
    if (plainDesc.length < thresholds.minDescriptionLength) {
      pushMissing({
        ruleCode: 'MISSING_DESCRIPTION',
        fieldKey: 'description',
        variantId: null,
        issueType: 'missing_product_data',
        severity: 'medium',
        priorityScore: 58,
        priorityReason: `Critical product field missing or too short: description has ${plainDesc.length} characters (minimum ${thresholds.minDescriptionLength}).`,
        evidenceSummary: `description_plain_length=${plainDesc.length} (minimum ${thresholds.minDescriptionLength}).`,
        action: 'Provide a concise, factual product description in Shopify Admin.',
        rationale: 'Missing descriptions reduce conversion quality and leave shopping channels and AI discovery without key specs.',
      });
    }
  }

  // 3. Product Image
  if (!isUnavailableField(availabilityOverrides?.image)) {
    const image = (product.image ?? '').trim();
    if (!image) {
      pushMissing({
        ruleCode: 'MISSING_IMAGE',
        fieldKey: 'image',
        variantId: null,
        issueType: 'missing_product_data',
        severity: 'medium',
        priorityScore: 62,
        priorityReason: 'Critical product field missing: primary product image URL is empty.',
        evidenceSummary: `image=${JSON.stringify(product.image ?? null)}.`,
        action: 'Upload a primary product image in Shopify Admin.',
        rationale: 'Products without images cannot pass shopping feed checks and underperform on storefront pages.',
      });
    }
  }

  // 4. Product Category
  if (!isUnavailableField(availabilityOverrides?.category)) {
    const category = (product.category ?? '').trim();
    if (!category || GENERIC_CATEGORY_REGEX.test(category)) {
      pushMissing({
        ruleCode: 'MISSING_CATEGORY',
        fieldKey: 'category',
        variantId: null,
        issueType: 'missing_product_data',
        severity: 'medium',
        priorityScore: 55,
        priorityReason: `Critical product field missing or generic: category is ${category ? `"${category}"` : 'empty'}.`,
        evidenceSummary: `category=${JSON.stringify(product.category ?? null)}.`,
        action: 'Assign a specific product category/taxonomy in Shopify Admin.',
        rationale: 'Accurate category classification is required for marketplace taxonomy and applicability rules.',
      });
    }
  }

  // 5. Category Applicability for GTIN
  const domainClass = classifyProductDomain(product, params.trustedGtinContext);
  const gtinApplicableForMissingCheck =
    !domainClass.isGtinExempt &&
    domainClass.gtinEligibilityStatus !== 'verified_exempt' &&
    domainClass.gtinEligibilityStatus !== 'declared_identifier_absence' &&
    !domainClass.isDigitalGoods &&
    !domainClass.needsCategoryReview &&
    domainClass.primaryCategory !== 'unknown' &&
    domainClass.primaryCategory !== 'digital_goods';

  // 6. Variant-level SKU & GTIN checks
  for (const variant of product.variants || []) {
    const skuOverride = availabilityOverrides?.[`variants.${variant.id}.sku`] ?? availabilityOverrides?.sku;
    if (!isUnavailableField(skuOverride)) {
      const sku = (variant.sku ?? '').trim();
      if (!sku) {
        pushMissing({
          ruleCode: 'MISSING_SKU',
          fieldKey: `variants.${variant.id}.sku`,
          variantId: variant.id,
          issueType: 'missing_product_data',
          severity: 'medium',
          priorityScore: 64,
          priorityReason: `Critical identifier missing on variant ${variant.id}: SKU is empty.`,
          evidenceSummary: `variants.${variant.id}.sku=${JSON.stringify(variant.sku ?? null)}.`,
          action: 'Assign a unique SKU to this variant in Shopify Admin.',
          rationale: 'Missing SKUs complicate inventory tracking, fulfillment, and cross-channel reconciliation.',
        });
      }
    }

    const barcodeOverride =
      availabilityOverrides?.[`variants.${variant.id}.barcode`] ?? availabilityOverrides?.barcode;
    if (!isUnavailableField(barcodeOverride)) {
      const barcode = (variant.barcode ?? '').trim();
      if (!barcode) {
        if (gtinApplicableForMissingCheck) {
          pushMissing({
            ruleCode: 'MISSING_GTIN',
            fieldKey: `variants.${variant.id}.barcode`,
            variantId: variant.id,
            issueType: 'missing_product_data',
            severity: 'medium',
            priorityScore: 60,
            priorityReason: `GTIN/barcode missing on variant ${variant.id} in applicable category "${domainClass.categoryLabel}" (${domainClass.primaryCategory}).`,
            evidenceSummary: `variants.${variant.id}.barcode=null; category=${domainClass.primaryCategory}; gtinEligibilityStatus=${domainClass.gtinEligibilityStatus}.`,
            action: 'Add a valid GS1 GTIN (UPC/EAN/GTIN-14) or submit verified exemption evidence.',
            rationale: `Products in category "${domainClass.categoryLabel}" require valid identifiers unless verified exempt.`,
          });
        }
      } else {
        const gtinValidation = validateGtin(barcode);
        if (!gtinValidation.isValid) {
          pushMissing({
            ruleCode: 'GTIN_INVALID_FORMAT',
            fieldKey: `variants.${variant.id}.barcode`,
            variantId: variant.id,
            issueType: 'invalid_product_identifiers',
            severity: 'high',
            priorityScore: 75,
            priorityReason: `Invalid GTIN/barcode on variant ${variant.id}: "${barcode}" (${gtinValidation.reason || 'invalid format'}).`,
            evidenceSummary: `variants.${variant.id}.barcode="${barcode}"; reason="${gtinValidation.reason || 'invalid'}".`,
            action: 'Correct the GTIN/barcode to a valid GS1 identifier in Shopify Admin.',
            rationale: 'Malformed or check-digit-invalid GTINs cause feed rejections and unreliable catalog matching.',
          });
        }
      }
    }
  }

  return candidates;
}

/**
 * Converts a DetectedRiskCandidate into the exact CreateRiskIssueInput expected by ProtectionRepository.
 */
export function toCreateRiskIssueInput(
  workspaceId: string,
  storeId: string,
  candidate: DetectedRiskCandidate
): CreateRiskIssueInput {
  return {
    workspaceId,
    storeId,
    dedupKey: candidate.dedupKey,
    productId: candidate.productId,
    variantId: candidate.variantId,
    issueType: candidate.issueType,
    severity: candidate.severity,
    priorityScore: candidate.priorityScore,
    priorityReason: candidate.priorityReason,
    evidenceReferences: candidate.evidenceReferences,
    recommendations: candidate.recommendations,
    financialImpact: createUnmeasuredFinancialImpact(),
    status: 'open',
    detectedAt: candidate.detectedAt,
    lastSeenAt: candidate.detectedAt,
  };
}
