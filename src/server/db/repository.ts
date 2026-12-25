import { 
  UserRecord, 
  WorkspaceRecord, 
  WorkspaceMembershipRecord, 
  SessionRecord, 
  StoreRecord,
  WorkspaceRole 
} from '../types';
import { 
  Product, 
  Variant, 
  Offer, 
  EvidenceDocument, 
  Finding, 
  ActionItem, 
  StoreProfile,
  CatalogImportResult,
  ProductCandidate,
  EvidencePurpose,
  EvidenceReviewAuditEntry,
  ExternalVerificationStatus,
  ReviewerPrincipalType,
  ShopifyProductProvenanceRecord,
  ProductProvenanceRecord
} from '../../types';
import { ReviewerServicePrincipalRecord } from '../security/reviewerAuth';
import { ExternalRegistryVerificationEvaluation } from '../services/externalRegistryService';
import { StoragePayloadV1 } from '../../domain/storage/storageTypes';
import {
  SubscriptionRecord,
  BillingEventRecord,
  BillingEventStatus,
  PlanTier,
  BillingEmailDeliveryRecord,
  BillingEmailDeliveryStatus,
  BillingEmailEventType,
} from '../billing/types';
import {
  ShopifyWriteBackOperationRecord,
  ShopifyWriteBackStatus,
} from '../shopify/types';
import {
  GuestTransferAuditRecord,
  GuestTransferAuthorizationRecord,
  GuestTransferCommitResult,
  GuestTransferConflictStrategy,
} from '../../domain/catalog/guestTransfer';
import { ProtectionRepository } from './protectionRepository';

export interface DeleteAccountResult {
  deletedUserId: string;
  deletedWorkspaceIds: string[];
  preservedSharedWorkspaceIds: string[];
  deletedSessionsCount: number;
}

export interface ExpiredEphemeralCleanupResult {
  expiredSessionsDeleted: number;
  expiredPasswordResetTokensDeleted: number;
  expiredEmailVerificationTokensDeleted: number;
  expiredShopifyOAuthStatesDeleted: number;
  expiredWorkspaceLeasesDeleted: number;
  expiredRateLimitsDeleted: number;
  expiredPendingGuestTransfersDeleted: number;
  totalDeleted: number;
  executedAt: string;
}

export interface WorkspaceBillingRecipient {
  userId: string;
  email: string;
  fullName: string;
}

export interface CreateUserData {
  id: string;
  email: string;
  passwordHash: string;
  fullName: string;
}

export interface CreateWorkspaceData {
  id: string;
  name: string;
  slug: string;
}

export interface CreateSessionData {
  id: string;
  sessionTokenHash: string;
  userId: string;
  activeWorkspaceId: string;
  expiresAt: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface RegisterUserData {
  user: CreateUserData;
  workspace: CreateWorkspaceData;
  session: CreateSessionData;
}

export interface RegisterUserResult {
  user: UserRecord;
  workspace: WorkspaceRecord;
  membership: WorkspaceMembershipRecord;
  session: SessionRecord;
}

export interface SchemaReadinessResult {
  isReady: boolean;
  missingTables?: string[];
  pendingMigrations?: string[];
  error?: string;
  details?: {
    checkedTables: string[];
    appliedMigrations: string[];
    verifiedConstraints?: string[];
  };
}

export class CatalogVersionConflictError extends Error {
  public readonly code = 'CATALOG_VERSION_CONFLICT';
  public readonly statusCode = 409;
  public readonly workspaceId: string;
  public readonly expectedVersion: number | null;
  public readonly currentVersion: number;

  constructor(workspaceId: string, expectedVersion: number | null, actualVersion: number) {
    super(
      expectedVersion === null
        ? `Catalog snapshot version guard required for workspace "${workspaceId}": missing expectedVersion, current authoritative version is ${actualVersion}.`
        : `Catalog snapshot conflict for workspace "${workspaceId}": expected version ${expectedVersion}, current authoritative version is ${actualVersion}.`
    );
    this.name = 'CatalogVersionConflictError';
    this.workspaceId = workspaceId;
    this.expectedVersion = expectedVersion;
    this.currentVersion = actualVersion;
  }
}

export class CatalogVersionValidationError extends Error {
  public readonly code = 'INVALID_CATALOG_VERSION';
  public readonly statusCode = 400;
  public readonly currentVersion?: number;

