import type { Product, Variant } from '../../types';
import type { CatalogChangeType } from './changeEventTypes';
import type { ProductSnapshotData } from './snapshotTypes';
import type {
  ProtectionDataSource,
  ProtectionFieldAvailability,
  ProtectionJsonObject,
  ProtectionJsonValue,
} from './types';
import { parseSourcePrice } from '../validation/price';

/**
 * Canonicalized availability-aware representation of a single comparable field.
 */
export interface NormalizedFieldValue<T extends ProtectionJsonValue = ProtectionJsonValue> {
  value: T;
  availability: ProtectionFieldAvailability;
}

/**
 * Canonical variant snapshot stored inside product snapshots (for variant add/remove diffs)
 * and as standalone variant snapshot records.
 */
export interface CanonicalVariantObservation extends ProtectionJsonObject {
  variantId: string;
  title: string | null;
  titleAvailability: ProtectionFieldAvailability;
  sku: string | null;
  skuAvailability: ProtectionFieldAvailability;
  barcode: string | null;
  barcodeAvailability: ProtectionFieldAvailability;
  price: number | null;
  priceAvailability: ProtectionFieldAvailability;
  compareAtPrice: number | null;
  compareAtPriceAvailability: ProtectionFieldAvailability;
  inventoryQuantity: number | null;
  inventoryAvailability: ProtectionFieldAvailability;
  availability: string | null;
  availabilityState: ProtectionFieldAvailability;
}

/**
 * Canonical product observation used for deterministic SHA-256 content hashing
 * and field-level diffing across Shopify Admin GraphQL sync and REST webhooks.
 * Excludes volatile timestamps (lastAudited, lastSync, inventoryLastSync, shopifyUpdatedAt)
 * and ordering differences (tags order, variant array order, object key order).
 */
export interface CanonicalProductSnapshotData extends ProductSnapshotData {
  description: string | null;
  descriptionAvailability: ProtectionFieldAvailability;
  tags: string[];
  tagsAvailability: ProtectionFieldAvailability;
  isGiftCard: boolean | null;
  variants: CanonicalVariantObservation[];
}

export interface NormalizeProductOptions {
  currency?: string | null;
  /** Whether the connected Shopify token actually has read_inventory scope. */
  hasInventoryScope?: boolean;
  /** Explicitly mark the upstream source as unavailable (e.g., API outage/degraded payload). */
  sourceUnavailable?: boolean;
  /** Optional explicit availability overrides keyed by field path (e.g. 'barcode', 'description'). */
  fieldAvailability?: Partial<Record<string, ProtectionFieldAvailability>>;
}

export interface FieldChangeDescriptor {
  productId: string;
  variantId: string | null;
  changeType: CatalogChangeType;
  fieldPath: string | null;
  previousValue: ProtectionJsonValue;
  currentValue: ProtectionJsonValue;
  previousAvailability: ProtectionFieldAvailability;
  currentAvailability: ProtectionFieldAvailability;
}

export interface CanonicalizedProductObservation {
  productId: string;
  snapshotData: CanonicalProductSnapshotData;
  /** Canonical JSON string without volatile timestamps or source-specific ordering. */
  canonicalPayload: string;
  /** Normalized ISO UTC source version (e.g., shopifyUpdatedAt) if genuinely provided. */
  sourceVersion: string | null;
  /** Per-variant canonical payloads keyed by variantId. */
  variants: Array<{
    variantId: string;
    snapshotData: ProductSnapshotData;
    canonicalPayload: string;
  }>;
}

/**
 * Recursively produces a deterministic JSON string with sorted object keys.
 * Preserves array ordering as supplied (callers sort unordered arrays like tags/variants first).
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => a.localeCompare(b));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(',')}}`;
  }
  return 'null';
}

/**
 * Normalizes a timestamp into canonical UTC ISO string when valid, otherwise returns null.
 */
