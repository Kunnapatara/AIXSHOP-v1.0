import { Offer, Product, Variant } from '../../types';
import {
  CheckPriceAvailabilityFreshness,
  CheckPriceAvailabilityResponse,
  CompareProductsResponse,
  DataFreshnessStatus,
  GetProductDetailsResponse,
  PublicAvailabilityStatus,
  PublicComparedProduct,
  PublicProductDetail,
  PublicProductSummary,
  PublicProductVariantDetail,
  SearchProductsResponse,
  WEBMCP_LIMITS,
} from './types';

export class WebMcpToolError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'WebMcpToolError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface PublicCatalogSanitizationContext {
  canonicalStoreHost: string;
  allowedStoreHosts: Set<string>;
  defaultCurrency: string;
  allowSkuDisclosure: boolean;
  nowMs?: number;
  priceFreshnessMaxAgeMs?: number;
}

const PUBLIC_SPEC_ALLOWLIST = new Set([
  'color',
  'colour',
  'size',
  'material',
  'pattern',
  'style',
  'fit',
  'finish',
  'weight',
  'dimensions',
  'capacity',
  'volume',
  'length',
  'width',
  'height',
  'gender',
  'age_group',
  'condition',
  'edition',
  'model',
]);

const PRODUCT_REF_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function stripHtmlAndControlChars(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeHttpsUrl(rawUrl: unknown, allowedHosts?: Set<string>): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (allowedHosts && !allowedHosts.has(host)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeHandle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || !/^[a-z0-9][a-z0-9_-]{0,149}$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function resolveCanonicalProductUrl(
  product: Product,
  ctx: PublicCatalogSanitizationContext
): string | null {
  const candidates = [
    product.attributes?.canonicalProductUrl,
    product.offers?.[0]?.url,
  ];
  for (const candidate of candidates) {
    const safe = sanitizeHttpsUrl(candidate, ctx.allowedStoreHosts);
    if (safe) return safe;
  }

  const handle = normalizeHandle(product.attributes?.shopifyHandle);
  if (handle && ctx.canonicalStoreHost) {
    return sanitizeHttpsUrl(
      `https://${ctx.canonicalStoreHost}/products/${encodeURIComponent(handle)}`,
      ctx.allowedStoreHosts
    );
  }

  return null;
}

function resolveProductImages(product: Product): string[] {
  const seen = new Set<string>();
  const images: string[] = [];

  const add = (candidate: unknown) => {
    const safe = sanitizeHttpsUrl(candidate);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      images.push(safe);
    }
  };

  add(product.image);
  for (const variant of product.variants || []) {
    add(variant.attributes?.imageUrl);
    add(variant.attributes?.featuredImage);
  }

  return images.slice(0, WEBMCP_LIMITS.MAX_IMAGES_RETURNED);
}

function resolveCurrency(offer: Offer | undefined, ctx: PublicCatalogSanitizationContext): string | null {
  const raw = (offer?.currency || ctx.defaultCurrency || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(raw)) return null;
  return raw;
}

export function isAuthoritativeShopifyProduct(product: Product): boolean {
  const provenance = String(product.attributes?.provenance || '').trim();
  return (
    product.sourceClassification === 'shopify_oauth' &&
    (provenance === 'shopify_graphql_admin_api' ||
      provenance === 'shopify_webhook' ||
      product.acquisitionMethod === 'shopify_admin_graphql' ||
      product.acquisitionMethod === 'shopify_webhook')
  );
}

function parseInventoryTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = Date.parse(raw.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Resolves ONLY inventory-specific timestamps (`inventoryLastSync` or `inventoryUpdatedAt`).
 * Never falls back to `shopifyUpdatedAt`, `lastAudited`, or `primaryOffer.lastSync`.
 */
function resolveInventoryTimestampMs(
  product: Product,
  variant?: Variant
): number | null {
  const vAttrs = variant?.attributes;
  if (
    vAttrs &&
    (vAttrs.inventoryLastSync !== undefined || vAttrs.inventoryUpdatedAt !== undefined)
  ) {
    if (vAttrs.inventoryLastSync !== undefined) {
      return parseInventoryTimestampMs(vAttrs.inventoryLastSync);
    }
    return parseInventoryTimestampMs(vAttrs.inventoryUpdatedAt);
  }

  const pAttrs = product.attributes;
  if (
    pAttrs &&
    (pAttrs.inventoryLastSync !== undefined || pAttrs.inventoryUpdatedAt !== undefined)
  ) {
    if (pAttrs.inventoryLastSync !== undefined) {
      return parseInventoryTimestampMs(pAttrs.inventoryLastSync);
    }
    return parseInventoryTimestampMs(pAttrs.inventoryUpdatedAt);
  }

  return null;
}

function resolveVerifiedVariantAvailability(
  product: Product,
  variant: Variant | undefined,
  primaryOffer: Offer | undefined,
  ctx: PublicCatalogSanitizationContext
): PublicAvailabilityStatus {
  if (!isAuthoritativeShopifyProduct(product)) {
    return 'NOT_VERIFIED';
  }

  const inventoryLastSyncMs = resolveInventoryTimestampMs(product, variant);
  if (inventoryLastSyncMs === null) {
    return 'NOT_VERIFIED';
  }

  const nowMs = ctx.nowMs ?? Date.now();
  const maxAgeMs = ctx.priceFreshnessMaxAgeMs ?? WEBMCP_LIMITS.PRICE_FRESHNESS_MAX_AGE_MS;
  if (nowMs - inventoryLastSyncMs > maxAgeMs) {
    return 'NOT_VERIFIED';
  }

  if (variant && typeof variant.inventoryCount === 'number' && Number.isFinite(variant.inventoryCount)) {
    return variant.inventoryCount > 0 ? 'in_stock' : 'out_of_stock';
  }

  const variantsCount = product.variants?.length || 0;
  if (
    (!variant || variantsCount <= 1) &&
    primaryOffer?.availability &&
    (['in_stock', 'out_of_stock', 'preorder'] as const).includes(primaryOffer.availability)
  ) {
    return primaryOffer.availability;
  }

  return 'NOT_VERIFIED';
}

function resolveVariantAvailability(
  product: Product,
  variant: Variant | undefined,
  primaryOffer: Offer | undefined,
  ctx: PublicCatalogSanitizationContext
): PublicAvailabilityStatus {
  return resolveVerifiedVariantAvailability(product, variant, primaryOffer, ctx);
}

function resolveProductAvailability(
  product: Product,
  ctx: PublicCatalogSanitizationContext
): PublicAvailabilityStatus {
  if (!isAuthoritativeShopifyProduct(product)) {
    return 'NOT_VERIFIED';
  }

  const variants = product.variants || [];
  const primaryOffer = product.offers?.[0];

  if (variants.length > 0) {
    const statuses = variants.map((v) =>
      resolveVerifiedVariantAvailability(product, v, primaryOffer, ctx)
    );
    if (statuses.some((s) => s === 'in_stock')) {
      return 'in_stock';
    }
    if (statuses.every((s) => s === 'out_of_stock')) {
      return 'out_of_stock';
    }
    if (statuses.every((s) => s === 'preorder')) {
      return 'preorder';
    }
    return 'NOT_VERIFIED';
  }

  return resolveVerifiedVariantAvailability(product, undefined, primaryOffer, ctx);
}

function resolveProductPrimaryPrice(product: Product): number | null {
  const offerPrice = product.offers?.[0]?.price;
  if (typeof offerPrice === 'number' && Number.isFinite(offerPrice) && offerPrice >= 0) {
    return offerPrice;
  }
  for (const v of product.variants || []) {
    if (typeof v.price === 'number' && Number.isFinite(v.price) && v.price >= 0) {
      return v.price;
    }
  }
  return null;
}

export function filterActiveCatalogProducts(products: Product[]): Product[] {
  return (products || []).filter((p) => p && typeof p === 'object' && p.status === 'active');
}

export function findActiveProductByRef(
  products: Product[],
  rawRef: string
): Product | null {
  const ref = validateProductRef(rawRef);
  const active = filterActiveCatalogProducts(products);
  const lowerRef = ref.toLowerCase();

  return (
    active.find((p) => p.id === ref) ||
    active.find((p) => String(p.attributes?.sourceProductId || '') === ref) ||
    active.find((p) => normalizeHandle(p.attributes?.shopifyHandle) === lowerRef) ||
    null
  );
}

export function sanitizePublicProductSummary(
  product: Product,
  ctx: PublicCatalogSanitizationContext
): PublicProductSummary {
  const images = resolveProductImages(product);
  const primaryOffer = product.offers?.[0];

  return {
    product_id: product.id,
    handle: normalizeHandle(product.attributes?.shopifyHandle),
    name: stripHtmlAndControlChars(product.title, 200) || 'Untitled Product',
    description: stripHtmlAndControlChars(product.description, WEBMCP_LIMITS.MAX_DESCRIPTION_LENGTH) || null,
    brand: stripHtmlAndControlChars(product.brand, 120) || null,
    category: stripHtmlAndControlChars(product.category, 120) || null,
    price: resolveProductPrimaryPrice(product),
    currency: resolveCurrency(primaryOffer, ctx),
    availability: resolveProductAvailability(product, ctx),
    product_url: resolveCanonicalProductUrl(product, ctx),
    image_url: images[0] || null,
  };
}

function extractPublicVariantOptions(variant: Variant): Record<string, string> {
  const options: Record<string, string> = {};
  const attrs = variant.attributes || {};
  for (const [key, val] of Object.entries(attrs)) {
    if (!key.startsWith('option_')) continue;
    const cleanKey = stripHtmlAndControlChars(key.slice('option_'.length), 40).toLowerCase();
    const cleanVal = stripHtmlAndControlChars(val, 120);
    if (cleanKey && cleanVal && cleanVal.toLowerCase() !== 'default title') {
      options[cleanKey] = cleanVal;
    }
  }
  return options;
}

export function sanitizePublicProductDetail(
  product: Product,
  ctx: PublicCatalogSanitizationContext
): PublicProductDetail {
  const summary = sanitizePublicProductSummary(product, ctx);
  const images = resolveProductImages(product);
  const primaryOffer = product.offers?.[0];
  const currency = summary.currency;

  const variants: PublicProductVariantDetail[] = (product.variants || [])
    .slice(0, WEBMCP_LIMITS.MAX_VARIANTS_RETURNED)
    .map((v) => {
      const base: PublicProductVariantDetail = {
        variant_id: v.id,
        title: stripHtmlAndControlChars(v.title, 160) || 'Default Title',
        price: typeof v.price === 'number' && Number.isFinite(v.price) && v.price >= 0 ? v.price : null,
        currency,
        availability: resolveVariantAvailability(product, v, primaryOffer, ctx),
        options: extractPublicVariantOptions(v),
      };
      if (ctx.allowSkuDisclosure) {
        base.sku = stripHtmlAndControlChars(v.sku, 100) || null;
      }
      return base;
    });

  const detail: PublicProductDetail = {
    ...summary,
    sku_disclosed: ctx.allowSkuDisclosure,
    variants,
    image_urls: images,
  };

  if (ctx.allowSkuDisclosure) {
    const firstSku = variants.find((v) => v.sku)?.sku || null;
    detail.sku = firstSku;
  }

  return detail;
}

export function validateProductRef(rawRef: unknown, fieldName = 'product_id'): string {
  if (typeof rawRef !== 'string') {
    throw new WebMcpToolError(400, 'INVALID_PRODUCT_REF', `${fieldName} must be a non-empty string.`);
  }
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.length > WEBMCP_LIMITS.MAX_PRODUCT_REF_LENGTH || !PRODUCT_REF_RE.test(trimmed)) {
    throw new WebMcpToolError(
      400,
      'INVALID_PRODUCT_REF',
      `${fieldName} must be 1-${WEBMCP_LIMITS.MAX_PRODUCT_REF_LENGTH} safe identifier characters (letters, numbers, hyphen, underscore).`
    );
  }
  return trimmed;
}

export interface SearchProductsInput {
  query?: unknown;
  category?: unknown;
  brand?: unknown;
  limit?: unknown;
}

export function validateSearchProductsInput(raw: SearchProductsInput): {
  query: string;
  category: string | null;
  brand: string | null;
  limit: number;
} {
  let query = '';
  if (raw.query !== undefined && raw.query !== null) {
    if (typeof raw.query !== 'string') {
      throw new WebMcpToolError(400, 'INVALID_SEARCH_QUERY', 'query must be a string.');
    }
    query = raw.query.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
    if (query.length > WEBMCP_LIMITS.MAX_QUERY_LENGTH) {
      throw new WebMcpToolError(
        400,
        'QUERY_TOO_LONG',
        `query must not exceed ${WEBMCP_LIMITS.MAX_QUERY_LENGTH} characters.`
      );
    }
  }

  let category: string | null = null;
  if (raw.category !== undefined && raw.category !== null && raw.category !== '') {
    if (typeof raw.category !== 'string') {
      throw new WebMcpToolError(400, 'INVALID_CATEGORY_FILTER', 'category must be a string.');
    }
    category = raw.category.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
    if (category.length > WEBMCP_LIMITS.MAX_FILTER_LENGTH) {
      throw new WebMcpToolError(
        400,
        'FILTER_TOO_LONG',
        `category must not exceed ${WEBMCP_LIMITS.MAX_FILTER_LENGTH} characters.`
      );
    }
    if (!category) category = null;
  }

  let brand: string | null = null;
  if (raw.brand !== undefined && raw.brand !== null && raw.brand !== '') {
    if (typeof raw.brand !== 'string') {
      throw new WebMcpToolError(400, 'INVALID_BRAND_FILTER', 'brand must be a string.');
    }
    brand = raw.brand.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
    if (brand.length > WEBMCP_LIMITS.MAX_FILTER_LENGTH) {
      throw new WebMcpToolError(
        400,
        'FILTER_TOO_LONG',
        `brand must not exceed ${WEBMCP_LIMITS.MAX_FILTER_LENGTH} characters.`
      );
    }
    if (!brand) brand = null;
  }

  if (!query && !category && !brand) {
    throw new WebMcpToolError(
      400,
      'SEARCH_CRITERIA_REQUIRED',
      'Provide a non-empty query or at least one category/brand filter.'
    );
  }

  let limit: number = WEBMCP_LIMITS.DEFAULT_SEARCH_LIMIT;
  if (raw.limit !== undefined && raw.limit !== null && raw.limit !== '') {
    const num = typeof raw.limit === 'number' ? raw.limit : Number(raw.limit);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) {
      throw new WebMcpToolError(
        400,
        'INVALID_LIMIT',
        `limit must be a positive integer (max ${WEBMCP_LIMITS.MAX_SEARCH_LIMIT}).`
      );
    }
    limit = Math.min(num, WEBMCP_LIMITS.MAX_SEARCH_LIMIT);
  }

  return { query, category, brand, limit };
}