  constructor(message: string, currentVersion?: number) {
    super(message);
    this.name = 'CatalogVersionValidationError';
    this.currentVersion = currentVersion;
  }
}

export class WorkspaceLockOrderError extends Error {
  public readonly code = 'WORKSPACE_LOCK_ORDER_VIOLATION';
  public readonly statusCode = 409;
  public readonly heldWorkspaces: string[];
  public readonly requestedWorkspace: string;

  constructor(heldWorkspaces: string[], requestedWorkspace: string) {
    super(
      `[AIXSHOP Workspace Lock] Cross-workspace lock order violation: cannot acquire "${requestedWorkspace}" while holding [${heldWorkspaces.join(', ')}]. Acquire multi-workspace locks in deterministic lexicographical order.`
    );
    this.name = 'WorkspaceLockOrderError';
    this.heldWorkspaces = [...heldWorkspaces];
    this.requestedWorkspace = requestedWorkspace;
  }
}

export interface DatabaseRepository {
  // Database health & readiness
  ping(): Promise<boolean>;
  checkSchemaReadiness(): Promise<SchemaReadinessResult>;
  getBackendType(): 'postgres' | 'memory';
  close?(): Promise<void>;
  readonly protection?: ProtectionRepository;

  // Shared distributed rate limiting (Workstream G)
  consumeRateLimit(
    key: string,
    maxAttempts: number,
    windowMs: number
  ): Promise<{ allowed: boolean; count: number; resetAt: number }>;

  // Atomic Registration
  registerUser(data: RegisterUserData): Promise<RegisterUserResult>;

  // Users
  createUser(data: CreateUserData): Promise<UserRecord>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  getUserById(id: string): Promise<UserRecord | null>;
  updateUserPassword?(userId: string, passwordHash: string): Promise<void>;

  // Password Reset Recovery Tokens (Migration 014)
  createPasswordResetToken(data: {
    id: string;
    userId: string;
    tokenHash: string;
    expiresAt: string;
    requestedIp?: string;
  }): Promise<void>;
  invalidatePasswordResetToken(tokenId: string): Promise<void>;
  consumePasswordResetTokenAndUpdatePassword(
    tokenHash: string,
    newPasswordHash: string
  ): Promise<{ userId: string } | null>;

  // Account Email Verification Tokens (Migration 021)
  createEmailVerificationToken(data: {
    id: string;
    userId: string;
    tokenHash: string;
    expiresAt: string;
    requestedIp?: string;
  }): Promise<void>;
  invalidateEmailVerificationToken(tokenId: string): Promise<void>;
  consumeEmailVerificationToken(
    tokenHash: string
  ): Promise<{ userId: string; emailVerifiedAt: string } | null>;

  // Workspaces & Memberships
  createWorkspace(data: CreateWorkspaceData, ownerUserId: string): Promise<{ workspace: WorkspaceRecord; membership: WorkspaceMembershipRecord }>;
  getWorkspaceById(workspaceId: string): Promise<WorkspaceRecord | null>;
  getUserWorkspaces(userId: string): Promise<Array<WorkspaceRecord & { role: WorkspaceRole }>>;
  getMembership(workspaceId: string, userId: string): Promise<WorkspaceMembershipRecord | null>;

