import {
  AdapterCapabilities,
  CatalogAdapterError,
  CatalogBatchRequest,
  CatalogBatchResult,
  CatalogConnectionValidationResult,
  CatalogNormalizationContext,
  CatalogSourceAdapter,
  ExtractionWarning,
  NormalizedCatalogRecord,
  toStorageProvenanceRecord,
} from '../../domain/ingestion/catalogAdapter';
import { ProductProvenanceRecord, ShopifyProductProvenanceRecord } from '../../types';
import { DatabaseRepository } from '../db/repository';
import { fetchProductsPage, normalizeShopDomain, verifyShopifyConnection } from './client';
import {
  disconnectShopify,
  getValidShopifyAccessToken,
  handleShopifyCallback,
  initiateShopifyConnect,
} from './oauthService';
import {
  extractShopifyNumericId,
  mapShopifyProductNodeToDomain,
  mapWebhookPayloadToDomainProduct,
} from './shopifyNormalizer';
import type { ResumeSyncOptions, SyncCatalogOptions } from './syncService';
import { ShopifyGraphQLProductNode } from './types';

export interface ShopifyAdapterConfig {
  repo: DatabaseRepository;
  workspaceId: string;
  customFetch?: typeof fetch;
  maxVariantPages?: number;
}

/**
 * Converts a legacy Shopify-specific provenance record into the platform-neutral
 * ProductProvenanceRecord shape without altering Shopify storage semantics.
 */
