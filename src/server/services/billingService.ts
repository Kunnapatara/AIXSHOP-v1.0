import crypto from 'node:crypto';
import { DatabaseRepository } from '../db/repository';
import { 
  IBillingProvider, 
  SubscriptionRecord, 
  BillingEventRecord, 
  BillingEmailEventType,
  PlanTier, 
  AUTHORITATIVE_PLANS,
  WebhookEventPayload 
} from '../billing/types';
import { findPlanByPriceId } from '../billing/providerAdapter';
import { StoreProfile } from '../../types';
import { sendBillingLifecycleEmail, sanitizeSmtpErrorMessage } from './emailService';
import { defaultOpsAlertService } from './monitoringService';

export interface WebhookProcessingResult {
  success: boolean;
  action: 'processed' | 'ignored' | 'duplicate';
  message: string;
  inProgress?: boolean;
  retryable?: boolean;
  permanentlyFailed?: boolean;
  subscription?: SubscriptionRecord;
}

export interface BillingRecoveryPolicy {
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export const DEFAULT_BILLING_RECOVERY_POLICY: Required<BillingRecoveryPolicy> = {
  maxAttempts: 5,
  baseBackoffMs: 30_000,
  maxBackoffMs: 3_600_000,
};

export interface RecoverWebhookOptions extends BillingLeaseConfig, BillingRecoveryPolicy {
  limit?: number;
  leaseOwnerPrefix?: string;
}

export interface WebhookRecoveryDetail {
  eventId: string;
  eventType: string;
  attemptCount: number;
  outcome: 'recovered' | 'ignored' | 'retried_failed' | 'permanently_failed' | 'skipped_contended' | 'lease_lost';
  message?: string;
}

export interface WebhookRecoverySummary {
  scanned: number;
  recovered: number;
  ignored: number;
  retriedFailed: number;
  permanentlyFailed: number;
  skippedContended: number;
  leaseLost: number;
  details: WebhookRecoveryDetail[];
}

export function sanitizeBillingErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
      ? err
      : String(err ?? 'Unknown billing processing error');
  let sanitized = raw
    .replace(/\b(sk|rk)_(live|test)_[A-Za-z0-9_]+\b/g, '[REDACTED_STRIPE_KEY]')
    .replace(/\bwhsec_[A-Za-z0-9_]+\b/g, '[REDACTED_WEBHOOK_SECRET]')
    .replace(/(postgres(?:ql)?:\/\/)([^:\s/@]+):([^@\s]+)@/gi, '$1***@')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/\b(password|passwd|secret|token|api[_-]?key|signature)\s*([:=])\s*([^\s,;]+)/gi, '$1$2[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!sanitized) {
    sanitized = 'Billing processing failed.';
  }
  if (sanitized.length > 500) {
    sanitized = `${sanitized.slice(0, 497)}...`;
  }
  return sanitized;
}

export function classifyWebhookProcessingError(err: any): { retryable: boolean; reason: string } {
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (err?.code === 'BILLING_LEASE_LOST' || /lease ownership lost or expired/i.test(msg)) {
    return { retryable: true, reason: 'lease_lost' };
  }
  if (err?.nonRetryable === true) {
    return { retryable: false, reason: 'explicit_non_retryable' };
  }
  const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : undefined;
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 429) {
    return { retryable: false, reason: 'deterministic_client_or_payload_error' };
  }
  return { retryable: true, reason: 'transient_processing_error' };
}

export function computeNextRetryAt(
  attemptCount: number,
  baseBackoffMs: number = DEFAULT_BILLING_RECOVERY_POLICY.baseBackoffMs,
  maxBackoffMs: number = DEFAULT_BILLING_RECOVERY_POLICY.maxBackoffMs,
  nowMs: number = Date.now()
): string {
  const safeBase = Number.isFinite(baseBackoffMs) && baseBackoffMs >= 0 ? baseBackoffMs : DEFAULT_BILLING_RECOVERY_POLICY.baseBackoffMs;
  const safeMax = Number.isFinite(maxBackoffMs) && maxBackoffMs >= 0 ? maxBackoffMs : DEFAULT_BILLING_RECOVERY_POLICY.maxBackoffMs;
  const exponent = Math.max(0, Math.floor(attemptCount) - 1);
  const rawDelay = safeBase * Math.pow(2, exponent);
  const boundedDelay = Math.min(safeMax, Math.max(0, rawDelay));
  return new Date(nowMs + boundedDelay).toISOString();
}

export interface NormalizedStripeSubscriptionStatus {
  status: SubscriptionRecord['status'];
  isKnownStatus: boolean;
  isAuthorizedPaidTier: boolean;
  rawStatus: string;
}

/**
 * Strictly maps Stripe subscription statuses with explicit fail-closed behavior.
 * Only 'active' and 'trialing' authorize paid tier entitlements.
 * Unknown, missing, empty, or non-string statuses fail closed to 'incomplete' (unauthorized).
 */
export function normalizeStripeSubscriptionStatus(rawStatusInput: unknown): NormalizedStripeSubscriptionStatus {
  const normalized = typeof rawStatusInput === 'string' ? rawStatusInput.trim().toLowerCase() : '';
  switch (normalized) {
    case 'active':
      return { status: 'active', isKnownStatus: true, isAuthorizedPaidTier: true, rawStatus: normalized };
    case 'trialing':
      return { status: 'trialing', isKnownStatus: true, isAuthorizedPaidTier: true, rawStatus: normalized };
    case 'past_due':
      return { status: 'past_due', isKnownStatus: true, isAuthorizedPaidTier: false, rawStatus: normalized };
    case 'canceled':
    case 'cancelled':
      return { status: 'canceled', isKnownStatus: true, isAuthorizedPaidTier: false, rawStatus: normalized };
    case 'unpaid':
      return { status: 'unpaid', isKnownStatus: true, isAuthorizedPaidTier: false, rawStatus: normalized };
    case 'incomplete':
      return { status: 'incomplete', isKnownStatus: true, isAuthorizedPaidTier: false, rawStatus: normalized };
    case 'incomplete_expired':
    case 'expired':
      return { status: 'expired', isKnownStatus: true, isAuthorizedPaidTier: false, rawStatus: normalized };
    case 'pending':
      return { status: 'pending', isKnownStatus: true, isAuthorizedPaidTier: false, rawStatus: normalized };
    default:
      return {
        status: 'incomplete',
        isKnownStatus: false,
        isAuthorizedPaidTier: false,
        rawStatus: normalized || '(missing_or_invalid)',
      };
  }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractStripeId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (isPlainObject(value) && typeof value.id === 'string') {
    const trimmed = value.id.trim();
    return trimmed ? trimmed : undefined;
  }
  return undefined;
}

function isValidUnixSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function createBillingError(
  message: string,
  statusCode: number,
  code: string,
  options?: { nonRetryable?: boolean }
): Error & { statusCode: number; code: string; nonRetryable?: boolean } {
  const err: any = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (options?.nonRetryable !== undefined) {
    err.nonRetryable = options.nonRetryable;
  }
  return err;
}

function logBillingDiagnostic(
  level: 'info' | 'warn' | 'error',
  meta: {
    eventId: string;
    eventType: string;
    classification: string;
    retryable?: boolean;
    workspaceId?: string | null;
    subscriptionId?: string | null;
    invoiceId?: string | null;
    paymentIntentId?: string | null;
    chargeId?: string | null;
    reason?: string;
  }
): void {
  const safeMeta: Record<string, unknown> = {
    eventId: meta.eventId,
    eventType: meta.eventType,
    classification: meta.classification,
  };
  if (meta.retryable !== undefined) safeMeta.retryable = meta.retryable;
  if (meta.workspaceId) safeMeta.workspaceId = meta.workspaceId;
  if (meta.subscriptionId) safeMeta.subscriptionId = meta.subscriptionId;
  if (meta.invoiceId) safeMeta.invoiceId = meta.invoiceId;
  if (meta.paymentIntentId) safeMeta.paymentIntentId = meta.paymentIntentId;
  if (meta.chargeId) safeMeta.chargeId = meta.chargeId;
  if (meta.reason) safeMeta.reason = sanitizeBillingErrorMessage(meta.reason);

  if (level === 'error') {
    console.error('[AIXSHOP Billing]', safeMeta);
  } else if (level === 'warn') {
    console.warn('[AIXSHOP Billing]', safeMeta);
  } else {
    console.log('[AIXSHOP Billing]', safeMeta);
  }
}

/**
 * Extracts billing period strictly from Stripe v23 (2026-09-30.endive) subscription items.
 * Top-level Subscription.current_period_start / current_period_end were removed in v23.
 */
export function extractSubscriptionPeriodFromObject(subscriptionObj: any): {
  periodStartIso?: string;
  periodEndIso?: string;
} {
  if (!isPlainObject(subscriptionObj)) return {};
  const items = Array.isArray(subscriptionObj.items?.data) ? subscriptionObj.items.data : [];
  let minStart: number | undefined;
  let maxEnd: number | undefined;

  for (const item of items) {
    if (!isPlainObject(item)) continue;
    if (isValidUnixSeconds(item.current_period_start)) {
      minStart = minStart === undefined ? item.current_period_start : Math.min(minStart, item.current_period_start);
    }
    if (isValidUnixSeconds(item.current_period_end)) {
      maxEnd = maxEnd === undefined ? item.current_period_end : Math.max(maxEnd, item.current_period_end);
    }
  }

  return {
    periodStartIso: minStart !== undefined ? new Date(minStart * 1000).toISOString() : undefined,
    periodEndIso: maxEnd !== undefined ? new Date(maxEnd * 1000).toISOString() : undefined,
  };
}

export interface InvoiceSubscriptionContext {
  subscriptionId?: string;
  workspaceId?: string;
  customerId?: string;
  isSubscriptionInvoice: boolean;
}

/**
 * Extracts subscription and workspace references strictly from Stripe v23 (2026-09-30.endive) Invoice fields:
 * - invoice.parent.subscription_details.{subscription, metadata.workspaceId}
 * - invoice.lines.data[].parent.subscription_item_details.subscription
 * - invoice.metadata.workspaceId
 * - invoice.customer
 */
export function extractInvoiceSubscriptionContext(invoiceObj: any): InvoiceSubscriptionContext {
  if (!isPlainObject(invoiceObj)) {
    return { isSubscriptionInvoice: false };
  }

  const parentSubDetails = isPlainObject(invoiceObj.parent?.subscription_details)
    ? invoiceObj.parent.subscription_details
    : undefined;
  let subscriptionId = extractStripeId(parentSubDetails?.subscription);
  let hasSubLineItem = false;

  const lines = Array.isArray(invoiceObj.lines?.data) ? invoiceObj.lines.data : [];
  for (const line of lines) {
    if (!isPlainObject(line)) continue;
    const subItemDetails = isPlainObject(line.parent?.subscription_item_details)
      ? line.parent.subscription_item_details
      : undefined;
    if (subItemDetails || line.parent?.type === 'subscription_item_details') {
      hasSubLineItem = true;
    }
    if (!subscriptionId && subItemDetails) {
      subscriptionId = extractStripeId(subItemDetails.subscription);
    }
  }

  const workspaceFromParent =
    typeof parentSubDetails?.metadata?.workspaceId === 'string' && parentSubDetails.metadata.workspaceId.trim()
      ? parentSubDetails.metadata.workspaceId.trim()
      : undefined;
  const workspaceFromInvoiceMeta =
    typeof invoiceObj.metadata?.workspaceId === 'string' && invoiceObj.metadata.workspaceId.trim()
      ? invoiceObj.metadata.workspaceId.trim()
      : undefined;

  const workspaceId = workspaceFromParent || workspaceFromInvoiceMeta;
  const customerId = extractStripeId(invoiceObj.customer);
  const isSubscriptionInvoice = Boolean(
    subscriptionId ||
      invoiceObj.parent?.type === 'subscription_details' ||
      parentSubDetails ||
      hasSubLineItem
  );

  return {
    subscriptionId,
    workspaceId,
    customerId,
    isSubscriptionInvoice,
  };
}

/**
 * Extracts billed service period from a Stripe v23 Invoice.
 * Prefers non-proration subscription line item periods; falls back to invoice.period_start/end
 * only when period_end > period_start so collapsed usage windows never overwrite real periods.
 */
export function extractInvoicePeriodFromObject(
  invoiceObj: any,
  fallbackStartIso: string,
  fallbackEndIso: string
): { periodStartIso: string; periodEndIso: string } {
  if (!isPlainObject(invoiceObj)) {
    return { periodStartIso: fallbackStartIso, periodEndIso: fallbackEndIso };
  }

  const lines = Array.isArray(invoiceObj.lines?.data) ? invoiceObj.lines.data : [];
  let selectedLinePeriod: { start?: number; end?: number } | undefined;
  let fallbackLinePeriod: { start?: number; end?: number } | undefined;

  for (const line of lines) {
    if (!isPlainObject(line) || !isPlainObject(line.period)) continue;
    const start = line.period.start;
    const end = line.period.end;
    if (!isValidUnixSeconds(start) || !isValidUnixSeconds(end) || end < start) continue;

    const subItemDetails = isPlainObject(line.parent?.subscription_item_details)
      ? line.parent.subscription_item_details
      : undefined;
    const isSubLine = Boolean(subItemDetails || line.parent?.type === 'subscription_item_details');
    const isProration = subItemDetails?.proration === true;

    if (isSubLine && !isProration && end > start) {
      selectedLinePeriod = { start, end };
      break;
    }
    if (!fallbackLinePeriod && end > start) {
      fallbackLinePeriod = { start, end };
    }
  }

  const chosenLine = selectedLinePeriod || fallbackLinePeriod;
  if (chosenLine?.start && chosenLine?.end) {
    return {
      periodStartIso: new Date(chosenLine.start * 1000).toISOString(),
      periodEndIso: new Date(chosenLine.end * 1000).toISOString(),
    };
  }

  if (
    isValidUnixSeconds(invoiceObj.period_start) &&
    isValidUnixSeconds(invoiceObj.period_end) &&
    invoiceObj.period_end > invoiceObj.period_start
  ) {
    return {
      periodStartIso: new Date(invoiceObj.period_start * 1000).toISOString(),
      periodEndIso: new Date(invoiceObj.period_end * 1000).toISOString(),
    };
  }

  return { periodStartIso: fallbackStartIso, periodEndIso: fallbackEndIso };
}

const HANDLED_BILLING_EVENT_TYPES = new Set([
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_succeeded',
  'invoice.payment_failed',
  'charge.refunded',
]);

export interface BillingLeaseConfig {
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
}

