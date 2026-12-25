import type { FindingSeverity } from '../../types';
import type {
  ProtectionTenantContext,
  VerifiedFinancialImpact,
} from './types';

export type RiskIssueType =
  | 'product_price_mismatch'
  | 'inventory_mismatch'
  | 'broken_product_url'
  | 'missing_product_data'
  | 'invalid_product_identifiers'
  | 'structured_data_mismatch'
  | 'product_availability_mismatch'
  | 'product_feed_readiness_issue';

export type RiskIssueStatus =
  | 'open'
  | 'acknowledged'
  | 'in_progress'
  | 'verification_failed'
  | 'resolved'
  | 'reopened';

export interface RiskEvidenceReference {
  referenceType:
    | 'snapshot'
    | 'change_event'
    | 'verification_run'
    | 'audit_finding'
    | 'feed_check'
    | 'shopify_webhook';
  referenceId: string;
  summary: string;
  observedAt: string | null;
}

export interface RiskRecommendation {
  stepOrder: number;
  action: string;
  rationale: string;
  readOnlyGuidance: true;
}

/**
 * Risk issue record with explicit separation between deterministic risk/priority scoring
 * and verified external financial impact.
 */
export interface RiskIssueRecord extends ProtectionTenantContext {
  id: string;
  dedupKey: string | null;
  productId: string | null;
  variantId: string | null;
  issueType: RiskIssueType;
  severity: FindingSeverity;
  /** Deterministic prioritization score (0–100). NOT a revenue or dollar loss estimate. */
  priorityScore: number;
  /** Deterministic rationale explaining why this issue received its severity and priorityScore. */
  priorityReason: string;
  evidenceReferences: RiskEvidenceReference[];
  recommendations: RiskRecommendation[];
  /** Explicitly separated from priorityScore; defaults to status='not_measured' with null amount. */
  financialImpact: VerifiedFinancialImpact;
  status: RiskIssueStatus;
  detectedAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRiskIssueInput extends ProtectionTenantContext {
  id?: string;
  dedupKey?: string | null;
  productId?: string | null;
  variantId?: string | null;
  issueType: RiskIssueType;
  severity: FindingSeverity;
  priorityScore: number;
  priorityReason: string;
  evidenceReferences?: RiskEvidenceReference[];
  recommendations?: RiskRecommendation[];
  financialImpact?: VerifiedFinancialImpact;
  status?: RiskIssueStatus;
  detectedAt?: string;
  lastSeenAt?: string;
}

export interface CreateRiskIssueResult {
  issue: RiskIssueRecord;
  duplicate: boolean;
}

export interface RiskIssueQueryOptions {
  storeId?: string;
  productId?: string | null;
  variantId?: string | null;
  issueType?: RiskIssueType;
  severity?: FindingSeverity;
  status?: RiskIssueStatus;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

export function createUnmeasuredFinancialImpact(): VerifiedFinancialImpact {
  return {
    status: 'not_measured',
    amountMinorUnits: null,
    currency: null,
    evidenceSource: null,
    measurementWindowStart: null,
    measurementWindowEnd: null,
  };
}
