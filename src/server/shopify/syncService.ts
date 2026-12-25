import { DatabaseRepository } from '../db/repository';
import { Product, ShopifyProductProvenanceRecord } from '../../types';
import { StoragePayloadV1 } from '../../domain/storage/storageTypes';
import {
  PaginationCompletenessStatus,
  ShopifySyncRunRecord,
} from './types';
import { fetchProductsPage, isValidShopDomain, normalizeShopDomain } from './client';
import { getValidShopifyAccessToken, hasShopifyWriteScope } from './oauthService';
import { calculateProductCompleteness } from '../../domain/catalog/completeness';
import {
  resolveWorkspacePlanEntitlement,
  countCatalogSkus,
} from '../services/entitlementService';
import { detectProductConflict } from '../../domain/ingestion/storeIngestion';
import {
  extractShopifyNumericId,
  mapShopifyProductNodeToDomain,
} from './shopifyNormalizer';
import { shopifySourceAdapter } from './shopifyAdapter';
import {
  hasShopifyInventoryScope,
  observeCommittedCatalogBatch,
  type CatalogObservationBatchSummary,
} from '../protection/catalogChangeService';

export { extractShopifyNumericId, mapShopifyProductNodeToDomain };

export interface SyncCatalogOptions {
  customFetch?: typeof fetch;
  maxPages?: number;
  maxVariantPages?: number;
  pageSize?: number;
  resumeCursor?: string;
  parentSyncRunId?: string;
  attemptNumber?: number;
}

export interface SyncCatalogResult {
  syncRun: ShopifySyncRunRecord;
  productsDiscovered: number;
  productsImported: number;
  variantsImported: number;
  excludedByPlan: number;
  status: 'completed' | 'partially_completed' | 'failed';
  message: string;
  changeIntelligence?: CatalogObservationBatchSummary;
}

/**
 * Internal locked execution path for catalog synchronization so both fresh syncs and
 * resumed syncs run safely under a single non-reentrant workspace lock.
 */
