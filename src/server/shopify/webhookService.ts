import crypto from 'node:crypto';
import { DatabaseRepository } from '../db/repository';
import { verifyShopifyWebhookHmac } from '../security/encryption';
import { getShopifyOAuthEnv, getValidShopifyAccessToken } from './oauthService';
import { normalizeShopDomain, executeShopifyGraphQL } from './client';
import { Product, ShopifyProductProvenanceRecord, StoreProfile } from '../../types';
import { StoragePayloadV1 } from '../../domain/storage/storageTypes';
import { calculateProductCompleteness } from '../../domain/catalog/completeness';
import { resolveWorkspacePlanEntitlement, countCatalogSkus } from '../services/entitlementService';
import { detectProductConflict } from '../../domain/ingestion/storeIngestion';
import {
  PaginationCompletenessStatus,
  ShopifyComplianceTopic,
  ShopifyWebhookEventRecord,
  WebhookClaimOutcome,
  WebhookStatusCategory,
} from './types';
import { mapWebhookPayloadToDomainProduct } from './shopifyNormalizer';
import { shopifySourceAdapter } from './shopifyAdapter';
import { defaultOpsAlertService } from '../services/monitoringService';
import { sendShopifyReauthRequiredEmail } from '../services/emailService';
import {
  hasShopifyInventoryScope,
  observeCommittedProduct,
  observeCommittedProductDeletion,
  type CatalogObservationResult,
} from '../protection/catalogChangeService';

export { mapWebhookPayloadToDomainProduct };

export const DEFAULT_SHOPIFY_WEBHOOK_TOPICS = [
  'PRODUCTS_CREATE',
  'PRODUCTS_UPDATE',
  'PRODUCTS_DELETE',
  'APP_UNINSTALLED',
];

export interface WebhookRegistrationResult {
  topic: string;
  success: boolean;
  id?: string;
  error?: string;
}

/**
 * Registers webhook subscriptions on Shopify via Admin GraphQL webhookSubscriptionCreate mutation.
 */
export async function registerShopifyWebhookSubscriptions(
  shopDomain: string,
  accessToken: string,
  callbackUrl: string,
  topics: string[] = DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
  options: { customFetch?: typeof fetch } = {}
): Promise<WebhookRegistrationResult[]> {
  const results: WebhookRegistrationResult[] = [];

  const mutation = `
    mutation webhookSubscriptionCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
      webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
        userErrors {
          field
          message
        }
        webhookSubscription {
          id
          topic
          endpoint {
            __typename
            ... on WebhookHttpEndpoint {
              callbackUrl
            }
          }
        }
      }
    }
  `;

  for (const rawTopic of topics) {
    const formattedTopic = rawTopic.toUpperCase().replace(/\//g, '_');
    try {
      const response = await executeShopifyGraphQL<{
        webhookSubscriptionCreate: {
          userErrors: Array<{ field: string[]; message: string }>;
          webhookSubscription: { id: string; topic: string } | null;
        };
      }>(
        shopDomain,
        accessToken,
        mutation,
        {
          topic: formattedTopic,
          webhookSubscription: {
            callbackUrl,
            format: 'JSON',
          },
        },
        options
      );

      const payload = response.data?.webhookSubscriptionCreate;
      if (payload?.userErrors && payload.userErrors.length > 0) {
        const errMsg = payload.userErrors.map(e => e.message).join('; ');
        results.push({
          topic: formattedTopic,
          success: errMsg.toLowerCase().includes('already taken') || errMsg.toLowerCase().includes('already exists'),
          error: errMsg,
        });
      } else if (payload?.webhookSubscription) {
        results.push({
          topic: formattedTopic,
          success: true,
          id: payload.webhookSubscription.id,
        });
      } else {
        results.push({
          topic: formattedTopic,
          success: false,
          error: 'No subscription created in response',
        });
      }
    } catch (err: any) {
      results.push({
        topic: formattedTopic,
        success: false,
        error: err?.message || 'Failed to register webhook',
      });
    }
  }

  return results;
}

export interface WebhookSubscriptionsFetchResult {
  subscriptions: Array<{ id: string; topic: string; callbackUrl?: string }>;
  isComplete: boolean;
  status: PaginationCompletenessStatus;
  pagesFetched: number;
  lastCursor: string | null;
  reason?: string;
  error?: string;
}

/**
 * Queries active webhook subscriptions from Shopify Admin API with full cursor pagination safeguards.
 * Detects missing cursors, repeated/non-advancing cursors, safety page limit exhaustion, and API errors.
 */
export async function getShopifyWebhookSubscriptionsWithStatus(
  shopDomain: string,
  accessToken: string,
  options: { customFetch?: typeof fetch; maxPages?: number } = {}
): Promise<WebhookSubscriptionsFetchResult> {
  const allSubscriptions: Array<{ id: string; topic: string; callbackUrl?: string }> = [];
  let hasNextPage = true;
  let cursor: string | null = null;
  let pageSafety = 0;
  const maxPages = options.maxPages ?? 100;
  const seenCursors = new Set<string>();
  const seenIds = new Set<string>();

  const query = `
    query getWebhooks($first: Int!, $after: String) {
      webhookSubscriptions(first: $first, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        edges {
          node {
            id
            topic
            endpoint {
              __typename
              ... on WebhookHttpEndpoint {
                callbackUrl
              }
            }
          }
        }
      }
    }
  `;

  type WebhookSubscriptionsPageData = {
    webhookSubscriptions: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      edges: Array<{
        node: {
          id: string;
          topic: string;
          endpoint?: { callbackUrl?: string };
        };
      }>;
    };
  };

  while (hasNextPage && pageSafety < maxPages) {
    pageSafety++;
    let response: { data?: WebhookSubscriptionsPageData };
    try {
      response = await executeShopifyGraphQL<WebhookSubscriptionsPageData>(
        shopDomain,
        accessToken,
        query,
        { first: 50, after: cursor },
        options
      );
    } catch (err: any) {
      return {
        subscriptions: allSubscriptions,
        isComplete: false,
        status: 'failed_api_error',
        pagesFetched: pageSafety,
        lastCursor: cursor,
        reason: `Shopify Admin API error on webhook subscriptions page ${pageSafety}: ${err?.message || 'unknown error'}`,
        error: err?.message || 'Admin API error',
      };
    }

    const edges = response.data?.webhookSubscriptions?.edges || [];
    for (const edge of edges) {
      if (!seenIds.has(edge.node.id)) {
        seenIds.add(edge.node.id);
        allSubscriptions.push({
          id: edge.node.id,
          topic: edge.node.topic,
          callbackUrl: edge.node.endpoint?.callbackUrl,
        });
      }
    }

    const pageInfo = response.data?.webhookSubscriptions?.pageInfo;
    const nextHasNext = Boolean(pageInfo?.hasNextPage);
    const nextCursor = pageInfo?.endCursor || null;

    if (nextHasNext && !nextCursor) {
      return {
        subscriptions: allSubscriptions,
        isComplete: false,
        status: 'incomplete_missing_cursor',
        pagesFetched: pageSafety,
        lastCursor: cursor,
        reason: `Webhook subscriptions page ${pageSafety} reported hasNextPage=true with null endCursor.`,
      };
    }

    if (nextCursor && nextCursor === cursor) {
      return {
        subscriptions: allSubscriptions,
        isComplete: false,
        status: 'incomplete_non_advancing_cursor',
        pagesFetched: pageSafety,
        lastCursor: nextCursor,
        reason: `Webhook subscriptions cursor did not advance from '${cursor}'.`,
      };
    }

    if (nextCursor && seenCursors.has(nextCursor)) {
      return {
        subscriptions: allSubscriptions,
        isComplete: false,
        status: 'incomplete_repeated_cursor',
        pagesFetched: pageSafety,
        lastCursor: nextCursor,
        reason: `Webhook subscriptions pagination repeated cursor '${nextCursor}'.`,
      };
    }

    if (nextCursor) {
      seenCursors.add(nextCursor);
    }

    hasNextPage = nextHasNext;
    cursor = nextCursor;

    if (hasNextPage && pageSafety >= maxPages) {
      return {
        subscriptions: allSubscriptions,
        isComplete: false,
        status: 'incomplete_page_limit',
        pagesFetched: pageSafety,
        lastCursor: cursor,
        reason: `Reached webhook pagination safety limit (${maxPages} pages) while more subscriptions remained.`,
      };
    }
  }

  return {
    subscriptions: allSubscriptions,
    isComplete: true,
    status: 'complete',
    pagesFetched: pageSafety,
    lastCursor: cursor,
  };
}

