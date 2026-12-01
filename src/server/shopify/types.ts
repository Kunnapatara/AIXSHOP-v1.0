export type VariantCompletenessStatus =
  | 'complete'
  | 'incomplete_page_limit'
  | 'incomplete_repeated_cursor'
  | 'incomplete_non_advancing_cursor'
  | 'failed_api_error'
  | 'incomplete_missing_cursor';

export type PaginationCompletenessStatus =
  | 'complete'
  | 'incomplete_page_limit'
  | 'incomplete_repeated_cursor'
  | 'incomplete_non_advancing_cursor'
  | 'incomplete_missing_cursor'
  | 'failed_api_error';

export interface ProductVariantCompleteness {
  productId: string;
  productTitle: string;
  isComplete: boolean;
  status: VariantCompletenessStatus;
  variantsFetched: number;
  uniqueVariantsCount?: number;
  pagesFetched?: number;
  reason?: string;
  lastCursor?: string | null;
  hasNextPage?: boolean;
  error?: string;
}

export type WebhookStatusCategory =
  | 'active'
  | 'registered_unverified'
  | 'unverified'
  | 'mismatch'
  | 'partially_registered'
  | 'verification_incomplete'
  | 'verification_unavailable'
  | 'not_configured'
  | 'error';

export interface WebhookSubscriptionDetail {
  id: string;
  topic: string;
  callbackUrl?: string;
  active: boolean;
  status?: 'verified' | 'mismatch' | 'unverified';
  mismatchReason?: string;
}

