import { StoragePayloadV1 } from '../domain/storage/storageTypes';
import { StoreProfile, ActionItem, Product, CatalogImportResult, ProductCandidate, FindingSeverity } from '../types';
import type {
  CatalogChangeEventRecord,
  ProductSnapshotRecord,
  ProtectionJsonValue,
  RecoveryVerificationEvidence,
  RecoveryWorkflowEventRecord,
  RiskIssueRecord,
  RiskIssueStatus,
  RiskIssueType,
  StorefrontVerificationRunRecord,
} from '../domain/protection';
import {
  isValidBillingRedirectUrl,
  isValidShopifyAuthUrl,
  validateAndNormalizeShopDomain,
} from '../domain/validation/shopify';

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  emailVerified?: boolean;
  emailVerifiedAt?: string | null;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  role: 'owner' | 'admin' | 'member';
}

export interface AuthSessionResponse {
  user: AuthUser;
  workspace: WorkspaceSummary;
  workspaces?: WorkspaceSummary[];
  emailVerificationSent?: boolean;
}

export type ReportAccessReasonCode =
  | 'ACTIVE_PAID_SUBSCRIPTION'
  | 'TRIALING_PAID_SUBSCRIPTION'
  | 'FREE_AUDIT_PRELIMINARY_ONLY'
  | 'SUBSCRIPTION_PAST_DUE'
  | 'SUBSCRIPTION_CANCELED'
  | 'SUBSCRIPTION_UNPAID'
  | 'SUBSCRIPTION_INCOMPLETE'
  | 'SUBSCRIPTION_EXPIRED'
  | 'STORE_PROFILE_UNAVAILABLE';

export interface ReportEntitlement {
  hasFullReportAccess: boolean;
  accessLevel: 'full' | 'preliminary';
  activeTier: string;
  subscriptionStatus: string;
  reasonCode: ReportAccessReasonCode;
  reasonMessage: string;
  upgradeRequired: boolean;
}

export interface PreliminaryAuditSummary {
  totalFindingsCount: number;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  actionsCount: number;
  recommendedTier: 'Starter' | 'Growth' | 'Enterprise';
  skuCount: number;
  note: string;
}

export interface CommercialPlanSummaryItem {
  tier: string;
  priceCents: number;
  billingInterval: 'month' | 'year' | 'none';
  skuLimit: number | null;
  isUnlimited: boolean;
  quotaSemantics: 'preliminary_evaluation_capacity' | 'verified_monthly_catalog_skus';
  reportAccess: 'preliminary_only' | 'full_report_and_remediation';
  explanation: string;
}

