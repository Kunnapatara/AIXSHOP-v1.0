import type { ProtectionJsonObject, ProtectionTenantContext } from './types';
import type { RiskIssueStatus } from './riskTypes';

export type RecoveryStatus = RiskIssueStatus;

export type RecoveryStage =
  | 'detected'
  | 'evidence_collected'
  | 'risk_classified'
  | 'merchant_notified'
  | 'merchant_reviewed'
  | 'merchant_fixed'
  | 'reverification_requested'
  | 'reverification_failed'
  | 'verified_resolved'
  | 'reopened';

export interface RecoveryVerificationEvidence extends ProtectionJsonObject {
  verificationRunId: string | null;
  beforeEvidenceRef: string | null;
  afterEvidenceRef: string | null;
  verifiedAt: string | null;
  verificationOutcome:
    | 'verified_match'
    | 'still_mismatched'
    | 'page_unavailable'
    | 'verification_failed'
    | 'not_run';
  summary: string;
}

/**
 * Immutable audit record for each state transition in the read-only Verified Recovery workflow.
 * An issue may only transition to 'resolved' when backed by positive verificationEvidence.
 */
export interface RecoveryWorkflowEventRecord extends ProtectionTenantContext {
  id: string;
  issueId: string;
  idempotencyKey: string | null;
  previousStatus: RecoveryStatus | null;
  recoveryStatus: RecoveryStatus;
  stage: RecoveryStage;
  actorUserId: string | null;
  actorType: 'merchant' | 'system' | 'scheduler';
  verificationRunId: string | null;
  verificationEvidence: RecoveryVerificationEvidence | ProtectionJsonObject | null;
  note: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface CreateRecoveryEventInput extends ProtectionTenantContext {
  id?: string;
  issueId: string;
  idempotencyKey?: string | null;
  previousStatus?: RecoveryStatus | null;
  recoveryStatus: RecoveryStatus;
  stage: RecoveryStage;
  actorUserId?: string | null;
  actorType?: 'merchant' | 'system' | 'scheduler';
  verificationRunId?: string | null;
  verificationEvidence?: RecoveryVerificationEvidence | ProtectionJsonObject | null;
  note?: string | null;
  resolvedAt?: string | null;
  createdAt?: string;
}

export interface CreateRecoveryEventResult {
  event: RecoveryWorkflowEventRecord;
  duplicate: boolean;
}

export interface RecoveryHistoryQueryOptions {
  storeId?: string;
  issueId?: string;
  recoveryStatus?: RecoveryStatus;
  stage?: RecoveryStage;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}