const DEFAULT_LEASE_DURATION_MS = 300_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const MIN_LEASE_DURATION_MS = 50;
const MIN_HEARTBEAT_INTERVAL_MS = 10;

export function validateBillingLeaseConfig(
  config?: BillingLeaseConfig,
  baseConfig?: { leaseDurationMs: number; heartbeatIntervalMs: number }
): { leaseDurationMs: number; heartbeatIntervalMs: number } {
  const leaseDurationMs = config?.leaseDurationMs ?? baseConfig?.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  if (typeof leaseDurationMs !== 'number' || !Number.isFinite(leaseDurationMs) || leaseDurationMs < MIN_LEASE_DURATION_MS) {
    throw new Error(
      `[AIXSHOP Billing] Invalid leaseDurationMs (${leaseDurationMs}): must be a finite number >= ${MIN_LEASE_DURATION_MS}ms.`
    );
  }

  let heartbeatIntervalMs: number;
  if (config?.heartbeatIntervalMs !== undefined) {
    heartbeatIntervalMs = config.heartbeatIntervalMs;
  } else if (config?.leaseDurationMs !== undefined) {
    // Derive a safe heartbeat shorter than custom leaseDurationMs when caller only overrides leaseDurationMs
    const preferred = baseConfig?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    heartbeatIntervalMs = preferred < leaseDurationMs
      ? preferred
      : Math.max(MIN_HEARTBEAT_INTERVAL_MS, Math.floor(leaseDurationMs / 3));
  } else {
    heartbeatIntervalMs = baseConfig?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  }

  if (
    typeof heartbeatIntervalMs !== 'number' ||
    !Number.isFinite(heartbeatIntervalMs) ||
    heartbeatIntervalMs < MIN_HEARTBEAT_INTERVAL_MS ||
    heartbeatIntervalMs >= leaseDurationMs
  ) {
    throw new Error(
      `[AIXSHOP Billing] Invalid heartbeatIntervalMs (${heartbeatIntervalMs}): must be finite, >= ${MIN_HEARTBEAT_INTERVAL_MS}ms, and strictly less than leaseDurationMs (${leaseDurationMs}ms).`
    );
  }

  return { leaseDurationMs, heartbeatIntervalMs };
}

export class BillingService {
  private repo: DatabaseRepository;
  private provider: IBillingProvider;
  private leaseConfig: { leaseDurationMs: number; heartbeatIntervalMs: number };
  private recoveryPolicy: Required<BillingRecoveryPolicy>;

  constructor(
    repo: DatabaseRepository,
    provider: IBillingProvider,
    leaseConfig?: BillingLeaseConfig,
    recoveryPolicy?: BillingRecoveryPolicy
  ) {
    this.repo = repo;
    this.provider = provider;
    this.leaseConfig = validateBillingLeaseConfig(leaseConfig);
    this.recoveryPolicy = {
      maxAttempts: Math.max(1, recoveryPolicy?.maxAttempts ?? DEFAULT_BILLING_RECOVERY_POLICY.maxAttempts),
      baseBackoffMs:
        recoveryPolicy?.baseBackoffMs !== undefined && recoveryPolicy.baseBackoffMs >= 0
          ? recoveryPolicy.baseBackoffMs
          : DEFAULT_BILLING_RECOVERY_POLICY.baseBackoffMs,
      maxBackoffMs:
        recoveryPolicy?.maxBackoffMs !== undefined && recoveryPolicy.maxBackoffMs >= 0
          ? recoveryPolicy.maxBackoffMs
          : DEFAULT_BILLING_RECOVERY_POLICY.maxBackoffMs,
    };
  }

  async createCheckoutSession(
    workspaceId: string, 
    tier: PlanTier, 
    successUrl: string, 
    cancelUrl: string
  ) {
    const planKey = Object.keys(AUTHORITATIVE_PLANS).find(
      k => AUTHORITATIVE_PLANS[k].tier === tier
    );
    const plan = planKey ? AUTHORITATIVE_PLANS[planKey] : null;

    if (!plan || plan.priceCents <= 0 || plan.billingInterval === 'none') {
      throw new Error(`Invalid plan tier "${tier}". Paid checkout is not available for free or non-recurring tiers.`);
    }

    const store = await this.repo.getStoreByWorkspace(workspaceId);
    if (!store) {
      throw new Error(`Workspace store not found for ${workspaceId}`);
    }

    const existingSub = await this.repo.getSubscriptionByWorkspace(workspaceId);
    const customerId = existingSub?.customerId;

    return this.provider.createCheckoutSession({
      workspaceId,
      tier,
      successUrl,
      cancelUrl,
      customerId,
    });
  }

  async createPortalSession(workspaceId: string, returnUrl: string) {
    const subscription = await this.repo.getSubscriptionByWorkspace(workspaceId);
    const customerId = subscription?.customerId;
    if (this.provider.providerName === 'stripe') {
      if (!customerId || !customerId.startsWith('cus_')) {
        throw new Error(`[Billing] Workspace "${workspaceId}" does not have an active customer or subscription record.`);
      }
    }
    return this.provider.createPortalSession(workspaceId, customerId || `cust_${workspaceId}`, returnUrl);
  }

  /**
   * Authoritatively verifies a Checkout Session directly with the configured billing provider
   * upon return from checkout redirect, without trusting client query params like ?tier=... or ?checkout=success.
   */
  async verifyCheckoutSession(workspaceId: string, sessionId: string): Promise<{
    verified: boolean;
    subscription: SubscriptionRecord;
    storeProfile: StoreProfile | null;
  }> {
    if (!sessionId || typeof sessionId !== 'string' || !sessionId.trim()) {
      const err: any = new Error('Checkout session_id is required for payment verification.');
      err.statusCode = 400;
      err.code = 'INVALID_SESSION_ID';
      throw err;
    }

    if (typeof this.provider.retrieveCheckoutSession !== 'function') {
      const err: any = new Error('Active billing provider does not support checkout session verification.');
      err.statusCode = 501;
      err.code = 'VERIFICATION_UNSUPPORTED';
      throw err;
    }

    const session = await this.provider.retrieveCheckoutSession(sessionId.trim());
    if (!session) {
      const err: any = new Error(`Checkout session "${sessionId}" could not be found or verified.`);
      err.statusCode = 404;
      err.code = 'CHECKOUT_SESSION_NOT_FOUND';
      throw err;
    }

    const sessionWorkspaceId = session.client_reference_id || session.metadata?.workspaceId;
    if (!sessionWorkspaceId || sessionWorkspaceId !== workspaceId) {
      const err: any = new Error('Checkout session does not belong to the active workspace.');
      err.statusCode = 403;
      err.code = 'CHECKOUT_WORKSPACE_MISMATCH';
      throw err;
    }

    const isStripe = this.provider.providerName === 'stripe';
    const paymentStatus = typeof session.payment_status === 'string' ? session.payment_status.trim().toLowerCase() : '';
    const sessionStatus = typeof session.status === 'string' ? session.status.trim().toLowerCase() : '';

    if (sessionStatus !== 'complete' || (paymentStatus !== 'paid' && paymentStatus !== 'no_payment_required')) {
      const err: any = new Error(
        `Checkout session has not completed payment (status=${sessionStatus || 'unknown'}, payment_status=${paymentStatus || 'unknown'}).`
      );
      err.statusCode = 402;
      err.code = 'PAYMENT_NOT_VERIFIED';
      throw err;
    }

    const priceId = session.line_items?.data?.[0]?.price?.id || session.metadata?.priceId;
    const planFromPrice = priceId ? findPlanByPriceId(priceId, this.provider.getPlanPriceMap?.()) : null;
    if (isStripe && priceId && !planFromPrice) {
      const err: any = new Error(`Stripe price "${priceId}" is not mapped to an authoritative paid plan.`);
      err.statusCode = 400;
      err.code = 'UNMAPPED_PRICE_ID';
      throw err;
    }

    const tierCandidate = planFromPrice?.tier || session.metadata?.tier;
    const planKey = tierCandidate
      ? Object.keys(AUTHORITATIVE_PLANS).find(k => AUTHORITATIVE_PLANS[k].tier.toLowerCase() === String(tierCandidate).toLowerCase())
      : undefined;
    const plan = planKey ? AUTHORITATIVE_PLANS[planKey] : null;

    if (!plan || plan.priceCents <= 0 || plan.billingInterval === 'none') {
      const err: any = new Error('Checkout session does not correspond to a paid AIXSHOP plan.');
      err.statusCode = 400;
      err.code = 'INVALID_PAID_PLAN';
      throw err;
    }

    const customerId = typeof session.customer === 'string'
      ? session.customer
      : session.customer?.id;
    let subscriptionObj = typeof session.subscription === 'object' && session.subscription !== null
      ? session.subscription
      : null;
    const subscriptionId = typeof session.subscription === 'string'
      ? session.subscription
      : subscriptionObj?.id;

    if (!subscriptionObj && subscriptionId && typeof this.provider.retrieveSubscription === 'function') {
      subscriptionObj = await this.provider.retrieveSubscription(subscriptionId);
    }

    if (isStripe) {
      if (!customerId || !customerId.startsWith('cus_')) {
        const err: any = new Error('Stripe checkout session missing valid customer ID.');
        err.statusCode = 400;
        throw err;
      }
      if (!subscriptionId || !subscriptionId.startsWith('sub_')) {
        const err: any = new Error('Stripe checkout session missing valid subscription ID.');
        err.statusCode = 400;
        throw err;
      }
    }

    const normalizedFromSub = subscriptionObj?.status
      ? normalizeStripeSubscriptionStatus(subscriptionObj.status)
      : {
          status: (paymentStatus === 'no_payment_required' ? 'trialing' : 'active') as SubscriptionRecord['status'],
          isKnownStatus: true,
          isAuthorizedPaidTier: true,
          rawStatus: paymentStatus,
        };

    if (!normalizedFromSub.isAuthorizedPaidTier) {
      const err: any = new Error(`Subscription status "${normalizedFromSub.rawStatus}" is not active or trialing.`);
      err.statusCode = 402;
      err.code = 'SUBSCRIPTION_NOT_ACTIVE';
      throw err;
    }

    const now = new Date();
    const extractedPeriod = extractSubscriptionPeriodFromObject(subscriptionObj);
    const resolvedSubId = subscriptionId || `sub_${session.id}`;

    const result = await this.repo.withWorkspaceLock(workspaceId, async () => {
      const existingSub = await this.repo.getSubscriptionByWorkspace(workspaceId);
      const canReuseExistingPeriod = Boolean(
        existingSub && existingSub.subscriptionId === resolvedSubId
      );

      let periodStartIso = extractedPeriod.periodStartIso;
      let periodEndIso = extractedPeriod.periodEndIso;

      if (!periodStartIso || !periodEndIso) {
        if (canReuseExistingPeriod && existingSub?.currentPeriodStart && existingSub?.currentPeriodEnd) {
          periodStartIso = periodStartIso || existingSub.currentPeriodStart;
          periodEndIso = periodEndIso || existingSub.currentPeriodEnd;
        } else if (isStripe) {
          throw createBillingError(
            'Stripe subscription is missing billing period timestamps on subscription items.',
            400,
            'MISSING_SUBSCRIPTION_PERIOD',
            { nonRetryable: true }
          );
        } else {
          periodStartIso = periodStartIso || now.toISOString();
          periodEndIso = periodEndIso || new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
        }
      }

      // If a real billing webhook has already updated this exact subscription, do not overwrite
      // newer authoritative state (tier changes, cancel_at_period_end, past_due, or cancellation/refund)
      // when the merchant refreshes or replays an older checkout success URL.
      if (canReuseExistingPeriod && existingSub && (existingSub.lastEventCreated || 0) > 0) {
        const currentStore = await this.repo.getStoreByWorkspace(workspaceId);
        return {
          verified: true,
          subscription: existingSub,
          storeProfile: currentStore,
        };
      }

      const subRecord: SubscriptionRecord = {
        id: existingSub?.id || `subrec_${workspaceId}`,
        workspaceId,
        provider: this.provider.providerName,
        customerId: customerId || existingSub?.customerId || `cust_${workspaceId}`,
        subscriptionId: subscriptionId || existingSub?.subscriptionId || `sub_${session.id}`,
        tier: plan.tier,
        status: normalizedFromSub.status,
        currentPeriodStart: periodStartIso,
        currentPeriodEnd: periodEndIso,
        cancelAtPeriodEnd: Boolean(subscriptionObj?.cancel_at_period_end),
        // Never stamp synthetic wall-clock timestamps into lastEventCreated; preserve real webhook ordering only.
        lastEventCreated: existingSub?.lastEventCreated,
        createdAt: existingSub?.createdAt || now.toISOString(),
        updatedAt: now.toISOString(),
      };

      const savedSub = await this.repo.saveSubscription(subRecord);
      const currentStore = await this.repo.getStoreByWorkspace(workspaceId);
      let updatedStore: StoreProfile | null = currentStore;
      if (currentStore) {
        updatedStore = await this.repo.saveStoreProfile(workspaceId, {
          ...currentStore,
          tier: plan.tier,
          skuLimit: plan.skuLimit === Infinity ? undefined : plan.skuLimit,
        });
      }

      return {
        verified: true,
        subscription: savedSub,
        storeProfile: updatedStore,
      };
    });

    await this.dispatchBillingLifecycleEmail({
      workspaceId,
      deliveryKey: `billing_email:initial:${workspaceId}:${result.subscription.subscriptionId}`,
      eventType: 'initial_payment_confirmed',
      tier: result.subscription.tier,
      amountCents: plan.priceCents,
      currency: plan.currency,
      billingInterval: plan.billingInterval,
      subscriptionStatus: result.subscription.status,
      currentPeriodStart: result.subscription.currentPeriodStart,
      currentPeriodEnd: result.subscription.currentPeriodEnd,
    });

    return result;
  }

