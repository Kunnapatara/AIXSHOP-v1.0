import type {
  ProtectionDataSource,
  ProtectionFieldAvailability,
  ProtectionJsonObject,
  ProtectionTenantContext,
} from './types';

export type SnapshotEntityType = 'product' | 'variant';

/**
 * Normalized snapshot payload capturing observable product or variant state at a point in time.
 * Keeps explicit availability states for scope-dependent fields such as inventory quantity.
 */
export interface ProductSnapshotData extends ProtectionJsonObject {
  title: string | null;
  status: string | null;
  brand: string | null;
  category: string | null;
  handle: string | null;
  onlineStoreUrl: string | null;
  currency: string | null;
  price: number | null;
  compareAtPrice: number | null;
  availability: string | null;
  sku: string | null;
  barcode: string | null;
  inventoryQuantity: number | null;
  inventoryAvailability: ProtectionFieldAvailability;
  variantCount: number | null;
  structuredDataPresent: boolean | null;
}

/**
 * Immutable historical snapshot record for a product or variant within a tenant workspace.
 */
export interface ProductSnapshotRecord extends ProtectionTenantContext {
  id: string;
  entityType: SnapshotEntityType;
  productId: string;
  variantId: string | null;
  source: ProtectionDataSource;
  capturedAt: string;
  sourceVersion: string | null;
  snapshotData: ProductSnapshotData | ProtectionJsonObject;
  /** Deterministic SHA-256 hash of canonicalized snapshotData used for duplicate suppression. */
  contentHash: string;
  createdAt: string;
}

export interface CreateProductSnapshotInput extends ProtectionTenantContext {
  id?: string;
  entityType?: SnapshotEntityType;
  productId: string;
  variantId?: string | null;
  source: ProtectionDataSource;
  capturedAt?: string;
  sourceVersion?: string | null;
  snapshotData: ProductSnapshotData | ProtectionJsonObject;
  contentHash: string;
}

export interface CreateSnapshotResult {
  snapshot: ProductSnapshotRecord;
  deduplicated: boolean;
}

export interface SnapshotQueryOptions {
  storeId?: string;
  productId?: string;
  variantId?: string | null;
  entityType?: SnapshotEntityType;
  source?: ProtectionDataSource;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}