  // Sessions
  createSession(data: CreateSessionData): Promise<SessionRecord>;
  getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteUserSessions(userId: string): Promise<void>;
  updateSessionWorkspace(sessionId: string, newWorkspaceId: string): Promise<void>;
  deleteAccountAndOwnedWorkspaces(userId: string): Promise<DeleteAccountResult>;
  purgeExpiredEphemeralRecords(options?: {
    now?: Date;
    usedTokenRetentionMs?: number;
    limit?: number;
  }): Promise<ExpiredEphemeralCleanupResult>;
  tryWithRetentionCleanupLock?<T>(
    fn: () => Promise<T>
  ): Promise<{
    acquired: boolean;
    coordinationMode: 'postgres_advisory_lock' | 'memory_mutex' | 'in_process_only';
    result?: T;
  }>;

  // Workspace Operation Leases (Migration 014)
  acquireWorkspaceOperationLease(
    workspaceId: string,
    operationKey: string,
    leaseOwner: string,
    ttlMs: number
  ): Promise<{ acquired: boolean; leaseOwner?: string; expiresAt?: string }>;
  releaseWorkspaceOperationLease(
    workspaceId: string,
    operationKey: string,
    leaseOwner: string
  ): Promise<void>;

  // Stores
  getStoreByWorkspace(workspaceId: string): Promise<StoreProfile | null>;
  saveStoreProfile(workspaceId: string, profile: StoreProfile): Promise<StoreProfile>;

  // Distributed Workspace Lock & Authoritative Catalog Mutation (Workstream B)
  withWorkspaceLock<T>(
    workspaceId: string,
    fn: () => Promise<T>,
    options?: { lockTimeoutMs?: number }
  ): Promise<T>;

  mutateWorkspaceCatalog<T>(
    workspaceId: string,
    mutator: (
      catalog: StoragePayloadV1,
      authoritativeStore: StoreProfile
    ) => Promise<{ nextCatalog?: StoragePayloadV1; result: T }> | { nextCatalog?: StoragePayloadV1; result: T }
  ): Promise<T>;

  // Catalog
  loadWorkspaceCatalog(workspaceId: string): Promise<StoragePayloadV1 | null>;
  saveWorkspaceCatalog(
    workspaceId: string,
    payload: StoragePayloadV1,
    options?: { expectedVersion?: number }
  ): Promise<void>;
  
  // Specific Catalog Mutations (atomic, server-side validated)
  approveAction(
    workspaceId: string, 
    actionId: string, 
    customApprovedValue?: string
  ): Promise<{ action: ActionItem; product?: Product; catalogVersion?: number }>;

  dismissAction(
    workspaceId: string, 
    actionId: string
  ): Promise<{ action: ActionItem; catalogVersion?: number }>;

  recheckAction(
    workspaceId: string, 
    actionId: string
  ): Promise<{ action: ActionItem; catalogVersion?: number }>;

  importCatalog(
    workspaceId: string,
    candidates: ProductCandidate[]
  ): Promise<CatalogImportResult>;

  // GTIN Evidence Verification & Shopify Provenance (Migration 015)
  submitEvidenceDocument(params: {
    workspaceId: string;
    productId: string;
    title: string;
    type: EvidenceDocument['type'];
    issuer: string;
    dateVerified?: string;
    url?: string;
    evidencePurpose?: EvidencePurpose;
    submittedByUserId: string;
    id?: string;
  }): Promise<{ evidence: EvidenceDocument; catalogVersion?: number }>;

  getEvidenceDocumentById(
    workspaceId: string,
    evidenceId: string
  ): Promise<{ evidence: EvidenceDocument; productId: string; product?: Product } | null>;

  reviewEvidenceDocument(params: {
    workspaceId: string;
    evidenceId: string;
    decision: 'approved' | 'rejected';
    reviewerId: string;
    reviewerRole: string;
    principalType?: ReviewerPrincipalType;
    authMethod?: string;
    claimedReviewerId?: string;
    reason?: string;
    verificationSource?: 'server_reviewer';
  }): Promise<{ evidence: EvidenceDocument; auditEntry: EvidenceReviewAuditEntry; catalogVersion?: number }>;