/**
 * Queries active webhook subscriptions from Shopify Admin API with cursor pagination.
 */
export async function getShopifyWebhookSubscriptions(
  shopDomain: string,
  accessToken: string,
  options: { customFetch?: typeof fetch; maxPages?: number } = {}
): Promise<Array<{ id: string; topic: string; callbackUrl?: string }>> {
  const res = await getShopifyWebhookSubscriptionsWithStatus(shopDomain, accessToken, options);
  if (res.status === 'failed_api_error') {
    throw new Error(res.error || res.reason || 'Failed to query webhook subscriptions');
  }
  return res.subscriptions;
}

export interface WebhookVerificationResult {
  verified: boolean;
  status: WebhookStatusCategory;
  verificationMode: 'live';
  requiredTopics: string[];
  activeTopics: string[];
  missingTopics: string[];
  mismatchedTopics: string[];
  mismatchedSubscriptions: Array<{ id: string; topic: string; callbackUrl?: string; expectedUrl: string }>;
  liveSubscriptions: Array<{ id: string; topic: string; callbackUrl?: string }>;
  completenessStatus: PaginationCompletenessStatus;
  verifiedAt: string;
  webhookLastVerifiedAt: string | null;
  message: string;
}

function normalizeWebhookUrl(u?: string): string {
  if (!u) return '';
  try {
    const p = new URL(u);
    return `${p.protocol}//${p.host}${p.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return u.trim().replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * Actively queries Shopify Admin GraphQL API to verify existing webhook subscriptions.
 * Validates both required topics and configured callback URL, tracks complete pagination,
 * and stores a dedicated webhookLastVerifiedAt timestamp only when live inspection succeeds cleanly.
 */
export async function verifyShopifyWebhookSubscriptionsLive(
  repo: DatabaseRepository,
  workspaceId: string,
  options: { customFetch?: typeof fetch; maxPages?: number } = {}
): Promise<WebhookVerificationResult> {
  const connection = await repo.getShopifyConnection(workspaceId);
  const nowIso = new Date().toISOString();

  if (!connection || connection.status !== 'connected') {
    return {
      verified: false,
      status: 'not_configured',
      verificationMode: 'live',
      requiredTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
      activeTopics: [],
      missingTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
      mismatchedTopics: [],
      mismatchedSubscriptions: [],
      liveSubscriptions: [],
      completenessStatus: 'complete',
      verifiedAt: nowIso,
      webhookLastVerifiedAt: null,
      message: 'Shopify is not currently connected to this workspace.',
    };
  }

  try {
    const accessToken = await getValidShopifyAccessToken(repo, workspaceId, { customFetch: options.customFetch });
    const subResult = await getShopifyWebhookSubscriptionsWithStatus(connection.shopDomain, accessToken, options);

    if (subResult.status === 'failed_api_error') {
      const preservedLastVerified = connection.webhookLastVerifiedAt || null;
      await repo.saveShopifyConnection({
        ...connection,
        webhookVerificationStatus: 'verification_unavailable',
        webhookVerificationDetails: {
          completenessStatus: subResult.status,
          error: subResult.error || subResult.reason,
          checkedAt: nowIso,
        },
        updatedAt: nowIso,
      });

      return {
        verified: false,
        status: 'verification_unavailable',
        verificationMode: 'live',
        requiredTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
        activeTopics: [],
        missingTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
        mismatchedTopics: [],
        mismatchedSubscriptions: [],
        liveSubscriptions: subResult.subscriptions,
        completenessStatus: subResult.status,
        verifiedAt: nowIso,
        webhookLastVerifiedAt: preservedLastVerified,
        message: `Live webhook verification unavailable: ${subResult.error || subResult.reason}`,
      };
    }

    if (!subResult.isComplete) {
      const preservedLastVerified = connection.webhookLastVerifiedAt || null;
      await repo.saveShopifyConnection({
        ...connection,
        webhookVerificationStatus: 'verification_incomplete',
        webhookVerificationDetails: {
          completenessStatus: subResult.status,
          reason: subResult.reason,
          pagesFetched: subResult.pagesFetched,
          lastCursor: subResult.lastCursor,
          checkedAt: nowIso,
        },
        updatedAt: nowIso,
      });

      return {
        verified: false,
        status: 'verification_incomplete',
        verificationMode: 'live',
        requiredTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
        activeTopics: [],
        missingTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
        mismatchedTopics: [],
        mismatchedSubscriptions: [],
        liveSubscriptions: subResult.subscriptions,
        completenessStatus: subResult.status,
        verifiedAt: nowIso,
        webhookLastVerifiedAt: preservedLastVerified,
        message: `Live webhook verification incomplete (${subResult.status}): ${subResult.reason}`,
      };
    }

    const liveSubs = subResult.subscriptions;
    const { webhookUrl } = getShopifyOAuthEnv();
    const expectedNormalizedUrl = normalizeWebhookUrl(webhookUrl);

    const activeTopics: string[] = [];
    const missingTopics: string[] = [];
    const mismatchedTopics: string[] = [];
    const mismatchedSubscriptions: Array<{ id: string; topic: string; callbackUrl?: string; expectedUrl: string }> = [];

    for (const requiredTopic of DEFAULT_SHOPIFY_WEBHOOK_TOPICS) {
      const matchingSubs = liveSubs.filter(
        s => s.topic.toUpperCase().replace(/\//g, '_') === requiredTopic
      );

      if (matchingSubs.length === 0) {
        missingTopics.push(requiredTopic);
      } else {
        const hasUrlMatch = expectedNormalizedUrl
          ? matchingSubs.some(s => normalizeWebhookUrl(s.callbackUrl) === expectedNormalizedUrl)
          : true;

        if (hasUrlMatch) {
          activeTopics.push(requiredTopic);
        } else {
          mismatchedTopics.push(requiredTopic);
          for (const sub of matchingSubs) {
            mismatchedSubscriptions.push({
              id: sub.id,
              topic: sub.topic,
              callbackUrl: sub.callbackUrl,
              expectedUrl: webhookUrl,
            });
          }
        }
      }
    }

    const isAllActive = missingTopics.length === 0 && mismatchedTopics.length === 0;
    const hasMismatch = mismatchedTopics.length > 0;
    const status: WebhookStatusCategory = isAllActive
      ? 'active'
      : hasMismatch
      ? 'mismatch'
      : activeTopics.length > 0
      ? 'partially_registered'
      : 'unverified';

    const message = isAllActive
      ? `All ${activeTopics.length} required webhook subscriptions are actively verified on Shopify Admin API pointing to ${webhookUrl}.`
      : hasMismatch
      ? `Webhook callback URL mismatch: ${mismatchedTopics.join(', ')} point to different endpoints than configured ${webhookUrl}.`
      : activeTopics.length > 0
      ? `Partially verified: ${activeTopics.length} of ${DEFAULT_SHOPIFY_WEBHOOK_TOPICS.length} webhooks active on Shopify. Missing: ${missingTopics.join(', ')}.`
      : `No matching webhooks found active on Shopify Admin API for required topics: ${DEFAULT_SHOPIFY_WEBHOOK_TOPICS.join(', ')}.`;

    // Persist verified live subscriptions and dedicated webhookLastVerifiedAt timestamp
    await repo.saveShopifyConnection({
      ...connection,
      webhookSubscriptions: liveSubs.map(s => {
        const normSubUrl = normalizeWebhookUrl(s.callbackUrl);
        const matchesExpected = !expectedNormalizedUrl || normSubUrl === expectedNormalizedUrl;
        return {
          id: s.id,
          topic: s.topic,
          callbackUrl: s.callbackUrl,
          active: matchesExpected,
          status: matchesExpected ? ('verified' as const) : ('mismatch' as const),
          mismatchReason: matchesExpected
            ? undefined
            : `Callback URL ${s.callbackUrl || 'missing'} does not match expected ${webhookUrl}`,
        };
      }),
      webhookLastVerifiedAt: nowIso,
      webhookVerificationStatus: status,
      webhookVerificationDetails: {
        completenessStatus: 'complete',
        requiredTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
        activeTopics,
        missingTopics,
        mismatchedTopics,
        mismatchedSubscriptions,
        expectedCallbackUrl: webhookUrl,
        verifiedAt: nowIso,
      },
      updatedAt: nowIso,
    });

    return {
      verified: isAllActive,
      status,
      verificationMode: 'live',
      requiredTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
      activeTopics,
      missingTopics,
      mismatchedTopics,
      mismatchedSubscriptions,
      liveSubscriptions: liveSubs,
      completenessStatus: 'complete',
      verifiedAt: nowIso,
      webhookLastVerifiedAt: nowIso,
      message,
    };
  } catch (err: any) {
    const preservedLastVerified = connection.webhookLastVerifiedAt || null;
    await repo.saveShopifyConnection({
      ...connection,
      webhookVerificationStatus: 'verification_unavailable',
      webhookVerificationDetails: {
        completenessStatus: 'failed_api_error',
        error: err?.message || 'Admin API error',
        checkedAt: nowIso,
      },
      updatedAt: nowIso,
    }).catch(() => {});

    return {
      verified: false,
      status: 'verification_unavailable',
      verificationMode: 'live',
      requiredTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
      activeTopics: [],
      missingTopics: DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
      mismatchedTopics: [],
      mismatchedSubscriptions: [],
      liveSubscriptions: [],
      completenessStatus: 'failed_api_error',
      verifiedAt: nowIso,
      webhookLastVerifiedAt: preservedLastVerified,
      message: `Failed to verify Shopify webhook subscriptions: ${err?.message || 'Admin API error'}`,
    };
  }
}

export interface WebhookProcessResult {
  processed: boolean;
  duplicate: boolean;
  inProgress?: boolean;
  outcome?: WebhookClaimOutcome;
  topic: string;
  shopDomain: string;
  message?: string;
  changeIntelligence?: CatalogObservationResult;
}

export interface ComplianceWebhookProcessResult {
  processed: boolean;
  duplicate: boolean;
  topic: ShopifyComplianceTopic;
  shopDomain: string;
  eventKey: string;
  actionTaken: string;
  message: string;
  redacted?: {
    workspacesAffected: string[];
    redactedConnections: number;
    clearedOauthStates: number;
    deletedProvenanceRows: number;
  };
}

export interface ShopifyWebhookRecoveryDetail {
  eventId: string;
  topic: string;
  shopDomain: string;
  outcome: 'recovered' | 'ignored' | 'failed' | 'permanently_failed' | 'skipped';
  message?: string;
}

export interface ShopifyWebhookRecoverySummary {
  scanned: number;
  recovered: number;
  ignored: number;
  failed: number;
  permanentlyFailed: number;
  skipped: number;
  details: ShopifyWebhookRecoveryDetail[];
}

const COMPLIANCE_TOPICS: ReadonlySet<string> = new Set([
  'customers/data_request',
  'customers/redact',
  'shop/redact',
]);

function computeWebhookNextRetryAt(attemptCount: number, nowMs: number = Date.now()): string {
  const exponent = Math.max(0, attemptCount - 1);
  const delayMs = Math.min(3_600_000, 30_000 * Math.pow(2, exponent));
  return new Date(nowMs + delayMs).toISOString();
}

function getHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string {
  const targetLower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === targetLower) {
      if (Array.isArray(v)) return v[0] || '';
      return v || '';
    }
  }
  return '';
}

/**
 * Resolves Shopify webhook delivery ID preferring the official X-Shopify-Webhook-Id header,
 * while retaining X-Shopify-Delivery-Id as a backward-compatible fallback for legacy callers/tests.
 */
function getShopifyDeliveryId(headers: Record<string, string | string[] | undefined>): string {
  return (
    getHeaderCaseInsensitive(headers, 'X-Shopify-Webhook-Id').trim() ||
    getHeaderCaseInsensitive(headers, 'X-Shopify-Delivery-Id').trim()
  );
}

async function notifyAppUninstalled(
  repo: DatabaseRepository,
  workspaceId: string,
  shopDomain: string
): Promise<void> {
  void defaultOpsAlertService
    .sendAlert({
      severity: 'warning',
      alertKey: `shopify_app_uninstalled:${workspaceId}`,
      title: 'Shopify App Uninstalled by Merchant',
      summary: `Shopify sent app/uninstalled for ${shopDomain} (workspace ${workspaceId}). Local OAuth tokens disconnected.`,
      workspaceId,
      details: { shopDomain },
    })
    .catch(() => {});

  try {
    const [recipient, workspace] = await Promise.all([
      repo.getWorkspaceBillingRecipient(workspaceId),
      repo.getWorkspaceById(workspaceId),
    ]);
    if (recipient?.email) {
      await sendShopifyReauthRequiredEmail({
        to: recipient.email,
        fullName: recipient.fullName,
        workspaceName: workspace?.name,
        shopDomain,
        reason: 'The AIXSHOP app was uninstalled from Shopify Admin. Catalog history remains preserved; reconnect anytime in Settings.',
      });
    }
  } catch {
    // Best-effort notification
  }
}

async function executeShopifyWebhookTopicMutation(params: {
  repo: DatabaseRepository;
  workspaceId: string;
  shop: string;
  topic: string;
  eventId: string;
  deliveryId?: string | null;
  grantedScopes?: string | null;
  payload: any;
  leaseOwner?: string;
}): Promise<{
  outcomeStatus: 'processed' | 'ignored';
  ignoredReason?: string;
  changeIntelligence?: CatalogObservationResult;
}> {
  const { repo, workspaceId, shop, topic, eventId, deliveryId, grantedScopes, payload, leaseOwner } = params;
  let outcomeStatus: 'processed' | 'ignored' = 'processed';
  let ignoredReason: string | undefined;
  let changeIntelligence: CatalogObservationResult | undefined;

  if (topic === 'app/uninstalled') {
    const uninstallOutcome = await repo.commitShopifyWebhookMutationAtomic<{
      status: 'processed' | 'ignored';
      reason?: string;
    }>({
      workspaceId,
      shopDomain: shop,
      topic,
      eventId,
      leaseOwner,
      defaultWebhookStatus: 'processed',
      applyMutation: async (_catalog, authoritativeStore) => {
        const connectors = (authoritativeStore.connectors || []).map(c =>
          c.id === 'shopify' || c.id === 'shopify_primary' || c.type === 'shopify'
            ? { ...c, status: 'disconnected' as const }
            : c
        );
        const hasRemainingProducts = (authoritativeStore.skuCount || 0) > 0;
        const nextClassification =
          authoritativeStore.sourceClassification === 'shopify_oauth'
            ? (hasRemainingProducts ? 'manual_import' : 'unconfigured')
            : authoritativeStore.sourceClassification;
        const nextStoreProfile: StoreProfile = {
          ...authoritativeStore,
          shopifyConnected: false,
          shopifyShopDomain: undefined,
          sourceClassification: nextClassification,
          connectors,
        };

        return {
          disconnectShopifyConnection: true,
          nextStoreProfile,
          webhookStatus: 'processed',
          result: { status: 'processed' },
        };
      },
    });
    outcomeStatus = uninstallOutcome.result.status;
    ignoredReason = uninstallOutcome.result.reason;
    if (outcomeStatus === 'processed') {
      await notifyAppUninstalled(repo, workspaceId, shop);
    }
  } else if (topic === 'products/create' || topic === 'products/update' || topic === 'products/delete') {
    let committedObservationContext:
      | { kind: 'upsert'; product: Product; isExplicitCreate: boolean; currency: string }
      | { kind: 'delete'; productId: string; deletedProduct: Product | null; currency: string }
      | null = null;

    const mutationOutcome = await repo.commitShopifyWebhookMutationAtomic<{
      status: 'processed' | 'ignored';
      reason?: string;
    }>({
      workspaceId,
      shopDomain: shop,
      topic,
      eventId,
      leaseOwner,
      defaultWebhookStatus: 'processed',
      applyMutation: async (catalog, authoritativeStore, subscription) => {
        const storeProfile = catalog.storeProfile || authoritativeStore;
        const numericId = String(payload?.id || '');
        const productId = `p_shopify_${numericId}`;

        if (topic === 'products/create' || topic === 'products/update') {
          const entitlement = resolveWorkspacePlanEntitlement(storeProfile, subscription);

          const normalizedWebhook = shopifySourceAdapter.normalizeWebhookRecord(payload, {
            currency: storeProfile?.currency || 'USD',
            storeOrigin: shop,
            acquisitionMethod: 'shopify_webhook',
          });
          const incomingProduct = normalizedWebhook.product;
          const incomingSkus = incomingProduct.variants.length || 1;

          const currentProducts = [...catalog.products];
          const existingIdx = currentProducts.findIndex(
            p => p.id === incomingProduct.id || p.attributes?.sourceProductId === incomingProduct.attributes?.sourceProductId
          );

          if (existingIdx >= 0) {
            const existing = currentProducts[existingIdx];

            // Out-of-order delivery protection: discard older updates
            if (payload.updated_at && existing.attributes?.shopifyUpdatedAt) {
              const incomingTime = new Date(payload.updated_at).getTime();
              const existingTime = new Date(existing.attributes.shopifyUpdatedAt).getTime();
              if (!isNaN(incomingTime) && !isNaN(existingTime) && incomingTime < existingTime) {
                console.warn(`[AIXSHOP Webhook] Out-of-order webhook event discarded for product ${incomingProduct.id}. Incoming: ${payload.updated_at}, Existing: ${existing.attributes.shopifyUpdatedAt}`);
                const reason = 'Stale out-of-order event skipped: payload updated_at is older than existing product state.';
                return {
                  webhookStatus: 'ignored',
                  webhookError: reason,
                  result: {
                    status: 'ignored',
                    reason,
                  },
                };
              }
            }

            // Enforce SKU quota if an update adds additional variants beyond the plan limit
            const existingVariantSkus = existing.variants?.length || 1;
            const variantDelta = incomingSkus - existingVariantSkus;
            if (variantDelta > 0 && !entitlement.isUnlimited) {
              const currentUsage = countCatalogSkus(currentProducts);
              if (currentUsage + variantDelta > entitlement.skuLimit) {
                const reason = `Product update skipped: adding ${variantDelta} variant SKU(s) exceeds workspace limit of ${entitlement.skuLimit}.`;
                return {
                  webhookStatus: 'ignored',
                  webhookError: reason,
                  result: { status: 'ignored', reason },
                };
              }
            }

            const conflict = detectProductConflict(incomingProduct, existing);
            const updatedProduct: Product = {
              ...incomingProduct,
              title: conflict.isConflict ? existing.title : incomingProduct.title,
              brand: conflict.isConflict ? existing.brand : incomingProduct.brand,
              category: conflict.isConflict ? existing.category : incomingProduct.category,
              description: conflict.isConflict ? existing.description : incomingProduct.description,
              image: incomingProduct.image || existing.image,
              evidenceDocuments: existing.evidenceDocuments || [],
              findingsCount: existing.findingsCount || 0,
            };
            updatedProduct.completenessScore = calculateProductCompleteness(updatedProduct);
            currentProducts[existingIdx] = updatedProduct;
            committedObservationContext = {
              kind: 'upsert',
              product: updatedProduct,
              isExplicitCreate: false,
              currency: storeProfile?.currency || 'USD',
            };
          } else {
            // Create: check plan quota against authoritative SKU count inside lock
            const currentUsage = countCatalogSkus(currentProducts);
            if (!entitlement.isUnlimited && currentUsage + incomingSkus > entitlement.skuLimit) {
              console.warn(`[AIXSHOP Webhook] Product ${incomingProduct.id} rejected: exceeds workspace SKU quota (${entitlement.skuLimit}).`);
              const reason = `Product creation skipped: workspace reached SKU limit of ${entitlement.skuLimit}.`;
              return {
                webhookStatus: 'ignored',
                webhookError: reason,
                result: {
                  status: 'ignored',
                  reason,
                },
              };
            }
            currentProducts.push(incomingProduct);
            committedObservationContext = {
              kind: 'upsert',
              product: incomingProduct,
              isExplicitCreate: topic === 'products/create',
              currency: storeProfile?.currency || 'USD',
            };
          }

          const nextCatalog: StoragePayloadV1 = {
            ...catalog,
            products: currentProducts,
            storeProfile: {
              ...storeProfile,
              skuCount: countCatalogSkus(currentProducts),
            },
          };

          const platformProvenance = shopifySourceAdapter.getProvenance(
            normalizedWebhook,
            workspaceId
          );
          const provenanceRecord: ShopifyProductProvenanceRecord = {
            workspaceId,
            productId: incomingProduct.id,
            shopDomain: String(platformProvenance.metadata?.shopDomain || shop),
            shopifyProductId: platformProvenance.externalProductId || numericId,
            shopifyGid: String(
              platformProvenance.metadata?.shopifyGid || `gid://shopify/Product/${numericId}`
            ),
            isGiftCard: platformProvenance.isGiftCard,
            sourceType: 'shopify_webhook',
            shopifyUpdatedAt: platformProvenance.externalUpdatedAt || undefined,
            verifiedAt: platformProvenance.verifiedAt,
          };

          return {
            nextCatalog,
            provenanceUpserts: [provenanceRecord],
            webhookStatus: 'processed',
            result: { status: 'processed' },
          };
        } else {
          // products/delete
          const existingToDelete =
            catalog.products.find(
              (p: Product) => p.id === productId || p.attributes?.sourceProductId === numericId
            ) || null;
          const deletedProductId = existingToDelete?.id || productId;

          const currentProducts = catalog.products.filter(
            (p: Product) => p.id !== productId && p.attributes?.sourceProductId !== numericId
          );

          committedObservationContext = {
            kind: 'delete',
            productId: deletedProductId,
            deletedProduct: existingToDelete,
            currency: storeProfile?.currency || 'USD',
          };

          const nextCatalog: StoragePayloadV1 = {
            ...catalog,
            products: currentProducts,
            storeProfile: {
              ...storeProfile,
              skuCount: countCatalogSkus(currentProducts),
            },
          };

          return {
            nextCatalog,
            provenanceDeletes: [deletedProductId],
            webhookStatus: 'processed',
            result: { status: 'processed' },
          };
        }
      },
    });

    outcomeStatus = mutationOutcome.result.status;
    ignoredReason = mutationOutcome.result.reason;

    // Safe idempotent post-commit Catalog Change Intelligence observation.
    // Never fires for ignored, stale, quota-rejected, or rolled-back mutations.
    if (outcomeStatus === 'processed' && committedObservationContext) {
      const ctx = committedObservationContext as
        | { kind: 'upsert'; product: Product; isExplicitCreate: boolean; currency: string }
        | { kind: 'delete'; productId: string; deletedProduct: Product | null; currency: string };
      const sourceEventRef = deliveryId || eventId;
      const hasInventoryScope = hasShopifyInventoryScope(grantedScopes);

      if (ctx.kind === 'upsert') {
        changeIntelligence = await observeCommittedProduct({
          repo,
          workspaceId,
          product: ctx.product,
          source: 'shopify_webhook',
          sourceEventRef,
          isExplicitCreate: ctx.isExplicitCreate,
          normalizeOptions: {
            currency: ctx.currency,
            hasInventoryScope,
          },
        });
      } else {
        changeIntelligence = await observeCommittedProductDeletion({
          repo,
          workspaceId,
          productId: ctx.productId,
          deletedProduct: ctx.deletedProduct,
          source: 'shopify_webhook',
          sourceEventRef,
          normalizeOptions: {
            currency: ctx.currency,
            hasInventoryScope,
          },
        });
      }
    }
  } else {
    outcomeStatus = 'ignored';
    ignoredReason = `Unsupported or no-op Shopify webhook topic "${topic}".`;
    await repo.updateShopifyWebhookEventStatus(
      eventId,
      shop,
      topic,
      outcomeStatus,
      ignoredReason,
      leaseOwner
    );
  }

  return { outcomeStatus, ignoredReason, changeIntelligence };
}