  private async dispatchBillingLifecycleEmail(params: {
    workspaceId: string;
    deliveryKey: string;
    eventType: BillingEmailEventType;
    tier: string;
    previousTier?: string;
    amountCents?: number | null;
    currency?: string;
    billingInterval?: string;
    subscriptionStatus: string;
    currentPeriodStart?: string;
    currentPeriodEnd?: string;
    cancelAtPeriodEnd?: boolean;
  }): Promise<void> {
    try {
      const recipient = await this.repo.getWorkspaceBillingRecipient(params.workspaceId);
      if (!recipient?.email) {
        return;
      }

      const workspace = await this.repo.getWorkspaceById(params.workspaceId);
      const currency = (params.currency || 'USD').toUpperCase();
      const payloadSummary: Record<string, unknown> = {
        eventType: params.eventType,
        tier: params.tier,
        ...(params.previousTier ? { previousTier: params.previousTier } : {}),
        amountCents: params.amountCents ?? null,
        currency,
        billingInterval: params.billingInterval || 'month',
        subscriptionStatus: params.subscriptionStatus,
        currentPeriodStart: params.currentPeriodStart || null,
        currentPeriodEnd: params.currentPeriodEnd || null,
        cancelAtPeriodEnd: Boolean(params.cancelAtPeriodEnd),
        fullName: recipient.fullName,
        workspaceName: workspace?.name || params.workspaceId,
      };

      const emailRetryPolicy = resolveBillingEmailRetryPolicy();
      const claim = await this.repo.createOrClaimBillingEmailDelivery({
        id: `bemail_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
        workspaceId: params.workspaceId,
        deliveryKey: params.deliveryKey,
        eventType: params.eventType,
        recipientEmail: recipient.email,
        tier: params.tier,
        amountCents: params.amountCents ?? null,
        currency,
        payload: payloadSummary,
        maxAttempts: emailRetryPolicy.maxAttempts,
      });

      if (!claim.claimed) {
        return;
      }

      const attemptCount = claim.record.attemptCount || 1;

      try {
        const delivery = await sendBillingLifecycleEmail({
          to: recipient.email,
          fullName: recipient.fullName,
          workspaceName: workspace?.name,
          workspaceId: params.workspaceId,
          eventType: params.eventType,
          tier: params.tier,
          previousTier: params.previousTier,
          amountCents: params.amountCents,
          currency,
          billingInterval: params.billingInterval,
          subscriptionStatus: params.subscriptionStatus,
          currentPeriodStart: params.currentPeriodStart,
          currentPeriodEnd: params.currentPeriodEnd,
          cancelAtPeriodEnd: params.cancelAtPeriodEnd,
        });

        if (delivery.delivered) {
          await this.repo.updateBillingEmailDeliveryStatus(claim.record.id, {
            status: 'sent',
            smtpMessageAccepted: Boolean(delivery.smtp_message_accepted),
            inboxDeliveryConfirmed: false,
            messageId: delivery.messageId ?? null,
            errorMessage: null,
            nextRetryAt: null,
            sentAt: new Date().toISOString(),
          });
        } else {
          const safeErr = sanitizeSmtpErrorMessage(
            delivery.error || `Email transport mode "${delivery.mode}" did not accept delivery.`
          );
          const exhausted = attemptCount >= emailRetryPolicy.maxAttempts;
          await this.repo.updateBillingEmailDeliveryStatus(claim.record.id, {
            status: exhausted ? 'permanently_failed' : 'failed',
            smtpMessageAccepted: false,
            inboxDeliveryConfirmed: false,
            errorMessage: safeErr,
            nextRetryAt: exhausted
              ? null
              : computeNextRetryAt(attemptCount, emailRetryPolicy.baseBackoffMs, emailRetryPolicy.maxBackoffMs),
          });
        }
      } catch (sendErr: any) {
        const safeErr = sanitizeSmtpErrorMessage(sendErr);
        const exhausted = attemptCount >= emailRetryPolicy.maxAttempts;
        await this.repo
          .updateBillingEmailDeliveryStatus(claim.record.id, {
            status: exhausted ? 'permanently_failed' : 'failed',
            smtpMessageAccepted: false,
            inboxDeliveryConfirmed: false,
            errorMessage: safeErr,
            nextRetryAt: exhausted
              ? null
              : computeNextRetryAt(attemptCount, emailRetryPolicy.baseBackoffMs, emailRetryPolicy.maxBackoffMs),
          })
          .catch(() => {});
      }
    } catch (err: any) {
      console.warn('[AIXSHOP Billing Email] Non-blocking lifecycle email dispatch error:', sanitizeSmtpErrorMessage(err));
    }
  }

  async renewEventLease(
    eventId: string,
    leaseOwner: string,
    extendMs: number = 300000
  ): Promise<boolean> {
    return this.repo.renewBillingEventLease(eventId, leaseOwner, extendMs);
  }

  async handleWebhook(
    rawBody: string | Buffer,
    signatureHeader: string,
    options?: { leaseOwner?: string; leaseDurationMs?: number; heartbeatIntervalMs?: number }
  ): Promise<WebhookProcessingResult> {
    const effectiveLease = validateBillingLeaseConfig(
      {
        leaseDurationMs: options?.leaseDurationMs,
        heartbeatIntervalMs: options?.heartbeatIntervalMs,
      },
      this.leaseConfig
    );

    // 1. Resolve webhook secret safely without insecure production fallback
    let secret = '';
    if (this.provider.providerName === 'stripe') {
      secret = (this.provider as any).getWebhookSecret?.() || process.env.STRIPE_WEBHOOK_SECRET || '';
    } else {
      secret = (this.provider as any).getWebhookSecret?.() || process.env.BILLING_WEBHOOK_SECRET || '';
      if (!secret && process.env.NODE_ENV !== 'production') {
        secret = 'sandbox_test_webhook_secret_key_123';
      }
    }

    if (!secret) {
      const err: any = new Error(
        process.env.NODE_ENV === 'production'
          ? 'Production billing webhook secret is not configured.'
          : 'Billing webhook secret is not configured.'
      );
      err.statusCode = 500;
      throw err;
    }

    // 2. Verify cryptographic webhook signature against original raw request bytes
    const isValidSignature = await this.provider.verifyWebhookSignature(rawBody, signatureHeader, secret);

    if (!isValidSignature) {
      const err: any = new Error('Invalid webhook signature verification failed.');
      err.statusCode = 400;
      throw err;
    }

    // 3. Parse event payload safely
    let event: WebhookEventPayload;
    try {
      event = this.provider.parseWebhookEvent(rawBody);
    } catch (parseErr: any) {
      if (parseErr && typeof parseErr === 'object' && parseErr.statusCode === undefined) {
        parseErr.statusCode = 400;
      }
      throw parseErr;
    }

    // 4. Atomic Event Claim with durable lease ownership (PostgreSQL concurrency & idempotency guard)
    const claimRecord: BillingEventRecord = {
      id: `bevt_${event.id}`,
      provider: this.provider.providerName,
      eventId: event.id,
      eventType: event.type,
      idempotencyKey: event.id,
      payload: event,
      status: 'processing',
      processedAt: new Date().toISOString(),
    };

    const claim = await this.repo.claimBillingEvent(claimRecord, {
      leaseOwner: options?.leaseOwner,
      leaseDurationMs: effectiveLease.leaseDurationMs,
    });

    if (!claim.claimed) {
      const existingStatus = claim.event?.status;
      if (existingStatus === 'processed') {
        return {
          success: true,
          action: 'duplicate',
          message: `Webhook event ${event.id} was already processed (idempotent no-op).`,
        };
      }
      if (existingStatus === 'ignored') {
        return {
          success: true,
          action: 'ignored',
          message: `Webhook event ${event.id} was previously ignored.`,
        };
      }
      if (existingStatus === 'permanently_failed') {
        return {
          success: false,
          action: 'duplicate',
          inProgress: false,
          retryable: false,
          permanentlyFailed: true,
          message: `Webhook event ${event.id} exceeded maximum recovery retries or failed permanently and requires manual replay.`,
        };
      }
      return {
        success: false,
        action: 'duplicate',
        inProgress: true,
        retryable: true,
        message:
          existingStatus === 'processing'
            ? `Webhook event ${event.id} is currently being processed by another worker and has not completed yet; retry safely later.`
            : `Webhook event ${event.id} could not be claimed in state "${existingStatus || 'unknown'}"; retry safely later.`,
      };
    }

    const leaseOwner = claim.leaseOwner;
    if (!leaseOwner) {
      throw new Error(`[AIXSHOP Billing] Claimed billing event ${event.id} without lease owner.`);
    }

    const attemptCount = claim.event?.attemptCount ?? 1;
    return this.executeClaimedWebhookEvent(
      event,
      leaseOwner,
      effectiveLease,
      attemptCount,
      this.recoveryPolicy,
      'webhook'
    );
  }

  /**
   * Scans durable billing_events storage for abandoned 'processing' (expired lease) or retry-ready
   * 'failed' webhook events, atomically claims each via compare-and-set lease acquisition,
   * and executes the authoritative billing state transition cleanly with exponential backoff or dead-lettering.
   */
  async recoverPendingWebhookEvents(options?: RecoverWebhookOptions): Promise<WebhookRecoverySummary> {
    const effectiveLease = validateBillingLeaseConfig(
      {
        leaseDurationMs: options?.leaseDurationMs,
        heartbeatIntervalMs: options?.heartbeatIntervalMs,
      },
      this.leaseConfig
    );
    const effectiveRecovery: Required<BillingRecoveryPolicy> = {
      maxAttempts: Math.max(1, options?.maxAttempts ?? this.recoveryPolicy.maxAttempts),
      baseBackoffMs:
        options?.baseBackoffMs !== undefined && options.baseBackoffMs >= 0
          ? options.baseBackoffMs
          : this.recoveryPolicy.baseBackoffMs,
      maxBackoffMs:
        options?.maxBackoffMs !== undefined && options.maxBackoffMs >= 0
          ? options.maxBackoffMs
          : this.recoveryPolicy.maxBackoffMs,
    };
    const limit = Math.max(1, Math.min(500, options?.limit ?? 50));
    const leasePrefix = options?.leaseOwnerPrefix || 'recovery_worker';

    const finalizedExhausted = await this.repo.finalizeExpiredExhaustedBillingEvents({
      maxAttempts: effectiveRecovery.maxAttempts,
      limit,
      provider: this.provider.providerName,
    });

    const summary: WebhookRecoverySummary = {
      scanned: finalizedExhausted.length,
      recovered: 0,
      ignored: 0,
      retriedFailed: 0,
      permanentlyFailed: finalizedExhausted.length,
      skippedContended: 0,
      leaseLost: 0,
      details: [],
    };

    for (const finalized of finalizedExhausted) {
      console.warn('[AIXSHOP Billing Recovery]', {
        eventId: finalized.eventId,
        eventType: finalized.eventType,
        currentStatus: 'processing',
        targetStatus: 'permanently_failed',
        attemptCount: finalized.attemptCount ?? effectiveRecovery.maxAttempts,
        maxAttempts: effectiveRecovery.maxAttempts,
        previousLeaseOwner: finalized.leaseOwner || null,
        classification: 'final_attempt_lease_expired',
        failureStatePersisted: true,
      });
      summary.details.push({
        eventId: finalized.eventId,
        eventType: finalized.eventType,
        attemptCount: finalized.attemptCount ?? effectiveRecovery.maxAttempts,
        outcome: 'permanently_failed',
        message:
          finalized.lastError ||
          `Worker lease expired on final attempt (maxAttempts=${effectiveRecovery.maxAttempts}); finalized to permanently_failed.`,
      });
    }

    const remainingLimit = Math.max(0, limit - finalizedExhausted.length);
    const candidates =
      remainingLimit > 0
        ? await this.repo.listRecoverableBillingEvents({
            maxAttempts: effectiveRecovery.maxAttempts,
            limit: remainingLimit,
            provider: this.provider.providerName,
          })
        : [];
    summary.scanned += candidates.length;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const leaseOwner = `${leasePrefix}_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 8)}`;

      const claim = await this.repo.claimBillingEventForRecovery(candidate.eventId, {
        leaseOwner,
        leaseDurationMs: effectiveLease.leaseDurationMs,
        maxAttempts: effectiveRecovery.maxAttempts,
        provider: this.provider.providerName,
      });

      if (!claim.claimed || !claim.event || !claim.leaseOwner) {
        summary.skippedContended += 1;
        summary.details.push({
          eventId: candidate.eventId,
          eventType: candidate.eventType,
          attemptCount: candidate.attemptCount ?? 0,
          outcome: 'skipped_contended',
          message: 'Claimed concurrently or no longer eligible for recovery.',
        });
        continue;
      }

      const claimedRecord = claim.event;
      const attemptCount = claimedRecord.attemptCount ?? 1;
      const payload = claimedRecord.payload as WebhookEventPayload | undefined;

      if (!payload || typeof payload !== 'object' || typeof payload.id !== 'string' || typeof payload.type !== 'string') {
        const sanitizedMsg = sanitizeBillingErrorMessage('Stored webhook payload is invalid or missing event metadata.');
        const persistOutcome = await this.recordBillingFailureState({
          eventId: claimedRecord.eventId,
          leaseOwner: claim.leaseOwner,
          targetStatus: 'permanently_failed',
          errorMessage: sanitizedMsg,
          nextRetryAt: null,
          attemptCount,
          classification: 'invalid_stored_payload',
          operation: 'recovery_sweep',
        });

        if (persistOutcome.persisted) {
          summary.permanentlyFailed += 1;
          summary.details.push({
            eventId: claimedRecord.eventId,
            eventType: claimedRecord.eventType,
            attemptCount,
            outcome: 'permanently_failed',
            message: sanitizedMsg,
          });
        } else if (persistOutcome.leaseLost) {
          summary.leaseLost += 1;
          summary.details.push({
            eventId: claimedRecord.eventId,
            eventType: claimedRecord.eventType,
            attemptCount,
            outcome: 'lease_lost',
            message: `Lease lost before invalid-payload failure could be persisted (${persistOutcome.persistenceError}); original error: ${sanitizedMsg}`,
          });
        } else {
          summary.retriedFailed += 1;
          summary.details.push({
            eventId: claimedRecord.eventId,
            eventType: claimedRecord.eventType,
            attemptCount,
            outcome: 'retried_failed',
            message: `Failure-state persistence failed (${persistOutcome.persistenceError}); event remains in processing for lease-expiry recovery. Original error: ${sanitizedMsg}`,
          });
        }
        continue;
      }

      try {
        const result = await this.executeClaimedWebhookEvent(
          payload,
          claim.leaseOwner,
          effectiveLease,
          attemptCount,
          effectiveRecovery,
          'recovery_sweep'
        );
        if (result.action === 'ignored') {
          summary.ignored += 1;
          summary.details.push({
            eventId: claimedRecord.eventId,
            eventType: claimedRecord.eventType,
            attemptCount,
            outcome: 'ignored',
            message: result.message,
          });
        } else {
          summary.recovered += 1;
          summary.details.push({
            eventId: claimedRecord.eventId,
            eventType: claimedRecord.eventType,
            attemptCount,
            outcome: 'recovered',
            message: result.message,
          });
        }
      } catch (err: any) {
        if (err?.code === 'BILLING_LEASE_LOST') {
          summary.leaseLost += 1;
          summary.details.push({
            eventId: claimedRecord.eventId,
            eventType: claimedRecord.eventType,
            attemptCount,
            outcome: 'lease_lost',
            message: sanitizeBillingErrorMessage(err),
          });
        } else if (err?.permanentlyFailed && err?.failureStatePersisted !== false) {
          summary.permanentlyFailed += 1;
          summary.details.push({
            eventId: claimedRecord.eventId,
            eventType: claimedRecord.eventType,
            attemptCount,
            outcome: 'permanently_failed',
            message: sanitizeBillingErrorMessage(err),
          });
        } else {
          summary.retriedFailed += 1;
          const baseMessage = sanitizeBillingErrorMessage(err);
          summary.details.push({
            eventId: claimedRecord.eventId,
            eventType: claimedRecord.eventType,
            attemptCount,
            outcome: 'retried_failed',
            message:
              err?.failureStatePersisted === false
                ? `${baseMessage} (failure-state persistence error: ${err.persistenceError || 'unknown'})`
                : baseMessage,
          });
        }
      }
    }

    return summary;
  }

  /**
   * Controlled manual replay for a specific stored billing event (e.g., an operator replaying
   * a 'permanently_failed' dead-lettered event after fixing an upstream workspace or catalog issue).
   * Strictly refuses already-'processed' or 'ignored' events and preserves active processing leases.
   */
  async reprocessBillingEvent(
    eventId: string,
    options?: BillingLeaseConfig & BillingRecoveryPolicy & { leaseOwner?: string; allowPermanentlyFailed?: boolean }
  ): Promise<WebhookProcessingResult> {
    const existing = await this.repo.getBillingEventById(eventId);
    if (!existing) {
      const err: any = new Error(`Billing event "${eventId}" not found.`);
      err.statusCode = 404;
      err.code = 'BILLING_EVENT_NOT_FOUND';
      throw err;
    }

    if (existing.provider !== this.provider.providerName) {
      const err: any = new Error(
        `Billing event "${eventId}" belongs to provider "${existing.provider}", expected "${this.provider.providerName}".`
      );
      err.statusCode = 409;
      err.code = 'BILLING_PROVIDER_MISMATCH';
      throw err;
    }

    if (existing.status === 'processed') {
      return {
        success: true,
        action: 'duplicate',
        message: `Webhook event ${eventId} was already processed (idempotent no-op).`,
      };
    }

    if (existing.status === 'ignored') {
      return {
        success: true,
        action: 'ignored',
        message: `Webhook event ${eventId} was previously ignored.`,
      };
    }

    const effectiveLease = validateBillingLeaseConfig(
      {
        leaseDurationMs: options?.leaseDurationMs,
        heartbeatIntervalMs: options?.heartbeatIntervalMs,
      },
      this.leaseConfig
    );
    const effectiveRecovery: Required<BillingRecoveryPolicy> = {
      maxAttempts: Math.max(1, options?.maxAttempts ?? this.recoveryPolicy.maxAttempts),
      baseBackoffMs:
        options?.baseBackoffMs !== undefined && options.baseBackoffMs >= 0
          ? options.baseBackoffMs
          : this.recoveryPolicy.baseBackoffMs,
      maxBackoffMs:
        options?.maxBackoffMs !== undefined && options.maxBackoffMs >= 0
          ? options.maxBackoffMs
          : this.recoveryPolicy.maxBackoffMs,
    };

    const allowReplay = options?.allowPermanentlyFailed ?? true;
    const claim = await this.repo.claimBillingEventForRecovery(eventId, {
      leaseOwner: options?.leaseOwner,
      leaseDurationMs: effectiveLease.leaseDurationMs,
      maxAttempts: effectiveRecovery.maxAttempts,
      allowReplayFailed: allowReplay,
      provider: this.provider.providerName,
    });

    if (!claim.claimed || !claim.event || !claim.leaseOwner) {
      const latestStatus = claim.event?.status;
      if (latestStatus === 'processed') {
        return {
          success: true,
          action: 'duplicate',
          message: `Webhook event ${eventId} was already processed (idempotent no-op).`,
        };
      }
      if (latestStatus === 'ignored') {
        return {
          success: true,
          action: 'ignored',
          message: `Webhook event ${eventId} was previously ignored.`,
        };
      }
      if (latestStatus === 'permanently_failed') {
        return {
          success: false,
          action: 'duplicate',
          inProgress: false,
          retryable: false,
          permanentlyFailed: true,
          message: `Webhook event ${eventId} is in permanently_failed state and replay was not enabled.`,
        };
      }
      return {
        success: false,
        action: 'duplicate',
        inProgress: true,
        retryable: true,
        message: `Webhook event ${eventId} is currently held under an active processing lease; retry safely later.`,
      };
    }

    const payload = claim.event.payload as WebhookEventPayload | undefined;
    const replayAttemptCount = claim.event.attemptCount ?? 1;
    if (!payload || typeof payload !== 'object' || typeof payload.id !== 'string' || typeof payload.type !== 'string') {
      const sanitizedMsg = sanitizeBillingErrorMessage('Stored webhook payload is invalid or missing event metadata.');
      const persistOutcome = await this.recordBillingFailureState({
        eventId: claim.event.eventId,
        leaseOwner: claim.leaseOwner,
        targetStatus: 'permanently_failed',
        errorMessage: sanitizedMsg,
        nextRetryAt: null,
        attemptCount: replayAttemptCount,
        classification: 'invalid_stored_payload',
        operation: 'manual_replay',
      });
      const err: any = new Error(sanitizedMsg);
      err.statusCode = persistOutcome.persisted ? 400 : 503;
      err.permanentlyFailed = persistOutcome.persisted;
      err.failureStatePersisted = persistOutcome.persisted;
      if (!persistOutcome.persisted) {
        err.persistenceError = persistOutcome.persistenceError;
      }
      throw err;
    }

    return this.executeClaimedWebhookEvent(
      payload,
      claim.leaseOwner,
      effectiveLease,
      replayAttemptCount,
      effectiveRecovery,
      'manual_replay'
    );
  }

  private async recordBillingFailureState(params: {
    eventId: string;
    leaseOwner?: string;
    targetStatus: 'failed' | 'permanently_failed';
    errorMessage: string;
    nextRetryAt: string | null;
    attemptCount: number;
    classification: string;
    operation: 'webhook' | 'recovery_sweep' | 'manual_replay';
  }): Promise<{ persisted: boolean; leaseLost: boolean; persistenceError?: string }> {
    try {
      await this.repo.markBillingEventFailure({
        eventId: params.eventId,
        leaseOwner: params.leaseOwner,
        status: params.targetStatus,
        errorMessage: params.errorMessage,
        nextRetryAt: params.nextRetryAt,
      });
      return { persisted: true, leaseLost: false };
    } catch (persistErr: any) {
      const persistenceError = sanitizeBillingErrorMessage(persistErr);
      const leaseLost =
        persistErr?.code === 'BILLING_LEASE_LOST' ||
        /lease ownership lost or expired/i.test(typeof persistErr?.message === 'string' ? persistErr.message : '');
      console.error('[AIXSHOP Billing Error Persistence]', {
        eventId: params.eventId,
        currentStatus: 'processing',
        targetStatus: params.targetStatus,
        attemptCount: params.attemptCount,
        classification: params.classification,
        operation: params.operation,
        leaseOwner: params.leaseOwner || null,
        failureStatePersisted: false,
        leaseLost,
        persistenceError,
        originalError: params.errorMessage,
      });
      return {
        persisted: false,
        leaseLost,
        persistenceError,
      };
    }
  }

  private async executeClaimedWebhookEvent(
    event: WebhookEventPayload,
    leaseOwner: string,
    effectiveLease: { leaseDurationMs: number; heartbeatIntervalMs: number },
    attemptCount: number,
    recoveryPolicy: Required<BillingRecoveryPolicy>,
    operation: 'webhook' | 'recovery_sweep' | 'manual_replay' = 'webhook'
  ): Promise<WebhookProcessingResult> {
    // Automatic lease heartbeat lifecycle + guarded dispatch
    const hb = {
      leaseLost: false,
      leaseLostReason: '',
      stopped: false,
      inFlightRenewal: null as Promise<void> | null,
      token: 0,
    };
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const stopHeartbeat = () => {
      hb.stopped = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const triggerHeartbeatRenewal = () => {
      if (hb.stopped || hb.leaseLost || hb.inFlightRenewal) {
        return;
      }
      const myToken = ++hb.token;
      hb.inFlightRenewal = (async () => {
        try {
          const renewed = await this.renewEventLease(
            event.id,
            leaseOwner,
            effectiveLease.leaseDurationMs
          );
          if (!renewed) {
            hb.leaseLost = true;
            hb.leaseLostReason = 'lease renewal returned false (expired or reclaimed)';
            stopHeartbeat();
            console.warn('[AIXSHOP Billing Heartbeat]', {
              eventId: event.id,
              leaseOwner,
              classification: 'lease_renewal_rejected',
            });
          }
        } catch (renewErr: any) {
          hb.leaseLost = true;
          hb.leaseLostReason = `lease renewal exception (${renewErr?.name || 'Error'})`;
          stopHeartbeat();
          console.error('[AIXSHOP Billing Heartbeat]', {
            eventId: event.id,
            leaseOwner,
            classification: 'lease_renewal_error',
            errorName: renewErr?.name || 'Error',
          });
        } finally {
          if (hb.token === myToken) {
            hb.inFlightRenewal = null;
          }
        }
      })();
    };

    heartbeatTimer = setInterval(triggerHeartbeatRenewal, effectiveLease.heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    const beforeCommitGuard = async () => {
      stopHeartbeat();
      if (hb.inFlightRenewal) {
        await hb.inFlightRenewal;
      }
      if (hb.leaseLost) {
        const lostErr: any = new Error(
          `Billing lease ownership lost for event ${event.id}: worker "${leaseOwner}" aborted (${hb.leaseLostReason}).`
        );
        lostErr.code = 'BILLING_LEASE_LOST';
        lostErr.statusCode = 503;
        throw lostErr;
      }
    };

    let result: WebhookProcessingResult;
    try {
      result = await this.processEvent(event, leaseOwner, beforeCommitGuard);

      if (result.action === 'ignored') {
        await beforeCommitGuard();
        await this.repo.updateBillingEventStatus(event.id, 'ignored', undefined, leaseOwner);
      }
    } catch (err: any) {
      stopHeartbeat();
      if (hb.inFlightRenewal) {
        await hb.inFlightRenewal.catch(() => {});
      }
      const isLeaseLost =
        hb.leaseLost ||
        err?.code === 'BILLING_LEASE_LOST' ||
        (typeof err?.message === 'string' && /lease ownership lost or expired/i.test(err.message));
      if (isLeaseLost && err && typeof err === 'object') {
        err.code = err.code || 'BILLING_LEASE_LOST';
        err.statusCode = 503;
        // Failure state is intentionally NOT written after lease loss to preserve ownership semantics.
        // Report explicit false flags instead of leaving persistence/permanent-failure state undefined.
        err.failureStatePersisted = false;
        err.permanentlyFailed = false;
      }
      if (!isLeaseLost) {
        const classification = classifyWebhookProcessingError(err);
        const shouldMarkPermanent = !classification.retryable || attemptCount >= recoveryPolicy.maxAttempts;
        const failureStatus: 'failed' | 'permanently_failed' = shouldMarkPermanent
          ? 'permanently_failed'
          : 'failed';
        const nextRetryAt = shouldMarkPermanent
          ? null
          : computeNextRetryAt(attemptCount, recoveryPolicy.baseBackoffMs, recoveryPolicy.maxBackoffMs);
        const errorMessage = sanitizeBillingErrorMessage(err);

        const persistOutcome = await this.recordBillingFailureState({
          eventId: event.id,
          leaseOwner,
          targetStatus: failureStatus,
          errorMessage,
          nextRetryAt,
          attemptCount,
          classification: classification.reason,
          operation,
        });

        if (err && typeof err === 'object') {
          err.failureStatePersisted = persistOutcome.persisted;
          if (persistOutcome.persisted) {
            err.permanentlyFailed = shouldMarkPermanent;
          } else {
            // Never claim an event is permanently failed unless DB confirmed the state transition.
            err.permanentlyFailed = false;
            err.persistenceError = persistOutcome.persistenceError;
          }
        }
        if (persistOutcome.persisted && shouldMarkPermanent) {
          void defaultOpsAlertService.sendAlert({
            severity: 'error',
            alertKey: `billing_webhook_permanently_failed:${event.id}`,
            title: `Billing Webhook Permanently Failed (${event.type})`,
            summary: errorMessage,
            details: { eventId: event.id, eventType: event.type, attemptCount },
          });
        }
      }
      throw err;
    } finally {
      stopHeartbeat();
      if (hb.inFlightRenewal) {
        await hb.inFlightRenewal.catch(() => {});
      }
    }

    return result;
  }

  private async resolveChargeRefundContext(
    chargeObj: Record<string, any>,
    eventId: string,
    eventType: string
  ): Promise<{
    subscriptionId?: string;
    workspaceId?: string;
    customerId?: string;
    paymentIntentId?: string;
    hasAuthoritativeLink: boolean;
  }> {
    const chargeId = extractStripeId(chargeObj.id);
    const chargeCustomerId = extractStripeId(chargeObj.customer);
    const paymentIntentObj = isPlainObject(chargeObj.payment_intent) ? chargeObj.payment_intent : undefined;
    const paymentIntentId = extractStripeId(chargeObj.payment_intent);

    let subscriptionId =
      typeof chargeObj.metadata?.subscriptionId === 'string' && chargeObj.metadata.subscriptionId.trim()
        ? chargeObj.metadata.subscriptionId.trim()
        : undefined;
    let workspaceId =
      typeof chargeObj.metadata?.workspaceId === 'string' && chargeObj.metadata.workspaceId.trim()
        ? chargeObj.metadata.workspaceId.trim()
        : undefined;
    let hasAuthoritativeLink = Boolean(subscriptionId || workspaceId);

    // Stripe v23 (2026-09-30.endive): Charge and PaymentIntent no longer carry invoice/subscription fields.
    // Traverse PaymentIntent -> InvoicePayment -> Invoice -> parent.subscription_details.
    if (paymentIntentId && (!subscriptionId || !workspaceId)) {
      if (typeof this.provider.listInvoicePaymentsByPaymentIntent === 'function') {
        const invoicePayments = await this.provider.listInvoicePaymentsByPaymentIntent(paymentIntentId);
        const foundSubIds = new Set<string>();
        const foundWorkspaceIds = new Set<string>();

        for (const ip of invoicePayments) {
          if (!isPlainObject(ip)) continue;
          let invoiceObj = isPlainObject(ip.invoice) ? ip.invoice : null;
          const invoiceId = extractStripeId(ip.invoice);
          if (!invoiceObj && invoiceId && typeof this.provider.retrieveInvoice === 'function') {
            invoiceObj = await this.provider.retrieveInvoice(invoiceId);
          }
          if (!invoiceObj || invoiceObj.deleted === true) continue;

          const invCtx = extractInvoiceSubscriptionContext(invoiceObj);
          if (chargeCustomerId && invCtx.customerId && chargeCustomerId !== invCtx.customerId) {
            logBillingDiagnostic('error', {
              eventId,
              eventType,
              chargeId,
              paymentIntentId,
              invoiceId,
              classification: 'refund_customer_mismatch',
              retryable: false,
              reason: 'Refund charge customer does not match linked invoice customer.',
            });
            throw createBillingError(
              '[Billing] Refund charge customer does not match linked invoice customer.',
              400,
              'BILLING_TENANT_MISMATCH',
              { nonRetryable: true }
            );
          }
          if (invCtx.subscriptionId) foundSubIds.add(invCtx.subscriptionId);
          if (invCtx.workspaceId) foundWorkspaceIds.add(invCtx.workspaceId);
          if (invCtx.isSubscriptionInvoice) hasAuthoritativeLink = true;
        }

        if (foundSubIds.size > 1 || foundWorkspaceIds.size > 1) {
          logBillingDiagnostic('error', {
            eventId,
            eventType,
            chargeId,
            paymentIntentId,
            classification: 'ambiguous_refund_invoice_linkage',
            retryable: false,
            reason: 'PaymentIntent maps to multiple conflicting subscriptions or workspaces.',
          });
          throw createBillingError(
            '[Billing] Refund payment intent maps to multiple conflicting subscriptions or workspaces.',
            400,
            'BILLING_AMBIGUOUS_REFUND',
            { nonRetryable: true }
          );
        }

        if (!subscriptionId && foundSubIds.size === 1) {
          subscriptionId = Array.from(foundSubIds)[0];
        }
        if (!workspaceId && foundWorkspaceIds.size === 1) {
          workspaceId = Array.from(foundWorkspaceIds)[0];
        }
      }

      // Secondary lookup: PaymentIntent metadata (never guesses from customer alone)
      if (!subscriptionId && !workspaceId) {
        let resolvedPi = paymentIntentObj || null;
        if (!resolvedPi && typeof this.provider.retrievePaymentIntent === 'function') {
          resolvedPi = await this.provider.retrievePaymentIntent(paymentIntentId);
        }
        if (resolvedPi) {
          const piCustomerId = extractStripeId(resolvedPi.customer);
          if (!chargeCustomerId || !piCustomerId || chargeCustomerId === piCustomerId) {
            const piSubId =
              typeof resolvedPi.metadata?.subscriptionId === 'string' && resolvedPi.metadata.subscriptionId.trim()
                ? resolvedPi.metadata.subscriptionId.trim()
                : undefined;
            const piWsId =
              typeof resolvedPi.metadata?.workspaceId === 'string' && resolvedPi.metadata.workspaceId.trim()
                ? resolvedPi.metadata.workspaceId.trim()
                : undefined;
            if (piSubId) {
              subscriptionId = piSubId;
              hasAuthoritativeLink = true;
            }
            if (piWsId) {
              workspaceId = piWsId;
              hasAuthoritativeLink = true;
            }
          }
        }
      }
    }

    return {
      subscriptionId,
      workspaceId,
      customerId: chargeCustomerId,
      paymentIntentId,
      hasAuthoritativeLink,
    };
  }

  private async processEvent(
    event: WebhookEventPayload,
    leaseOwner?: string,
    beforeCommitGuard?: () => Promise<void>
  ): Promise<WebhookProcessingResult> {
    if (HANDLED_BILLING_EVENT_TYPES.has(event.type) && !isPlainObject(event.data?.object)) {
      logBillingDiagnostic('error', {
        eventId: event.id,
        eventType: event.type,
        classification: 'malformed_event_data_object',
        retryable: false,
        reason: 'Webhook event data.object is missing or not a JSON object.',
      });
      throw createBillingError(
        `[Billing] Malformed webhook payload for event ${event.id} (${event.type}): missing data.object.`,
        400,
        'BILLING_MALFORMED_PAYLOAD',
        { nonRetryable: true }
      );
    }

    const dataObj = isPlainObject(event.data?.object) ? event.data.object : {};
    const eventCreated = isValidUnixSeconds(event.created) ? event.created : Math.floor(Date.now() / 1000);

    switch (event.type) {
      case 'checkout.session.completed': {
        const workspaceId = dataObj.client_reference_id || dataObj.metadata?.workspaceId || dataObj.workspaceId;
        if (!workspaceId) {
          return { success: false, action: 'ignored', message: 'Missing workspace reference in checkout session.' };
        }

        const workspace = await this.repo.getWorkspaceById(workspaceId);
        if (!workspace) {
          return { success: false, action: 'ignored', message: `Workspace "${workspaceId}" not found in database.` };
        }

        // Validate real Stripe customer and subscription IDs (no fabricated placeholders in Stripe mode)
        const isStripe = this.provider.providerName === 'stripe';
        const customerId = extractStripeId(dataObj.customer) || extractStripeId(dataObj.customerId);
        const expandedCheckoutSub = isPlainObject(dataObj.subscription) ? dataObj.subscription : null;
        const subscriptionId = extractStripeId(dataObj.subscription) || extractStripeId(dataObj.subscriptionId);

        if (isStripe) {
          if (!customerId || typeof customerId !== 'string' || !customerId.startsWith('cus_')) {
            const err: any = new Error(`[Billing] Stripe checkout session ${event.id} missing valid customer ID (must start with cus_).`);
            err.statusCode = 400;
            throw err;
          }
          if (!subscriptionId || typeof subscriptionId !== 'string' || !subscriptionId.startsWith('sub_')) {
            const err: any = new Error(`[Billing] Stripe checkout session ${event.id} missing valid subscription ID (must start with sub_).`);
            err.statusCode = 400;
            throw err;
          }
        } else {
          if (!customerId) {
            return { success: false, action: 'ignored', message: 'Missing customer reference in checkout session.' };
          }
        }

        // Verify Price ID if present against authoritative catalog
        const providerPriceMap =
          typeof (this.provider as any).getPlanPriceMap === 'function'
            ? (this.provider as any).getPlanPriceMap()
            : undefined;
        const priceId = dataObj.line_items?.data?.[0]?.price?.id || dataObj.priceId || dataObj.metadata?.priceId;
        let planFromPrice = priceId ? findPlanByPriceId(String(priceId), providerPriceMap) : null;
        if (priceId && !planFromPrice && isStripe) {
          const err: any = new Error(`[Billing] Configured price ID "${priceId}" is not associated with an authoritative plan.`);
          err.statusCode = 400;
          throw err;
        }

        const tierName = planFromPrice?.tier || dataObj.metadata?.tier || dataObj.tier || 'Starter';
        const planKey = Object.keys(AUTHORITATIVE_PLANS).find(
          k => AUTHORITATIVE_PLANS[k].tier.toLowerCase() === String(tierName).toLowerCase()
        );
        const plan = planKey ? AUTHORITATIVE_PLANS[planKey] : AUTHORITATIVE_PLANS['starter'];

        if (plan.priceCents <= 0 || plan.billingInterval === 'none') {
          return {
            success: true,
            action: 'ignored',
            message: 'Free Audit is non-recurring (billingInterval=none) and does not create a recurring subscription record.',
          };
        }

        // Evaluate payment status: in Stripe mode, missing/invalid payment_status fails closed;
        // only 'paid' or 'no_payment_required' grant paid store entitlements.
        const paymentStatus =
          typeof dataObj.payment_status === 'string'
            ? dataObj.payment_status.trim().toLowerCase()
            : isStripe
            ? ''
            : dataObj.payment_status === undefined
            ? 'paid'
            : '';
        let subStatus: SubscriptionRecord['status'] = 'incomplete';
        let grantTier = false;

        if (paymentStatus === 'paid') {
          subStatus = 'active';
          grantTier = true;
        } else if (paymentStatus === 'no_payment_required') {
          subStatus = 'trialing';
          grantTier = true;
        } else {
          // Delayed, unpaid, missing (in Stripe mode), or unknown payment status fails closed
          subStatus = 'incomplete';
          grantTier = false;
        }

        // Out-of-order check
        const existingSub = await this.repo.getSubscriptionByWorkspace(workspaceId);
        if (existingSub && existingSub.lastEventCreated && eventCreated < existingSub.lastEventCreated) {
          return {
            success: true,
            action: 'ignored',
            message: `Stale checkout event (${eventCreated} < ${existingSub.lastEventCreated}) safely ignored.`,
          };
        }

        const now = new Date();
        const checkoutSubPeriod = extractSubscriptionPeriodFromObject(expandedCheckoutSub);
        const resolvedCheckoutSubId = subscriptionId || existingSub?.subscriptionId || (dataObj.id ? `sub_${dataObj.id}` : `sub_${Date.now()}`);
        const sameSub = Boolean(existingSub && existingSub.subscriptionId === resolvedCheckoutSubId);
        const periodStartIso =
          checkoutSubPeriod.periodStartIso ||
          (sameSub && existingSub?.currentPeriodStart ? existingSub.currentPeriodStart : now.toISOString());
        const periodEndIso =
          checkoutSubPeriod.periodEndIso ||
          (sameSub && existingSub?.currentPeriodEnd
            ? existingSub.currentPeriodEnd
            : new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString());

        const subscriptionRecord: SubscriptionRecord = {
          id: existingSub?.id || `subrec_${workspaceId}`,
          workspaceId,
          provider: this.provider.providerName,
          customerId: customerId || `cust_${workspaceId}`,
          subscriptionId: resolvedCheckoutSubId,
          tier: plan.tier,
          status: subStatus,
          currentPeriodStart: periodStartIso,
          currentPeriodEnd: periodEndIso,
          cancelAtPeriodEnd: false,
          lastEventCreated: Math.max(existingSub?.lastEventCreated || 0, eventCreated),
          createdAt: existingSub?.createdAt || now.toISOString(),
          updatedAt: now.toISOString(),
        };

        const storeProfileUpdate = grantTier ? {
          tier: plan.tier,
          skuLimit: plan.skuLimit === Infinity ? undefined : plan.skuLimit,
        } : undefined;

        if (beforeCommitGuard) await beforeCommitGuard();
        await this.repo.applyBillingTransition({
          eventId: event.id,
          subscription: subscriptionRecord,
          storeProfileUpdate,
          markProcessed: true,
          leaseOwner,
        });

        if (grantTier) {
          await this.dispatchBillingLifecycleEmail({
            workspaceId,
            deliveryKey: `billing_email:initial:${workspaceId}:${subscriptionRecord.subscriptionId}`,
            eventType: 'initial_payment_confirmed',
            tier: plan.tier,
            amountCents: plan.priceCents,
            currency: plan.currency,
            billingInterval: plan.billingInterval,
            subscriptionStatus: subscriptionRecord.status,
            currentPeriodStart: subscriptionRecord.currentPeriodStart,
            currentPeriodEnd: subscriptionRecord.currentPeriodEnd,
          });
        }

        return {
          success: true,
          action: 'processed',
          message: grantTier 
            ? `Workspace ${workspaceId} successfully upgraded to ${plan.tier} plan.`
            : `Workspace ${workspaceId} checkout recorded with status ${subStatus} (unpaid; tier not elevated).`,
          subscription: subscriptionRecord,
        };
      }

      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const subId = extractStripeId(dataObj.id);
        const subCustomerId = extractStripeId(dataObj.customer);
        let workspaceId =
          typeof dataObj.metadata?.workspaceId === 'string' && dataObj.metadata.workspaceId.trim()
            ? dataObj.metadata.workspaceId.trim()
            : typeof dataObj.workspaceId === 'string' && dataObj.workspaceId.trim()
            ? dataObj.workspaceId.trim()
            : undefined;

        const existingBySubId = subId ? await this.repo.getSubscriptionBySubscriptionId(subId) : null;
        if (existingBySubId && workspaceId && existingBySubId.workspaceId !== workspaceId) {
          logBillingDiagnostic('error', {
            eventId: event.id,
            eventType: event.type,
            workspaceId,
            subscriptionId: subId,
            classification: 'subscription_workspace_mismatch',
            retryable: false,
            reason: 'Subscription ID already belongs to a different workspace.',
          });
          throw createBillingError(
            '[Billing] Subscription ID conflicts with a different workspace.',
            400,
            'BILLING_TENANT_MISMATCH',
            { nonRetryable: true }
          );
        }

        let existingSub: SubscriptionRecord | null = existingBySubId;
        if (!existingSub && workspaceId) {
          existingSub = await this.repo.getSubscriptionByWorkspace(workspaceId);
        } else if (existingBySubId && !workspaceId) {
          workspaceId = existingBySubId.workspaceId;
        }

        if (!workspaceId) {
          logBillingDiagnostic('warn', {
            eventId: event.id,
            eventType: event.type,
            subscriptionId: subId,
            classification: 'missing_workspace_in_subscription_event',
            retryable: false,
            reason: 'Missing workspaceId in subscription event.',
          });
          return { success: false, action: 'ignored', message: 'Missing workspaceId in subscription update.' };
        }

        if (
          existingSub &&
          subId &&
          existingSub.subscriptionId === subId &&
          subCustomerId?.startsWith('cus_') &&
          existingSub.customerId?.startsWith('cus_') &&
          subCustomerId !== existingSub.customerId
        ) {
          logBillingDiagnostic('error', {
            eventId: event.id,
            eventType: event.type,
            workspaceId,
            subscriptionId: subId,
            classification: 'subscription_customer_mismatch',
            retryable: false,
            reason: 'Customer ID does not match existing subscription record.',
          });
          throw createBillingError(
            '[Billing] Subscription event customer does not match existing record.',
            400,
            'BILLING_TENANT_MISMATCH',
            { nonRetryable: true }
          );
        }

        // Out-of-order event check
        if (existingSub?.lastEventCreated && eventCreated < existingSub.lastEventCreated) {
          return {
            success: true,
            action: 'ignored',
            message: `Stale subscription update event (${eventCreated} < ${existingSub.lastEventCreated}) safely ignored.`,
          };
        }

        // Resolve authoritative plan tier from Stripe Price ID first (handles Customer Portal plan changes
        // where subscription metadata.tier may be stale or absent). Fail closed if an unrecognized Price ID
        // arrives while Stripe price configuration is active.
        const providerPriceMap =
          typeof (this.provider as any).getPlanPriceMap === 'function'
            ? (this.provider as any).getPlanPriceMap()
            : undefined;
        const itemPriceId =
          dataObj.items?.data?.[0]?.price?.id ||
          dataObj.items?.data?.[0]?.plan?.id ||
          dataObj.plan?.id ||
          dataObj.priceId;
        const hasConfiguredStripePrices = Boolean(
          process.env.STRIPE_PRICE_STARTER ||
          process.env.STRIPE_PRICE_ID_STARTER ||
          process.env.STRIPE_PRICE_GROWTH ||
          process.env.STRIPE_PRICE_ID_GROWTH ||
          process.env.STRIPE_PRICE_ENTERPRISE ||
          process.env.STRIPE_PRICE_ID_ENTERPRISE ||
          (providerPriceMap && Object.keys(providerPriceMap).length > 0)
        );

        let resolvedTier: PlanTier | undefined;
        if (itemPriceId) {
          const planFromPrice = findPlanByPriceId(String(itemPriceId), providerPriceMap);
          if (planFromPrice) {
            resolvedTier = planFromPrice.tier;
          } else if (this.provider.providerName === 'stripe' || hasConfiguredStripePrices) {
            const msg = `[Billing] Unrecognized Stripe Price ID "${itemPriceId}" in ${event.type} for workspace ${workspaceId}; refusing unverified tier elevation.`;
            void defaultOpsAlertService
              .sendAlert({
                severity: 'error',
                alertKey: `billing_unrecognized_price_id:${String(itemPriceId)}`,
                title: 'Unrecognized Stripe Price ID on Subscription Update',
                summary: msg,
                workspaceId,
                details: { eventId: event.id, eventType: event.type, priceId: String(itemPriceId) },
              })
              .catch(() => {});
            return {
              success: false,
              action: 'ignored',
              message: msg,
            };
          }
        }

        const tier: PlanTier = resolvedTier || dataObj.metadata?.tier || dataObj.tier || existingSub?.tier || 'Starter';
        const statusEval = normalizeStripeSubscriptionStatus(dataObj.status);
        const status: SubscriptionRecord['status'] = statusEval.status;
        const cancelAtPeriodEnd = Boolean(dataObj.cancel_at_period_end);

        // Do not resurrect already canceled subscriptions unless explicitly reactivated as 'active'
        if (existingSub?.status === 'canceled' && status !== 'active') {
          return {
            success: true,
            action: 'ignored',
            message: `Subscription for workspace ${workspaceId} is already canceled. Status "${statusEval.rawStatus}" ignored.`,
          };
        }

        const planKey = Object.keys(AUTHORITATIVE_PLANS).find(
          k => AUTHORITATIVE_PLANS[k].tier.toLowerCase() === String(tier).toLowerCase()
        );
        const plan = planKey ? AUTHORITATIVE_PLANS[planKey] : AUTHORITATIVE_PLANS['starter'];

        if (plan.priceCents <= 0 || plan.billingInterval === 'none') {
          return {
            success: true,
            action: 'ignored',
            message: 'Free Audit is non-recurring (billingInterval=none) and does not create a recurring subscription record.',
          };
        }

        const extractedSubPeriod = extractSubscriptionPeriodFromObject(dataObj);
        const nowIso = new Date().toISOString();
        const subRecord: SubscriptionRecord = {
          id: existingSub?.id || `subrec_${workspaceId}`,
          workspaceId,
          provider: this.provider.providerName,
          customerId: subCustomerId || existingSub?.customerId || `cust_${workspaceId}`,
          subscriptionId: subId || existingSub?.subscriptionId || `sub_${Date.now()}`,
          tier: plan.tier,
          status,
          currentPeriodStart: extractedSubPeriod.periodStartIso || existingSub?.currentPeriodStart || nowIso,
          currentPeriodEnd:
            extractedSubPeriod.periodEndIso ||
            existingSub?.currentPeriodEnd ||
            new Date(Date.now() + 30 * 86400000).toISOString(),
          cancelAtPeriodEnd,
          lastEventCreated: Math.max(existingSub?.lastEventCreated || 0, eventCreated),
          createdAt: existingSub?.createdAt || nowIso,
          updatedAt: nowIso,
        };

        // Fail-closed entitlement synchronization:
        // - Only 'active' or 'trialing' authorize paid tier entitlements.
        // - 'past_due' restricts new SKU imports via entitlementService while preserving tier metadata for payment recovery.
        // - Any other status ('canceled', 'expired', 'unpaid', 'incomplete', 'pending', or unknown/missing) immediately downgrades store tier to 'Free Audit'.
        let storeProfileUpdate: { tier: PlanTier; skuLimit?: number } | undefined = undefined;

        if (statusEval.isAuthorizedPaidTier) {
          storeProfileUpdate = {
            tier: plan.tier,
            skuLimit: plan.skuLimit === Infinity ? undefined : plan.skuLimit,
          };
        } else if (status !== 'past_due') {
          storeProfileUpdate = {
            tier: 'Free Audit',
            skuLimit: AUTHORITATIVE_PLANS['free_audit'].skuLimit,
          };
        }

        const previousTier = existingSub?.tier;
        const previousCancelAtPeriodEnd = Boolean(existingSub?.cancelAtPeriodEnd);

        if (beforeCommitGuard) await beforeCommitGuard();
        await this.repo.applyBillingTransition({
          eventId: event.id,
          subscription: subRecord,
          storeProfileUpdate,
          markProcessed: true,
          leaseOwner,
        });

        if (existingSub && previousTier && previousTier !== subRecord.tier && statusEval.isAuthorizedPaidTier) {
          await this.dispatchBillingLifecycleEmail({
            workspaceId,
            deliveryKey: `billing_email:plan_changed:${workspaceId}:${event.id}`,
            eventType: 'plan_changed',
            tier: subRecord.tier,
            previousTier,
            amountCents: plan.priceCents,
            currency: plan.currency,
            billingInterval: plan.billingInterval,
            subscriptionStatus: subRecord.status,
            currentPeriodStart: subRecord.currentPeriodStart,
            currentPeriodEnd: subRecord.currentPeriodEnd,
          });
        } else if (existingSub && !previousCancelAtPeriodEnd && cancelAtPeriodEnd) {
          await this.dispatchBillingLifecycleEmail({
            workspaceId,
            deliveryKey: `billing_email:canceled_scheduled:${workspaceId}:${subRecord.subscriptionId}:${subRecord.currentPeriodEnd}`,
            eventType: 'subscription_canceled',
            tier: subRecord.tier,
            amountCents: plan.priceCents,
            currency: plan.currency,
            billingInterval: plan.billingInterval,
            subscriptionStatus: subRecord.status,
            currentPeriodStart: subRecord.currentPeriodStart,
            currentPeriodEnd: subRecord.currentPeriodEnd,
            cancelAtPeriodEnd: true,
          });
        }

        return {
          success: true,
          action: 'processed',
          message: cancelAtPeriodEnd
            ? `Subscription set to cancel at period end; paid access preserved until ${subRecord.currentPeriodEnd}.`
            : `Subscription updated for workspace ${workspaceId} to status: ${status}.`,
          subscription: subRecord,
        };
      }

      case 'customer.subscription.deleted': {
        const subId = dataObj.id;
        let workspaceId = dataObj.metadata?.workspaceId || dataObj.workspaceId;

        let existingSub: SubscriptionRecord | null = null;
        if (workspaceId) {
          existingSub = await this.repo.getSubscriptionByWorkspace(workspaceId);
        } else if (subId) {
          existingSub = await this.repo.getSubscriptionBySubscriptionId(subId);
          if (existingSub) {
            workspaceId = existingSub.workspaceId;
          }
        }

        if (!workspaceId) {
          return { success: false, action: 'ignored', message: 'Missing workspaceId in subscription deletion.' };
        }

        // Out-of-order check
        if (existingSub?.lastEventCreated && eventCreated < existingSub.lastEventCreated) {
          return {
            success: true,
            action: 'ignored',
            message: `Stale subscription deletion event (${eventCreated} < ${existingSub.lastEventCreated}) safely ignored.`,
          };
        }

        const updatedSub: SubscriptionRecord = {
          id: existingSub?.id || `subrec_${workspaceId}`,
          workspaceId,
          provider: this.provider.providerName,
          customerId: dataObj.customer || existingSub?.customerId || `cust_${workspaceId}`,
          subscriptionId: dataObj.id || existingSub?.subscriptionId || `sub_${Date.now()}`,
          tier: existingSub?.tier || 'Free Audit',
          status: 'canceled',
          currentPeriodStart: existingSub?.currentPeriodStart || new Date().toISOString(),
          currentPeriodEnd: existingSub?.currentPeriodEnd || new Date().toISOString(),
          cancelAtPeriodEnd: true,
          lastEventCreated: eventCreated,
          createdAt: existingSub?.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        // Downgrade store to Free Audit without deleting existing products
        if (beforeCommitGuard) await beforeCommitGuard();
        await this.repo.applyBillingTransition({
          eventId: event.id,
          subscription: updatedSub,
          storeProfileUpdate: {
            tier: 'Free Audit',
            skuLimit: AUTHORITATIVE_PLANS['free_audit'].skuLimit,
          },
          markProcessed: true,
          leaseOwner,
        });

        const deletedPlanKey = updatedSub.tier.toLowerCase().replace(/\s+/g, '_');
        const deletedPlan = AUTHORITATIVE_PLANS[deletedPlanKey];
        await this.dispatchBillingLifecycleEmail({
          workspaceId,
          deliveryKey: `billing_email:canceled:${workspaceId}:${updatedSub.subscriptionId}:deleted`,
          eventType: 'subscription_canceled',
          tier: updatedSub.tier,
          amountCents: deletedPlan?.priceCents ?? 0,
          currency: deletedPlan?.currency ?? 'USD',
          billingInterval: deletedPlan?.billingInterval ?? 'month',
          subscriptionStatus: 'canceled',
          currentPeriodStart: updatedSub.currentPeriodStart,
          currentPeriodEnd: updatedSub.currentPeriodEnd,
          cancelAtPeriodEnd: false,
        });

        return {
          success: true,
          action: 'processed',
          message: `Subscription for workspace ${workspaceId} was canceled and safely downgraded to Free Audit without data loss.`,
          subscription: updatedSub,
        };
      }

      case 'invoice.paid':
      case 'invoice.payment_succeeded': {
        const invoiceId = extractStripeId(dataObj.id);
        const invCtx = extractInvoiceSubscriptionContext(dataObj);
        const billingReason = typeof dataObj.billing_reason === 'string' ? dataObj.billing_reason.trim().toLowerCase() : '';

        if (!invCtx.isSubscriptionInvoice && !invCtx.workspaceId) {
          logBillingDiagnostic('info', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            classification: 'non_subscription_invoice',
            retryable: false,
            reason: 'Invoice has no subscription or workspace reference.',
          });
          return {
            success: true,
            action: 'ignored',
            message: 'Non-subscription invoice event safely ignored.',
          };
        }

        const existingBySubId = invCtx.subscriptionId
          ? await this.repo.getSubscriptionBySubscriptionId(invCtx.subscriptionId)
          : null;
        if (existingBySubId && invCtx.workspaceId && existingBySubId.workspaceId !== invCtx.workspaceId) {
          logBillingDiagnostic('error', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: invCtx.subscriptionId,
            workspaceId: invCtx.workspaceId,
            classification: 'invoice_workspace_mismatch',
            retryable: false,
            reason: 'Invoice subscription ID belongs to a different workspace.',
          });
          throw createBillingError(
            '[Billing] Invoice subscription ID conflicts with a different workspace.',
            400,
            'BILLING_TENANT_MISMATCH',
            { nonRetryable: true }
          );
        }

        let existingSub: SubscriptionRecord | null = existingBySubId;
        let workspaceId = existingBySubId?.workspaceId || invCtx.workspaceId;
        if (!existingSub && workspaceId) {
          existingSub = await this.repo.getSubscriptionByWorkspace(workspaceId);
        }

        if (!workspaceId || !existingSub) {
          logBillingDiagnostic('warn', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: invCtx.subscriptionId,
            workspaceId,
            classification: 'unmatched_subscription_invoice',
            retryable: true,
            reason: 'Subscription record not yet available for invoice payment event.',
          });
          throw createBillingError(
            `[Billing] No matching subscription found for ${event.type} event ${event.id}; deferred for retry.`,
            503,
            'BILLING_UNMATCHED_SUBSCRIPTION_INVOICE'
          );
        }

        if (
          invCtx.subscriptionId &&
          existingSub.subscriptionId &&
          invCtx.subscriptionId !== existingSub.subscriptionId
        ) {
          logBillingDiagnostic('warn', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: invCtx.subscriptionId,
            workspaceId,
            classification: 'unrelated_subscription_invoice',
            retryable: false,
            reason: 'Invoice references a superseded or unrelated subscription ID for this workspace.',
          });
          return {
            success: true,
            action: 'ignored',
            message: 'Invoice event for unrelated subscription ID safely ignored.',
          };
        }

        if (
          invCtx.customerId?.startsWith('cus_') &&
          existingSub.customerId?.startsWith('cus_') &&
          invCtx.customerId !== existingSub.customerId
        ) {
          logBillingDiagnostic('error', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: invCtx.subscriptionId || existingSub.subscriptionId,
            workspaceId,
            classification: 'invoice_customer_mismatch',
            retryable: false,
            reason: 'Invoice customer ID does not match existing subscription customer.',
          });
          throw createBillingError(
            '[Billing] Invoice customer does not match workspace subscription customer.',
            400,
            'BILLING_TENANT_MISMATCH',
            { nonRetryable: true }
          );
        }

        // Out-of-order event check
        if (existingSub.lastEventCreated && eventCreated < existingSub.lastEventCreated) {
          return { success: true, action: 'ignored', message: 'Stale invoice payment event safely ignored.' };
        }

        // Verify payment evidence: never extend period or reactivate unless invoice is actually paid
        const rawInvoiceStatus = typeof dataObj.status === 'string' ? dataObj.status.trim().toLowerCase() : undefined;
        if (rawInvoiceStatus !== undefined && rawInvoiceStatus !== 'paid') {
          logBillingDiagnostic('warn', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: existingSub.subscriptionId,
            workspaceId,
            classification: 'invoice_not_paid',
            retryable: false,
            reason: `Invoice status "${rawInvoiceStatus}" is not paid.`,
          });
          return {
            success: true,
            action: 'ignored',
            message: `Invoice status "${rawInvoiceStatus}" is not paid; entitlement not extended.`,
          };
        }
        if (
          typeof dataObj.amount_due === 'number' &&
          Number.isFinite(dataObj.amount_due) &&
          dataObj.amount_due > 0 &&
          typeof dataObj.amount_paid === 'number' &&
          Number.isFinite(dataObj.amount_paid) &&
          dataObj.amount_paid < dataObj.amount_due
        ) {
          logBillingDiagnostic('warn', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: existingSub.subscriptionId,
            workspaceId,
            classification: 'invoice_underpaid',
            retryable: false,
            reason: 'Invoice amount_paid is less than amount_due.',
          });
          return {
            success: true,
            action: 'ignored',
            message: 'Invoice is not fully paid; entitlement not extended.',
          };
        }

        const planDef = AUTHORITATIVE_PLANS[existingSub.tier.toLowerCase().replace(/\s+/g, '_')];
        const rawLimit = planDef?.skuLimit;
        const safeSkuLimit = (rawLimit === Infinity || rawLimit === undefined) ? undefined : rawLimit;

        const { periodStartIso: nextPeriodStart, periodEndIso: nextPeriodEnd } = extractInvoicePeriodFromObject(
          dataObj,
          existingSub.currentPeriodStart,
          existingSub.currentPeriodEnd
        );

        const amountCents =
          typeof dataObj.amount_paid === 'number' && Number.isFinite(dataObj.amount_paid)
            ? dataObj.amount_paid
            : planDef?.priceCents ?? null;
        const currency =
          typeof dataObj.currency === 'string' && dataObj.currency.trim()
            ? dataObj.currency.trim().toUpperCase()
            : planDef?.currency || 'USD';

        // Do not resurrect canceled, unpaid, incomplete, or expired subscriptions
        if (existingSub.status === 'past_due') {
          const updatedSub: SubscriptionRecord = {
            ...existingSub,
            status: 'active',
            currentPeriodStart: nextPeriodStart,
            currentPeriodEnd: nextPeriodEnd,
            lastEventCreated: Math.max(existingSub.lastEventCreated || 0, eventCreated),
            updatedAt: new Date().toISOString(),
          };

          if (beforeCommitGuard) await beforeCommitGuard();
          await this.repo.applyBillingTransition({
            eventId: event.id,
            subscription: updatedSub,
            storeProfileUpdate: {
              tier: existingSub.tier,
              skuLimit: safeSkuLimit,
            },
            markProcessed: true,
            leaseOwner,
          });

          if (billingReason !== 'subscription_create') {
            await this.dispatchBillingLifecycleEmail({
              workspaceId,
              deliveryKey: `billing_email:renewal:${workspaceId}:${invoiceId || event.id}`,
              eventType: 'recurring_renewal',
              tier: updatedSub.tier,
              amountCents,
              currency,
              billingInterval: planDef?.billingInterval || 'month',
              subscriptionStatus: updatedSub.status,
              currentPeriodStart: updatedSub.currentPeriodStart,
              currentPeriodEnd: updatedSub.currentPeriodEnd,
            });
          }

          return { success: true, action: 'processed', message: 'Invoice payment succeeded recorded and subscription reactivated.', subscription: updatedSub };
        }

        if (existingSub.status === 'active' || existingSub.status === 'trialing') {
          const updatedSub: SubscriptionRecord = {
            ...existingSub,
            currentPeriodStart: nextPeriodStart,
            currentPeriodEnd: nextPeriodEnd,
            lastEventCreated: Math.max(existingSub.lastEventCreated || 0, eventCreated),
            updatedAt: new Date().toISOString(),
          };

          if (beforeCommitGuard) await beforeCommitGuard();
          await this.repo.applyBillingTransition({
            eventId: event.id,
            subscription: updatedSub,
            storeProfileUpdate: {
              tier: existingSub.tier,
              skuLimit: safeSkuLimit,
            },
            markProcessed: true,
            leaseOwner,
          });

          if (billingReason !== 'subscription_create') {
            await this.dispatchBillingLifecycleEmail({
              workspaceId,
              deliveryKey: `billing_email:renewal:${workspaceId}:${invoiceId || event.id}`,
              eventType: 'recurring_renewal',
              tier: updatedSub.tier,
              amountCents,
              currency,
              billingInterval: planDef?.billingInterval || 'month',
              subscriptionStatus: updatedSub.status,
              currentPeriodStart: updatedSub.currentPeriodStart,
              currentPeriodEnd: updatedSub.currentPeriodEnd,
            });
          }

          return { success: true, action: 'processed', message: 'Invoice payment succeeded recorded.', subscription: updatedSub };
        }

        logBillingDiagnostic('warn', {
          eventId: event.id,
          eventType: event.type,
          invoiceId,
          subscriptionId: existingSub.subscriptionId,
          workspaceId,
          classification: 'invoice_for_non_recoverable_subscription',
          retryable: false,
          reason: `Subscription status "${existingSub.status}" cannot be extended or resurrected by invoice payment.`,
        });
        return {
          success: true,
          action: 'ignored',
          message: `Invoice payment ignored because subscription status is "${existingSub.status}".`,
        };
      }

      case 'invoice.payment_failed': {
        const invoiceId = extractStripeId(dataObj.id);
        const invCtx = extractInvoiceSubscriptionContext(dataObj);

        if (!invCtx.isSubscriptionInvoice && !invCtx.workspaceId) {
          logBillingDiagnostic('info', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            classification: 'non_subscription_invoice',
            retryable: false,
            reason: 'Failed invoice has no subscription or workspace reference.',
          });
          return {
            success: true,
            action: 'ignored',
            message: 'Non-subscription failed invoice event safely ignored.',
          };
        }

        const existingBySubId = invCtx.subscriptionId
          ? await this.repo.getSubscriptionBySubscriptionId(invCtx.subscriptionId)
          : null;
        if (existingBySubId && invCtx.workspaceId && existingBySubId.workspaceId !== invCtx.workspaceId) {
          logBillingDiagnostic('error', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: invCtx.subscriptionId,
            workspaceId: invCtx.workspaceId,
            classification: 'invoice_workspace_mismatch',
            retryable: false,
            reason: 'Failed invoice subscription ID belongs to a different workspace.',
          });
          throw createBillingError(
            '[Billing] Failed invoice subscription ID conflicts with a different workspace.',
            400,
            'BILLING_TENANT_MISMATCH',
            { nonRetryable: true }
          );
        }

        let existingSub: SubscriptionRecord | null = existingBySubId;
        let workspaceId = existingBySubId?.workspaceId || invCtx.workspaceId;
        if (!existingSub && workspaceId) {
          existingSub = await this.repo.getSubscriptionByWorkspace(workspaceId);
        }

        if (!workspaceId || !existingSub) {
          logBillingDiagnostic('warn', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: invCtx.subscriptionId,
            workspaceId,
            classification: 'unmatched_subscription_invoice',
            retryable: true,
            reason: 'Subscription record not yet available for invoice payment failure event.',
          });
          throw createBillingError(
            `[Billing] No matching subscription found for ${event.type} event ${event.id}; deferred for retry.`,
            503,
            'BILLING_UNMATCHED_SUBSCRIPTION_INVOICE'
          );
        }

        if (
          invCtx.subscriptionId &&
          existingSub.subscriptionId &&
          invCtx.subscriptionId !== existingSub.subscriptionId
        ) {
          logBillingDiagnostic('warn', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: invCtx.subscriptionId,
            workspaceId,
            classification: 'unrelated_subscription_invoice',
            retryable: false,
            reason: 'Failed invoice references a superseded or unrelated subscription ID for this workspace.',
          });
          return {
            success: true,
            action: 'ignored',
            message: 'Failed invoice event for unrelated subscription ID safely ignored.',
          };
        }

        if (
          invCtx.customerId?.startsWith('cus_') &&
          existingSub.customerId?.startsWith('cus_') &&
          invCtx.customerId !== existingSub.customerId
        ) {
          logBillingDiagnostic('error', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: invCtx.subscriptionId || existingSub.subscriptionId,
            workspaceId,
            classification: 'invoice_customer_mismatch',
            retryable: false,
            reason: 'Failed invoice customer ID does not match existing subscription customer.',
          });
          throw createBillingError(
            '[Billing] Failed invoice customer does not match workspace subscription customer.',
            400,
            'BILLING_TENANT_MISMATCH',
            { nonRetryable: true }
          );
        }

        // Out-of-order event check
        if (existingSub.lastEventCreated && eventCreated < existingSub.lastEventCreated) {
          return { success: true, action: 'ignored', message: 'Stale invoice payment failure event safely ignored.' };
        }

        if (existingSub.status === 'canceled') {
          logBillingDiagnostic('info', {
            eventId: event.id,
            eventType: event.type,
            invoiceId,
            subscriptionId: existingSub.subscriptionId,
            workspaceId,
            classification: 'payment_failed_for_canceled_subscription',
            retryable: false,
            reason: 'Canceled subscription is not downgraded to past_due.',
          });
          return {
            success: true,
            action: 'ignored',
            message: 'Invoice payment failure ignored because subscription is already canceled.',
          };
        }

        const updatedSub: SubscriptionRecord = {
          ...existingSub,
          status: 'past_due',
          lastEventCreated: Math.max(existingSub.lastEventCreated || 0, eventCreated),
          updatedAt: new Date().toISOString(),
        };

        if (beforeCommitGuard) await beforeCommitGuard();
        await this.repo.applyBillingTransition({
          eventId: event.id,
          subscription: updatedSub,
          markProcessed: true,
          leaseOwner,
        });

        const failedPlan = AUTHORITATIVE_PLANS[existingSub.tier.toLowerCase().replace(/\s+/g, '_')];
        const amountCents =
          typeof dataObj.amount_due === 'number' && Number.isFinite(dataObj.amount_due)
            ? dataObj.amount_due
            : failedPlan?.priceCents ?? null;
        const currency =
          typeof dataObj.currency === 'string' && dataObj.currency.trim()
            ? dataObj.currency.trim().toUpperCase()
            : failedPlan?.currency || 'USD';

        await this.dispatchBillingLifecycleEmail({
          workspaceId,
          deliveryKey: `billing_email:payment_failed:${workspaceId}:${invoiceId || event.id}`,
          eventType: 'payment_failed',
          tier: updatedSub.tier,
          amountCents,
          currency,
          billingInterval: failedPlan?.billingInterval || 'month',
          subscriptionStatus: 'past_due',
          currentPeriodStart: updatedSub.currentPeriodStart,
          currentPeriodEnd: updatedSub.currentPeriodEnd,
        });
        void defaultOpsAlertService.sendAlert({
          severity: 'warning',
          alertKey: `billing_invoice_payment_failed:${workspaceId}`,
          title: 'Subscription Invoice Payment Failed',
          summary: `Workspace subscription moved to past_due (${updatedSub.tier})`,
          workspaceId,
          details: { eventId: event.id, tier: updatedSub.tier, amountCents, currency },
        });

        return { success: true, action: 'processed', message: 'Invoice payment failure processed; status marked past_due.', subscription: updatedSub };
      }

      case 'charge.refunded': {
        const chargeId = extractStripeId(dataObj.id);
        const refundCtx = await this.resolveChargeRefundContext(dataObj, event.id, event.type);

        const existingBySubId = refundCtx.subscriptionId
          ? await this.repo.getSubscriptionBySubscriptionId(refundCtx.subscriptionId)
          : null;
        if (existingBySubId && refundCtx.workspaceId && existingBySubId.workspaceId !== refundCtx.workspaceId) {
          logBillingDiagnostic('error', {
            eventId: event.id,
            eventType: event.type,
            chargeId,
            paymentIntentId: refundCtx.paymentIntentId,
            subscriptionId: refundCtx.subscriptionId,
            workspaceId: refundCtx.workspaceId,
            classification: 'refund_workspace_mismatch',
            retryable: false,
            reason: 'Refund subscription ID belongs to a different workspace.',
          });
          throw createBillingError(
            '[Billing] Refund subscription ID conflicts with a different workspace.',
            400,
            'BILLING_TENANT_MISMATCH',
            { nonRetryable: true }
          );
        }

        let existingSub: SubscriptionRecord | null = existingBySubId;
        let workspaceId = existingBySubId?.workspaceId || refundCtx.workspaceId;
        if (!existingSub && workspaceId) {
          existingSub = await this.repo.getSubscriptionByWorkspace(workspaceId);
        }

        if (!workspaceId || !existingSub) {
          if (refundCtx.hasAuthoritativeLink) {
            logBillingDiagnostic('warn', {
              eventId: event.id,
              eventType: event.type,
              chargeId,
              paymentIntentId: refundCtx.paymentIntentId,
              subscriptionId: refundCtx.subscriptionId,
              workspaceId,
              classification: 'unmatched_refund_subscription',
              retryable: true,
              reason: 'Refund resolved to a subscription/workspace not yet stored in database.',
            });
            throw createBillingError(
              `[Billing] No matching subscription found for refund event ${event.id}; deferred for retry.`,
              503,
              'BILLING_UNMATCHED_REFUND_SUBSCRIPTION'
            );
          }

          logBillingDiagnostic('info', {
            eventId: event.id,
            eventType: event.type,
            chargeId,
            paymentIntentId: refundCtx.paymentIntentId,
            classification: 'unmatched_refund_no_subscription',
            retryable: false,
            reason: 'No authoritative subscription or workspace linkage found for refund event.',
          });
          return { success: true, action: 'ignored', message: 'No matching workspace subscription found for refund event.' };
        }

        if (
          refundCtx.subscriptionId &&
          existingSub.subscriptionId &&
          refundCtx.subscriptionId !== existingSub.subscriptionId
        ) {
          logBillingDiagnostic('warn', {
            eventId: event.id,
            eventType: event.type,
            chargeId,
            paymentIntentId: refundCtx.paymentIntentId,
            subscriptionId: refundCtx.subscriptionId,
            workspaceId,
            classification: 'unrelated_refund_subscription',
            retryable: false,
            reason: 'Refund references a superseded or unrelated subscription ID for this workspace.',
          });
          return {
            success: true,
            action: 'ignored',
            message: 'Refund event for unrelated subscription ID safely ignored.',
          };
        }

        if (
          refundCtx.customerId?.startsWith('cus_') &&
          existingSub.customerId?.startsWith('cus_') &&
          refundCtx.customerId !== existingSub.customerId
        ) {
          logBillingDiagnostic('error', {
            eventId: event.id,
            eventType: event.type,
            chargeId,
            paymentIntentId: refundCtx.paymentIntentId,
            subscriptionId: refundCtx.subscriptionId || existingSub.subscriptionId,
            workspaceId,
            classification: 'refund_customer_mismatch',
            retryable: false,
            reason: 'Refund charge customer does not match workspace subscription customer.',
          });
          throw createBillingError(
            '[Billing] Refund customer does not match workspace subscription customer.',
            400,
            'BILLING_TENANT_MISMATCH',
            { nonRetryable: true }
          );
        }

        if (existingSub.lastEventCreated && eventCreated < existingSub.lastEventCreated) {
          return {
            success: true,
            action: 'ignored',
            message: `Stale charge.refunded event (${eventCreated} < ${existingSub.lastEventCreated}) safely ignored.`,
          };
        }

        const isFullRefund = Boolean(
          dataObj.refunded === true ||
          (typeof dataObj.amount === 'number' &&
            Number.isFinite(dataObj.amount) &&
            dataObj.amount > 0 &&
            typeof dataObj.amount_refunded === 'number' &&
            Number.isFinite(dataObj.amount_refunded) &&
            dataObj.amount_refunded >= dataObj.amount)
        );

        if (isFullRefund) {
          if (existingSub.status === 'canceled') {
            return {
              success: true,
              action: 'ignored',
              message: `Refund event for already-canceled workspace ${workspaceId} safely ignored.`,
            };
          }

          const updatedSub: SubscriptionRecord = {
            ...existingSub,
            status: 'canceled',
            cancelAtPeriodEnd: true,
            lastEventCreated: Math.max(existingSub.lastEventCreated || 0, eventCreated),
            updatedAt: new Date().toISOString(),
          };

          if (beforeCommitGuard) await beforeCommitGuard();
          await this.repo.applyBillingTransition({
            eventId: event.id,
            subscription: updatedSub,
            storeProfileUpdate: {
              tier: 'Free Audit',
              skuLimit: AUTHORITATIVE_PLANS['free_audit'].skuLimit,
            },
            markProcessed: true,
            leaseOwner,
          });

          const refundedPlan = AUTHORITATIVE_PLANS[existingSub.tier.toLowerCase().replace(/\s+/g, '_')];
          await this.dispatchBillingLifecycleEmail({
            workspaceId,
            deliveryKey: `billing_email:canceled:${workspaceId}:${updatedSub.subscriptionId}:refunded:${event.id}`,
            eventType: 'subscription_canceled',
            tier: updatedSub.tier,
            amountCents: refundedPlan?.priceCents ?? 0,
            currency: refundedPlan?.currency ?? 'USD',
            billingInterval: refundedPlan?.billingInterval ?? 'month',
            subscriptionStatus: 'canceled',
            currentPeriodStart: updatedSub.currentPeriodStart,
            currentPeriodEnd: updatedSub.currentPeriodEnd,
            cancelAtPeriodEnd: false,
          });

          return {
            success: true,
            action: 'processed',
            message: `Full refund processed for workspace ${workspaceId}; subscription canceled and downgraded to Free Audit without data loss.`,
            subscription: updatedSub,
          };
        }

        if (leaseOwner) {
          if (beforeCommitGuard) await beforeCommitGuard();
          await this.repo.updateBillingEventStatus(event.id, 'processed', undefined, leaseOwner);
        }
        return {
          success: true,
          action: 'processed',
          message: `Partial refund recorded for workspace ${workspaceId}; existing plan preserved.`,
          subscription: existingSub,
        };
      }

      default:
        return { success: true, action: 'ignored', message: `Unhandled event type "${event.type}" safely ignored.` };
    }
  }
}

export interface BillingEmailRetryPolicy {
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export const DEFAULT_BILLING_EMAIL_RETRY_POLICY: Required<BillingEmailRetryPolicy> = {
  maxAttempts: 5,
  baseBackoffMs: 60_000,
  maxBackoffMs: 3_600_000,
};

export function resolveBillingEmailRetryPolicy(
  overrides: BillingEmailRetryPolicy = {}
): Required<BillingEmailRetryPolicy> {
  const envMaxAttempts = Number.parseInt(process.env.BILLING_EMAIL_RETRY_MAX_ATTEMPTS || '', 10);
  const envBaseBackoffMs = Number.parseInt(process.env.BILLING_EMAIL_RETRY_BASE_BACKOFF_MS || '', 10);
  const envMaxBackoffMs = Number.parseInt(process.env.BILLING_EMAIL_RETRY_MAX_BACKOFF_MS || '', 10);

  const maxAttempts =
    typeof overrides.maxAttempts === 'number' &&
    Number.isFinite(overrides.maxAttempts) &&
    overrides.maxAttempts >= 1
      ? Math.floor(overrides.maxAttempts)
      : Number.isFinite(envMaxAttempts) && envMaxAttempts >= 1
      ? envMaxAttempts
      : DEFAULT_BILLING_EMAIL_RETRY_POLICY.maxAttempts;

  const baseBackoffMs =
    typeof overrides.baseBackoffMs === 'number' &&
    Number.isFinite(overrides.baseBackoffMs) &&
    overrides.baseBackoffMs >= 0
      ? overrides.baseBackoffMs
      : Number.isFinite(envBaseBackoffMs) && envBaseBackoffMs >= 0
      ? envBaseBackoffMs
      : DEFAULT_BILLING_EMAIL_RETRY_POLICY.baseBackoffMs;

  const maxBackoffMs =
    typeof overrides.maxBackoffMs === 'number' &&
    Number.isFinite(overrides.maxBackoffMs) &&
    overrides.maxBackoffMs >= 0
      ? overrides.maxBackoffMs
      : Number.isFinite(envMaxBackoffMs) && envMaxBackoffMs >= 0
      ? envMaxBackoffMs
      : DEFAULT_BILLING_EMAIL_RETRY_POLICY.maxBackoffMs;

  return {
    maxAttempts,
    baseBackoffMs,
    maxBackoffMs: Math.max(baseBackoffMs, maxBackoffMs),
  };
}

export interface RetryBillingEmailsSummary {
  scanned: number;
  retried: number;
  sent: number;
  failed: number;
  permanentlyFailed: number;
  skippedContended: number;
}

export interface RetryBillingEmailsOptions extends BillingEmailRetryPolicy {
  limit?: number;
  nowMs?: number;
  onPermanentFailure?: (details: {
    deliveryId: string;
    workspaceId: string;
    eventType: BillingEmailEventType;
    attemptCount: number;
    errorMessage: string;
  }) => void | Promise<void>;
}

export async function retryFailedBillingEmails(
  repo: DatabaseRepository,
  options: RetryBillingEmailsOptions = {}
): Promise<RetryBillingEmailsSummary> {
  const policy = resolveBillingEmailRetryPolicy(options);
  const candidates = await repo.listFailedBillingEmailDeliveries({ limit: options.limit ?? 50 });
  const summary: RetryBillingEmailsSummary = {
    scanned: candidates.length,
    retried: 0,
    sent: 0,
    failed: 0,
    permanentlyFailed: 0,
    skippedContended: 0,
  };

  const notifyPermanentEmailFailure = async (details: {
    deliveryId: string;
    workspaceId: string;
    eventType: BillingEmailEventType;
    attemptCount: number;
    errorMessage: string;
  }) => {
    void defaultOpsAlertService.sendAlert({
      severity: 'error',
      alertKey: `billing_email_permanently_failed:${details.workspaceId}:${details.eventType}`,
      title: `Billing Email Delivery Permanently Failed (${details.eventType})`,
      summary: details.errorMessage,
      workspaceId: details.workspaceId,
      details: {
        deliveryId: details.deliveryId,
        eventType: details.eventType,
        attemptCount: details.attemptCount,
      },
    });
    if (options.onPermanentFailure) {
      try {
        await options.onPermanentFailure(details);
      } catch {
        // Non-blocking alert hook
      }
    }
  };

  for (const rec of candidates) {
    if ((rec.attemptCount || 1) >= policy.maxAttempts) {
      const safeExhaustedErr = sanitizeSmtpErrorMessage(
        rec.errorMessage || `Maximum email retry attempts (${policy.maxAttempts}) exhausted.`
      );
      await repo.updateBillingEmailDeliveryStatus(rec.id, {
        status: 'permanently_failed',
        smtpMessageAccepted: false,
        inboxDeliveryConfirmed: false,
        errorMessage: safeExhaustedErr,
        nextRetryAt: null,
      });
      summary.permanentlyFailed += 1;
      await notifyPermanentEmailFailure({
        deliveryId: rec.id,
        workspaceId: rec.workspaceId,
        eventType: rec.eventType,
        attemptCount: rec.attemptCount || 1,
        errorMessage: safeExhaustedErr,
      });
      continue;
    }

    const claim = await repo.createOrClaimBillingEmailDelivery({
      id: rec.id,
      workspaceId: rec.workspaceId,
      deliveryKey: rec.deliveryKey,
      eventType: rec.eventType,
      recipientEmail: rec.recipientEmail,
      tier: rec.tier,
      amountCents: rec.amountCents,
      currency: rec.currency,
      payload: rec.payload,
      allowRetryFailed: true,
      maxAttempts: policy.maxAttempts,
    });

    if (!claim.claimed) {
      summary.skippedContended += 1;
      continue;
    }

    summary.retried += 1;
    const p = (claim.record.payload || {}) as Record<string, any>;
    const currentAttempt = claim.record.attemptCount || 1;
    const nowMs =
      typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

    try {
      const delivery = await sendBillingLifecycleEmail({
        to: claim.record.recipientEmail,
        fullName: typeof p.fullName === 'string' ? p.fullName : undefined,
        workspaceName: typeof p.workspaceName === 'string' ? p.workspaceName : undefined,
        workspaceId: claim.record.workspaceId,
        eventType: claim.record.eventType,
        tier: claim.record.tier || (typeof p.tier === 'string' ? p.tier : 'Starter'),
        previousTier: typeof p.previousTier === 'string' ? p.previousTier : undefined,
        amountCents: claim.record.amountCents,
        currency: claim.record.currency || 'USD',
        billingInterval: typeof p.billingInterval === 'string' ? p.billingInterval : 'month',
        subscriptionStatus:
          typeof p.subscriptionStatus === 'string' ? p.subscriptionStatus : 'active',
        currentPeriodStart:
          typeof p.currentPeriodStart === 'string' ? p.currentPeriodStart : undefined,
        currentPeriodEnd:
          typeof p.currentPeriodEnd === 'string' ? p.currentPeriodEnd : undefined,
        cancelAtPeriodEnd: Boolean(p.cancelAtPeriodEnd),
      });

      if (delivery.delivered) {
        await repo.updateBillingEmailDeliveryStatus(claim.record.id, {
          status: 'sent',
          smtpMessageAccepted: Boolean(delivery.smtp_message_accepted),
          inboxDeliveryConfirmed: false,
          messageId: delivery.messageId ?? null,
          errorMessage: null,
          nextRetryAt: null,
          sentAt: new Date().toISOString(),
        });
        summary.sent += 1;
      } else {
        const safeErr = sanitizeSmtpErrorMessage(
          delivery.error || `Email transport mode "${delivery.mode}" did not accept delivery.`
        );
        const exhausted = currentAttempt >= policy.maxAttempts;
        await repo.updateBillingEmailDeliveryStatus(claim.record.id, {
          status: exhausted ? 'permanently_failed' : 'failed',
          smtpMessageAccepted: false,
          inboxDeliveryConfirmed: false,
          errorMessage: safeErr,
          nextRetryAt: exhausted
            ? null
            : computeNextRetryAt(currentAttempt, policy.baseBackoffMs, policy.maxBackoffMs, nowMs),
        });
        summary.failed += 1;
        if (exhausted) {
          summary.permanentlyFailed += 1;
          await notifyPermanentEmailFailure({
            deliveryId: claim.record.id,
            workspaceId: claim.record.workspaceId,
            eventType: claim.record.eventType,
            attemptCount: currentAttempt,
            errorMessage: safeErr,
          });
        }
      }
    } catch (err: any) {
      const safeErr = sanitizeSmtpErrorMessage(err);
      const exhausted = currentAttempt >= policy.maxAttempts;
      await repo.updateBillingEmailDeliveryStatus(claim.record.id, {
        status: exhausted ? 'permanently_failed' : 'failed',
        smtpMessageAccepted: false,
        inboxDeliveryConfirmed: false,
        errorMessage: safeErr,
        nextRetryAt: exhausted
          ? null
          : computeNextRetryAt(currentAttempt, policy.baseBackoffMs, policy.maxBackoffMs, nowMs),
      });
      summary.failed += 1;
      if (exhausted) {
        summary.permanentlyFailed += 1;
        await notifyPermanentEmailFailure({
          deliveryId: claim.record.id,
          workspaceId: claim.record.workspaceId,
          eventType: claim.record.eventType,
          attemptCount: currentAttempt,
          errorMessage: safeErr,
        });
      }
    }
  }

  return summary;
}

export interface BillingEmailRetrySchedulerOptions extends RetryBillingEmailsOptions {
  intervalMs?: number;
  log?: (msg: string, meta?: Record<string, unknown>) => void;
  onError?: (errMessage: string) => void;
}

export interface BillingEmailRetrySchedulerHandle {
  stop: () => void;
  runOnce: () => Promise<RetryBillingEmailsSummary | null>;
}

export function startBillingEmailRetryScheduler(
  repo: DatabaseRepository,
  options: BillingEmailRetrySchedulerOptions = {}
): BillingEmailRetrySchedulerHandle {
  const rawInterval =
    options.intervalMs ?? Number.parseInt(process.env.BILLING_EMAIL_RETRY_INTERVAL_MS || '60000', 10);
  const intervalMs = Number.isFinite(rawInterval) && rawInterval >= 1000 ? rawInterval : 60_000;
  let inFlight = false;
  let stopped = false;

  const runOnce = async (): Promise<RetryBillingEmailsSummary | null> => {
    if (inFlight || stopped) {
      return null;
    }
    inFlight = true;
    try {
      const summary = await retryFailedBillingEmails(repo, options);
      if (summary.scanned > 0 || summary.retried > 0 || summary.permanentlyFailed > 0) {
        const logFn =
          options.log ||
          ((msg: string, meta?: Record<string, unknown>) => console.log(msg, meta));
        logFn('[AIXSHOP Billing Email Retry]', {
          scanned: summary.scanned,
          retried: summary.retried,
          sent: summary.sent,
          failed: summary.failed,
          permanentlyFailed: summary.permanentlyFailed,
          skippedContended: summary.skippedContended,
        });
      }
      return summary;
    } catch (err) {
      const safeMsg = sanitizeSmtpErrorMessage(err);
      if (options.onError) {
        options.onError(safeMsg);
      } else {
        console.error('[AIXSHOP Billing Email Retry] Sweep error:', safeMsg);
      }
      return null;
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    runOnce,
  };
}