  recordExternalRegistryVerification(params: {
    workspaceId: string;
    evidenceId: string;
    initiatedByReviewerId: string;
    initiatedByPrincipalType: ReviewerPrincipalType;
    initiatedByAuthMethod: string;
    claimedReviewerId?: string;
    evaluation: ExternalRegistryVerificationEvaluation;
  }): Promise<{ evidence: EvidenceDocument; auditEntry: EvidenceReviewAuditEntry; catalogVersion?: number }>;

  getPlatformReviewerGrant(userId: string): Promise<{
    platformRole: 'none' | 'platform_reviewer';
    scopes: string[];
    revokedAt?: string | null;
  } | null>;

  setPlatformReviewerGrant(params: {
    userId: string;
    platformRole: 'none' | 'platform_reviewer';
    scopes?: string[];
    revokedAt?: string | null;
  }): Promise<void>;

  listReviewerServicePrincipals(): Promise<ReviewerServicePrincipalRecord[]>;
  saveReviewerServicePrincipal(principal: ReviewerServicePrincipalRecord): Promise<ReviewerServicePrincipalRecord>;
  revokeReviewerServicePrincipal(principalId: string): Promise<void>;

  getEvidenceReviewAuditLog(workspaceId: string, evidenceId?: string): Promise<EvidenceReviewAuditEntry[]>;

  upsertShopifyProductProvenance(record: ShopifyProductProvenanceRecord): Promise<void>;
  getShopifyProductProvenance(workspaceId: string): Promise<ShopifyProductProvenanceRecord[]>;
  deleteShopifyProductProvenance(workspaceId: string, productId: string): Promise<void>;

  // Platform-Neutral Server-Owned Product Provenance (Migration 020)
  upsertProductProvenance(record: ProductProvenanceRecord): Promise<void>;
  getProductProvenance(workspaceId: string): Promise<ProductProvenanceRecord[]>;
  deleteProductProvenance(workspaceId: string, productId: string): Promise<void>;

  // Guest-to-Cloud Catalog Transfer Authorizations & Audit Trail (Migration 018)
  createGuestTransferAuthorization(record: GuestTransferAuthorizationRecord): Promise<GuestTransferAuthorizationRecord>;
  getGuestTransferAuthorizationByTokenHash(tokenHash: string): Promise<GuestTransferAuthorizationRecord | null>;
  getGuestTransferAuthorizationByIdempotencyKey(
    workspaceId: string,
    userId: string,
    idempotencyKey: string
  ): Promise<GuestTransferAuthorizationRecord | null>;
  markGuestTransferAuthorizationExpired(id: string): Promise<void>;
  commitGuestTransferAtomic(params: {
    authorizationId: string;
    workspaceId: string;
    userId: string;
    payloadSha256: string;
    conflictStrategy: GuestTransferConflictStrategy;
    guestPayload: StoragePayloadV1;
    buildMergedCatalog: (ctx: {
      existingCatalog: StoragePayloadV1 | null;
      authoritativeStore: StoreProfile;
      subscription: SubscriptionRecord | null;
      catalogVersionBefore: number;
    }) => {
      mergedPayload: StoragePayloadV1;
      summary: GuestTransferCommitResult;
      importedCount: number;
      skippedCount: number;
      conflictsCount: number;
    };
  }): Promise<GuestTransferCommitResult>;
  recordGuestTransferAudit(record: GuestTransferAuditRecord): Promise<void>;
  getGuestTransferAuditLog(workspaceId: string): Promise<GuestTransferAuditRecord[]>;