export function normalizeSourceVersionTimestamp(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

/**
 * Parses a comma-separated tag string or array into a deduplicated, sorted canonical array.
 */
export function normalizeTagList(raw: unknown): string[] {
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
    ? raw.split(',')
    : [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    const trimmed = part.trim();
    if (trimmed) seen.add(trimmed);
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b));
}

function normalizeStringField(
  raw: unknown,
  override?: ProtectionFieldAvailability
): NormalizedFieldValue<string | null> {
  if (override === 'unavailable_scope' || override === 'unavailable_source') {
    return { value: null, availability: override };
  }
  if (raw === null) {
    return { value: null, availability: override ?? 'null_value' };
  }
  if (raw === undefined) {
    return { value: null, availability: override ?? 'missing' };
  }
  if (typeof raw !== 'string') {
    const coerced = String(raw).trim();
    return coerced
      ? { value: coerced, availability: 'present' }
      : { value: null, availability: override ?? 'missing' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { value: null, availability: override ?? 'missing' };
  }
  return { value: trimmed, availability: 'present' };
}

function normalizeNumericPrice(
  raw: unknown,
  override?: ProtectionFieldAvailability
): NormalizedFieldValue<number | null> {
  if (override === 'unavailable_scope' || override === 'unavailable_source') {
    return { value: null, availability: override };
  }
  if (raw === null) {
    return { value: null, availability: override ?? 'null_value' };
  }
  if (raw === undefined || raw === '') {
    return { value: null, availability: override ?? 'missing' };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { value: null, availability: override ?? 'missing' };
    }
    return { value: roundMoney(raw), availability: 'present' };
  }
  const parsed = parseSourcePrice(String(raw));
  if (parsed.price === null || !Number.isFinite(parsed.price)) {
    return { value: null, availability: override ?? 'missing' };
  }
  return { value: roundMoney(parsed.price), availability: 'present' };
}

function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

function isUnavailable(availability: ProtectionFieldAvailability): boolean {
  return availability === 'unavailable_scope' || availability === 'unavailable_source';
}

function resolveInventoryField(
  variant: Variant,
  options: NormalizeProductOptions
): {
  quantity: NormalizedFieldValue<number | null>;
  availability: NormalizedFieldValue<string | null>;
} {
  const override =
    options.fieldAvailability?.[`variants.${variant.id}.inventoryQuantity`] ??
    options.fieldAvailability?.inventoryQuantity;

  if (options.sourceUnavailable || override === 'unavailable_source') {
    return {
      quantity: { value: null, availability: 'unavailable_source' },
      availability: { value: null, availability: 'unavailable_source' },
    };
  }

  if (override === 'unavailable_scope') {
    return {
      quantity: { value: null, availability: 'unavailable_scope' },
      availability: { value: null, availability: 'unavailable_scope' },
    };
  }

  if (typeof variant.inventoryCount === 'number' && Number.isFinite(variant.inventoryCount)) {
    return {
      quantity: { value: variant.inventoryCount, availability: 'present' },
      availability: {
        value: variant.inventoryCount > 0 ? 'in_stock' : 'out_of_stock',
        availability: 'present',
      },
    };
  }

  if (options.hasInventoryScope === false) {
    return {
      quantity: { value: null, availability: 'unavailable_scope' },
      availability: { value: null, availability: 'unavailable_scope' },
    };
  }

  if (variant.inventoryCount === null) {
    return {
      quantity: { value: null, availability: 'null_value' },
      availability: { value: null, availability: 'null_value' },
    };
  }

  return {
    quantity: { value: null, availability: 'missing' },
    availability: { value: null, availability: 'missing' },
  };
}

/**
 * Normalizes a single Variant into its canonical availability-aware observation.
 */