class ApiClient {
  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      ...(options.headers as Record<string, string> || {}),
    };

    const res = await fetch(path, {
      ...options,
      headers,
      credentials: 'include', // sends HTTP-only session cookie
    });

    if (!res.ok) {
      let errMsg = `Request failed with status ${res.status}`;
      let body: any = null;
      try {
        body = await res.json();
        if (body?.error) errMsg = body.error;
      } catch {
        // use default status message
      }
      const error: any = new Error(errMsg);
      error.status = res.status;
      if (body && typeof body === 'object') {
        if (body.code !== undefined) error.code = body.code;
        if (body.currentVersion !== undefined) error.currentVersion = body.currentVersion;
        if (body.expectedVersion !== undefined) error.expectedVersion = body.expectedVersion;
        if (body.conflicts !== undefined) error.conflicts = body.conflicts;
        if (body.reportEntitlement !== undefined) error.reportEntitlement = body.reportEntitlement;
        if (body.preliminarySummary !== undefined) error.preliminarySummary = body.preliminarySummary;
        if (body.operation !== undefined) error.operation = body.operation;
      }
      throw error;
    }

    try {
      return await res.json();
    } catch {
      throw new Error('Invalid JSON response received from server');
    }
  }

  // Auth Endpoints (cookie-only browser sessions)
  async register(params: { email: string; password: string; fullName: string; workspaceName: string }): Promise<AuthSessionResponse> {
    return this.request<AuthSessionResponse>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

  async login(params: { email: string; password: string }): Promise<AuthSessionResponse> {
    return this.request<AuthSessionResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

  async logout(): Promise<void> {
    await this.request('/api/auth/logout', { method: 'POST' });
  }

  async forgotPassword(email: string): Promise<{ success: boolean; message: string }> {
    return this.request<{ success: boolean; message: string }>('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  }

  async resetPassword(token: string, newPassword: string): Promise<{ success: boolean; message: string }> {
    return this.request<{ success: boolean; message: string }>('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, newPassword }),
    });
  }

  async verifyEmail(token: string): Promise<{
    success: boolean;
    verified: boolean;
    userId?: string;
    emailVerifiedAt?: string | null;
    message: string;
  }> {
    return this.request('/api/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
  }

  async resendVerification(): Promise<{
    success: boolean;
    sent?: boolean;
    alreadyVerified?: boolean;
    emailVerifiedAt?: string | null;
    message: string;
  }> {
    return this.request('/api/auth/resend-verification', {
      method: 'POST',
    });
  }

  async getSession(): Promise<AuthSessionResponse | null> {
    try {
      return await this.request<AuthSessionResponse>('/api/auth/me');
    } catch (err: any) {
      if (err.status === 401 || err.status === 403) {
        return null;
      }
      throw err;
    }
  }

  async switchWorkspace(workspaceId: string): Promise<{ success: boolean; workspace: WorkspaceSummary }> {
    return this.request<{ success: boolean; workspace: WorkspaceSummary }>('/api/auth/switch-workspace', {
      method: 'POST',
      body: JSON.stringify({ workspaceId }),
    });
  }

  // Catalog Endpoints
  async getCatalog(): Promise<{
    workspaceId: string;
    catalog: StoragePayloadV1;
    reportEntitlement?: ReportEntitlement;
    preliminarySummary?: PreliminaryAuditSummary;
  }> {
    return this.request('/api/catalog');
  }

  async saveCatalog(
    payload: StoragePayloadV1,
    expectedVersion?: number
  ): Promise<{ success: boolean; skuCount: number; catalogVersion?: number; timestamp: string }> {
    const resolvedExpected = expectedVersion !== undefined ? expectedVersion : payload.catalogVersion;
    return this.request<{ success: boolean; skuCount: number; catalogVersion?: number; timestamp: string }>('/api/catalog', {
      method: 'PUT',
      body: JSON.stringify(
        resolvedExpected !== undefined ? { payload, expectedVersion: resolvedExpected } : { payload }
      ),
    });
  }

  async approveAction(actionId: string, customApprovedValue?: string): Promise<{ success: boolean; action: ActionItem; product?: Product; catalogVersion?: number }> {
    return this.request<{ success: boolean; action: ActionItem; product?: Product; catalogVersion?: number }>(`/api/catalog/actions/${encodeURIComponent(actionId)}/approve`, {
      method: 'POST',
      body: JSON.stringify({ customApprovedValue }),
    });
  }

  async dismissAction(actionId: string): Promise<{ success: boolean; action: ActionItem; catalogVersion?: number }> {
    return this.request<{ success: boolean; action: ActionItem; catalogVersion?: number }>(`/api/catalog/actions/${encodeURIComponent(actionId)}/dismiss`, {
      method: 'POST',
    });
  }

  async recheckAction(actionId: string): Promise<{ success: boolean; action: ActionItem; catalogVersion?: number }> {
    return this.request<{ success: boolean; action: ActionItem; catalogVersion?: number }>(`/api/catalog/actions/${encodeURIComponent(actionId)}/recheck`, {
      method: 'POST',
    });
  }

  async importCatalog(candidates: ProductCandidate[]): Promise<{ success: boolean; result: CatalogImportResult; catalogVersion?: number }> {
    return this.request<{ success: boolean; result: CatalogImportResult; catalogVersion?: number }>('/api/catalog/import', {
      method: 'POST',
      body: JSON.stringify({ candidates }),
    });
  }

  async migrateDemoData(
    expectedVersion?: number
  ): Promise<{ success: boolean; message: string; skuCount: number; catalogVersion?: number }> {
    return this.request<{ success: boolean; message: string; skuCount: number; catalogVersion?: number }>('/api/catalog/migrate-demo', {
      method: 'POST',
      body: JSON.stringify(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
  }

  async authorizeGuestTransfer(params: {
    idempotencyKey?: string;
    conflictStrategy?: import('../domain/catalog/guestTransfer').GuestTransferConflictStrategy;
    payload: StoragePayloadV1;
  }): Promise<import('../domain/catalog/guestTransfer').GuestTransferAuthorizationResponse> {
    return this.request('/api/catalog/guest-transfer/authorize', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

  async commitGuestTransfer(params: {
    transferToken: string;
    idempotencyKey?: string;
    conflictStrategy?: import('../domain/catalog/guestTransfer').GuestTransferConflictStrategy;
    payload: StoragePayloadV1;
  }): Promise<import('../domain/catalog/guestTransfer').GuestTransferCommitResult> {
    return this.request('/api/catalog/guest-transfer/commit', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

  async getGuestTransferStatus(
    idempotencyKey: string
  ): Promise<import('../domain/catalog/guestTransfer').GuestTransferStatusResponse> {
    return this.request(
      `/api/catalog/guest-transfer/status?idempotencyKey=${encodeURIComponent(idempotencyKey)}`
    );
  }

  // Store Endpoints
  async getStoreProfile(): Promise<StoreProfile> {
    return this.request<StoreProfile>('/api/store/profile');
  }

  async updateStoreProfile(updates: Partial<StoreProfile>): Promise<{ success: boolean; store: StoreProfile }> {
    return this.request<{ success: boolean; store: StoreProfile }>('/api/store/profile', {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  }

  async toggleConnector(connectorId: string): Promise<{ success: boolean; store: StoreProfile }> {
    return this.request<{ success: boolean; store: StoreProfile }>(`/api/store/connectors/${encodeURIComponent(connectorId)}/toggle`, {
      method: 'POST',
    });
  }

  // Audit Endpoints
  async runAudit(): Promise<{
    success: boolean;
    auditRun: any;
    catalog: StoragePayloadV1;
    reportEntitlement?: ReportEntitlement;
    preliminarySummary?: PreliminaryAuditSummary;
  }> {
    return this.request('/api/audit/run', {
      method: 'POST',
    });
  }

  async getLatestAuditRun(): Promise<{
    workspaceId: string;
    auditRun: any | null;
    reportEntitlement?: ReportEntitlement;
  }> {
    return this.request('/api/audit/latest');
  }

  async getAuditHistory(options?: { limit?: number; cursor?: string }): Promise<import('../domain/audit/historicalTypes').AuditHistoryResponse & { reportEntitlement?: ReportEntitlement }> {
    const params = new URLSearchParams();
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.cursor) params.set('cursor', options.cursor);
    const query = params.toString() ? `?${params.toString()}` : '';
    return this.request(`/api/audit/history${query}`);
  }

  async getAuditRun(id: string): Promise<import('../domain/audit/historicalTypes').HistoricalAuditSnapshot & { reportEntitlement?: ReportEntitlement }> {
    return this.request(`/api/audit/${encodeURIComponent(id)}`);
  }

  async compareAudits(baseId: string, targetId: string): Promise<{ success: boolean; comparison: import('../domain/audit/historicalTypes').AuditComparisonResult }> {
    const params = new URLSearchParams({ baseId, targetId });
    return this.request<{ success: boolean; comparison: import('../domain/audit/historicalTypes').AuditComparisonResult }>(`/api/audit/compare?${params.toString()}`);
  }

  // Billing Endpoints
  async getBillingPlans(): Promise<BillingPlansResponse> {
    const data = await this.request<BillingPlansResponse>('/api/billing/plans');
    if (!data || typeof data !== 'object' || !Array.isArray(data.plans)) {
      throw new Error('Malformed billing plans response from server');
    }
    const validPlans = data.plans.filter(
      (p): p is BillingPlan =>
        Boolean(p) &&
        typeof p === 'object' &&
        typeof p.id === 'string' &&
        typeof p.tier === 'string' &&
        typeof p.name === 'string' &&
        typeof p.priceCents === 'number' &&
        Number.isFinite(p.priceCents) &&
        Array.isArray(p.features)
    );
    if (validPlans.length === 0) {
      throw new Error('Server returned no valid billing plans');
    }
    return {
      plans: validPlans,
      ...(Array.isArray(data.commercialSummary) ? { commercialSummary: data.commercialSummary } : {}),
      currency: typeof data.currency === 'string' && data.currency ? data.currency : 'USD',
    };
  }

  async getBillingSubscription(): Promise<BillingSubscriptionResponse> {
    const data = await this.request<BillingSubscriptionResponse>('/api/billing/subscription');
    if (
      !data ||
      typeof data !== 'object' ||
      typeof data.workspaceId !== 'string' ||
      !data.workspaceId.trim() ||
      !data.subscription ||
      typeof data.subscription !== 'object' ||
      typeof data.subscription.tier !== 'string' ||
      typeof data.subscription.status !== 'string'
    ) {
      throw new Error('Malformed subscription response from server');
    }
    return data;
  }

  async verifyCheckoutSession(sessionId: string): Promise<CheckoutVerificationResponse> {
    if (!sessionId || typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new Error('A valid checkout sessionId is required for verification');
    }
    return this.request<CheckoutVerificationResponse>('/api/billing/checkout-session/verify', {
      method: 'POST',
      body: JSON.stringify({ sessionId: sessionId.trim() }),
    });
  }

  async createCheckoutSession(params: CreateCheckoutSessionRequest): Promise<CheckoutSessionResponse> {
    if (!params?.tier || typeof params.tier !== 'string') {
      throw new Error('A valid plan tier is required to initiate checkout');
    }
    const payload: CreateCheckoutSessionRequest = { tier: params.tier };
    if (params.successUrl) payload.successUrl = params.successUrl;
    if (params.cancelUrl) payload.cancelUrl = params.cancelUrl;

    const data = await this.request<CheckoutSessionResponse>('/api/billing/checkout-session', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (
      !data ||
      typeof data !== 'object' ||
      data.success !== true ||
      typeof data.sessionId !== 'string' ||
      !data.sessionId.trim() ||
      !isValidBillingRedirectUrl(data.checkoutUrl, {
        flow: 'checkout',
        provider: typeof data.provider === 'string' ? data.provider : undefined,
      })
    ) {
      throw new Error('Checkout session response missing a valid checkout URL');
    }

    return data;
  }

  async createPortalSession(params?: CreatePortalSessionRequest): Promise<PortalSessionResponse> {
    const payload: CreatePortalSessionRequest = {};
    if (params?.returnUrl) payload.returnUrl = params.returnUrl;

    const data = await this.request<PortalSessionResponse>('/api/billing/portal-session', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (
      !data ||
      typeof data !== 'object' ||
      data.success !== true ||
      !isValidBillingRedirectUrl(data.portalUrl, {
        flow: 'portal',
        provider: typeof data.provider === 'string' ? data.provider : undefined,
      })
    ) {
      throw new Error('Customer portal session response missing a valid portal URL');
    }

    return data;
  }

  // Shopify Endpoints
  async connectShopify(shop: string, options?: { writeAccess?: boolean }): Promise<ShopifyConnectResponse> {
    const validation = validateAndNormalizeShopDomain(shop);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    const writeQuery = options?.writeAccess === true ? '&writeAccess=true' : '';
    const data = await this.request<ShopifyConnectResponse>(
      `/api/shopify/connect?shop=${encodeURIComponent(validation.shopDomain)}${writeQuery}`
    );

    if (
      !data ||
      typeof data !== 'object' ||
      data.success !== true ||
      !isValidShopifyAuthUrl(data.authUrl) ||
      typeof data.shopDomain !== 'string' ||
      !data.shopDomain.trim()
    ) {
      throw new Error('Shopify connect response missing a valid Shopify authorization URL');
    }

    return data;
  }

  async getShopifyStatus(options?: { verify?: 'live' }): Promise<ShopifyStatusResponse> {
    const query = options?.verify === 'live' ? '?verify=live' : '';
    return this.request<ShopifyStatusResponse>(`/api/shopify/status${query}`);
  }

  async syncShopify(options?: { maxPages?: number; pageSize?: number; resumeCursor?: string }): Promise<{
    success: boolean;
    syncRun: any;
    productsDiscovered: number;
    productsImported: number;
    variantsImported: number;
    excludedByPlan: number;
    status: string;
    message: string;
  }> {
    return this.request('/api/shopify/sync', {
      method: 'POST',
      body: JSON.stringify(options || {}),
    });
  }

  async resumeShopifySync(options?: { syncRunId?: string; maxPages?: number; pageSize?: number }): Promise<{
    success: boolean;
    syncRun: any;
    productsDiscovered: number;
    productsImported: number;
    variantsImported: number;
    excludedByPlan: number;
    status: string;
    message: string;
  }> {
    return this.request('/api/shopify/sync/resume', {
      method: 'POST',
      body: JSON.stringify(options || {}),
    });
  }

  async registerShopifyWebhooks(): Promise<{ success: boolean; results: any[]; activeWebhooks: string[] }> {
    return this.request('/api/shopify/webhooks/register', {
      method: 'POST',
    });
  }

  async verifyShopifyWebhooks(): Promise<{
    success: boolean;
    verified: boolean;
    status: string;
    requiredTopics: string[];
    activeTopics: string[];
    missingTopics: string[];
    liveSubscriptions: any[];
    verifiedAt: string;
    message: string;
  }> {
    return this.request('/api/shopify/webhooks/verify', {
      method: 'POST',
    });
  }

  async recoverShopifyWebhooks(options?: { limit?: number; maxAttempts?: number }): Promise<{
    success: boolean;
    scanned: number;
    recovered: number;
    ignored: number;
    failed: number;
    permanentlyFailed: number;
    skipped: number;
    details?: Array<{
      eventId: string;
      topic: string;
      shopDomain: string;
      outcome: string;
      message?: string;
    }>;
  }> {
    return this.request('/api/shopify/webhooks/recover', {
      method: 'POST',
      body: JSON.stringify(options || {}),
    });
  }

  async disconnectShopify(): Promise<{ success: boolean; message: string }> {
    return this.request<{ success: boolean; message: string }>('/api/shopify/disconnect', {
      method: 'POST',
    });
  }

  async getShopifySyncRuns(limit: number = 10): Promise<{ success: boolean; syncRuns: any[] }> {
    return this.request<{ success: boolean; syncRuns: any[] }>(`/api/shopify/sync/runs?limit=${limit}`);
  }

  async writeBackActionToShopify(actionId: string, idempotencyKey?: string): Promise<ShopifyWriteBackResponse> {
    return this.request<ShopifyWriteBackResponse>(
      `/api/shopify/write-back/${encodeURIComponent(actionId)}`,
      {
        method: 'POST',
        body: JSON.stringify(idempotencyKey ? { idempotencyKey } : {}),
      }
    );
  }

  async getShopifyWriteBackHistory(limit: number = 20): Promise<{
    success: boolean;
    workspaceId: string;
    operations: ShopifyWriteBackOperation[];
  }> {
    return this.request(`/api/shopify/write-back/history?limit=${limit}`);
  }

  // Shopify Storefront Structured Data (Theme App Extension) Endpoints
  async getShopifyStorefrontStatus(): Promise<
    import('../domain/storefront/schemaTypes').StorefrontStatusResponse & { success?: boolean }
  > {
    return this.request('/api/shopify/storefront/status');
  }

  async runShopifyStorefrontPreflight(options?: {
    productHandle?: string;
    maxProducts?: number;
  }): Promise<{
    success: boolean;
    preflight: import('../domain/storefront/schemaTypes').PreflightResult;
    status: import('../domain/storefront/schemaTypes').StorefrontStatusResponse;
  }> {
    return this.request('/api/shopify/storefront/preflight', {
      method: 'POST',
      body: JSON.stringify(options || {}),
    });
  }

  async updateShopifyStorefrontConsent(input: {
    granted: boolean;
    consentC?: boolean;
  }): Promise<{
    success: boolean;
    status: import('../domain/storefront/schemaTypes').StorefrontStatusResponse;
  }> {
    return this.request('/api/shopify/storefront/consent', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async verifyShopifyStorefrontSchema(options?: {
    mode?: 'activation' | 'removal';
    productHandle?: string;
  }): Promise<{
    success: boolean;
    verification: import('../domain/storefront/schemaTypes').VerificationResult;
    status: import('../domain/storefront/schemaTypes').StorefrontStatusResponse;
  }> {
    return this.request('/api/shopify/storefront/verify', {
      method: 'POST',
      body: JSON.stringify(options || {}),
    });
  }

  // AI Discovery Endpoints
  async getDiscoveryAudit(): Promise<{
    success: boolean;
    readiness: any;
    hubChecklist: any;
    productCount: number;
    findingsCount?: number;
    storeDomain: string;
    intelligenceInsights?: any;
    storeKnowledgeSummary?: any;
    reportEntitlement?: ReportEntitlement;
    isLocked?: boolean;
  }> {
    return this.request('/api/discovery/audit');
  }

  // Business Profile & Domain Verification Endpoints
  async getBusinessProfile(): Promise<{ success: boolean; profile: any }> {
    return this.request('/api/business-profile');
  }

  async updateBusinessProfile(profile: any): Promise<{ success: boolean; profile: any }> {
    return this.request('/api/business-profile', {
      method: 'PUT',
      body: JSON.stringify(profile),
    });
  }

  async getDomainVerificationStatus(): Promise<{
    success: boolean;
    verificationStatus: string;
    verificationSource?: string | null;
    verificationEvidence?: any;
    lastVerifiedAt?: string | null;
    primaryDomain?: string | null;
    challenges: import('../domain/intelligence/types').DomainVerificationChallengeRecord[];
  }> {
    return this.request('/api/business-profile/domain-verification');
  }

  async createDomainVerificationChallenge(input: {
    domain: string;
    method: import('../domain/intelligence/types').DomainVerificationMethod;
  }): Promise<{
    success: boolean;
    challenge: import('../domain/intelligence/types').DomainVerificationChallengeRecord;
  }> {
    return this.request('/api/business-profile/domain-verification/challenge', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async verifyDomainChallenge(challengeId: string): Promise<{
    success: boolean;
    verified: boolean;
    challenge: import('../domain/intelligence/types').DomainVerificationChallengeRecord;
    businessProfile?: any;
    error?: string | null;
    code?: string | null;
  }> {
    return this.request('/api/business-profile/domain-verification/verify', {
      method: 'POST',
      body: JSON.stringify({ challengeId }),
    });
  }

  // Store Knowledge & Unified Product Intelligence Endpoints
  async getStoreKnowledge(): Promise<{
    success: boolean;
    storeKnowledge: import('../domain/intelligence/types').StoreKnowledgeProfile;
    aiProviderStatus: import('../domain/intelligence/types').AiProviderRuntimeStatus;
  }> {
    return this.request('/api/intelligence/store-knowledge');
  }

  async analyzeStoreKnowledge(options?: {
    fetchStorefront?: boolean;
    useAi?: boolean;
  }): Promise<{
    success: boolean;
    storeKnowledge: import('../domain/intelligence/types').StoreKnowledgeProfile;
    aiProviderStatus: import('../domain/intelligence/types').AiProviderRuntimeStatus;
    aiInferenceApplied?: boolean;
    storefrontFetchApplied?: boolean;
    storefrontFetchNote?: string | null;
  }> {
    return this.request('/api/intelligence/store-knowledge/analyze', {
      method: 'POST',
      body: JSON.stringify(options || {}),
    });
  }

  async getIntelligenceSummary(): Promise<{
    success: boolean;
    intelligence: import('../domain/intelligence/types').UnifiedProductIntelligenceSnapshot;
    aiProviderStatus: import('../domain/intelligence/types').AiProviderRuntimeStatus;
    reportEntitlement?: ReportEntitlement;
  }> {
    return this.request('/api/intelligence/summary');
  }

  async analyzeIntelligence(options?: {
    fetchStorefront?: boolean;
    useAi?: boolean;
  }): Promise<{
    success: boolean;
    intelligence: import('../domain/intelligence/types').UnifiedProductIntelligenceSnapshot;
    aiProviderStatus: import('../domain/intelligence/types').AiProviderRuntimeStatus;
    reportEntitlement?: ReportEntitlement;
  }> {
    return this.request('/api/intelligence/analyze', {
      method: 'POST',
      body: JSON.stringify(options || {}),
    });
  }

  async getProductKnowledge(productId: string): Promise<{
    success: boolean;
    productKnowledge: import('../domain/intelligence/types').ProductKnowledgeRecord;
    relatedConflicts: import('../domain/intelligence/types').CatalogConflictIssue[];
    relatedDuplicateClusters: import('../domain/intelligence/types').DuplicateCluster[];
    recommendations: import('../domain/intelligence/types').IntelligenceRecommendation[];
    aiProviderStatus: import('../domain/intelligence/types').AiProviderRuntimeStatus;
  }> {
    return this.request(`/api/intelligence/products/${encodeURIComponent(productId)}`);
  }

  async getDuplicateConflicts(): Promise<{
    success: boolean;
    duplicateConflictReport: import('../domain/intelligence/types').DuplicateConflictReport;
    aiProviderStatus: import('../domain/intelligence/types').AiProviderRuntimeStatus;
  }> {
    return this.request('/api/intelligence/duplicates');
  }

  // Feed Readiness & Connector Endpoints
  async validateFeed(platform: string): Promise<{
    success: boolean;
    report: any;
    adapterStatus?: any;
    platformStatus?: import('../domain/intelligence/types').FeedPlatformStatusRecord;
    reportEntitlement?: ReportEntitlement;
    isLocked?: boolean;
  }> {
    return this.request('/api/feed/validate', {
      method: 'POST',
      body: JSON.stringify({ platform }),
    });
  }

  async getFeedConnectors(): Promise<{
    success: boolean;
    connectors: any[];
  }> {
    return this.request('/api/feed/connectors');
  }

  async submitFeed(platform: string): Promise<{
    success: boolean;
    submission: {
      submitted: boolean;
      status: string;
      externalPlatformAccepted: boolean;
      message: string;
      platformResponseRef?: string | null;
    };
    adapterStatus?: any;
    platformStatus?: import('../domain/intelligence/types').FeedPlatformStatusRecord;
  }> {
    return this.request('/api/feed/submit', {
      method: 'POST',
      body: JSON.stringify({ platform }),
    });
  }

  getFeedExportUrl(platform: string, format: string = 'csv', filter: string = 'all'): string {
    return `/api/feed/export?platform=${encodeURIComponent(platform)}&format=${encodeURIComponent(format)}&filter=${encodeURIComponent(filter)}`;
  }

  // Visibility Monitoring & Trend Analytics Endpoints
  async getVisibilitySummary(): Promise<{ success: boolean; summary: any }> {
    return this.request('/api/visibility/summary');
  }

  async getVisibilityAnalytics(): Promise<{
    success: boolean;
    summary: any;
    analytics: import('../domain/monitoring/visibilityAnalytics').VisibilityTrendAnalytics;
    history: import('../domain/monitoring/aiVisibilityTypes').VisibilityObservationHistoryRecord[];
  }> {
    return this.request('/api/visibility/analytics');
  }

  async recordVisibilityObservation(input: {
    observationDate: string;
    platform: string;
    discoveryTopic?: string;
    brandMentions?: number;
    productMentions?: number;
    websiteClicks?: number;
    citationUrl?: string;
    mentionContext?: string;
    positionRank?: number | null;
    mentionedProducts?: string[];
    conflictPolicy?: 'reject_on_conflict' | 'replace_versioned';
  }): Promise<{
    success: boolean;
    import: any;
    summary: any;
    analytics: import('../domain/monitoring/visibilityAnalytics').VisibilityTrendAnalytics;
    history: import('../domain/monitoring/aiVisibilityTypes').VisibilityObservationHistoryRecord[];
  }> {
    return this.request('/api/visibility/observations', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async uploadVisibilityCsv(csvContent: string, filename: string): Promise<{ success: boolean; import: any; summary: any }> {
    return this.request('/api/visibility/upload', {
      method: 'POST',
      body: JSON.stringify({ csvContent, filename }),
    });
  }

  async getWebMcpStatus(): Promise<{ success: boolean } & import('../domain/webmcp/types').WebMcpStatusResponse> {
    return this.request('/api/webmcp/status');
  }

  async updateWebMcpSettings(input: {
    enabled?: boolean;
    allowSkuDisclosure?: boolean;
  }): Promise<{ success: boolean } & import('../domain/webmcp/types').WebMcpStatusResponse> {
    return this.request('/api/webmcp/settings', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  }

  // Commerce Risk Management Endpoints (Deliverable D)
  async listRiskIssues(params: RiskIssueListParams = {}): Promise<RiskIssueListApiResponse> {
    const query = new URLSearchParams();
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    if (params.offset !== undefined) query.set('offset', String(params.offset));
    if (params.status) query.set('status', params.status);
    if (params.severity) query.set('severity', params.severity);
    if (params.issueType) query.set('issueType', params.issueType);
    if (params.productId) query.set('productId', params.productId);
    if (params.sortBy) query.set('sortBy', params.sortBy);
    if (params.sortOrder) query.set('sortOrder', params.sortOrder);
    if (params.since) query.set('since', params.since);
    if (params.until) query.set('until', params.until);
    const qs = query.toString();
    return this.request(`/api/protection/risks${qs ? `?${qs}` : ''}`);
  }

  async getRiskIssueDetail(issueId: string): Promise<RiskIssueDetailApiResponse> {
    return this.request(`/api/protection/risks/${encodeURIComponent(issueId)}`);
  }

  async updateRiskIssueStatus(
    issueId: string,
    payload: RiskStatusMutationPayload
  ): Promise<RiskStatusMutationApiResponse> {
    return this.request(`/api/protection/risks/${encodeURIComponent(issueId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async acknowledgeRiskIssue(
    issueId: string,
    payload: { expectedStatus?: RiskIssueStatus; note?: string } = {}
  ): Promise<RiskStatusMutationApiResponse> {
    return this.request(`/api/protection/risks/${encodeURIComponent(issueId)}/acknowledge`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async resolveRiskIssue(
    issueId: string,
    payload: {
      expectedStatus?: RiskIssueStatus;
      note?: string;
      verificationEvidence: {
        summary: string;
        verificationRunId?: string | null;
        verificationOutcome?: RecoveryVerificationEvidence['verificationOutcome'];
        beforeEvidenceRef?: string | null;
        afterEvidenceRef?: string | null;
      };
    }
  ): Promise<RiskStatusMutationApiResponse> {
    return this.request(`/api/protection/risks/${encodeURIComponent(issueId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
}

export interface ShopifyStatusResponse {
  configured?: boolean;
  connected: boolean;
  status: 'connected' | 'disconnected' | 'revoked' | 'error' | 'not_connected' | 'not_configured' | 'reauth_required' | 'reauthorization_required';
  reauthorizationRequired?: boolean;
  shopDomain: string | null;
  grantedScopes: string[];
  writeBackAuthorized?: boolean;
  installedAt: string | null;
  lastVerifiedAt: string | null;
  canResumeSync?: boolean;
  failedWebhooksCount?: number;
  webhookStatus?: 'active' | 'not_configured' | 'pending' | 'inactive' | 'partially_registered' | 'registered_unverified' | 'unverified' | 'mismatch' | 'verification_incomplete' | 'verification_unavailable' | 'verification_failed' | 'error';
  activeWebhooks?: string[];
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
    completenessStatus?: string;
    error?: string;
  };
  latestSync?: {
    id?: string;
    status: string;
    completedAt?: string | null;
    productsDiscovered: number;
    productsImported: number;
    variantsImported: number;
    excludedByPlan: number;
    cursorResumed?: string | null;
    errorMessage?: string | null;
  } | null;
  lastSync?: {
    status: string;
    completedAt: string | null;
    productsDiscovered: number;
    productsImported: number;
    variantsImported: number;
    excludedByPlan: number;
    error: string | null;
  } | null;
  recentSyncRuns?: any[];
  entitlement?: {
    tier: string;
    skuLimit: number | null;
    currentUsage: number;
    remainingQuota: number | null;
    isUnlimited: boolean;
    subscriptionStatus?: string;
  };
  webhooks?: {
    subscribedTopics: string[];
    processedCount: number;
  };
}

export type PlanTier = 'Free Audit' | 'Starter' | 'Growth' | 'Enterprise';

export type SubscriptionStatus =
  | 'pending'
  | 'incomplete'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'unpaid'
  | 'canceled'
  | 'expired';

export interface BillingPlan {
  id: string;
  tier: PlanTier;
  name: string;
  priceCents: number;
  currency: string;
  billingInterval: 'month' | 'year' | 'none';
  skuLimit: number | null;
  features: string[];
}

export interface BillingPlansResponse {
  plans: BillingPlan[];
  commercialSummary?: CommercialPlanSummaryItem[];
  currency: string;
}

export interface BillingSubscriptionInfo {
  id?: string;
  workspaceId?: string;
  provider: string;
  tier: PlanTier | string;
  status: SubscriptionStatus | string;
  billingInterval?: 'month' | 'year' | 'none';
  isRecurring?: boolean;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface BillingSubscriptionResponse {
  workspaceId: string;
  subscription: BillingSubscriptionInfo;
  storeProfile: StoreProfile | null;
  reportEntitlement?: ReportEntitlement;
}

export interface CheckoutVerificationResponse {
  success: boolean;
  verified: boolean;
  workspaceId: string;
  subscription: BillingSubscriptionInfo;
  storeProfile: StoreProfile | null;
  reportEntitlement?: ReportEntitlement;
}

export interface CreateCheckoutSessionRequest {
  tier: PlanTier;
  successUrl?: string;
  cancelUrl?: string;
}

export interface CheckoutSessionResponse {
  success: boolean;
  sessionId: string;
  checkoutUrl: string;
  provider: string;
}

export interface CreatePortalSessionRequest {
  returnUrl?: string;
}

export interface PortalSessionResponse {
  success: boolean;
  portalUrl: string;
  provider: string;
}

export interface ShopifyConnectResponse {
  success: boolean;
  authUrl: string;
  state: string;
  shopDomain: string;
  scopes?: string[];
}

export interface ShopifyWriteBackOperation {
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
  status: 'pending' | 'applied_unverified' | 'verified_applied' | 'verification_failed' | 'failed';
  idempotencyKey: string;
  shopifyMutationId?: string | null;
  operatorUserId: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  auditMetadata?: Record<string, any>;
  verifiedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ShopifyWriteBackResponse {
  success: boolean;
  operation: ShopifyWriteBackOperation;
  action: ActionItem;
  catalogVersion?: number;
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

export interface RiskProductSummary {
  id: string;
  title: string;
  status: string;
  brand: string;
  sku: string | null;
  variantTitle: string | null;
  canonicalUrl: string | null;
}

export interface RiskIssueListItem extends RiskIssueRecord {
  product: RiskProductSummary | null;
  allowedNextStatuses: RiskIssueStatus[];
}

export interface HydratedBeforeAfterEvidence {
  changeEventId: string;
  changeType: string;
  fieldPath: string | null;
  previousValue: ProtectionJsonValue;
  currentValue: ProtectionJsonValue;
  previousAvailability: string;
  currentAvailability: string;
  source: string;
  sourceEventRef: string | null;
  previousSnapshotId: string | null;
  currentSnapshotId: string | null;
  detectedAt: string;
}

export interface RiskIssueListParams {
  limit?: number;
  offset?: number;
  status?: RiskIssueStatus;
  severity?: FindingSeverity;
  issueType?: RiskIssueType;
  productId?: string;
  sortBy?: 'priority_score' | 'detected_at' | 'updated_at';
  sortOrder?: 'asc' | 'desc';
  since?: string;
  until?: string;
}

export interface RiskIssueListApiResponse {
  success: boolean;
  workspaceId: string;
  items: RiskIssueListItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  summary: RiskIssueSummaryCounts;
  reportEntitlement: ReportEntitlement;
}

export interface RiskIssueDetailApiResponse {
  success: boolean;
  workspaceId: string;
  issue: RiskIssueRecord;
  product: RiskProductSummary | null;
  allowedNextStatuses: RiskIssueStatus[];
  beforeAfterEvidence: HydratedBeforeAfterEvidence[];
  changeEvents: CatalogChangeEventRecord[];
  snapshots: ProductSnapshotRecord[];
  verificationRuns: StorefrontVerificationRunRecord[];
  recoveryHistory: RecoveryWorkflowEventRecord[];
  reportEntitlement: ReportEntitlement;
}

export interface RiskStatusMutationPayload {
  status: RiskIssueStatus;
  expectedStatus?: RiskIssueStatus;
  note?: string;
  verificationEvidence?: {
    summary: string;
    verificationRunId?: string | null;
    verificationOutcome?: RecoveryVerificationEvidence['verificationOutcome'];
    beforeEvidenceRef?: string | null;
    afterEvidenceRef?: string | null;
  };
}

export interface RiskStatusMutationApiResponse {
  success: boolean;
  workspaceId: string;
  issue: RiskIssueRecord;
  recoveryEvent: RecoveryWorkflowEventRecord;
  allowedNextStatuses: RiskIssueStatus[];
  reportEntitlement: ReportEntitlement;
}

export const apiClient = new ApiClient();