  // Billing & Subscriptions
  getSubscriptionByWorkspace(workspaceId: string): Promise<SubscriptionRecord | null>;
  getSubscriptionBySubscriptionId(subscriptionId: string): Promise<SubscriptionRecord | null>;
  saveSubscription(subscription: SubscriptionRecord): Promise<SubscriptionRecord>;
  getBillingEventById(eventId: string): Promise<BillingEventRecord | null>;
  saveBillingEvent(event: BillingEventRecord): Promise<void>;
  claimBillingEvent(
    event: BillingEventRecord,
    leaseOptions?: { leaseOwner?: string; leaseDurationMs?: number }
  ): Promise<{ claimed: boolean; event: BillingEventRecord | null; leaseOwner?: string }>;
  listRecoverableBillingEvents(options?: {
    maxAttempts?: number;
    limit?: number;
    provider?: string;
  }): Promise<BillingEventRecord[]>;
  finalizeExpiredExhaustedBillingEvents(options?: {
    maxAttempts?: number;
    limit?: number;
    provider?: string;
    reason?: string;
  }): Promise<BillingEventRecord[]>;
  claimBillingEventForRecovery(
    eventId: string,
    options?: {
      leaseOwner?: string;
      leaseDurationMs?: number;
      maxAttempts?: number;
      allowReplayFailed?: boolean;
      provider?: string;
    }
  ): Promise<{ claimed: boolean; event: BillingEventRecord | null; leaseOwner?: string }>;
  renewBillingEventLease(eventId: string, leaseOwner: string, extendMs?: number): Promise<boolean>;
  updateBillingEventStatus(
    eventId: string,
    status: BillingEventStatus,
    payload?: any,
    leaseOwner?: string
  ): Promise<void>;
  markBillingEventFailure(params: {
    eventId: string;
    leaseOwner?: string;
    status: 'failed' | 'permanently_failed';
    errorMessage: string;
    nextRetryAt?: string | null;
  }): Promise<void>;
  applyBillingTransition(params: {
    eventId: string;
    subscription: SubscriptionRecord;
    storeProfileUpdate?: { tier: PlanTier; skuLimit?: number };
    markProcessed?: boolean;
    leaseOwner?: string;
  }): Promise<void>;

  // Billing Lifecycle Email Deliveries (Migration 019)
  getWorkspaceBillingRecipient(workspaceId: string): Promise<WorkspaceBillingRecipient | null>;
  createOrClaimBillingEmailDelivery(params: {
    id: string;
    workspaceId: string;
    deliveryKey: string;
    eventType: BillingEmailEventType;
    recipientEmail: string;
    tier?: string | null;
    amountCents?: number | null;
    currency?: string | null;
    payload?: Record<string, unknown>;
    allowRetryFailed?: boolean;
    maxAttempts?: number;
  }): Promise<{ claimed: boolean; record: BillingEmailDeliveryRecord }>;
  updateBillingEmailDeliveryStatus(
    id: string,
    updates: {
      status: BillingEmailDeliveryStatus;
      smtpMessageAccepted?: boolean;
      inboxDeliveryConfirmed?: boolean;
      messageId?: string | null;
      errorMessage?: string | null;
      nextRetryAt?: string | null;
      sentAt?: string | null;
      payload?: Record<string, unknown>;
    }
  ): Promise<BillingEmailDeliveryRecord>;
  getBillingEmailDeliveryByKey(deliveryKey: string): Promise<BillingEmailDeliveryRecord | null>;
  listBillingEmailDeliveries(workspaceId: string, limit?: number): Promise<BillingEmailDeliveryRecord[]>;
  listFailedBillingEmailDeliveries(limitOrOptions?: number | { limit?: number }): Promise<BillingEmailDeliveryRecord[]>;

  // Catalog Audit Runs
  createAuditRun(data: CreateAuditRunData): Promise<AuditRunRecord>;
  updateAuditRun(id: string, updates: UpdateAuditRunData): Promise<AuditRunRecord>;
  getAuditRunById(id: string, workspaceId: string): Promise<AuditRunRecord | null>;
  getLatestAuditRunByWorkspace(workspaceId: string): Promise<AuditRunRecord | null>;
  executeWorkspaceAudit(workspaceId: string): Promise<{ auditRun: AuditRunRecord; catalog: StoragePayloadV1 }>;

  // Workstream B: Audit History & Evidence Snapshots
  getAuditRunsHistory(
    workspaceId: string, 
    options?: { limit?: number; cursor?: string }
  ): Promise<{ items: Array<AuditRunRecord & { snapshotAvailable: boolean }>; nextCursor: string | null; totalCount: number }>;