export function normalizeVariantObservation(
  variant: Variant,
  options: NormalizeProductOptions = {}
): CanonicalVariantObservation {
  const attrs = variant.attributes || {};
  const title = normalizeStringField(variant.title, options.fieldAvailability?.[`variants.${variant.id}.title`]);
  const sku = normalizeStringField(variant.sku, options.fieldAvailability?.[`variants.${variant.id}.sku`]);
  const barcode = normalizeStringField(
    variant.barcode,
    options.fieldAvailability?.[`variants.${variant.id}.barcode`]
  );
  const price = normalizeNumericPrice(variant.price, options.fieldAvailability?.[`variants.${variant.id}.price`]);

  const rawCompareAt =
    attrs.compareAtPrice !== undefined ? attrs.compareAtPrice : undefined;
  const compareAtPrice = normalizeNumericPrice(
    rawCompareAt,
    options.fieldAvailability?.[`variants.${variant.id}.compareAtPrice`]
  );

  const inventory = resolveInventoryField(variant, options);

  return {
    variantId: variant.id,
    title: title.value,
    titleAvailability: title.availability,
    sku: sku.value,
    skuAvailability: sku.availability,
    barcode: barcode.value,
    barcodeAvailability: barcode.availability,
    price: price.value,
    priceAvailability: price.availability,
    compareAtPrice: compareAtPrice.value,
    compareAtPriceAvailability: compareAtPrice.availability,
    inventoryQuantity: inventory.quantity.value,
    inventoryAvailability: inventory.quantity.availability,
    availability: inventory.availability.value,
    availabilityState: inventory.availability.availability,
  };
}

function buildVariantHashProjection(v: CanonicalVariantObservation): Record<string, unknown> {
  return {
    variantId: v.variantId,
    title: v.title,
    sku: v.sku,
    barcode: v.barcode,
    price: v.price,
    compareAtPrice: v.compareAtPrice,
    // Exclude unavailable inventory quantities/availability from hash differences so scope gaps never trigger false diffs.
    inventoryQuantity: isUnavailable(v.inventoryAvailability) ? '__unavailable__' : v.inventoryQuantity,
    inventoryAvailability: v.inventoryAvailability,
    availability: isUnavailable(v.availabilityState) ? '__unavailable__' : v.availability,
  };
}

/**
 * Checks whether a product snapshot has genuinely changed inventory scope visibility.
 * Used to determine whether a snapshot hash update is meaningful across observations.
 */
function buildProductHashProjection(data: CanonicalProductSnapshotData): Record<string, unknown> {
  return {
    title: data.title,
    status: data.status,
    brand: data.brand,
    category: data.category,
    handle: data.handle,
    onlineStoreUrl: data.onlineStoreUrl,
    description: data.description,
    currency: data.currency,
    tags: data.tags,
    isGiftCard: data.isGiftCard,
    variantCount: data.variantCount,
    variants: data.variants.map(buildVariantHashProjection),
  };
}

/**
 * Normalizes a committed domain Product into canonical product + variant observations
 * ready for deterministic SHA-256 hashing and field-level change detection.
 */