export function executeSearchProducts(
  catalogProducts: Product[],
  rawInput: SearchProductsInput,
  ctx: PublicCatalogSanitizationContext
): SearchProductsResponse {
  const { query, category, brand, limit } = validateSearchProductsInput(rawInput);
  const active = filterActiveCatalogProducts(catalogProducts);

  const catLower = category ? category.toLowerCase() : null;
  const brandLower = brand ? brand.toLowerCase() : null;
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const scored: Array<{ product: Product; score: number }> = [];

  for (const product of active) {
    const titleLower = (product.title || '').toLowerCase();
    const pBrandLower = (product.brand || '').toLowerCase();
    const pCategoryLower = (product.category || '').toLowerCase();
    const descLower = stripHtmlAndControlChars(product.description, 1500).toLowerCase();
    const handleLower = (product.attributes?.shopifyHandle || '').toLowerCase();

    if (catLower && !pCategoryLower.includes(catLower)) {
      continue;
    }
    if (brandLower && !pBrandLower.includes(brandLower)) {
      continue;
    }

    let score = 1;
    if (tokens.length > 0) {
      const searchable = `${titleLower} ${pBrandLower} ${pCategoryLower} ${handleLower} ${descLower}`;
      const allTokensPresent = tokens.every((tok) => searchable.includes(tok));
      if (!allTokensPresent) {
        continue;
      }

      const fullQueryLower = query.toLowerCase();
      if (titleLower === fullQueryLower) score += 100;
      else if (titleLower.includes(fullQueryLower)) score += 50;
      for (const tok of tokens) {
        if (titleLower.includes(tok)) score += 15;
        if (pBrandLower.includes(tok)) score += 10;
        if (pCategoryLower.includes(tok)) score += 8;
        if (handleLower.includes(tok)) score += 6;
        if (descLower.includes(tok)) score += 3;
      }
    }

    scored.push({ product, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (a.product.title || '').localeCompare(b.product.title || '');
  });

  const sliced = scored.slice(0, limit).map((item) => sanitizePublicProductSummary(item.product, ctx));

  return {
    tool: 'search_products',
    query,
    filters: {
      category,
      brand,
    },
    limit_applied: limit,
    total_matched: scored.length,
    products: sliced,
  };
}

export function executeGetProductDetails(
  catalogProducts: Product[],
  rawProductRef: unknown,
  ctx: PublicCatalogSanitizationContext
): GetProductDetailsResponse {
  const product = findActiveProductByRef(catalogProducts, rawProductRef as string);
  if (!product) {
    throw new WebMcpToolError(404, 'PRODUCT_NOT_FOUND', 'Requested product was not found.');
  }

  return {
    tool: 'get_product_details',
    product: sanitizePublicProductDetail(product, ctx),
  };
}

function findVariantByRef(product: Product, rawVariantRef: unknown): Variant | null {
  const ref = validateProductRef(rawVariantRef, 'variant_id');
  const variants = product.variants || [];
  return (
    variants.find((v) => v.id === ref) ||
    variants.find((v) => String(v.attributes?.sourceVariantId || '') === ref) ||
    null
  );
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = Date.parse(raw.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function classifyTimestampFreshness(
  timestampMs: number | null,
  hasEvidence: boolean,
  nowMs: number,
  maxAgeMs: number
): DataFreshnessStatus {
  if (!hasEvidence || timestampMs === null) {
    return 'UNVERIFIED';
  }
  return nowMs - timestampMs <= maxAgeMs ? 'FRESH' : 'STALE';
}

export function executeCheckPriceAvailability(
  catalogProducts: Product[],
  rawProductRef: unknown,
  rawVariantRef: unknown,
  ctx: PublicCatalogSanitizationContext
): CheckPriceAvailabilityResponse {
  const product = findActiveProductByRef(catalogProducts, rawProductRef as string);
  if (!product) {
    throw new WebMcpToolError(404, 'PRODUCT_NOT_FOUND', 'Requested product was not found.');
  }

  let selectedVariant: Variant | undefined;
  if (rawVariantRef !== undefined && rawVariantRef !== null && rawVariantRef !== '') {
    const matched = findVariantByRef(product, rawVariantRef);
    if (!matched) {
      throw new WebMcpToolError(404, 'VARIANT_NOT_FOUND', 'Requested variant was not found for this product.');
    }
    selectedVariant = matched;
  } else {
    selectedVariant = product.variants?.[0];
  }

  const productName = stripHtmlAndControlChars(product.title, 200) || 'Untitled Product';
  const variantTitle = selectedVariant
    ? stripHtmlAndControlChars(selectedVariant.title, 160) || null
    : null;
  const primaryOffer = product.offers?.[0];

  const provenance = String(product.attributes?.provenance || '').trim();
  const isAuthoritativeShopifySource = isAuthoritativeShopifyProduct(product);

  const dataSource: CheckPriceAvailabilityResponse['data_source'] =
    provenance === 'shopify_webhook' || product.acquisitionMethod === 'shopify_webhook'
      ? 'aixshop_shopify_webhook'
      : isAuthoritativeShopifySource
      ? 'aixshop_shopify_admin_sync'
      : 'unverified';

  const nowMs = ctx.nowMs ?? Date.now();
  const maxAgeMs = ctx.priceFreshnessMaxAgeMs ?? WEBMCP_LIMITS.PRICE_FRESHNESS_MAX_AGE_MS;

  // Separate timestamps by provenance domain; never use shopifyUpdatedAt (metadata) or offer.lastSync to certify inventory availability.
  const productUpdatedAtMs = isAuthoritativeShopifySource
    ? parseTimestampMs(product.attributes?.shopifyUpdatedAt)
    : null;

  const hasExplicitVariantPriceTs =
    selectedVariant?.attributes?.priceLastSync !== undefined ||
    selectedVariant?.attributes?.priceUpdatedAt !== undefined;
  const priceLastSyncMs = isAuthoritativeShopifySource
    ? hasExplicitVariantPriceTs
      ? parseTimestampMs(selectedVariant?.attributes?.priceLastSync) ??
        parseTimestampMs(selectedVariant?.attributes?.priceUpdatedAt)
      : parseTimestampMs(primaryOffer?.lastSync)
    : null;

  const availabilityLastSyncMs = isAuthoritativeShopifySource
    ? resolveInventoryTimestampMs(product, selectedVariant)
    : null;

  const price =
    selectedVariant &&
    typeof selectedVariant.price === 'number' &&
    Number.isFinite(selectedVariant.price) &&
    selectedVariant.price >= 0
      ? selectedVariant.price
      : typeof primaryOffer?.price === 'number' &&
        Number.isFinite(primaryOffer.price) &&
        primaryOffer.price >= 0
      ? primaryOffer.price
      : null;

  const currency = resolveCurrency(primaryOffer, ctx);
  const hasPriceEvidence = price !== null && currency !== null;

  const hasVariantInventoryCount =
    selectedVariant !== undefined &&
    typeof selectedVariant.inventoryCount === 'number' &&
    Number.isFinite(selectedVariant.inventoryCount);

  const hasOfferAvailabilityFlag = Boolean(
    (!selectedVariant || (product.variants?.length || 0) <= 1) &&
      primaryOffer?.availability &&
      (['in_stock', 'out_of_stock', 'preorder'] as const).includes(primaryOffer.availability)
  );

  const hasAvailabilityValue = hasVariantInventoryCount || hasOfferAvailabilityFlag;

  const resolvedAvailability: PublicAvailabilityStatus = resolveVerifiedVariantAvailability(
    product,
    selectedVariant,
    primaryOffer,
    ctx
  );

  const productMetadataFreshness = classifyTimestampFreshness(
    productUpdatedAtMs,
    isAuthoritativeShopifySource,
    nowMs,
    maxAgeMs
  );
  const priceFreshness = classifyTimestampFreshness(
    priceLastSyncMs,
    isAuthoritativeShopifySource && hasPriceEvidence,
    nowMs,
    maxAgeMs
  );
  const availabilityFreshness = classifyTimestampFreshness(
    availabilityLastSyncMs,
    isAuthoritativeShopifySource && hasAvailabilityValue,
    nowMs,
    maxAgeMs
  );

  const freshness: CheckPriceAvailabilityFreshness = {
    authoritative_shopify_source: isAuthoritativeShopifySource,
    product_metadata: productMetadataFreshness,
    price: priceFreshness,
    availability: availabilityFreshness,
    timestamps: {
      product_updated_at: productUpdatedAtMs !== null ? new Date(productUpdatedAtMs).toISOString() : null,
      price_last_sync: priceLastSyncMs !== null ? new Date(priceLastSyncMs).toISOString() : null,
      availability_last_sync:
        availabilityLastSyncMs !== null ? new Date(availabilityLastSyncMs).toISOString() : null,
    },
  };

  // For last_updated_at on price/availability, report the limiting (oldest present) price/availability timestamp,
  // never letting a newer product metadata timestamp overwrite stale or missing price/availability timestamps.
  const priceAvailTimestamps = [priceLastSyncMs, availabilityLastSyncMs].filter(
    (t): t is number => t !== null
  );
  const effectivePriceAvailMs =
    priceAvailTimestamps.length > 0 ? Math.min(...priceAvailTimestamps) : null;
  const lastUpdatedAt =
    effectivePriceAvailMs !== null ? new Date(effectivePriceAvailMs).toISOString() : null;

  const unverifiedReasons: string[] = [];
  if (!isAuthoritativeShopifySource) {
    unverifiedReasons.push('Catalog record is not backed by an authoritative Shopify Admin API or Webhook sync.');
  } else {
    if (!hasPriceEvidence) {
      unverifiedReasons.push('Verified public price or currency is unavailable in catalog records.');
    }
    if (priceLastSyncMs === null && availabilityLastSyncMs === null) {
      unverifiedReasons.push('Missing last-updated timestamp for price and availability evidence.');
    } else {
      if (priceLastSyncMs === null) {
        unverifiedReasons.push('Missing or invalid offer price last-sync timestamp.');
      } else if (priceFreshness === 'STALE') {
        unverifiedReasons.push(
          `Offer price synced timestamp (${freshness.timestamps.price_last_sync}) exceeds the freshness verification window.`
        );
      }

      if (!hasAvailabilityValue || availabilityLastSyncMs === null) {
        unverifiedReasons.push(
          'Current variant/offer availability could not be verified from inventory or synced offer records.'
        );
      } else if (availabilityFreshness === 'STALE') {
        unverifiedReasons.push(
          `Availability synced timestamp (${freshness.timestamps.availability_last_sync}) exceeds the freshness verification window.`
        );
      }
    }
  }

  if (unverifiedReasons.length > 0) {
    return {
      tool: 'check_price_availability',
      product_id: product.id,
      variant_id: selectedVariant?.id || null,
      product_name: productName,
      variant_title: variantTitle,
      verification_status: 'NOT_VERIFIED',
      price: null,
      currency: null,
      availability: 'NOT_VERIFIED',
      last_updated_at: lastUpdatedAt,
      data_source: 'unverified',
      reliability_note: unverifiedReasons.join(' '),
      freshness,
    };
  }

  return {
    tool: 'check_price_availability',
    product_id: product.id,
    variant_id: selectedVariant?.id || null,
    product_name: productName,
    variant_title: variantTitle,
    verification_status: 'VERIFIED',
    price,
    currency,
    availability: resolvedAvailability,
    last_updated_at: lastUpdatedAt,
    data_source: dataSource,
    reliability_note: `Verified against ${dataSource} updated at ${lastUpdatedAt}.`,
    freshness,
  };
}

export function validateCompareProductsInput(rawIds: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(rawIds)) {
    items = rawIds;
  } else if (typeof rawIds === 'string') {
    items = rawIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  } else {
    throw new WebMcpToolError(
      400,
      'INVALID_COMPARE_INPUT',
      'product_ids must be provided as a list of 2 to 4 product IDs.'
    );
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const validated = validateProductRef(item, 'product_ids[]');
    if (!seen.has(validated)) {
      seen.add(validated);
      deduped.push(validated);
    }
  }

  if (deduped.length < WEBMCP_LIMITS.MIN_COMPARE_PRODUCTS) {
    throw new WebMcpToolError(
      400,
      'TOO_FEW_PRODUCTS_TO_COMPARE',
      `At least ${WEBMCP_LIMITS.MIN_COMPARE_PRODUCTS} distinct products are required for comparison.`
    );
  }

  if (deduped.length > WEBMCP_LIMITS.MAX_COMPARE_PRODUCTS) {
    throw new WebMcpToolError(
      400,
      'TOO_MANY_PRODUCTS_TO_COMPARE',
      `Comparison supports at most ${WEBMCP_LIMITS.MAX_COMPARE_PRODUCTS} products at once.`
    );
  }

  return deduped;
}

function extractUnitToken(value: string): string | null {
  const m = value.trim().toLowerCase().match(/\b\d+(?:\.\d+)?\s*(g|kg|mg|oz|lb|lbs|ml|l|cm|mm|m|in|ft|w|v|mah|gb|tb)\b/);
  return m ? m[1] : null;
}

function extractPublicProductSpecs(product: Product): Record<string, string> {
  const specs: Record<string, string> = {};
  const attrs = product.attributes || {};

  for (const [rawKey, rawVal] of Object.entries(attrs)) {
    const keyLower = rawKey.trim().toLowerCase();
    const normalizedKey = keyLower.startsWith('option_') ? keyLower.slice('option_'.length) : keyLower;
    if (!PUBLIC_SPEC_ALLOWLIST.has(normalizedKey)) continue;
    const cleanVal = stripHtmlAndControlChars(rawVal, 120);
    if (cleanVal) {
      specs[normalizedKey] = cleanVal;
    }
  }

  for (const variant of product.variants || []) {
    const variantOpts = extractPublicVariantOptions(variant);
    for (const [optKey, optVal] of Object.entries(variantOpts)) {
      if (!specs[optKey]) {
        specs[optKey] = optVal;
      } else if (!specs[optKey].split(', ').includes(optVal)) {
        const nextVal = `${specs[optKey]}, ${optVal}`;
        if (nextVal.length <= 200) {
          specs[optKey] = nextVal;
        }
      }
    }
  }

  return specs;
}

export function executeCompareProducts(
  catalogProducts: Product[],
  rawProductIds: unknown,
  ctx: PublicCatalogSanitizationContext
): CompareProductsResponse {
  const requestedRefs = validateCompareProductsInput(rawProductIds);
  const matchedProducts: Product[] = [];

  for (const ref of requestedRefs) {
    const found = findActiveProductByRef(catalogProducts, ref);
    if (!found) {
      throw new WebMcpToolError(
        404,
        'PRODUCT_NOT_FOUND',
        'One or more requested products were not found in this store catalog.'
      );
    }
    if (matchedProducts.some((p) => p.id === found.id)) {
      throw new WebMcpToolError(
        400,
        'DUPLICATE_PRODUCT_REFERENCE',
        'Comparison requires distinct products.'
      );
    }
    matchedProducts.push(found);
  }

  const rawSpecsPerProduct = matchedProducts.map((p) => extractPublicProductSpecs(p));
  const allSpecKeys = Array.from(
    new Set(rawSpecsPerProduct.flatMap((specs) => Object.keys(specs)))
  ).sort();

  const limitations: string[] = [];
  const currencies = new Set<string>();
  const categories = new Set<string>();

  const comparedProducts: PublicComparedProduct[] = matchedProducts.map((product, idx) => {
    const summary = sanitizePublicProductSummary(product, ctx);
    if (summary.currency && summary.price !== null) {
      currencies.add(summary.currency);
    }
    if (summary.category) {
      categories.add(summary.category.toLowerCase());
    }

    const alignedSpecs: Record<string, string | null> = {};
    for (const key of allSpecKeys) {
      alignedSpecs[key] = rawSpecsPerProduct[idx][key] ?? null;
    }

    return {
      product_id: summary.product_id,
      handle: summary.handle,
      name: summary.name,
      brand: summary.brand,
      category: summary.category,
      price: summary.price,
      currency: summary.currency,
      availability: summary.availability,
      product_url: summary.product_url,
      image_url: summary.image_url,
      specifications: alignedSpecs,
    };
  });

  if (currencies.size > 1) {
    limitations.push(
      `Multiple currencies detected (${Array.from(currencies).join(', ')}); prices are returned without automatic currency conversion.`
    );
  }

  if (categories.size > 1) {
    limitations.push(
      'Compared products belong to different categories; direct feature parity may not apply across all attributes.'
    );
  }

  const comparableSpecKeys: string[] = [];
  for (const key of allSpecKeys) {
    const presentValues = comparedProducts
      .map((p) => p.specifications[key])
      .filter((v): v is string => typeof v === 'string' && v.trim() !== '');

    if (presentValues.length < comparedProducts.length) {
      limitations.push(
        `Specification "${key}" is missing on one or more compared products and is marked null instead of inferred.`
      );
    }

    const units = new Set(
      presentValues.map((v) => extractUnitToken(v)).filter((u): u is string => u !== null)
    );
    if (units.size > 1) {
      limitations.push(
        `Specification "${key}" uses differing measurement units (${Array.from(units).join(', ')}); values are not automatically converted.`
      );
    } else if (presentValues.length === comparedProducts.length) {
      comparableSpecKeys.push(key);
    }
  }

  if (allSpecKeys.length === 0) {
    limitations.push(
      'No shared public specification attributes were available in the catalog for these products beyond core metadata.'
    );
  }

  return {
    tool: 'compare_products',
    products_compared: comparedProducts.length,
    max_products_allowed: WEBMCP_LIMITS.MAX_COMPARE_PRODUCTS,
    products: comparedProducts,
    comparable_spec_keys: comparableSpecKeys,
    comparison_limitations: limitations,
  };
}
