import crypto from 'node:crypto';
import type { Product } from '../../types';
import type { DatabaseRepository } from '../db/repository';
import type { ProtectionRepository } from '../db/protectionRepository';
import {
  buildChangeEventIdempotencyInput,
  canonicalizeJson,
  diffProductObservations,
  normalizeProductObservation,
  type CanonicalProductSnapshotData,
  type FieldChangeDescriptor,
  type NormalizeProductOptions,
} from '../../domain/protection/changeDetection';
import type {
  ProtectionDataSource,
  ProtectionFieldAvailability,
} from '../../domain/protection/types';
import type { CatalogChangeEventRecord } from '../../domain/protection/changeEventTypes';
import type { TrustedGtinVerificationContext } from '../../domain/audit/categoryApplicability';
import type {
  RiskDetectionThresholds,
  RiskSyncContext,
} from '../../domain/protection/riskDetection';
import {
  detectAndPersistCatalogRisks,
  evaluateAndPersistRisksForChangeEvents,
  type RiskDetectionRunSummary,
} from './riskDetectionService';

export interface CatalogObservationResult {
  status: 'baseline_created' | 'updated' | 'unchanged' | 'deleted' | 'skipped_unavailable' | 'failed';
  productId: string;
  source: ProtectionDataSource;
  sourceEventRef: string | null;
  snapshotsCreated: number;
  snapshotsDeduplicated: number;
  changeEventsCreated: number;
  changeEventsDeduplicated: number;
  previousSnapshotId: string | null;
  currentSnapshotId: string | null;
  riskDetection?: RiskDetectionRunSummary;
  error?: string;
}

