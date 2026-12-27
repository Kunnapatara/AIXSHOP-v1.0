import type { FindingSeverity } from '../../types';
import type { RecoveryStage } from './recoveryTypes';
import type { RiskIssueStatus, RiskIssueType } from './riskTypes';

export const RISK_ISSUE_STATUSES: readonly RiskIssueStatus[] = Object.freeze([
  'open',
  'acknowledged',
  'in_progress',
  'verification_failed',
  'resolved',
  'reopened',
]);

export const RISK_ISSUE_SEVERITIES: readonly FindingSeverity[] = Object.freeze([
  'critical',
  'high',
  'medium',
  'low',
]);

export const RISK_ISSUE_TYPES: readonly RiskIssueType[] = Object.freeze([
  'product_price_mismatch',
  'inventory_mismatch',
  'broken_product_url',
  'missing_product_data',
  'invalid_product_identifiers',
  'structured_data_mismatch',
  'product_availability_mismatch',
  'product_feed_readiness_issue',
]);

/**
 * Authoritative status transition matrix for the existing RiskIssueStatus enum.
 * Note: "dismissed" is intentionally absent because the verified domain model and
 * PostgreSQL CHECK constraint (Migration 023 chk_protection_risk_status) do not include it.
 */
export const ALLOWED_RISK_STATUS_TRANSITIONS: Readonly<
  Record<RiskIssueStatus, readonly RiskIssueStatus[]>
> = Object.freeze({
  open: ['acknowledged', 'in_progress', 'verification_failed', 'resolved'],
  acknowledged: ['in_progress', 'verification_failed', 'resolved'],
  in_progress: ['acknowledged', 'verification_failed', 'resolved'],
  verification_failed: ['acknowledged', 'in_progress', 'resolved'],
  resolved: ['reopened'],
  reopened: ['acknowledged', 'in_progress', 'verification_failed', 'resolved'],
});

const STATUS_SET = new Set<string>(RISK_ISSUE_STATUSES);
const SEVERITY_SET = new Set<string>(RISK_ISSUE_SEVERITIES);
const ISSUE_TYPE_SET = new Set<string>(RISK_ISSUE_TYPES);

export function isValidRiskIssueStatus(value: unknown): value is RiskIssueStatus {
  return typeof value === 'string' && STATUS_SET.has(value);
}

export function isValidFindingSeverity(value: unknown): value is FindingSeverity {
  return typeof value === 'string' && SEVERITY_SET.has(value);
}

export function isValidRiskIssueType(value: unknown): value is RiskIssueType {
  return typeof value === 'string' && ISSUE_TYPE_SET.has(value);
}

export function getAllowedNextRiskStatuses(current: RiskIssueStatus): readonly RiskIssueStatus[] {
  return ALLOWED_RISK_STATUS_TRANSITIONS[current] ?? [];
}

export function canTransitionRiskIssueStatus(
  from: RiskIssueStatus,
  to: RiskIssueStatus
): boolean {
  if (from === to) return false;
  return getAllowedNextRiskStatuses(from).includes(to);
}

export function mapRiskStatusToRecoveryStage(status: RiskIssueStatus): RecoveryStage {
  switch (status) {
    case 'acknowledged':
      return 'merchant_reviewed';
    case 'in_progress':
      return 'merchant_fixed';
    case 'verification_failed':
      return 'reverification_failed';
    case 'resolved':
      return 'verified_resolved';
    case 'reopened':
      return 'reopened';
    case 'open':
    default:
      return 'detected';
  }
}

export function formatRiskIssueTypeLabel(issueType: RiskIssueType): string {
  switch (issueType) {
    case 'product_price_mismatch':
      return 'Price Anomaly';
    case 'inventory_mismatch':
      return 'Inventory Mismatch';
    case 'broken_product_url':
      return 'Broken Product URL';
    case 'missing_product_data':
      return 'Missing Product Data';
    case 'invalid_product_identifiers':
      return 'Identifier Integrity';
    case 'structured_data_mismatch':
      return 'Structured Data';
    case 'product_availability_mismatch':
      return 'Availability Risk';
    case 'product_feed_readiness_issue':
      return 'Feed Readiness';
    default:
      return issueType;
  }
}

export function formatRiskStatusLabel(status: RiskIssueStatus): string {
  switch (status) {
    case 'open':
      return 'Open';
    case 'acknowledged':
      return 'Acknowledged';
    case 'in_progress':
      return 'In Progress';
    case 'verification_failed':
      return 'Verification Failed';
    case 'resolved':
      return 'Resolved';
    case 'reopened':
      return 'Reopened';
    default:
      return status;
  }
}