  getHistoricalAuditSnapshot(
    workspaceId: string, 
    auditRunId: string
  ): Promise<import('../../domain/audit/historicalTypes').HistoricalAuditSnapshot | null>;

  compareHistoricalAudits(
    workspaceId: string,
    baseAuditId: string,
    targetAuditId: string
  ): Promise<import('../../domain/audit/historicalTypes').AuditComparisonResult | null>;

  // Workstream C: Shopify Integration
  getShopifyConnection(workspaceId: string): Promise<import('../shopify/types').ShopifyConnectionRecord | null>;
  getShopifyConnectionByShop(shopDomain: string): Promise<import('../shopify/types').ShopifyConnectionRecord | null>;
  listShopifyConnectionsByShop(shopDomain: string): Promise<import('../shopify/types').ShopifyConnectionRecord[]>;
  saveShopifyConnection(conn: import('../shopify/types').ShopifyConnectionRecord): Promise<import('../shopify/types').ShopifyConnectionRecord>;
  deleteShopifyConnection(workspaceId: string): Promise<void>;
  saveShopifyOAuthState(state: { id: string; workspaceId: string; shopDomain: string; expiresAt: string }): Promise<void>;
  getAndConsumeShopifyOAuthState(stateId: string): Promise<{ id: string; workspaceId: string; shopDomain: string; expiresAt: string } | null>;
  createShopifySyncRun(run: import('../shopify/types').ShopifySyncRunRecord): Promise<import('../shopify/types').ShopifySyncRunRecord>;
  updateShopifySyncRun(
    id: string,
    workspaceId: string,
    updates: Partial<import('../shopify/types').ShopifySyncRunRecord>
  ): Promise<import('../shopify/types').ShopifySyncRunRecord>;
  getShopifySyncRunById(id: string, workspaceId: string): Promise<import('../shopify/types').ShopifySyncRunRecord | null>;
  getLatestShopifySyncRun(workspaceId: string): Promise<import('../shopify/types').ShopifySyncRunRecord | null>;
  getShopifySyncRuns(workspaceId: string, limit?: number): Promise<import('../shopify/types').ShopifySyncRunRecord[]>;
  claimShopifyWebhookEvent(
    event: import('../shopify/types').ShopifyWebhookEventRecord,
    leaseOptions?: { leaseOwner?: string; leaseDurationMs?: number }
  ): Promise<import('../shopify/types').ShopifyWebhookClaimResult>;
  updateShopifyWebhookEventStatus(
    eventId: string,
    shopDomain: string,
    topic: string,
    status: 'processing' | 'processed' | 'failed' | 'ignored',
    error?: string,
    leaseOwner?: string,
    nextRetryAt?: string | null
  ): Promise<void>;
  listRecoverableShopifyWebhookEvents(options?: {
    maxAttempts?: number;
    limit?: number;
    workspaceId?: string;
  }): Promise<import('../shopify/types').ShopifyWebhookEventRecord[]>;
  countFailedShopifyWebhookEvents(workspaceId: string): Promise<number>;
  recordShopifyComplianceEvent(
    event: import('../shopify/types').ShopifyComplianceEventRecord
  ): Promise<{
    recorded: boolean;
    duplicate: boolean;
    event: import('../shopify/types').ShopifyComplianceEventRecord;
  }>;
  listShopifyComplianceEvents(shopDomain: string): Promise<import('../shopify/types').ShopifyComplianceEventRecord[]>;
  redactShopifyShopData(shopDomain: string): Promise<{
    workspacesAffected: string[];
    redactedConnections: number;
    clearedOauthStates: number;
    deletedProvenanceRows: number;
  }>;
  commitShopifyCatalogSyncAtomic(params: {
    workspaceId: string;
    syncRunId: string;
    syncRunUpdates: Partial<import('../shopify/types').ShopifySyncRunRecord>;
    buildNextCatalog: (
      catalog: StoragePayloadV1,
      authoritativeStore: StoreProfile
    ) => Promise<{
      nextCatalog?: StoragePayloadV1;
      provenanceRecords: ShopifyProductProvenanceRecord[];
    }> | {
      nextCatalog?: StoragePayloadV1;
      provenanceRecords: ShopifyProductProvenanceRecord[];
    };
  }): Promise<{
    syncRun: import('../shopify/types').ShopifySyncRunRecord;
    catalogVersion?: number;
  }>;
  commitShopifyWebhookMutationAtomic<T = void>(params: {
    workspaceId: string;
    shopDomain: string;
    topic: string;
    eventId: string;
    leaseOwner?: string;
    defaultWebhookStatus: 'processed' | 'ignored';
    applyMutation: (
      catalog: StoragePayloadV1,
      authoritativeStore: StoreProfile,
      subscription: SubscriptionRecord | null
    ) => Promise<{
      nextCatalog?: StoragePayloadV1;
      nextStoreProfile?: StoreProfile;
      provenanceUpserts?: ShopifyProductProvenanceRecord[];
      provenanceDeletes?: string[];
      disconnectShopifyConnection?: boolean;
      webhookStatus?: 'processed' | 'ignored';
      webhookError?: string;
      result: T;
    }> | {
      nextCatalog?: StoragePayloadV1;
      nextStoreProfile?: StoreProfile;
      provenanceUpserts?: ShopifyProductProvenanceRecord[];
      provenanceDeletes?: string[];
      disconnectShopifyConnection?: boolean;
      webhookStatus?: 'processed' | 'ignored';
      webhookError?: string;
      result: T;
    };
  }): Promise<{
    result: T;
    catalogVersion?: number;
  }>;
  withShopifyRefreshLock<T>(
    workspaceId: string,
    fn: (
      connection: import('../shopify/types').ShopifyConnectionRecord,
      saveConnection: (conn: import('../shopify/types').ShopifyConnectionRecord) => Promise<import('../shopify/types').ShopifyConnectionRecord>
    ) => Promise<T>
  ): Promise<T>;

