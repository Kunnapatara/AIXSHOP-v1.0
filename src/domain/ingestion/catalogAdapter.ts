import {
  CatalogAcquisitionMethod,
  CatalogProvenancePlatform,
  Product,
  ProductProvenanceRecord,
  ProductSourceClassification,
  StoreProfile,
} from '../../types';

export type CatalogPlatformType =
  | 'shopify'
  | 'woocommerce'
  | 'csv_excel'
  | 'public_feed'
  | 'wix'
  | 'magento'
  | 'custom';

export type CatalogAdapterErrorCode =
  | 'INVALID_CONFIG'
  | 'AUTH_FAILED'
  | 'RATE_LIMITED'
  | 'NETWORK_ERROR'
  | 'MALFORMED_PAYLOAD'
  | 'PAGINATION_INCOMPLETE'
  | 'UNSUPPORTED_OPERATION';

export class CatalogAdapterError extends Error {
  public readonly platform: CatalogPlatformType;
  public readonly code: CatalogAdapterErrorCode;
  public readonly retryable: boolean;
  public readonly statusCode?: number;

  constructor(params: {
    platform: CatalogPlatformType;
    code: CatalogAdapterErrorCode;
    message: string;
    retryable?: boolean;
    statusCode?: number;
  }) {
    super(params.message);
    this.name = 'CatalogAdapterError';
    this.platform = params.platform;
    this.code = params.code;
    this.retryable = Boolean(params.retryable);
    this.statusCode = params.statusCode;
  }
}

export interface AdapterCapabilities {
  supportsOAuth: boolean;
  supportsPagination: boolean;
  supportsWebhooks: boolean;
  supportsWriteBack: boolean;
  supportsIncrementalSync: boolean;
  supportsVariantPagination: boolean;
}

export interface ExtractionWarning {
  code: string;
  message: string;
  severity: 'info' | 'warning';
  externalProductId?: string;
  field?: string;
}

export interface NormalizedRecordProvenance {
  platform: CatalogProvenancePlatform;
  sourceClassification: ProductSourceClassification;
  externalProductId?: string | null;
  externalUpdatedAt?: string | null;
  isGiftCard: boolean;
  isVirtual: boolean;
  isDownloadable: boolean;
  gtinExempt: boolean;
  gtinExemptReason?: string | null;
  metadata?: Record<string, any>;
  verifiedAt: string;
}

export interface NormalizedCatalogRecord {
  externalId: string;
  product: Product;
  provenance: NormalizedRecordProvenance;
  warnings: ExtractionWarning[];
}

export interface CatalogBatchRequest {
  workspaceId: string;
  cursor?: string | null;
  limit?: number;
  since?: string;
  storeProfile?: StoreProfile | null;
  signal?: AbortSignal;
}

export interface CatalogBatchResult {
  platform: CatalogPlatformType;
  records: NormalizedCatalogRecord[];
  nextCursor: string | null;
  hasMore: boolean;
  isComplete: boolean;
  completenessReason?: string;
  warnings: ExtractionWarning[];
  fetchedAt: string;
}

export interface CatalogConnectionValidationResult {
  connected: boolean;
  platform: CatalogPlatformType;
  sourceOrigin?: string;
  storeName?: string;
  storeCurrency?: string;
  error?: string;
}

export interface CatalogNormalizationContext {
  storeOrigin?: string;
  currency?: string;
  acquisitionMethod?: CatalogAcquisitionMethod;
}

/**
 * Shared platform-neutral ingestion contract implemented by catalog connectors.
 * Adapts external/uploaded sources into canonical AIXSHOP `Product` entities and
 * server-owned `ProductProvenanceRecord` entries without coupling Audit Engine rules
 * to any provider SDK or response format.
 */
export interface CatalogSourceAdapter<TConfig = unknown, TRawProduct = unknown> {
  readonly platform: CatalogPlatformType;
  readonly defaultSourceClassification: ProductSourceClassification;
  readonly capabilities: AdapterCapabilities;

  validateConnection?(config: TConfig): Promise<CatalogConnectionValidationResult>;

  fetchCatalogBatch(
    config: TConfig,
    request: CatalogBatchRequest
  ): Promise<CatalogBatchResult>;

  normalizeRecord(
    rawProduct: TRawProduct,
    context?: CatalogNormalizationContext
  ): NormalizedCatalogRecord;

  getProvenance(
    record: NormalizedCatalogRecord,
    workspaceId: string
  ): ProductProvenanceRecord;
}

export function toStorageProvenanceRecord(
  workspaceId: string,
  provenance: NormalizedRecordProvenance,
  productId: string
): ProductProvenanceRecord {
  return {
    workspaceId,
    productId,
    platform: provenance.platform,
    sourceClassification: provenance.sourceClassification,
    externalProductId: provenance.externalProductId ?? null,
    externalUpdatedAt: provenance.externalUpdatedAt ?? null,
    isGiftCard: provenance.isGiftCard,
    isVirtual: provenance.isVirtual,
    isDownloadable: provenance.isDownloadable,
    gtinExempt: provenance.gtinExempt,
    gtinExemptReason: provenance.gtinExemptReason ?? null,
    metadata: provenance.metadata ? { ...provenance.metadata } : undefined,
    verifiedAt: provenance.verifiedAt,
  };
}