async function executeSyncShopifyCatalog(
  repo: DatabaseRepository,
  workspaceId: string,
  options: SyncCatalogOptions = {}
): Promise<SyncCatalogResult> {
  const connection = await repo.getShopifyConnection(workspaceId);
  if (!connection || connection.status === 'disconnected') {
    throw new Error(`[AIXSHOP Shopify Sync] No active Shopify connection found for workspace ${workspaceId}.`);
  }

  const shop = normalizeShopDomain(connection.shopDomain);
  if (!isValidShopDomain(shop)) {
    throw new Error(`[AIXSHOP Shopify Sync] Stored shop domain "${connection.shopDomain}" is invalid.`);
  }

  // Resolves fresh access token, auto-refreshing if expiring or expired
  const accessToken = await getValidShopifyAccessToken(repo, workspaceId, { customFetch: options.customFetch });
  const storeProfile = await repo.getStoreByWorkspace(workspaceId);
  const subscription = await repo.getSubscriptionByWorkspace(workspaceId);

  const entitlement = resolveWorkspacePlanEntitlement(storeProfile, subscription);
  if (!entitlement.isValid) {
    throw new Error(`[AIXSHOP Shopify Sync] ${entitlement.error || 'Invalid workspace plan entitlement'}`);
  }

  const syncRunId = `sync_${workspaceId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  let syncRun = await repo.createShopifySyncRun({
    id: syncRunId,
    workspaceId,
    shopDomain: shop,
    status: 'syncing',
    productsDiscovered: 0,
    productsImported: 0,
    variantsImported: 0,
    excludedByPlan: 0,
    parentSyncRunId: options.parentSyncRunId || null,
    attemptNumber: options.attemptNumber || 1,
    startedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  let cursor: string | null = options.resumeCursor || null;
  let pageCount = 0;
  let productCompletenessStatus: PaginationCompletenessStatus = 'complete';
  let productTerminationReason: string | undefined;

  try {
    const existingCatalog: StoragePayloadV1 = (await repo.loadWorkspaceCatalog(workspaceId)) || {
      storeProfile: storeProfile || {
        name: 'Merchant Store',
        domain: shop,
        currency: 'USD',
        catalogCompletenessAvg: 0,
        truthBoundaryStrictness: 'standard',
        connectors: [],
        tier: entitlement.tier as any,
        skuLimit: entitlement.skuLimit,
        skuCount: 0,
      },
      products: [],
      variants: [],
      offers: [],
      findings: [],
      actions: [],
      evidence: [],
    };

    const existingProducts = [...existingCatalog.products];
    const existingProductMap = new Map<string, Product>();
    for (const p of existingProducts) {
      if (p.id) existingProductMap.set(p.id, p);
      if (p.attributes?.sourceProductId) existingProductMap.set(`shopify_${p.attributes.sourceProductId}`, p);
    }

    let currentUsage = countCatalogSkus(existingProducts);
    const isUnlimited = entitlement.isUnlimited;
    const skuLimit = entitlement.skuLimit;

    let hasNextPage = true;
    const maxPages = options.maxPages ?? 200; // Safe pagination ceiling
    const pageSize = options.pageSize ?? 50;
    const seenCursors = new Set<string>();
    if (cursor) seenCursors.add(cursor);

    let totalDiscoveredProducts = 0;
    let totalDiscoveredVariants = 0;
    let importedProductsCount = 0;
    let importedVariantsCount = 0;
    let excludedSkusCount = 0;
    let planLimitHit = false;

    const mergedProducts: Product[] = [];
    const provenanceRecords: ShopifyProductProvenanceRecord[] = [];
    const syncVerifiedAt = new Date().toISOString();
    const allVariantCompleteness: Record<string, import('./types').ProductVariantCompleteness> = {};
    let isEarlyCursorBreak = false;

    while (hasNextPage && pageCount < maxPages) {
      pageCount++;
      const pageResult = await fetchProductsPage(
        shop,
        accessToken,
        cursor,
        pageSize,
        { customFetch: options.customFetch, maxVariantPages: options.maxVariantPages }
      );

      if (pageResult.variantCompleteness) {
        Object.assign(allVariantCompleteness, pageResult.variantCompleteness);
      }

      for (const rawNode of pageResult.products) {
        totalDiscoveredProducts++;
        const variantCount = rawNode.variants?.edges?.length || 1;
        totalDiscoveredVariants += variantCount;

        if (planLimitHit) {
          excludedSkusCount += variantCount;
          continue;
        }

        const rawNumericId = extractShopifyNumericId(rawNode.id);
        const lookupId = `p_shopify_${rawNumericId}`;
        const existingMatchBefore =
          existingProductMap.get(lookupId) ||
          existingProductMap.get(`shopify_${rawNumericId}`);
        const existingSkuCount = existingMatchBefore
          ? (existingMatchBefore.variants?.length || 1)
          : 0;
        const variantDelta = variantCount - existingSkuCount;

        // Check if adding this new product (or extra variants on an existing product) exceeds plan SKU quota
        if (variantDelta > 0 && !isUnlimited && currentUsage + variantDelta > skuLimit) {
          planLimitHit = true;
          excludedSkusCount += variantDelta;
          continue;
        }

        // Normalize node via shared platform-neutral CatalogSourceAdapter
        const normalizedRecord = shopifySourceAdapter.normalizeRecord(rawNode, {
          currency: storeProfile?.currency || 'USD',
          storeOrigin: shop,
          acquisitionMethod: 'shopify_admin_graphql',
        });
        const mappedProduct = normalizedRecord.product;

        // Check for existing product in catalog to protect merchant edits
        const existingMatch =
          existingProductMap.get(mappedProduct.id) ||
          existingProductMap.get(`shopify_${mappedProduct.attributes.sourceProductId}`);

        if (existingMatch) {
          // Protect merchant-edited fields from being silently overwritten
          const conflict = detectProductConflict(mappedProduct, existingMatch);
          const preservedProduct: Product = {
            ...mappedProduct,
            title: conflict.isConflict ? existingMatch.title : mappedProduct.title,
            brand: conflict.isConflict ? existingMatch.brand : mappedProduct.brand,
            category: conflict.isConflict ? existingMatch.category : mappedProduct.category,
            description: conflict.isConflict ? existingMatch.description : mappedProduct.description,
            image: mappedProduct.image || existingMatch.image,
            evidenceDocuments: existingMatch.evidenceDocuments || [],
            findingsCount: existingMatch.findingsCount || 0,
          };
          preservedProduct.completenessScore = calculateProductCompleteness(preservedProduct);
          mergedProducts.push(preservedProduct);
          currentUsage += variantDelta;
        } else {
          mergedProducts.push(mappedProduct);
          currentUsage += variantCount;
        }

        importedProductsCount++;
        importedVariantsCount += variantCount;

        const platformProvenance = shopifySourceAdapter.getProvenance(normalizedRecord, workspaceId);
        provenanceRecords.push({
          workspaceId,
          productId: mappedProduct.id,
          shopDomain: String(platformProvenance.metadata?.shopDomain || shop),
          shopifyProductId:
            platformProvenance.externalProductId || mappedProduct.attributes.sourceProductId,
          shopifyGid: String(
            platformProvenance.metadata?.shopifyGid || mappedProduct.attributes.shopifyGid
          ),
          isGiftCard: platformProvenance.isGiftCard,
          sourceType: 'shopify_graphql_admin_api',
          shopifyUpdatedAt: platformProvenance.externalUpdatedAt || undefined,
          verifiedAt: syncVerifiedAt,
        });
      }

      if (pageResult.hasNextPage && !pageResult.endCursor) {
        hasNextPage = true;
        isEarlyCursorBreak = true;
        productCompletenessStatus = 'incomplete_missing_cursor';
        productTerminationReason = `Shopify products page ${pageCount} reported hasNextPage=true but endCursor was null.`;
        break;
      }

      if (pageResult.endCursor && pageResult.endCursor === cursor) {
        hasNextPage = true;
        isEarlyCursorBreak = true;
        productCompletenessStatus = 'incomplete_non_advancing_cursor';
        productTerminationReason = `Products cursor did not advance from '${cursor}' on page ${pageCount}.`;
        break;
      }

      if (pageResult.endCursor && seenCursors.has(pageResult.endCursor)) {
        hasNextPage = true;
        isEarlyCursorBreak = true;
        productCompletenessStatus = 'incomplete_repeated_cursor';
        productTerminationReason = `Products pagination repeated cursor '${pageResult.endCursor}' on page ${pageCount}.`;
        break;
      }

      hasNextPage = pageResult.hasNextPage;
      cursor = pageResult.endCursor;
      if (cursor) seenCursors.add(cursor);

      if (planLimitHit) {
        if (hasNextPage && !productTerminationReason) {
          productTerminationReason = `Stopped fetching additional Shopify pages after reaching ${entitlement.tier} plan SKU quota (${skuLimit} SKUs).`;
        }
        break;
      }

      if (hasNextPage && pageCount >= maxPages) {
        productCompletenessStatus = 'incomplete_page_limit';
        productTerminationReason = `Pagination ceiling reached (${maxPages} pages) while products remained.`;
      }
    }

    // Merge new and preserved products into final catalog
    const finalProductIds = new Set(mergedProducts.map(p => p.id));
    const untouchedExisting = existingProducts.filter(p => !finalProductIds.has(p.id));
    const finalCatalogProducts = [...untouchedExisting, ...mergedProducts];

    const incompleteVariants = Object.values(allVariantCompleteness).filter(v => !v.isComplete);
    const hasIncompleteVariants = incompleteVariants.length > 0;
    let worstCompletenessStatus: import('./types').VariantCompletenessStatus = 'complete';
    if (hasIncompleteVariants) {
      worstCompletenessStatus = incompleteVariants[0].status;
    }

    const isPartiallyCompleted =
      planLimitHit ||
      productCompletenessStatus !== 'complete' ||
      (hasNextPage && pageCount >= maxPages) ||
      isEarlyCursorBreak ||
      hasIncompleteVariants;

    // Map fetched raw Shopify nodes outside the DB write transaction, then merge onto authoritative latest catalog under PG lock
    const finalStatus = isPartiallyCompleted ? 'partially_completed' : 'completed';
    const message = planLimitHit
      ? `Imported ${importedProductsCount} products (${importedVariantsCount} SKUs). Reached ${entitlement.tier} plan limit of ${skuLimit} SKUs. ${excludedSkusCount} SKU(s) excluded.`
      : productCompletenessStatus !== 'complete'
      ? `Sync partially completed (${productCompletenessStatus}): ${productTerminationReason || 'Incomplete product pagination.'}${cursor ? ` Pass cursor '${cursor}' to resume.` : ''}`
      : hasIncompleteVariants
      ? `Partially completed: ${incompleteVariants.length} product(s) have incomplete variants (${worstCompletenessStatus}).${cursor ? ` Pass cursor '${cursor}' to resume.` : ''}`
      : `Successfully imported ${importedProductsCount} products and ${importedVariantsCount} variants from ${shop}.`;

    const fetchedNodeMap = new Map<string, Product>();
    for (const p of mergedProducts) {
      fetchedNodeMap.set(p.id, p);
    }

    // Capture exact committed products emitted inside the atomic transaction for post-commit observation
    let committedProductsForObservation: Product[] = [];
    let committedCurrency = storeProfile?.currency || 'USD';

    // Persist catalog, authoritative Shopify provenance, and final sync run status atomically in a single transaction
    const commitResult = await repo.commitShopifyCatalogSyncAtomic({
      workspaceId,
      syncRunId,
      syncRunUpdates: {
        status: finalStatus,
        productsDiscovered: totalDiscoveredProducts,
        productsImported: importedProductsCount,
        variantsImported: importedVariantsCount,
        excludedByPlan: excludedSkusCount,
        cursorResumed: isPartiallyCompleted ? (cursor ?? null) : null,
        variantCompletenessStatus: worstCompletenessStatus,
        variantCompleteness: allVariantCompleteness,
        paginationMetadata: {
          pagesFetched: pageCount,
          maxPages,
          pageSize,
          hasNextPage,
          lastCursor: cursor,
          isEarlyCursorBreak,
          productCompletenessStatus,
          terminationReason: productTerminationReason || null,
          incompleteVariantsCount: incompleteVariants.length,
          totalDiscoveredVariants,
        },
        completedAt: new Date().toISOString(),
        errorMessage: isPartiallyCompleted ? message : null,
      },
      buildNextCatalog: async (latestCatalog, authoritativeStore) => {
        const latestProducts = latestCatalog.products || [];
        const latestMap = new Map<string, Product>();
        for (const lp of latestProducts) {
          if (lp.id) latestMap.set(lp.id, lp);
          if (lp.attributes?.sourceProductId) latestMap.set(`shopify_${lp.attributes.sourceProductId}`, lp);
        }

        const freshlyMerged: Product[] = [];
        for (const synced of fetchedNodeMap.values()) {
          const latestMatch =
            latestMap.get(synced.id) ||
            (synced.attributes?.sourceProductId ? latestMap.get(`shopify_${synced.attributes.sourceProductId}`) : undefined);
          if (latestMatch) {
            const conflict = detectProductConflict(synced, latestMatch);
            const mergedItem: Product = {
              ...synced,
              title: conflict.isConflict ? latestMatch.title : synced.title,
              brand: conflict.isConflict ? latestMatch.brand : synced.brand,
              category: conflict.isConflict ? latestMatch.category : synced.category,
              description: conflict.isConflict ? latestMatch.description : synced.description,
              image: synced.image || latestMatch.image,
              evidenceDocuments: latestMatch.evidenceDocuments || [],
              findingsCount: latestMatch.findingsCount || 0,
            };
            mergedItem.completenessScore = calculateProductCompleteness(mergedItem);
            freshlyMerged.push(mergedItem);
          } else {
            freshlyMerged.push(synced);
          }
        }

        const updatedIds = new Set(freshlyMerged.map((p) => p.id));
        const untouchedLatest = latestProducts.filter((p) => !updatedIds.has(p.id));
        const mergedCatalogProducts = [...untouchedLatest, ...freshlyMerged];

        const effectiveStore = latestCatalog.storeProfile || authoritativeStore || storeProfile;
        const connectors = effectiveStore?.connectors || [];
        const shopifyConnectorIdx = connectors.findIndex(
          (c) => c.id === 'shopify' || c.id === 'shopify_primary' || c.type === 'shopify'
        );
        const existingConnectorId = shopifyConnectorIdx >= 0 ? connectors[shopifyConnectorIdx].id : 'shopify';
        const nowSyncIso = new Date().toISOString();
        const writeBackAuthorized = hasShopifyWriteScope(connection.grantedScopes);
        const updatedConnector = {
          id: existingConnectorId,
          name: `Shopify (${shop})`,
          type: 'shopify' as const,
          status: 'connected' as const,
          productCountSynced: importedVariantsCount,
          lastSync: nowSyncIso,
          readOnly: !writeBackAuthorized,
          writeBackAuthorized,
        };
        const nextConnectors = [...connectors];
        if (shopifyConnectorIdx >= 0) {
          nextConnectors[shopifyConnectorIdx] = updatedConnector;
        } else {
          nextConnectors.push(updatedConnector);
        }

        committedProductsForObservation = freshlyMerged;
        committedCurrency = effectiveStore?.currency || storeProfile?.currency || 'USD';

        return {
          nextCatalog: {
            ...latestCatalog,
            products: mergedCatalogProducts,
            storeProfile: {
              ...effectiveStore,
              domain: effectiveStore?.domain || shop,
              websiteUrl: effectiveStore?.websiteUrl || effectiveStore?.domain || shop,
              platform: 'Shopify Admin GraphQL API (2026-10)',
              sourceClassification: 'shopify_oauth',
              sourceMetadata: {
                classification: 'shopify_oauth',
                origin: shop,
                shopDomain: shop,
                acquisitionMethod: 'shopify_admin_graphql',
                importedAt: nowSyncIso,
              },
              shopifyConnected: true,
              shopifyShopDomain: shop,
              connectors: nextConnectors,
              skuCount: countCatalogSkus(mergedCatalogProducts),
            },
          },
          provenanceRecords,
        };
      },
    });
    syncRun = commitResult.syncRun;

    // Safe idempotent post-commit Catalog Change Intelligence observation.
    // Runs strictly after commitShopifyCatalogSyncAtomic commits so uncommitted or rolled-back products are never observed.
    // Never infers deletions from unseen products in partial or complete sync batches.
    const changeIntelligence = await observeCommittedCatalogBatch({
      repo,
      workspaceId,
      products: committedProductsForObservation,
      source: 'shopify_admin_sync',
      sourceEventRef: syncRun.id,
      isCompleteSync: !isPartiallyCompleted,
      normalizeOptions: {
        currency: committedCurrency,
        hasInventoryScope: hasShopifyInventoryScope(connection.grantedScopes),
      },
    });

    return {
      syncRun,
      productsDiscovered: totalDiscoveredProducts,
      productsImported: importedProductsCount,
      variantsImported: importedVariantsCount,
      excludedByPlan: excludedSkusCount,
      status: finalStatus,
      message,
      changeIntelligence,
    };
  } catch (err: any) {
    await repo.updateShopifySyncRun(syncRunId, workspaceId, {
      status: 'failed',
      variantCompletenessStatus: 'failed_api_error',
      cursorResumed: cursor ?? null,
      paginationMetadata: {
        pagesFetched: pageCount,
        lastCursor: cursor,
        productCompletenessStatus: 'failed_api_error',
        terminationReason: err?.message || 'Unexpected GraphQL/API error',
      },
      errorMessage: err?.message || 'Sync failed due to an unexpected error',
      completedAt: new Date().toISOString(),
    }).catch(() => {});
    throw err;
  }
}

/**
 * Synchronizes an authorized Shopify merchant store catalog into the workspace's catalog.
 * Uses Admin GraphQL cursor pagination, enforces SKU plan limits honestly, protects merchant edits,
 * and maintains atomic transactional durability.
 */
export async function syncShopifyCatalog(
  repo: DatabaseRepository,
  workspaceId: string,
  options: SyncCatalogOptions = {}
): Promise<SyncCatalogResult> {
  return repo.withWorkspaceLock(workspaceId, () => executeSyncShopifyCatalog(repo, workspaceId, options));
}

export interface ResumeSyncOptions {
  syncRunId?: string;
  maxPages?: number;
  maxVariantPages?: number;
  pageSize?: number;
  customFetch?: typeof fetch;
}

/**
 * Resumes a partially completed Shopify catalog synchronization from its persisted cursor.
 * Verifies under workspace lock that no active or superseding sync exists, preserves parent-child lineage,
 * and merges remaining products into the catalog without duplicating existing items.
 */
export async function resumeShopifySync(
  repo: DatabaseRepository,
  workspaceId: string,
  options: ResumeSyncOptions = {}
): Promise<SyncCatalogResult> {
  return repo.withWorkspaceLock(workspaceId, async () => {
    const recentRuns = await repo.getShopifySyncRuns(workspaceId, 50);

    const activeRun = recentRuns.find(r => r.status === 'pending' || r.status === 'syncing');
    if (activeRun) {
      throw new Error(
        `[AIXSHOP Shopify Sync] Cannot resume while sync run '${activeRun.id}' is currently '${activeRun.status}'.`
      );
    }

    let targetRun: ShopifySyncRunRecord | null = null;
    if (options.syncRunId) {
      targetRun = await repo.getShopifySyncRunById(options.syncRunId, workspaceId);
      if (!targetRun) {
        throw new Error(
          `[AIXSHOP Shopify Sync] No sync run found with ID '${options.syncRunId}' for workspace ${workspaceId}.`
        );
      }
    } else {
      targetRun = await repo.getLatestShopifySyncRun(workspaceId);
      if (!targetRun) {
        throw new Error(`[AIXSHOP Shopify Sync] No previous sync run found for workspace ${workspaceId} to resume.`);
      }
    }

    if (targetRun.status !== 'partially_completed') {
      throw new Error(
        `[AIXSHOP Shopify Sync] Target sync run is '${targetRun.status}', not 'partially_completed'. Start a new sync instead.`
      );
    }

    if (!targetRun.cursorResumed) {
      throw new Error(
        '[AIXSHOP Shopify Sync] Target sync run does not contain a resumption cursor.'
      );
    }

    const parentSyncRunId = targetRun.parentSyncRunId || targetRun.id;
    const currentAttempt = targetRun.attemptNumber || 1;
    const isSuperseded = recentRuns.some(
      r =>
        r.id !== targetRun!.id &&
        (r.id === parentSyncRunId || r.parentSyncRunId === parentSyncRunId) &&
        (r.attemptNumber || 1) > currentAttempt
    );
    if (isSuperseded) {
      throw new Error(
        `[AIXSHOP Shopify Sync] Sync run '${targetRun.id}' has already been superseded by a newer resume attempt.`
      );
    }

    return executeSyncShopifyCatalog(repo, workspaceId, {
      resumeCursor: targetRun.cursorResumed,
      maxPages: options.maxPages,
      maxVariantPages: options.maxVariantPages,
      pageSize: options.pageSize,
      customFetch: options.customFetch,
      parentSyncRunId,
      attemptNumber: currentAttempt + 1,
    });
  });
}