export function normalizeProductObservation(
  product: Product,
  options: NormalizeProductOptions = {}
): CanonicalizedProductObservation {
  const attrs = product.attributes || {};
  const title = normalizeStringField(product.title, options.fieldAvailability?.title);
  const brand = normalizeStringField(product.brand, options.fieldAvailability?.brand);
  const category = normalizeStringField(product.category, options.fieldAvailability?.category);
  const description = normalizeStringField(product.description, options.fieldAvailability?.description);
  const handle = normalizeStringField(attrs.shopifyHandle, options.fieldAvailability?.handle);
  const onlineStoreUrl = normalizeStringField(
    attrs.canonicalProductUrl || product.offers?.[0]?.url,
    options.fieldAvailability?.onlineStoreUrl
  );
  const status = normalizeStringField(
    typeof product.status === 'string' ? product.status.toLowerCase() : product.status,
    options.fieldAvailability?.status
  );
  const currency = normalizeStringField(
    options.currency ?? product.offers?.[0]?.currency,
    options.fieldAvailability?.currency
  );
  const tags = normalizeTagList(attrs.shopifyTags);
  const tagsAvailability: ProtectionFieldAvailability =
    options.fieldAvailability?.tags ?? (tags.length > 0 ? 'present' : 'missing');
  const isGiftCard =
    attrs.shopifyIsGiftCard === 'true'
      ? true
      : attrs.shopifyIsGiftCard === 'false'
      ? false
      : false;

  const sortedVariants = (product.variants || [])
    .map((v) => normalizeVariantObservation(v, options))
    .sort((a, b) => a.variantId.localeCompare(b.variantId));

  const primaryVariant = sortedVariants[0] || null;
  const anyVariantInStock = sortedVariants.some(
    (v) => v.availabilityState === 'present' && v.availability === 'in_stock'
  );
  const allVariantsHaveInventory =
    sortedVariants.length > 0 && sortedVariants.every((v) => v.inventoryAvailability === 'present');
  const aggregateInventoryQuantity = allVariantsHaveInventory
    ? sortedVariants.reduce((sum, v) => sum + (v.inventoryQuantity ?? 0), 0)
    : null;
  const aggregateInventoryAvailability: ProtectionFieldAvailability = options.sourceUnavailable
    ? 'unavailable_source'
    : sortedVariants.length === 0
    ? 'missing'
    : allVariantsHaveInventory
    ? 'present'
    : sortedVariants.some((v) => v.inventoryAvailability === 'unavailable_source')
    ? 'unavailable_source'
    : sortedVariants.some((v) => v.inventoryAvailability === 'unavailable_scope')
    ? 'unavailable_scope'
    : sortedVariants.some((v) => v.inventoryAvailability === 'null_value')
    ? 'null_value'
    : 'missing';

  const aggregateAvailability: string | null =
    aggregateInventoryAvailability === 'present'
      ? anyVariantInStock
        ? 'in_stock'
        : 'out_of_stock'
      : anyVariantInStock
      ? 'in_stock'
      : null;

  const snapshotData: CanonicalProductSnapshotData = {
    title: title.value,
    status: status.value,
    brand: brand.value,
    category: category.value,
    handle: handle.value,
    onlineStoreUrl: onlineStoreUrl.value,
    description: description.value,
    descriptionAvailability: description.availability,
    currency: currency.value,
    price: primaryVariant?.price ?? null,
    compareAtPrice: primaryVariant?.compareAtPrice ?? null,
    availability: aggregateAvailability,
    sku: primaryVariant?.sku ?? null,
    barcode: primaryVariant?.barcode ?? null,
    inventoryQuantity: aggregateInventoryQuantity,
    inventoryAvailability: aggregateInventoryAvailability,
    variantCount: sortedVariants.length,
    structuredDataPresent: null,
    tags,
    tagsAvailability,
    isGiftCard,
    variants: sortedVariants,
  };

  const canonicalPayload = canonicalizeJson(buildProductHashProjection(snapshotData));

  const variantRecords = sortedVariants.map((v) => {
    const variantSnapshot: ProductSnapshotData = {
      title: v.title,
      status: status.value,
      brand: brand.value,
      category: category.value,
      handle: handle.value,
      onlineStoreUrl: onlineStoreUrl.value,
      currency: currency.value,
      price: v.price,
      compareAtPrice: v.compareAtPrice,
      availability: v.availability,
      sku: v.sku,
      barcode: v.barcode,
      inventoryQuantity: v.inventoryQuantity,
      inventoryAvailability: v.inventoryAvailability,
      variantCount: sortedVariants.length,
      structuredDataPresent: null,
    };
    return {
      variantId: v.variantId,
      snapshotData: variantSnapshot,
      canonicalPayload: canonicalizeJson(buildVariantHashProjection(v)),
    };
  });

  return {
    productId: product.id,
    snapshotData,
    canonicalPayload,
    sourceVersion: normalizeSourceVersionTimestamp(attrs.shopifyUpdatedAt),
    variants: variantRecords,
  };
}

function valuesEqual(a: ProtectionJsonValue, b: ProtectionJsonValue): boolean {
  return canonicalizeJson(a) === canonicalizeJson(b);
}

