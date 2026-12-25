import type {
  ProtectionDataSource,
  ProtectionFieldAvailability,
  ProtectionJsonValue,
  ProtectionTenantContext,
} from './types';

export type CatalogChangeType =
  | 'product_created'
  | 'product_updated'
  | 'product_deleted'
  | 'product_status_changed'
  | 'product_availability_changed'
  | 'variant_created'
  | 'variant_updated'
  | 'variant_deleted'
  | 'price_changed'
  | 'compare_at_price_changed'
  | 'inventory_changed'
  | 'sku_changed'
  | 'gtin_changed'
  | 'title_changed'
  | 'description_changed'
  | 'url_changed'
  | 'metadata_changed';

/**
 * Immutable catalog change event with before/after evidence and deterministic idempotency eventId.
 */
export interface CatalogChangeEventRecord extends ProtectionTenantContext {
  id: string;
  eventId: string;
  productId: string;
  variantId: string | null;
  changeType: CatalogChangeType;
  fieldPath: string | null;
  previousValue: ProtectionJsonValue;
  currentValue: ProtectionJsonValue;
  previousAvailability: ProtectionFieldAvailability;
  currentAvailability: ProtectionFieldAvailability;
  source: ProtectionDataSource;
  sourceEventRef: string | null;
  previousSnapshotId: string | null;
  currentSnapshotId: string | null;
  detectedAt: string;
  createdAt: string;
}

export interface CreateCatalogChangeEventInput extends ProtectionTenantContext {
  id?: string;
  /** Caller- or webhook-derived idempotency key unique per workspace. */
  eventId: string;
  productId: string;
  variantId?: string | null;
  changeType: CatalogChangeType;
  fieldPath?: string | null;
  previousValue: ProtectionJsonValue;
  currentValue: ProtectionJsonValue;
  previousAvailability?: ProtectionFieldAvailability;
  currentAvailability?: ProtectionFieldAvailability;
  source: ProtectionDataSource;
  sourceEventRef?: string | null;
  previousSnapshotId?: string | null;
  currentSnapshotId?: string | null;
  detectedAt?: string;
}

export interface CreateChangeEventResult {
  event: CatalogChangeEventRecord;
  duplicate: boolean;
}

export interface ChangeEventQueryOptions {
  storeId?: string;
  productId?: string;
  variantId?: string | null;
  changeType?: CatalogChangeType;
  source?: ProtectionDataSource;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}