  // Shopify Approved Write-Back Operations (Migration 019)
  createOrClaimShopifyWriteBackOperation(params: {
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
    idempotencyKey: string;
    operatorUserId: string;
    auditMetadata?: Record<string, any>;
  }): Promise<{
    claimed: boolean;
    conflictReason?: string;
    record: ShopifyWriteBackOperationRecord;
  }>;
  completeShopifyWriteBackOperation(params: {
    operationId: string;
    workspaceId: string;
    actionId: string;
    status: ShopifyWriteBackStatus;
    verifiedValue?: string | null;
    shopifyMutationId?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    auditMetadata?: Record<string, any>;
    markActionAppliedExternally?: boolean;
    operatorUserId: string;
    shopDomain: string;
    beforeValue?: string | null;
    approvedValue: string;
    fieldPath: string;
    shopifyProductGid: string;
    shopifyVariantGid?: string | null;
  }): Promise<{
    operation: ShopifyWriteBackOperationRecord;
    action?: ActionItem;
    catalogVersion?: number;
  }>;
  listShopifyWriteBackOperations(workspaceId: string, limit?: number): Promise<ShopifyWriteBackOperationRecord[]>;
  getShopifyWriteBackOperationByKey(
    workspaceId: string,
    idempotencyKey: string
  ): Promise<ShopifyWriteBackOperationRecord | null>;
  getWorkspaceBusinessProfile(workspaceId: string): Promise<import('../../domain/businessProfile/types').WorkspaceBusinessProfile | null>;
  saveWorkspaceBusinessProfile(profile: import('../../domain/businessProfile/types').WorkspaceBusinessProfile): Promise<import('../../domain/businessProfile/types').WorkspaceBusinessProfile>;
  saveVisibilityImport(record: import('../../domain/monitoring/aiVisibilityTypes').VisibilityImportRecord): Promise<import('../../domain/monitoring/aiVisibilityTypes').VisibilityImportRecord>;
  getVisibilityImportByHash(workspaceId: string, contentHash: string): Promise<import('../../domain/monitoring/aiVisibilityTypes').VisibilityImportRecord | null>;
  saveVisibilityMetrics(metrics: import('../../domain/monitoring/aiVisibilityTypes').VisibilityMetricRecord[]): Promise<void>;
  saveVisibilityImportAtomic(
    record: import('../../domain/monitoring/aiVisibilityTypes').VisibilityImportRecord,
    metrics: import('../../domain/monitoring/aiVisibilityTypes').VisibilityMetricRecord[],
    options?: { conflictPolicy?: import('../../domain/monitoring/aiVisibilityTypes').VisibilityConflictPolicy }
  ): Promise<{
    importRecord: import('../../domain/monitoring/aiVisibilityTypes').VisibilityImportRecord;
    metricsSaved: number;
    duplicateImport?: boolean;
    replacedCount?: number;
  }>;
  getVisibilityObservationHistory?(
    workspaceId: string,
    limit?: number
  ): Promise<import('../../domain/monitoring/aiVisibilityTypes').VisibilityObservationHistoryRecord[]>;
  getVisibilitySummary(workspaceId: string): Promise<import('../../domain/monitoring/aiVisibilityTypes').VisibilitySummary>;