function compareField(params: {
  productId: string;
  variantId: string | null;
  changeType: CatalogChangeType;
  fieldPath: string;
  prevValue: ProtectionJsonValue;
  currValue: ProtectionJsonValue;
  prevAvailability: ProtectionFieldAvailability;
  currAvailability: ProtectionFieldAvailability;
  requireBothPresent?: boolean;
}): FieldChangeDescriptor | null {
  const {
    productId,
    variantId,
    changeType,
    fieldPath,
    prevValue,
    currValue,
    prevAvailability,
    currAvailability,
    requireBothPresent,
  } = params;

  // Never interpret unavailable scope/source fields as deleted, added, or changed values.
  if (isUnavailable(prevAvailability) || isUnavailable(currAvailability)) {
    return null;
  }

  if (requireBothPresent && (prevAvailability !== 'present' || currAvailability !== 'present')) {
    return null;
  }

  if (valuesEqual(prevValue, currValue)) {
    // Also suppress empty-state noise like missing vs null_value when both values are null.
    return null;
  }

  return {
    productId,
    variantId,
    changeType,
    fieldPath,
    previousValue: prevValue,
    currentValue: currValue,
    previousAvailability: prevAvailability,
    currentAvailability: currAvailability,
  };
}

function inferAvailability(
  explicit: unknown,
  value: unknown
): ProtectionFieldAvailability {
  if (
    explicit === 'present' ||
    explicit === 'missing' ||
    explicit === 'null_value' ||
    explicit === 'unavailable_scope' ||
    explicit === 'unavailable_source'
  ) {
    return explicit;
  }
  if (value === null) return 'null_value';
  if (value === undefined) return 'missing';
  if (typeof value === 'string' && value.trim() === '') return 'missing';
  if (Array.isArray(value) && value.length === 0) return 'missing';
  return 'present';
}

/**
 * Compares a previous stored product snapshot against a newly normalized product observation.
 * Returns only genuinely meaningful field-level and variant lifecycle changes.
 */