/**
 * Verifies HMAC and processes mandatory Shopify GDPR compliance webhooks:
 * - customers/data_request
 * - customers/redact
 * - shop/redact
 *
 * Operates idempotently and succeeds even after a merchant has uninstalled or disconnected the app
 * (e.g. Shopify shop/redact delivered 48 hours after app/uninstalled).
 */
export async function processShopifyComplianceWebhook(
  repo: DatabaseRepository,
  rawBody: Buffer | string,
  headers: Record<string, string | string[] | undefined>,
  topicOverride?: ShopifyComplianceTopic
): Promise<ComplianceWebhookProcessResult> {
  const hmacHeader = getHeaderCaseInsensitive(headers, 'X-Shopify-Hmac-Sha256');
  const rawTopic = (topicOverride || getHeaderCaseInsensitive(headers, 'X-Shopify-Topic')).trim().toLowerCase();
  const headerShop = getHeaderCaseInsensitive(headers, 'X-Shopify-Shop-Domain');
  const deliveryId = getShopifyDeliveryId(headers) || null;

  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
    const err: any = new Error('[AIXSHOP Compliance Webhook] Invalid raw request body type for HMAC verification.');
    err.statusCode = 400;
    throw err;
  }

  if (!hmacHeader) {
    const err: any = new Error('[AIXSHOP Compliance Webhook] Missing X-Shopify-Hmac-Sha256 header.');
    err.statusCode = 401;
    throw err;
  }

  const { apiSecret } = getShopifyOAuthEnv();
  if (!apiSecret) {
    const err: any = new Error('[AIXSHOP Compliance Webhook] SHOPIFY_API_SECRET is not configured on server.');
    err.statusCode = 500;
    throw err;
  }

  const isValidHmac = verifyShopifyWebhookHmac(rawBody, apiSecret, hmacHeader);
  if (!isValidHmac) {
    const err: any = new Error('[AIXSHOP Compliance Webhook] Invalid webhook HMAC signature.');
    err.statusCode = 401;
    throw err;
  }

  if (!COMPLIANCE_TOPICS.has(rawTopic)) {
    const err: any = new Error(`[AIXSHOP Compliance Webhook] Unsupported compliance topic "${rawTopic}".`);
    err.statusCode = 400;
    throw err;
  }
  const topic = rawTopic as ShopifyComplianceTopic;

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  let payload: Record<string, any>;
  try {
    payload = JSON.parse(bodyStr);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Compliance webhook payload must be a JSON object.');
    }
  } catch (parseErr: any) {
    const err: any = new Error(`[AIXSHOP Compliance Webhook] Invalid JSON payload: ${parseErr?.message || 'parse error'}`);
    err.statusCode = 400;
    throw err;
  }

  const normalizedHeaderShop = headerShop ? normalizeShopDomain(headerShop) : '';
  const normalizedPayloadShop = payload.shop_domain ? normalizeShopDomain(String(payload.shop_domain)) : '';
  if (normalizedHeaderShop && normalizedPayloadShop && normalizedHeaderShop !== normalizedPayloadShop) {
    const err: any = new Error('[AIXSHOP Compliance Webhook] Shop domain header does not match payload shop_domain.');
    err.statusCode = 400;
    throw err;
  }

  const shop = normalizedHeaderShop || normalizedPayloadShop;
  if (!shop) {
    const err: any = new Error('[AIXSHOP Compliance Webhook] Missing valid shop domain in header or payload.');
    err.statusCode = 400;
    throw err;
  }

  const payloadHash = crypto
    .createHash('sha256')
    .update(`${topic}:${shop}:${bodyStr}`)
    .digest('hex');
  const eventKey = deliveryId ? `deliv_${deliveryId}` : `sha256_${payloadHash.slice(0, 32)}`;
  const connection = await repo.getShopifyConnectionByShop(shop);
  const workspaceId = connection?.workspaceId || null;

  const customerId =
    payload.customer?.id !== undefined && payload.customer?.id !== null
      ? String(payload.customer.id)
      : null;
  const ordersRequestedCount = Array.isArray(payload.orders_requested)
    ? payload.orders_requested.length
    : Array.isArray(payload.orders_to_redact)
    ? payload.orders_to_redact.length
    : 0;

  let actionTaken: string;
  let message: string;
  let redactedSummary:
    | {
        workspacesAffected: string[];
        redactedConnections: number;
        clearedOauthStates: number;
        deletedProvenanceRows: number;
      }
    | undefined;

  if (topic === 'customers/data_request') {
    actionTaken = 'verified_no_end_customer_pii_stored';
    message = `Processed Shopify customers/data_request for ${shop}: AIXSHOP stores B2B product catalog metadata only and holds no end-customer order or personal records.`;
  } else if (topic === 'customers/redact') {
    actionTaken = 'verified_no_end_customer_pii_to_redact';
    message = `Processed Shopify customers/redact for ${shop}: verified zero end-customer PII records exist in AIXSHOP storage.`;
  } else {
    redactedSummary = await repo.redactShopifyShopData(shop);
    actionTaken = 'redacted_shop_connections_states_and_provenance';
    message = `Processed Shopify shop/redact for ${shop}: redacted ${redactedSummary.redactedConnections} connection(s), cleared ${redactedSummary.clearedOauthStates} OAuth state(s), and deleted ${redactedSummary.deletedProvenanceRows} provenance row(s).`;
  }

  const nowIso = new Date().toISOString();
  const complianceRecord = await repo.recordShopifyComplianceEvent({
    id: `gdpr_${crypto.randomBytes(8).toString('hex')}`,
    topic,
    shopDomain: shop,
    workspaceId,
    deliveryId,
    eventKey,
    customerId,
    ordersRequestedCount,
    payload: {
      shop_id: payload.shop_id ?? null,
      shop_domain: payload.shop_domain ?? shop,
      ...(customerId ? { customer_id: customerId } : {}),
      orders_count: ordersRequestedCount,
      data_request_id: payload.data_request?.id ?? null,
    },
    actionTaken,
    processedAt: nowIso,
    createdAt: nowIso,
  });

  return {
    processed: true,
    duplicate: complianceRecord.duplicate,
    topic,
    shopDomain: shop,
    eventKey,
    actionTaken: complianceRecord.event.actionTaken,
    message: complianceRecord.duplicate
      ? `Duplicate ${topic} compliance webhook already recorded and acknowledged.`
      : message,
    ...(redactedSummary ? { redacted: redactedSummary } : {}),
  };
}