export function shopifyProvenanceToPlatformProvenance(
  record: ShopifyProductProvenanceRecord
): ProductProvenanceRecord {
  return {
    workspaceId: record.workspaceId,
    productId: record.productId,
    platform: 'shopify',
    sourceClassification: 'shopify_oauth',
    externalProductId: record.shopifyProductId,
    externalUpdatedAt: record.shopifyUpdatedAt ?? null,
    isGiftCard: record.isGiftCard === true,
    isVirtual: false,
    isDownloadable: false,
    gtinExempt: record.isGiftCard === true,
    gtinExemptReason: record.isGiftCard === true ? 'Shopify Admin Gift Card' : null,
    metadata: {
      shopDomain: record.shopDomain,
      shopifyGid: record.shopifyGid,
      sourceType: record.sourceType,
    },
    verifiedAt: record.verifiedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Thin platform-neutral CatalogSourceAdapter façade over existing Shopify OAuth,
 * GraphQL synchronization, webhook processing, and provenance services.
 * Preserves all existing Shopify endpoints, pagination, HMAC, and write-back guarantees.
 */
export class ShopifySourceAdapter
  implements CatalogSourceAdapter<ShopifyAdapterConfig, ShopifyGraphQLProductNode>
{
  public readonly platform = 'shopify' as const;
  public readonly defaultSourceClassification = 'shopify_oauth' as const;
  public readonly capabilities: AdapterCapabilities = {
    supportsOAuth: true,
    supportsPagination: true,
    supportsWebhooks: true,
    supportsWriteBack: true,
    supportsIncrementalSync: false,
    supportsVariantPagination: true,
  };

  async validateConnection(
    config: ShopifyAdapterConfig
  ): Promise<CatalogConnectionValidationResult> {
    const conn = await config.repo.getShopifyConnection(config.workspaceId);
    if (!conn || conn.status === 'disconnected') {
      return {
        connected: false,
        platform: 'shopify',
        error: 'Shopify store is not connected for this workspace.',
      };
    }

    try {
      const accessToken = await getValidShopifyAccessToken(config.repo, config.workspaceId, {
        customFetch: config.customFetch,
      });
      const result = await verifyShopifyConnection(conn.shopDomain, accessToken, {
        customFetch: config.customFetch,
      });
      return {
        connected: result.valid,
        platform: 'shopify',
        sourceOrigin: result.myshopifyDomain || normalizeShopDomain(conn.shopDomain),
        storeName: result.shopName,
        storeCurrency: result.currencyCode,
        error: result.error,
      };
    } catch (err: any) {
      return {
        connected: false,
        platform: 'shopify',
        sourceOrigin: normalizeShopDomain(conn.shopDomain),
        error: err?.message || 'Shopify connection verification failed.',
      };
    }
  }

  normalizeRecord(
    rawNode: ShopifyGraphQLProductNode,
    context: CatalogNormalizationContext = {}
  ): NormalizedCatalogRecord {
    if (!rawNode || typeof rawNode !== 'object' || !rawNode.id) {
      throw new CatalogAdapterError({
        platform: 'shopify',
        code: 'MALFORMED_PAYLOAD',
        message: 'Shopify GraphQL node is missing required "id" field.',
        retryable: false,
      });
    }

    const currency = context.currency || 'USD';
    const canonicalDomain = context.storeOrigin
      ? normalizeShopDomain(context.storeOrigin)
      : undefined;
    const product = mapShopifyProductNodeToDomain(rawNode, currency, canonicalDomain);
    if (context.acquisitionMethod) {
      product.acquisitionMethod = context.acquisitionMethod;
    }

    const warnings: ExtractionWarning[] = [];
    const numericId = extractShopifyNumericId(rawNode.id);
    if (rawNode.variants?.pageInfo?.hasNextPage) {
      warnings.push({
        code: 'VARIANTS_PAGINATION_INCOMPLETE',
        message: `Product "${product.title}" indicates additional paginated variants beyond current node edge slice.`,
        severity: 'warning',
        externalProductId: numericId,
        field: 'variants',
      });
    }
    if ((product.variants || []).some((v) => !v.sku)) {
      warnings.push({
        code: 'MISSING_VARIANT_SKU',
        message: `One or more variants on "${product.title}" are missing SKU values.`,
        severity: 'info',
        externalProductId: numericId,
        field: 'variants[].sku',
      });
    }

    const isGiftCard = rawNode.isGiftCard === true;
    const verifiedAt = new Date().toISOString();

    return {
      externalId: numericId,
      product,
      provenance: {
        platform: 'shopify',
        sourceClassification: 'shopify_oauth',
        externalProductId: numericId,
        externalUpdatedAt: rawNode.updatedAt || null,
        isGiftCard,
        isVirtual: false,
        isDownloadable: false,
        gtinExempt: isGiftCard,
        gtinExemptReason: isGiftCard ? 'Shopify Admin Gift Card' : null,
        metadata: {
          shopDomain: canonicalDomain || '',
          shopifyGid: rawNode.id,
          sourceType:
            context.acquisitionMethod === 'shopify_webhook'
              ? 'shopify_webhook'
              : 'shopify_graphql_admin_api',
        },
        verifiedAt,
      },
      warnings,
    };
  }

  normalizeWebhookRecord(
    payload: any,
    context: CatalogNormalizationContext = {}
  ): NormalizedCatalogRecord {
    if (!payload || typeof payload !== 'object') {
      throw new CatalogAdapterError({
        platform: 'shopify',
        code: 'MALFORMED_PAYLOAD',
        message: 'Shopify webhook payload must be a JSON object.',
        retryable: false,
      });
    }

    const currency = context.currency || 'USD';
    const canonicalDomain = context.storeOrigin
      ? normalizeShopDomain(context.storeOrigin)
      : undefined;
    const product = mapWebhookPayloadToDomainProduct(payload, currency, canonicalDomain);
    if (context.acquisitionMethod) {
      product.acquisitionMethod = context.acquisitionMethod;
    }

    const numericId = String(payload.id || '');
    const warnings: ExtractionWarning[] = [];
    if ((product.variants || []).some((v) => !v.sku)) {
      warnings.push({
        code: 'MISSING_VARIANT_SKU',
        message: `One or more variants on "${product.title}" are missing SKU values.`,
        severity: 'info',
        externalProductId: numericId,
        field: 'variants[].sku',
      });
    }

    const isGiftCard = payload.gift_card === true;
    const verifiedAt = new Date().toISOString();

    return {
      externalId: numericId,
      product,
      provenance: {
        platform: 'shopify',
        sourceClassification: 'shopify_oauth',
        externalProductId: numericId,
        externalUpdatedAt: payload.updated_at || null,
        isGiftCard,
        isVirtual: false,
        isDownloadable: false,
        gtinExempt: isGiftCard,
        gtinExemptReason: isGiftCard ? 'Shopify Admin Gift Card' : null,
        metadata: {
          shopDomain: canonicalDomain || '',
          shopifyGid: `gid://shopify/Product/${numericId}`,
          sourceType: 'shopify_webhook',
        },
        verifiedAt,
      },
      warnings,
    };
  }

  getProvenance(
    record: NormalizedCatalogRecord,
    workspaceId: string
  ): ProductProvenanceRecord {
    return toStorageProvenanceRecord(workspaceId, record.provenance, record.product.id);
  }

  async fetchCatalogBatch(
    config: ShopifyAdapterConfig,
    request: CatalogBatchRequest
  ): Promise<CatalogBatchResult> {
    const conn = await config.repo.getShopifyConnection(request.workspaceId);
    if (!conn || conn.status === 'disconnected') {
      throw new CatalogAdapterError({
        platform: 'shopify',
        code: 'AUTH_FAILED',
        message: `Workspace ${request.workspaceId} does not have an active Shopify connection.`,
        retryable: false,
      });
    }

    const accessToken = await getValidShopifyAccessToken(config.repo, request.workspaceId, {
      customFetch: config.customFetch,
    });
    const store = request.storeProfile ?? (await config.repo.getStoreByWorkspace(request.workspaceId));
    const currency = store?.currency || 'USD';
    const shopDomain = normalizeShopDomain(conn.shopDomain);

    try {
      const page = await fetchProductsPage(
        shopDomain,
        accessToken,
        request.cursor ?? null,
        request.limit ?? 50,
        {
          customFetch: config.customFetch,
          maxVariantPages: config.maxVariantPages,
        }
      );

      const records = page.products.map((node) =>
        this.normalizeRecord(node, {
          currency,
          storeOrigin: shopDomain,
          acquisitionMethod: 'shopify_admin_graphql',
        })
      );

      const warnings: ExtractionWarning[] = records.flatMap((r) => r.warnings);
      const incompleteVariants = Object.values(page.variantCompleteness || {}).filter(
        (vc) => !vc.isComplete
      );
      for (const vc of incompleteVariants) {
        warnings.push({
          code: 'VARIANT_COMPLETENESS_DEGRADED',
          message: vc.reason || `Variant completeness status "${vc.status}" for ${vc.productTitle}.`,
          severity: 'warning',
          externalProductId: extractShopifyNumericId(vc.productId),
          field: 'variants',
        });
      }

      const isComplete = !page.hasNextPage && incompleteVariants.length === 0;
      return {
        platform: 'shopify',
        records,
        nextCursor: page.endCursor,
        hasMore: page.hasNextPage,
        isComplete,
        completenessReason: isComplete
          ? undefined
          : incompleteVariants.length > 0
          ? 'One or more products had incomplete variant pagination.'
          : 'Additional product pages remain via nextCursor.',
        warnings,
        fetchedAt: new Date().toISOString(),
      };
    } catch (err: any) {
      if (err instanceof CatalogAdapterError) throw err;
      throw new CatalogAdapterError({
        platform: 'shopify',
        code: 'NETWORK_ERROR',
        message: err?.message || 'Failed to fetch Shopify catalog batch.',
        retryable: true,
      });
    }
  }

  // Preserved Shopify-native lifecycle façades (zero alteration of underlying services)
  initiateOAuth(
    repo: DatabaseRepository,
    workspaceId: string,
    rawShopDomain: string,
    options?: { writeAccess?: boolean }
  ) {
    return initiateShopifyConnect(repo, workspaceId, rawShopDomain, options);
  }

  completeOAuthCallback(
    repo: DatabaseRepository,
    queryParams: Record<string, any>,
    options?: { customFetch?: typeof fetch }
  ) {
    return handleShopifyCallback(repo, queryParams, options);
  }

  disconnect(repo: DatabaseRepository, workspaceId: string) {
    return disconnectShopify(repo, workspaceId);
  }

  async syncFullCatalog(
    repo: DatabaseRepository,
    workspaceId: string,
    options?: SyncCatalogOptions
  ) {
    const { syncShopifyCatalog } = await import('./syncService');
    return syncShopifyCatalog(repo, workspaceId, options);
  }

  async resumeSync(
    repo: DatabaseRepository,
    workspaceId: string,
    options?: ResumeSyncOptions
  ) {
    const { resumeShopifySync } = await import('./syncService');
    return resumeShopifySync(repo, workspaceId, options);
  }

  async processWebhook(
    repo: DatabaseRepository,
    rawBody: Buffer | string,
    headers: Record<string, string | string[] | undefined>
  ) {
    const { processShopifyWebhook } = await import('./webhookService');
    return processShopifyWebhook(repo, rawBody, headers);
  }

  mapWebhookProduct(payload: any, currency?: string, storeDomain?: string) {
    return mapWebhookPayloadToDomainProduct(payload, currency, storeDomain);
  }
}

export const shopifySourceAdapter = new ShopifySourceAdapter();