export function diffProductObservations(
  productId: string,
  previousRaw: ProductSnapshotData | ProtectionJsonObject | null,
  current: CanonicalProductSnapshotData
): FieldChangeDescriptor[] {
  if (!previousRaw) {
    return [];
  }

  const prev = previousRaw as Partial<CanonicalProductSnapshotData>;
  const changes: FieldChangeDescriptor[] = [];

  const pushIfChanged = (desc: FieldChangeDescriptor | null) => {
    if (desc) changes.push(desc);
  };

  // Product-level fields
  pushIfChanged(
    compareField({
      productId,
      variantId: null,
      changeType: 'title_changed',
      fieldPath: 'title',
      prevValue: (prev.title ?? null) as ProtectionJsonValue,
      currValue: current.title,
      prevAvailability: inferAvailability(undefined, prev.title),
      currAvailability: inferAvailability(undefined, current.title),
    })
  );

  pushIfChanged(
    compareField({
      productId,
      variantId: null,
      changeType: 'description_changed',
      fieldPath: 'description',
      prevValue: (prev.description ?? null) as ProtectionJsonValue,
      currValue: current.description,
      prevAvailability: inferAvailability(prev.descriptionAvailability, prev.description),
      currAvailability: current.descriptionAvailability,
    })
  );

  pushIfChanged(
    compareField({
      productId,
      variantId: null,
      changeType: 'metadata_changed',
      fieldPath: 'brand',
      prevValue: (prev.brand ?? null) as ProtectionJsonValue,
      currValue: current.brand,
      prevAvailability: inferAvailability(undefined, prev.brand),
      currAvailability: inferAvailability(undefined, current.brand),
    })
  );

  pushIfChanged(
    compareField({
      productId,
      variantId: null,
      changeType: 'metadata_changed',
      fieldPath: 'category',
      prevValue: (prev.category ?? null) as ProtectionJsonValue,
      currValue: current.category,
      prevAvailability: inferAvailability(undefined, prev.category),
      currAvailability: inferAvailability(undefined, current.category),
    })
  );

  pushIfChanged(
    compareField({
      productId,
      variantId: null,
      changeType: 'url_changed',
      fieldPath: 'handle',
      prevValue: (prev.handle ?? null) as ProtectionJsonValue,
      currValue: current.handle,
      prevAvailability: inferAvailability(undefined, prev.handle),
      currAvailability: inferAvailability(undefined, current.handle),
    })
  );

  pushIfChanged(
    compareField({
      productId,
      variantId: null,
      changeType: 'url_changed',
      fieldPath: 'onlineStoreUrl',
      prevValue: (prev.onlineStoreUrl ?? null) as ProtectionJsonValue,
      currValue: current.onlineStoreUrl,
      prevAvailability: inferAvailability(undefined, prev.onlineStoreUrl),
      currAvailability: inferAvailability(undefined, current.onlineStoreUrl),
    })
  );

  pushIfChanged(
    compareField({
      productId,
      variantId: null,
      changeType: 'product_status_changed',
      fieldPath: 'status',
      prevValue: (prev.status ?? null) as ProtectionJsonValue,
      currValue: current.status,
      prevAvailability: inferAvailability(undefined, prev.status),
      currAvailability: inferAvailability(undefined, current.status),
    })
  );

  const prevTags = Array.isArray(prev.tags) ? normalizeTagList(prev.tags) : [];
  pushIfChanged(
    compareField({
      productId,
      variantId: null,
      changeType: 'metadata_changed',
      fieldPath: 'tags',
      prevValue: prevTags,
      currValue: current.tags,
      prevAvailability: inferAvailability(prev.tagsAvailability, prevTags),
      currAvailability: current.tagsAvailability,
    })
  );

  if (prev.isGiftCard !== undefined && prev.isGiftCard !== null && current.isGiftCard !== null) {
    pushIfChanged(
      compareField({
        productId,
        variantId: null,
        changeType: 'metadata_changed',
        fieldPath: 'isGiftCard',
        prevValue: Boolean(prev.isGiftCard),
        currValue: Boolean(current.isGiftCard),
        prevAvailability: 'present',
        currAvailability: 'present',
      })
    );
  }

  // Variant-level diffs & additions/removals
  const prevVariantsList = Array.isArray(prev.variants)
    ? (prev.variants as CanonicalVariantObservation[])
    : [];
  const prevVariantMap = new Map<string, CanonicalVariantObservation>();
  for (const pv of prevVariantsList) {
    if (pv && typeof pv.variantId === 'string') {
      prevVariantMap.set(pv.variantId, pv);
    }
  }
  const currVariantMap = new Map<string, CanonicalVariantObservation>();
  for (const cv of current.variants) {
    currVariantMap.set(cv.variantId, cv);
  }

  // Removed variants
  for (const [variantId, pv] of prevVariantMap.entries()) {
    if (!currVariantMap.has(variantId)) {
      changes.push({
        productId,
        variantId,
        changeType: 'variant_deleted',
        fieldPath: `variants.${variantId}`,
        previousValue: pv,
        currentValue: null,
        previousAvailability: 'present',
        currentAvailability: 'missing',
      });
    }
  }

  // Added and modified variants
  for (const [variantId, cv] of currVariantMap.entries()) {
    const pv = prevVariantMap.get(variantId);
    if (!pv) {
      changes.push({
        productId,
        variantId,
        changeType: 'variant_created',
        fieldPath: `variants.${variantId}`,
        previousValue: null,
        currentValue: cv,
        previousAvailability: 'missing',
        currentAvailability: 'present',
      });
      continue;
    }

    pushIfChanged(
      compareField({
        productId,
        variantId,
        changeType: 'variant_updated',
        fieldPath: `variants.${variantId}.title`,
        prevValue: pv.title ?? null,
        currValue: cv.title,
        prevAvailability: inferAvailability(pv.titleAvailability, pv.title),
        currAvailability: cv.titleAvailability,
      })
    );

    pushIfChanged(
      compareField({
        productId,
        variantId,
        changeType: 'sku_changed',
        fieldPath: `variants.${variantId}.sku`,
        prevValue: pv.sku ?? null,
        currValue: cv.sku,
        prevAvailability: inferAvailability(pv.skuAvailability, pv.sku),
        currAvailability: cv.skuAvailability,
      })
    );

    pushIfChanged(
      compareField({
        productId,
        variantId,
        changeType: 'gtin_changed',
        fieldPath: `variants.${variantId}.barcode`,
        prevValue: pv.barcode ?? null,
        currValue: cv.barcode,
        prevAvailability: inferAvailability(pv.barcodeAvailability, pv.barcode),
        currAvailability: cv.barcodeAvailability,
      })
    );

    pushIfChanged(
      compareField({
        productId,
        variantId,
        changeType: 'price_changed',
        fieldPath: `variants.${variantId}.price`,
        prevValue: pv.price ?? null,
        currValue: cv.price,
        prevAvailability: inferAvailability(pv.priceAvailability, pv.price),
        currAvailability: cv.priceAvailability,
      })
    );

    pushIfChanged(
      compareField({
        productId,
        variantId,
        changeType: 'compare_at_price_changed',
        fieldPath: `variants.${variantId}.compareAtPrice`,
        prevValue: pv.compareAtPrice ?? null,
        currValue: cv.compareAtPrice,
        prevAvailability: inferAvailability(pv.compareAtPriceAvailability, pv.compareAtPrice),
        currAvailability: cv.compareAtPriceAvailability,
      })
    );

    // Inventory changes ONLY when genuinely available on both observations
    pushIfChanged(
      compareField({
        productId,
        variantId,
        changeType: 'inventory_changed',
        fieldPath: `variants.${variantId}.inventoryQuantity`,
        prevValue: pv.inventoryQuantity ?? null,
        currValue: cv.inventoryQuantity,
        prevAvailability: inferAvailability(pv.inventoryAvailability, pv.inventoryQuantity),
        currAvailability: cv.inventoryAvailability,
        requireBothPresent: true,
      })
    );

    pushIfChanged(
      compareField({
        productId,
        variantId,
        changeType: 'product_availability_changed',
        fieldPath: `variants.${variantId}.availability`,
        prevValue: pv.availability ?? null,
        currValue: cv.availability,
        prevAvailability: inferAvailability(pv.availabilityState, pv.availability),
        currAvailability: cv.availabilityState,
        requireBothPresent: true,
      })
    );
  }

  return changes;
}