export interface CatalogObservationBatchSummary {
  status: 'completed' | 'partial_failure' | 'skipped_unavailable';
  source: ProtectionDataSource;
  sourceEventRef: string | null;
  isCompleteSync: boolean;
  deletionsInferred: false;
  productsObserved: number;
  baselineSnapshotsCreated: number;
  snapshotsCreated: number;
  snapshotsDeduplicated: number;
  changeEventsCreated: number;
  changeEventsDeduplicated: number;
  unchangedProducts: number;
  failedProducts: number;
  riskDetection?: RiskDetectionRunSummary;
  errors: Array<{ productId: string; message: string }>;
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function hasShopifyInventoryScope(grantedScopes?: string | null): boolean {
  if (!grantedScopes || typeof grantedScopes !== 'string') return false;
  const scopes = grantedScopes
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return scopes.includes('read_inventory') || scopes.includes('write_inventory');
}

/**
 * Resolves the authoritative tenant-scoped storeId for a workspace.
 * Never resolves by Shopify shop domain or numeric ID alone.
 */
export async function resolveProtectionStoreId(
  protection: ProtectionRepository,
  workspaceId: string
): Promise<string> {
  if (typeof protection.resolveStoreId === 'function') {
    const resolved = await protection.resolveStoreId(workspaceId);
    if (resolved) return resolved;
  }
  return `store_${workspaceId}`;
}

export function buildDeterministicChangeEventId(params: {
  workspaceId: string;
  storeId: string;
  descriptor: FieldChangeDescriptor;
  sourceVersion: string | null;
  previousContentHash: string | null;
  currentContentHash: string | null;
}): string {
  const input = buildChangeEventIdempotencyInput(params);
  return `chg_${sha256Hex(input).slice(0, 40)}`;
}

/**
 * Observes a single committed product (create or update or sync) against the latest
 * stored Protection snapshot and persists new immutable snapshots and field-level change events.
 * Safe and idempotent across retries and across webhook/sync/reconciliation sources.
 */
export async function observeCommittedProduct(params: {
  repo: DatabaseRepository;
  workspaceId: string;
  storeId?: string;
  product: Product;
  source: ProtectionDataSource;
  sourceEventRef?: string | null;
  isExplicitCreate?: boolean;
  capturedAt?: string;
  normalizeOptions?: NormalizeProductOptions;
  trustedGtinContext?: TrustedGtinVerificationContext;
  riskThresholds?: Partial<RiskDetectionThresholds>;
  syncContext?: RiskSyncContext;
}): Promise<CatalogObservationResult> {
  const protection = params.repo.protection;
  const sourceEventRef = params.sourceEventRef?.trim() || null;

  if (!protection) {
    return {
      status: 'skipped_unavailable',
      productId: params.product.id,
      source: params.source,
      sourceEventRef,
      snapshotsCreated: 0,
      snapshotsDeduplicated: 0,
      changeEventsCreated: 0,
      changeEventsDeduplicated: 0,
      previousSnapshotId: null,
      currentSnapshotId: null,
    };
  }

  let storeId = params.storeId;
  try {
    if (!storeId) {
      storeId = await resolveProtectionStoreId(protection, params.workspaceId);
    }

    const capturedAt = params.capturedAt || new Date().toISOString();
    const obs = normalizeProductObservation(params.product, params.normalizeOptions);
    const contentHash = sha256Hex(obs.canonicalPayload);

    const latestSnapshot = await protection.getLatestSnapshot(
      params.workspaceId,
      storeId,
      obs.productId,
      null
    );

    // Unchanged canonical content: avoid duplicate snapshots and suppress all false events
    if (latestSnapshot && latestSnapshot.contentHash === contentHash) {
      return {
        status: 'unchanged',
        productId: obs.productId,
        source: params.source,
        sourceEventRef,
        snapshotsCreated: 0,
        snapshotsDeduplicated: 1,
        changeEventsCreated: 0,
        changeEventsDeduplicated: 0,
        previousSnapshotId: latestSnapshot.id,
        currentSnapshotId: latestSnapshot.id,
      };
    }

    let snapshotsCreated = 0;
    let snapshotsDeduplicated = 0;
    let changeEventsCreated = 0;
    let changeEventsDeduplicated = 0;

    // Persist product snapshot
    const prodSnapRes = await protection.createSnapshot({
      workspaceId: params.workspaceId,
      storeId,
      entityType: 'product',
      productId: obs.productId,
      variantId: null,
      source: params.source,
      sourceVersion: obs.sourceVersion,
      snapshotData: obs.snapshotData,
      contentHash,
      capturedAt,
    });
    if (prodSnapRes.deduplicated) snapshotsDeduplicated++;
    else snapshotsCreated++;

    // Persist variant snapshots for each current variant (preserves removed variant snapshots untouched)
    for (const vObs of obs.variants) {
      const vHash = sha256Hex(vObs.canonicalPayload);
      const vSnapRes = await protection.createSnapshot({
        workspaceId: params.workspaceId,
        storeId,
        entityType: 'variant',
        productId: obs.productId,
        variantId: vObs.variantId,
        source: params.source,
        sourceVersion: obs.sourceVersion,
        snapshotData: vObs.snapshotData,
        contentHash: vHash,
        capturedAt,
      });
      if (vSnapRes.deduplicated) snapshotsDeduplicated++;
      else snapshotsCreated++;
    }

    // First observation (no previous snapshot)
    if (!latestSnapshot) {
      const baselineEvents: CatalogChangeEventRecord[] = [];
      if (params.isExplicitCreate) {
        const descriptor: FieldChangeDescriptor = {
          productId: obs.productId,
          variantId: null,
          changeType: 'product_created',
          fieldPath: null,
          previousValue: null,
          currentValue: obs.snapshotData,
          previousAvailability: 'missing',
          currentAvailability: 'present',
        };
        const eventId = buildDeterministicChangeEventId({
          workspaceId: params.workspaceId,
          storeId,
          descriptor,
          sourceVersion: obs.sourceVersion,
          previousContentHash: null,
          currentContentHash: contentHash,
        });
        const evRes = await protection.createChangeEvent({
          workspaceId: params.workspaceId,
          storeId,
          eventId,
          productId: obs.productId,
          variantId: null,
          changeType: 'product_created',
          fieldPath: null,
          previousValue: null,
          currentValue: obs.snapshotData,
          previousAvailability: 'missing',
          currentAvailability: 'present',
          source: params.source,
          sourceEventRef,
          previousSnapshotId: null,
          currentSnapshotId: prodSnapRes.snapshot.id,
          detectedAt: capturedAt,
        });
        if (evRes.duplicate) changeEventsDeduplicated++;
        else changeEventsCreated++;
        baselineEvents.push(evRes.event);
      }

      const riskDetection = await detectAndPersistCatalogRisks({
        repo: params.repo,
        workspaceId: params.workspaceId,
        storeId,
        product: params.product,
        snapshotId: prodSnapRes.snapshot.id,
        committedEvents: baselineEvents,
        source: params.source,
        sourceEventRef,
        observedAt: capturedAt,
        syncContext: params.syncContext,
        normalizeOptions: params.normalizeOptions,
        trustedGtinContext: params.trustedGtinContext,
        thresholds: params.riskThresholds,
      });

      return {
        status: 'baseline_created',
        productId: obs.productId,
        source: params.source,
        sourceEventRef,
        snapshotsCreated,
        snapshotsDeduplicated,
        changeEventsCreated,
        changeEventsDeduplicated,
        previousSnapshotId: null,
        currentSnapshotId: prodSnapRes.snapshot.id,
        riskDetection,
      };
    }

    // Subsequent observation: diff meaningful fields individually
    const descriptors = diffProductObservations(
      obs.productId,
      latestSnapshot.snapshotData,
      obs.snapshotData
    );

    const committedEvents: CatalogChangeEventRecord[] = [];
    for (const descriptor of descriptors) {
      const eventId = buildDeterministicChangeEventId({
        workspaceId: params.workspaceId,
        storeId,
        descriptor,
        sourceVersion: obs.sourceVersion,
        previousContentHash: latestSnapshot.contentHash,
        currentContentHash: contentHash,
      });
      const evRes = await protection.createChangeEvent({
        workspaceId: params.workspaceId,
        storeId,
        eventId,
        productId: descriptor.productId,
        variantId: descriptor.variantId,
        changeType: descriptor.changeType,
        fieldPath: descriptor.fieldPath,
        previousValue: descriptor.previousValue,
        currentValue: descriptor.currentValue,
        previousAvailability: descriptor.previousAvailability,
        currentAvailability: descriptor.currentAvailability,
        source: params.source,
        sourceEventRef,
        previousSnapshotId: latestSnapshot.id,
        currentSnapshotId: prodSnapRes.snapshot.id,
        detectedAt: capturedAt,
      });
      if (evRes.duplicate) changeEventsDeduplicated++;
      else changeEventsCreated++;
      committedEvents.push(evRes.event);
    }

    const riskDetection = await detectAndPersistCatalogRisks({
      repo: params.repo,
      workspaceId: params.workspaceId,
      storeId,
      product: params.product,
      snapshotId: prodSnapRes.snapshot.id,
      committedEvents,
      source: params.source,
      sourceEventRef,
      observedAt: capturedAt,
      syncContext: params.syncContext,
      normalizeOptions: params.normalizeOptions,
      trustedGtinContext: params.trustedGtinContext,
      thresholds: params.riskThresholds,
    });

    return {
      status: descriptors.length > 0 ? 'updated' : 'unchanged',
      productId: obs.productId,
      source: params.source,
      sourceEventRef,
      snapshotsCreated,
      snapshotsDeduplicated,
      changeEventsCreated,
      changeEventsDeduplicated,
      previousSnapshotId: latestSnapshot.id,
      currentSnapshotId: prodSnapRes.snapshot.id,
      riskDetection,
    };
  } catch (err: any) {
    const message = err?.message || 'Unexpected Protection persistence error';
    console.warn(
      `[AIXSHOP Catalog Protection] Post-commit observation failed for workspace=${params.workspaceId} product=${params.product.id} source=${params.source}: ${message}`
    );
    return {
      status: 'failed',
      productId: params.product.id,
      source: params.source,
      sourceEventRef,
      snapshotsCreated: 0,
      snapshotsDeduplicated: 0,
      changeEventsCreated: 0,
      changeEventsDeduplicated: 0,
      previousSnapshotId: null,
      currentSnapshotId: null,
      error: message,
    };
  }
}

/**
 * Records a product deletion event while preserving the last-known historical snapshot.
 * If no prior snapshot exists yet and the pre-delete product is available, captures it first
 * so historical evidence is never erased or lost.
 */
export async function observeCommittedProductDeletion(params: {
  repo: DatabaseRepository;
  workspaceId: string;
  storeId?: string;
  productId: string;
  deletedProduct?: Product | null;
  source: ProtectionDataSource;
  sourceEventRef?: string | null;
  capturedAt?: string;
  normalizeOptions?: NormalizeProductOptions;
}): Promise<CatalogObservationResult> {
  const protection = params.repo.protection;
  const sourceEventRef = params.sourceEventRef?.trim() || null;

  if (!protection) {
    return {
      status: 'skipped_unavailable',
      productId: params.productId,
      source: params.source,
      sourceEventRef,
      snapshotsCreated: 0,
      snapshotsDeduplicated: 0,
      changeEventsCreated: 0,
      changeEventsDeduplicated: 0,
      previousSnapshotId: null,
      currentSnapshotId: null,
    };
  }

  try {
    const storeId = params.storeId || (await resolveProtectionStoreId(protection, params.workspaceId));
    const capturedAt = params.capturedAt || new Date().toISOString();

    let snapshotsCreated = 0;
    let snapshotsDeduplicated = 0;

    let lastKnownSnapshot = await protection.getLatestSnapshot(
      params.workspaceId,
      storeId,
      params.productId,
      null
    );

    // If product existed in catalog prior to deletion but had no snapshot yet, preserve it now!
    if (!lastKnownSnapshot && params.deletedProduct) {
      const obs = normalizeProductObservation(params.deletedProduct, params.normalizeOptions);
      const contentHash = sha256Hex(obs.canonicalPayload);
      const snapRes = await protection.createSnapshot({
        workspaceId: params.workspaceId,
        storeId,
        entityType: 'product',
        productId: params.productId,
        variantId: null,
        source: params.source,
        sourceVersion: obs.sourceVersion,
        snapshotData: obs.snapshotData,
        contentHash,
        capturedAt,
      });
      lastKnownSnapshot = snapRes.snapshot;
      if (snapRes.deduplicated) snapshotsDeduplicated++;
      else snapshotsCreated++;
    }

    const previousValue = lastKnownSnapshot
      ? (lastKnownSnapshot.snapshotData as CanonicalProductSnapshotData)
      : null;
    const previousAvailability: ProtectionFieldAvailability = lastKnownSnapshot
      ? 'present'
      : 'missing';
    const deletionKey = canonicalizeJson({
      workspaceId: params.workspaceId,
      storeId,
      productId: params.productId,
      changeType: 'product_deleted',
      previousSnapshotHash: lastKnownSnapshot?.contentHash ?? 'no_prior_snapshot',
    });
    const eventId = `chg_${sha256Hex(deletionKey).slice(0, 40)}`;

    const evRes = await protection.createChangeEvent({
      workspaceId: params.workspaceId,
      storeId,
      eventId,
      productId: params.productId,
      variantId: null,
      changeType: 'product_deleted',
      fieldPath: null,
      previousValue,
      currentValue: null,
      previousAvailability,
      currentAvailability: 'missing',
      source: params.source,
      sourceEventRef,
      previousSnapshotId: lastKnownSnapshot?.id ?? null,
      currentSnapshotId: null,
      detectedAt: capturedAt,
    });

    const riskDetection = await evaluateAndPersistRisksForChangeEvents({
      repo: params.repo,
      workspaceId: params.workspaceId,
      storeId,
      events: [evRes.event],
      syncContext: {
        isPartialSync: false,
        explicitDeletionConfirmed: true,
        deletionsInferred: false,
      },
    });

    return {
      status: 'deleted',
      productId: params.productId,
      source: params.source,
      sourceEventRef,
      snapshotsCreated,
      snapshotsDeduplicated,
      changeEventsCreated: evRes.duplicate ? 0 : 1,
      changeEventsDeduplicated: evRes.duplicate ? 1 : 0,
      previousSnapshotId: lastKnownSnapshot?.id ?? null,
      currentSnapshotId: null,
      riskDetection,
    };
  } catch (err: any) {
    const message = err?.message || 'Unexpected Protection deletion observation error';
    console.warn(
      `[AIXSHOP Catalog Protection] Post-commit deletion observation failed for workspace=${params.workspaceId} product=${params.productId}: ${message}`
    );
    return {
      status: 'failed',
      productId: params.productId,
      source: params.source,
      sourceEventRef,
      snapshotsCreated: 0,
      snapshotsDeduplicated: 0,
      changeEventsCreated: 0,
      changeEventsDeduplicated: 0,
      previousSnapshotId: null,
      currentSnapshotId: null,
      error: message,
    };
  }
}

/**
 * Observes a batch of actually committed products from a Shopify sync or reconciliation run.
 * IMPORTANT: Never infers product deletions from unseen products in partial or complete sync batches.
 */
export async function observeCommittedCatalogBatch(params: {
  repo: DatabaseRepository;
  workspaceId: string;
  products: Product[];
  source: ProtectionDataSource;
  sourceEventRef?: string | null;
  isCompleteSync: boolean;
  capturedAt?: string;
  normalizeOptions?: NormalizeProductOptions;
  trustedGtinContext?: TrustedGtinVerificationContext;
  riskThresholds?: Partial<RiskDetectionThresholds>;
}): Promise<CatalogObservationBatchSummary> {
  const protection = params.repo.protection;
  const sourceEventRef = params.sourceEventRef?.trim() || null;

  if (!protection) {
    return {
      status: 'skipped_unavailable',
      source: params.source,
      sourceEventRef,
      isCompleteSync: params.isCompleteSync,
      deletionsInferred: false,
      productsObserved: 0,
      baselineSnapshotsCreated: 0,
      snapshotsCreated: 0,
      snapshotsDeduplicated: 0,
      changeEventsCreated: 0,
      changeEventsDeduplicated: 0,
      unchangedProducts: 0,
      failedProducts: 0,
      errors: [],
    };
  }

  let storeId: string;
  try {
    storeId = await resolveProtectionStoreId(protection, params.workspaceId);
  } catch (err: any) {
    const message = err?.message || 'Failed to resolve authoritative storeId';
    return {
      status: 'partial_failure',
      source: params.source,
      sourceEventRef,
      isCompleteSync: params.isCompleteSync,
      deletionsInferred: false,
      productsObserved: params.products.length,
      baselineSnapshotsCreated: 0,
      snapshotsCreated: 0,
      snapshotsDeduplicated: 0,
      changeEventsCreated: 0,
      changeEventsDeduplicated: 0,
      unchangedProducts: 0,
      failedProducts: params.products.length,
      errors: params.products.map((p) => ({ productId: p.id, message })),
    };
  }

  const capturedAt = params.capturedAt || new Date().toISOString();
  let baselineSnapshotsCreated = 0;
  let snapshotsCreated = 0;
  let snapshotsDeduplicated = 0;
  let changeEventsCreated = 0;
  let changeEventsDeduplicated = 0;
  let unchangedProducts = 0;
  let failedProducts = 0;
  const errors: Array<{ productId: string; message: string }> = [];
  const batchRiskDetection: RiskDetectionRunSummary = {
    status: 'completed',
    candidatesDetected: 0,
    issuesCreated: 0,
    issuesDeduplicated: 0,
    failedCount: 0,
    errors: [],
    createdIssueIds: [],
  };

  for (const product of params.products) {
    const res = await observeCommittedProduct({
      repo: params.repo,
      workspaceId: params.workspaceId,
      storeId,
      product,
      source: params.source,
      sourceEventRef,
      capturedAt,
      normalizeOptions: params.normalizeOptions,
      trustedGtinContext: params.trustedGtinContext,
      riskThresholds: params.riskThresholds,
      syncContext: {
        isPartialSync: !params.isCompleteSync,
        deletionsInferred: false,
      },
    });

    snapshotsCreated += res.snapshotsCreated;
    snapshotsDeduplicated += res.snapshotsDeduplicated;
    changeEventsCreated += res.changeEventsCreated;
    changeEventsDeduplicated += res.changeEventsDeduplicated;

    if (res.riskDetection) {
      batchRiskDetection.candidatesDetected += res.riskDetection.candidatesDetected;
      batchRiskDetection.issuesCreated += res.riskDetection.issuesCreated;
      batchRiskDetection.issuesDeduplicated += res.riskDetection.issuesDeduplicated;
      batchRiskDetection.failedCount += res.riskDetection.failedCount;
      batchRiskDetection.errors.push(...res.riskDetection.errors);
      batchRiskDetection.createdIssueIds.push(...res.riskDetection.createdIssueIds);
    }

    if (res.status === 'baseline_created') {
      baselineSnapshotsCreated++;
    } else if (res.status === 'unchanged') {
      unchangedProducts++;
    } else if (res.status === 'failed') {
      failedProducts++;
      errors.push({ productId: product.id, message: res.error || 'Unknown error' });
    }
  }

  batchRiskDetection.status =
    batchRiskDetection.failedCount > 0 ? 'partial_failure' : 'completed';

  return {
    status: failedProducts > 0 ? 'partial_failure' : 'completed',
    source: params.source,
    sourceEventRef,
    isCompleteSync: params.isCompleteSync,
    deletionsInferred: false,
    productsObserved: params.products.length,
    baselineSnapshotsCreated,
    snapshotsCreated,
    snapshotsDeduplicated,
    changeEventsCreated,
    changeEventsDeduplicated,
    unchangedProducts,
    failedProducts,
    riskDetection: batchRiskDetection,
    errors,
  };
}

/**
 * Recovery/reconciliation helper that re-observes the authoritative committed catalog
 * for a workspace using source='shopify_reconciliation'. Idempotent and safe to run after
 * any transient post-commit Protection persistence failure.
 */
export async function reconcileCatalogProtection(
  repo: DatabaseRepository,
  workspaceId: string,
  options: { reconciliationRef?: string } = {}
): Promise<CatalogObservationBatchSummary> {
  const [catalog, connection, storeProfile] = await Promise.all([
    repo.loadWorkspaceCatalog(workspaceId),
    repo.getShopifyConnection(workspaceId),
    repo.getStoreByWorkspace(workspaceId),
  ]);

  const products = catalog?.products || [];
  const hasInventoryScope = hasShopifyInventoryScope(connection?.grantedScopes);
  return observeCommittedCatalogBatch({
    repo,
    workspaceId,
    products,
    source: 'shopify_reconciliation',
    sourceEventRef: options.reconciliationRef || `reconcile_${workspaceId}_${Date.now()}`,
    isCompleteSync: false,
    normalizeOptions: {
      currency: storeProfile?.currency || catalog?.storeProfile?.currency || 'USD',
      hasInventoryScope,
    },
  });
}