  // AI Commerce Phase 1–3: Store Knowledge, Domain Verification, Product Intelligence & Feed Lifecycle (Migration 022)
  getStoreKnowledgeProfile(
    workspaceId: string
  ): Promise<import('../../domain/intelligence/types').StoreKnowledgeProfile | null>;
  saveStoreKnowledgeProfile(
    profile: import('../../domain/intelligence/types').StoreKnowledgeProfile
  ): Promise<import('../../domain/intelligence/types').StoreKnowledgeProfile>;
  saveDomainVerificationChallenge(
    challenge: import('../../domain/intelligence/types').DomainVerificationChallengeRecord
  ): Promise<import('../../domain/intelligence/types').DomainVerificationChallengeRecord>;
  getDomainVerificationChallengeById(
    workspaceId: string,
    challengeId: string
  ): Promise<import('../../domain/intelligence/types').DomainVerificationChallengeRecord | null>;
  listDomainVerificationChallenges(
    workspaceId: string
  ): Promise<import('../../domain/intelligence/types').DomainVerificationChallengeRecord[]>;
  saveProductIntelligenceSnapshot(
    snapshot: import('../../domain/intelligence/types').UnifiedProductIntelligenceSnapshot
  ): Promise<import('../../domain/intelligence/types').UnifiedProductIntelligenceSnapshot>;
  getProductIntelligenceSnapshot(
    workspaceId: string
  ): Promise<import('../../domain/intelligence/types').UnifiedProductIntelligenceSnapshot | null>;
  saveFeedPlatformStatus(
    status: import('../../domain/intelligence/types').FeedPlatformStatusRecord
  ): Promise<import('../../domain/intelligence/types').FeedPlatformStatusRecord>;
  listFeedPlatformStatuses(
    workspaceId: string
  ): Promise<import('../../domain/intelligence/types').FeedPlatformStatusRecord[]>;
}

export type AuditRunStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED';

export interface AuditRunRecord {
  id: string;
  workspaceId: string;
  status: AuditRunStatus;
  productsEvaluated: number;
  rulesEvaluated: number;
  findingsCount: number;
  summary: Record<string, any>;
  metadata: Record<string, any>;
  errorMessage?: string | null;
  startedAt: string;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAuditRunData {
  id: string;
  workspaceId: string;
  status: AuditRunStatus;
  productsEvaluated?: number;
  rulesEvaluated?: number;
  findingsCount?: number;
  summary?: Record<string, any>;
  metadata?: Record<string, any>;
  startedAt?: string;
}

export interface UpdateAuditRunData {
  status?: AuditRunStatus;
  productsEvaluated?: number;
  rulesEvaluated?: number;
  findingsCount?: number;
  summary?: Record<string, any>;
  metadata?: Record<string, any>;
  errorMessage?: string | null;
  completedAt?: string | null;
}

