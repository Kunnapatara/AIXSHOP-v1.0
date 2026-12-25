import type { FindingSeverity } from '../../types';
import type { ProtectionJsonObject, ProtectionTenantContext } from './types';

export type MerchantAlertType =
  | 'risk_detected'
  | 'risk_escalated'
  | 'verification_failed'
  | 'recovery_reopened'
  | 'webhook_stale'
  | 'scheduler_degraded';

export type AlertDeliveryChannel = 'in_app' | 'email' | 'webhook';

export type AlertDeliveryStatus =
  | 'pending'
  | 'queued'
  | 'sent_confirmed'
  | 'accepted_by_provider'
  | 'failed'
  | 'permanently_failed'
  | 'skipped_unconfigured'
  | 'throttled';

export type AlertStatus =
  | 'open'
  | 'acknowledged'
  | 'muted'
  | 'resolved';

/**
 * Merchant-facing alert linked to a risk issue within a single tenant workspace.
 */
export interface MerchantAlertRecord extends ProtectionTenantContext {
  id: string;
  issueId: string | null;
  dedupKey: string | null;
  alertType: MerchantAlertType;
  severity: FindingSeverity;
  title: string;
  summary: string;
  status: AlertStatus;
  deliveryStatus: AlertDeliveryStatus;
  acknowledgedByUserId: string | null;
  acknowledgedAt: string | null;
  metadata: ProtectionJsonObject;
  createdAt: string;
  updatedAt: string;
}

export interface CreateMerchantAlertInput extends ProtectionTenantContext {
  id?: string;
  issueId?: string | null;
  dedupKey?: string | null;
  alertType: MerchantAlertType;
  severity: FindingSeverity;
  title: string;
  summary: string;
  status?: AlertStatus;
  deliveryStatus?: AlertDeliveryStatus;
  metadata?: ProtectionJsonObject;
}

export interface CreateAlertResult {
  alert: MerchantAlertRecord;
  duplicate: boolean;
}

/**
 * Auditable record of each delivery attempt through a notification provider adapter.
 * A delivery may only be marked 'sent_confirmed' or 'accepted_by_provider' with real provider evidence.
 */
export interface AlertDeliveryAttemptRecord {
  id: string;
  workspaceId: string;
  alertId: string;
  channel: AlertDeliveryChannel;
  providerName: string;
  attemptNumber: number;
  deliveryStatus: AlertDeliveryStatus;
  providerMessageId: string | null;
  providerResponseEvidence: ProtectionJsonObject | null;
  errorMessage: string | null;
  nextRetryAt: string | null;
  attemptedAt: string;
  createdAt: string;
}

export interface RecordAlertDeliveryAttemptInput {
  id?: string;
  workspaceId: string;
  alertId: string;
  channel: AlertDeliveryChannel;
  providerName: string;
  attemptNumber?: number;
  deliveryStatus: AlertDeliveryStatus;
  providerMessageId?: string | null;
  providerResponseEvidence?: ProtectionJsonObject | null;
  errorMessage?: string | null;
  nextRetryAt?: string | null;
  attemptedAt?: string;
}

export interface AlertQueryOptions {
  storeId?: string;
  issueId?: string | null;
  alertType?: MerchantAlertType;
  severity?: FindingSeverity;
  status?: AlertStatus;
  deliveryStatus?: AlertDeliveryStatus;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}