/**
 * Builds the canonical, source-independent logical event identity input used by
 * the server-side SHA-256 idempotency key generator.
 * Excludes source and sourceEventRef so identical state transitions observed by
 * both webhook and sync deduplicate cleanly while preserving the first writer's provenance.
 */
export function buildChangeEventIdempotencyInput(params: {
  workspaceId: string;
  storeId: string;
  descriptor: FieldChangeDescriptor;
  sourceVersion: string | null;
  previousContentHash: string | null;
  currentContentHash: string | null;
}): string {
  const transitionVersion =
    params.sourceVersion ??
    `hash_${(params.previousContentHash || 'none').slice(0, 16)}_${(params.currentContentHash || 'none').slice(0, 16)}`;

  return canonicalizeJson({
    workspaceId: params.workspaceId,
    storeId: params.storeId,
    productId: params.descriptor.productId,
    variantId: params.descriptor.variantId,
    changeType: params.descriptor.changeType,
    fieldPath: params.descriptor.fieldPath,
    previousValue: params.descriptor.previousValue,
    currentValue: params.descriptor.currentValue,
    previousAvailability: params.descriptor.previousAvailability,
    currentAvailability: params.descriptor.currentAvailability,
    transitionVersion,
  });
}

export function isSupportedChangeSource(source: ProtectionDataSource): boolean {
  return (
    source === 'shopify_webhook' ||
    source === 'shopify_admin_sync' ||
    source === 'shopify_reconciliation'
  );
}