export interface ShopifyConnectionRecord {
  id: string;
  workspaceId: string;
  shopDomain: string;
  accessTokenEncrypted: string;
  refreshTokenEncrypted?: string | null;
  tokenExpiresAt?: string | null;
  refreshTokenExpiresAt?: string | null;
  lastRefreshedAt?: string | null;
  webhookSubscriptions?: Array<string | WebhookSubscriptionDetail>;
  webhookLastVerifiedAt?: string | null;
  webhookVerificationStatus?: WebhookStatusCategory;
  webhookVerificationDetails?: Record<string, any> | null;
  grantedScopes: string;
  keyVersion: string;
  status: 'connected' | 'disconnected' | 'reauth_required' | 'reauthorization_required';
  installedAt: string;
  lastVerifiedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ShopifySyncRunRecord {
  id: string;
  workspaceId: string;
  shopDomain: string;
  status: 'pending' | 'syncing' | 'completed' | 'partially_completed' | 'failed' | 'cancelled';
  productsDiscovered: number;
  productsImported: number;
  variantsImported: number;
  excludedByPlan: number;
  cursorResumed?: string | null;
  errorMessage?: string | null;
  parentSyncRunId?: string | null;
  attemptNumber?: number;
  variantCompletenessStatus?: VariantCompletenessStatus | 'not_applicable';
  variantCompleteness?: Record<string, ProductVariantCompleteness>;
  paginationMetadata?: Record<string, any>;
  startedAt: string;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type WebhookClaimOutcome =
  | 'CLAIMED'
  | 'ALREADY_PROCESSED'
  | 'CURRENTLY_PROCESSING'
  | 'RETRYABLE_FAILED'
  | 'DATABASE_ERROR';

export interface ShopifyWebhookEventRecord {
  id: string;
  workspaceId: string;
  shopDomain: string;
  eventId: string;
  topic: string;
  deliveryId?: string | null;
  payload: any;
  status: 'processing' | 'processed' | 'failed' | 'ignored';
  retryCount: number;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  attemptCount?: number;
  lastError?: string | null;
  nextRetryAt?: string | null;
  processedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ShopifyComplianceTopic = 'customers/data_request' | 'customers/redact' | 'shop/redact';

export interface ShopifyComplianceEventRecord {
  id: string;
  topic: ShopifyComplianceTopic;
  shopDomain: string;
  workspaceId?: string | null;
  deliveryId?: string | null;
  eventKey: string;
  customerId?: string | null;
  ordersRequestedCount: number;
  payload: Record<string, any>;
  actionTaken: string;
  processedAt: string;
  createdAt: string;
}

export interface ShopifyWebhookClaimResult {
  claimed: boolean;
  outcome: WebhookClaimOutcome;
  leaseOwner?: string;
  event: ShopifyWebhookEventRecord | null;
  error?: string;
}

export interface ShopifyOAuthStateRecord {
  id: string;
  workspaceId: string;
  shopDomain: string;
  expiresAt: string;
  createdAt: string;
}

export interface ShopifyPublicStatus {
  connected: boolean;
  status: 'not_connected' | 'connected' | 'reauth_required' | 'reauthorization_required' | 'disconnected';
  reauthorizationRequired?: boolean;
  shopDomain: string | null;
  grantedScopes: string[];
  writeBackAuthorized?: boolean;
  installedAt: string | null;
  lastVerifiedAt: string | null;
  latestSync: ShopifySyncRunRecord | null;
  lastSync?: {
    status: string;
    completedAt: string | null;
    productsDiscovered: number;
    productsImported: number;
    variantsImported: number;
    excludedByPlan: number;
    error: string | null;
  } | null;
  entitlement?: {
    tier: string;
    skuLimit: number | null;
    currentUsage: number;
    remainingQuota: number | null;
    isUnlimited: boolean;
    subscriptionStatus?: string;
  };
  tokenExpiresAt?: string | null;
  refreshTokenExpiresAt?: string | null;
  webhookStatus: WebhookStatusCategory;
  activeWebhooks: string[];
  failedWebhooksCount?: number;
  canResumeSync: boolean;
  webhookDetails?: {
    verificationMode: 'live' | 'cached';
    isLiveVerified: boolean;
    requiredTopics: string[];
    verifiedTopics: string[];
    missingTopics: string[];
    mismatchedSubscriptions: Array<{ id: string; topic: string; callbackUrl?: string; expectedUrl: string }>;
    webhookLastVerifiedAt: string | null;
    lastVerifiedAt: string | null;
    isFresh: boolean;
    completenessStatus?: PaginationCompletenessStatus;
    error?: string;
  };
  recentSyncRuns?: ShopifySyncRunRecord[];
}

/**
 * Shopify Admin GraphQL node schemas
 */
export interface ShopifyGraphQLImageEdge {
  node: {
    url?: string;
    originalSrc?: string;
    altText?: string | null;
  };
}

export interface ShopifyGraphQLVariantEdge {
  cursor?: string;
  node: {
    id: string;
    title: string;
    sku: string | null;
    barcode: string | null;
    price: string | null;
    compareAtPrice?: string | null;
    inventoryQuantity?: number | null;
    selectedOptions?: Array<{ name: string; value: string }>;
  };
}

export interface ShopifyGraphQLProductNode {
  id: string;
  title: string;
  descriptionHtml?: string | null;
  description?: string | null;
  vendor?: string | null;
  productType?: string | null;
  handle?: string | null;
  status?: string | null;
  isGiftCard?: boolean | null;
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
  images?: {
    edges: ShopifyGraphQLImageEdge[];
  };
  variants?: {
    pageInfo?: {
      hasNextPage: boolean;
      endCursor: string | null;
    };
    edges: ShopifyGraphQLVariantEdge[];
  };
}

export interface ShopifyProductConnectionQueryResponse {
  products: {
    pageInfo: {
      hasNextPage: boolean;
      endCursor: string | null;
    };
    edges: Array<{
      cursor: string;
      node: ShopifyGraphQLProductNode;
    }>;
  };
}

export type ShopifyWriteBackStatus =
  | 'pending'
  | 'applied_unverified'
  | 'verified_applied'
  | 'verification_failed'
  | 'failed';

export interface ShopifyWriteBackOperationRecord {
  id: string;
  workspaceId: string;
  actionId: string;
  productId: string;
  shopDomain: string;
  shopifyProductGid: string;
  shopifyVariantGid?: string | null;
  fieldPath: string;
  beforeValue?: string | null;
  approvedValue: string;
  verifiedValue?: string | null;
  status: ShopifyWriteBackStatus;
  idempotencyKey: string;
  shopifyMutationId?: string | null;
  operatorUserId: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  auditMetadata: Record<string, any>;
  createdAt: string;
  updatedAt: string;
  verifiedAt?: string | null;
}