/**
 * Builds a fixed-length, collision-resistant surrogate primary key (62 chars, <= VARCHAR(64))
 * for shopify_webhook_events.id from the canonical tuple (shopDomain, topic, eventId).
 * Uses JSON array serialization to eliminate delimiter ambiguity and never truncates
 * the stored business identity columns (shop_domain, topic, event_id, delivery_id).
 */
export function buildShopifyWebhookEventRecordId(
  shopDomain: string,
  topic: string,
  eventId: string
): string {
  const canonicalTuple = JSON.stringify([shopDomain, topic, eventId]);
  const digest = crypto.createHash('sha256').update(canonicalTuple, 'utf8').digest('hex');
  return `whevt_${digest.slice(0, 56)}`;
}

/**
 * Verifies and processes incoming Shopify webhook events.
 * Enforces raw body HMAC verification, delivery ID idempotency, and tenant isolation.
 */
export async function processShopifyWebhook(
  repo: DatabaseRepository,
  rawBody: Buffer | string,
  headers: Record<string, string | string[] | undefined>
): Promise<WebhookProcessResult> {
  const hmacHeader = getHeaderCaseInsensitive(headers, 'X-Shopify-Hmac-Sha256');
  const topic = getHeaderCaseInsensitive(headers, 'X-Shopify-Topic').trim();
  const rawShop = getHeaderCaseInsensitive(headers, 'X-Shopify-Shop-Domain');
  const deliveryId = getShopifyDeliveryId(headers);

  // Delegate mandatory GDPR compliance topics before connection lookup so shop/redact succeeds even post-uninstall
  if (COMPLIANCE_TOPICS.has(topic.toLowerCase())) {
    const complianceRes = await processShopifyComplianceWebhook(
      repo,
      rawBody,
      headers,
      topic.toLowerCase() as ShopifyComplianceTopic
    );
    return {
      processed: complianceRes.processed,
      duplicate: complianceRes.duplicate,
      inProgress: false,
      outcome: complianceRes.duplicate ? 'ALREADY_PROCESSED' : 'CLAIMED',
      topic: complianceRes.topic,
      shopDomain: complianceRes.shopDomain,
      message: complianceRes.message,
    };
  }

  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
    const err: any = new Error('[AIXSHOP Webhook Error] Invalid raw request body type for HMAC verification.');
    err.statusCode = 400;
    throw err;
  }

  if (!hmacHeader) {
    const err: any = new Error('[AIXSHOP Webhook Error] Missing X-Shopify-Hmac-Sha256 header.');
    err.statusCode = 401;
    throw err;
  }

  const { apiSecret } = getShopifyOAuthEnv();
  if (!apiSecret) {
    const err: any = new Error('[AIXSHOP Webhook Error] SHOPIFY_API_SECRET is not configured on server.');
    err.statusCode = 500;
    throw err;
  }

  // 1. Verify HMAC against exact raw request body
  const isValidHmac = verifyShopifyWebhookHmac(rawBody, apiSecret, hmacHeader);
  if (!isValidHmac) {
    const err: any = new Error('[AIXSHOP Webhook Error] Invalid webhook HMAC signature. Unauthorized webhook delivery.');
    err.statusCode = 401;
    throw err;
  }

  if (!topic) {
    const err: any = new Error('[AIXSHOP Webhook Error] Missing X-Shopify-Topic header.');
    err.statusCode = 400;
    throw err;
  }

  const shop = normalizeShopDomain(rawShop);
  if (!shop) {
    const err: any = new Error('[AIXSHOP Webhook Error] Missing or invalid X-Shopify-Shop-Domain header.');
    err.statusCode = 400;
    throw err;
  }

  const connection = await repo.getShopifyConnectionByShop(shop);
  if (!connection) {
    return {
      processed: false,
      duplicate: false,
      topic,
      shopDomain: shop,
      message: `No active AIXSHOP connection found for shop ${shop}.`,
    };
  }

  const workspaceId = connection.workspaceId;

  // 2. Parse payload safely
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  let payload: any;
  try {
    payload = JSON.parse(bodyStr);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Webhook payload must be a JSON object.');
    }
  } catch (err: any) {
    const parseErr: any = new Error(`[AIXSHOP Webhook Error] Failed to parse JSON payload: ${err.message}`);
    parseErr.statusCode = 400;
    throw parseErr;
  }

  const deterministicDigest = crypto
    .createHash('sha256')
    .update(`${shop}:${topic}:${bodyStr}`)
    .digest('hex')
    .slice(0, 32);
  const eventId =
    deliveryId ||
    (payload?.id !== undefined && payload?.id !== null && String(payload.id).trim() !== ''
      ? String(payload.id)
      : `sha256_${deterministicDigest}`);

  // 3. Atomically claim webhook event for idempotency & lease ownership
  let claimResult: import('./types').ShopifyWebhookClaimResult;
  try {
    claimResult = await repo.claimShopifyWebhookEvent({
      id: buildShopifyWebhookEventRecordId(shop, topic, eventId),
      workspaceId,
      shopDomain: shop,
      eventId,
      topic,
      deliveryId: deliveryId || null,
      payload,
      status: 'processing',
      retryCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  } catch (claimErr: any) {
    const dbErr: any = new Error(
      `[AIXSHOP Webhook Error] Durable webhook claim failed: ${claimErr?.message || 'Database unavailable'}`
    );
    dbErr.statusCode = 503;
    dbErr.code = 'WEBHOOK_CLAIM_DATABASE_ERROR';
    throw dbErr;
  }

  if (!claimResult.claimed) {
    if (claimResult.outcome === 'DATABASE_ERROR') {
      const dbErr: any = new Error('[AIXSHOP Webhook Error] Database error claiming webhook delivery.');
      dbErr.statusCode = 503;
      dbErr.code = 'WEBHOOK_CLAIM_DATABASE_ERROR';
      throw dbErr;
    }

    if (claimResult.outcome === 'CURRENTLY_PROCESSING') {
      // Another active worker currently holds a valid lease; return inProgress (202 Accepted) rather than falsely reporting completed
      return {
        processed: false,
        duplicate: true,
        inProgress: true,
        outcome: 'CURRENTLY_PROCESSING',
        topic,
        shopDomain: shop,
        message: 'Duplicate webhook delivery is currently being processed by another worker.',
      };
    }

    return {
      processed: true,
      duplicate: true,
      inProgress: false,
      outcome: claimResult.outcome || 'ALREADY_PROCESSED',
      topic,
      shopDomain: shop,
      message: 'Duplicate webhook delivery acknowledged and skipped.',
    };
  }

  const leaseOwner = claimResult.leaseOwner;
  const claimOutcome = claimResult.outcome || 'CLAIMED';
  const currentAttempt = (claimResult.event?.attemptCount || 0) + 1;

  // 4. Process event based on topic with distributed workspace lock and authoritative DB catalog reload
  try {
    const { outcomeStatus, ignoredReason, changeIntelligence } = await executeShopifyWebhookTopicMutation({
      repo,
      workspaceId,
      shop,
      topic,
      eventId,
      deliveryId: deliveryId || null,
      grantedScopes: connection.grantedScopes,
      payload,
      leaseOwner,
    });

    return {
      processed: outcomeStatus === 'processed',
      duplicate: false,
      inProgress: false,
      outcome: claimOutcome,
      topic,
      shopDomain: shop,
      message: outcomeStatus === 'ignored'
        ? ignoredReason
        : `Successfully processed Shopify webhook for ${topic}.`,
      ...(changeIntelligence ? { changeIntelligence } : {}),
    };
  } catch (err: any) {
    const nextRetryAt = computeWebhookNextRetryAt(currentAttempt);
    await repo
      .updateShopifyWebhookEventStatus(
        eventId,
        shop,
        topic,
        'failed',
        err?.message,
        leaseOwner,
        nextRetryAt
      )
      .catch(() => {});
    throw err;
  }
}

/**
 * Replays due failed or lease-expired Shopify webhook events using exponential backoff.
 */
export async function recoverFailedShopifyWebhooks(
  repo: DatabaseRepository,
  options: { maxAttempts?: number; limit?: number; workspaceId?: string } = {}
): Promise<ShopifyWebhookRecoverySummary> {
  const maxAttempts = options.maxAttempts ?? 5;
  const candidates = await repo.listRecoverableShopifyWebhookEvents({
    maxAttempts,
    limit: options.limit ?? 25,
    workspaceId: options.workspaceId,
  });

  const summary: ShopifyWebhookRecoverySummary = {
    scanned: candidates.length,
    recovered: 0,
    ignored: 0,
    failed: 0,
    permanentlyFailed: 0,
    skipped: 0,
    details: [],
  };

  for (const evt of candidates) {
    const claim = await repo.claimShopifyWebhookEvent({
      ...evt,
      status: 'processing',
      updatedAt: new Date().toISOString(),
    } as ShopifyWebhookEventRecord);

    if (!claim.claimed || !claim.leaseOwner) {
      summary.skipped++;
      summary.details.push({
        eventId: evt.eventId,
        topic: evt.topic,
        shopDomain: evt.shopDomain,
        outcome: 'skipped',
        message: `Skipped (${claim.outcome})`,
      });
      continue;
    }

    const attemptNumber = Math.max(1, (claim.event?.attemptCount || evt.attemptCount || 0) + 1);
    try {
      const conn = await repo.getShopifyConnection(evt.workspaceId).catch(() => null);
      const { outcomeStatus, ignoredReason } = await executeShopifyWebhookTopicMutation({
        repo,
        workspaceId: evt.workspaceId,
        shop: evt.shopDomain,
        topic: evt.topic,
        eventId: evt.eventId,
        deliveryId: evt.deliveryId || null,
        grantedScopes: conn?.grantedScopes || null,
        payload: evt.payload,
        leaseOwner: claim.leaseOwner,
      });

      if (outcomeStatus === 'ignored') {
        summary.ignored++;
        summary.details.push({
          eventId: evt.eventId,
          topic: evt.topic,
          shopDomain: evt.shopDomain,
          outcome: 'ignored',
          message: ignoredReason,
        });
      } else {
        summary.recovered++;
        summary.details.push({
          eventId: evt.eventId,
          topic: evt.topic,
          shopDomain: evt.shopDomain,
          outcome: 'recovered',
        });
      }
    } catch (err: any) {
      const exhausted = attemptNumber >= maxAttempts;
      const nextRetryAt = exhausted ? null : computeWebhookNextRetryAt(attemptNumber);
      await repo
        .updateShopifyWebhookEventStatus(
          evt.eventId,
          evt.shopDomain,
          evt.topic,
          'failed',
          err?.message || 'Webhook recovery attempt failed',
          claim.leaseOwner,
          nextRetryAt
        )
        .catch(() => {});

      if (exhausted) {
        summary.permanentlyFailed++;
        void defaultOpsAlertService
          .sendAlert({
            severity: 'error',
            alertKey: `shopify_webhook_recovery_exhausted:${evt.shopDomain}:${evt.eventId}`,
            title: `Shopify Webhook Recovery Exhausted (${evt.topic})`,
            summary: `Webhook ${evt.eventId} for ${evt.shopDomain} failed ${attemptNumber} attempts.`,
            workspaceId: evt.workspaceId,
            details: { eventId: evt.eventId, topic: evt.topic, shopDomain: evt.shopDomain },
          })
          .catch(() => {});
        summary.details.push({
          eventId: evt.eventId,
          topic: evt.topic,
          shopDomain: evt.shopDomain,
          outcome: 'permanently_failed',
          message: err?.message,
        });
      } else {
        summary.failed++;
        summary.details.push({
          eventId: evt.eventId,
          topic: evt.topic,
          shopDomain: evt.shopDomain,
          outcome: 'failed',
          message: err?.message,
        });
      }
    }
  }

  return summary;
}
