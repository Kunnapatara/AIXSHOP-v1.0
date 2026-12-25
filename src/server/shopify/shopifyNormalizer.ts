import { Product, Variant, Offer } from '../../types';
import { ShopifyGraphQLProductNode } from './types';
import { normalizeShopDomain } from './client';
import { parseSourcePrice } from '../../domain/validation/price';
import { calculateProductCompleteness } from '../../domain/catalog/completeness';

function normalizeShopifyTags(raw: unknown): string[] {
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

/**
 * Extracts numeric ID from Shopify GID format: "gid://shopify/Product/12345678" -> "12345678"
 */
export function extractShopifyNumericId(gid: string): string {
  if (!gid || typeof gid !== 'string') return '';
  const parts = gid.split('/');
  return parts[parts.length - 1] || gid;
}

/**
 * Maps a Shopify Admin GraphQL Product node to the canonical AIXSHOP domain Product model.
 * Preserves actual image URLs, price decimal accuracy, SKU, barcode, and source GID references.
 */
export function mapShopifyProductNodeToDomain(
  node: ShopifyGraphQLProductNode,
  currency = 'USD',
  storeDomain?: string
): Product {
  const numericId = extractShopifyNumericId(node.id);
  const prodId = `p_shopify_${numericId || Math.random().toString(36).substring(2, 9)}`;

  const syncTimestamp = new Date().toISOString();

  // 1. Map variants
  const variantEdges = node.variants?.edges || [];
  const variants: Variant[] = variantEdges.map((edge, idx) => {
    const vNode = edge.node;
    const vNumId = extractShopifyNumericId(vNode.id);
    const variantId = `v_shopify_${vNumId || `${numericId}_${idx}`}`;
    const parsedPrice = parseSourcePrice(vNode.price);

    const variantAttrs: Record<string, string> = {
      shopifyVariantGid: vNode.id,
      sourceVariantId: vNumId,
    };

    if (typeof vNode.inventoryQuantity === 'number') {
      variantAttrs.inventoryLastSync = syncTimestamp;
    }

    if (vNode.selectedOptions && Array.isArray(vNode.selectedOptions)) {
      for (const opt of vNode.selectedOptions) {
        if (opt.name && opt.value) {
          variantAttrs[`option_${opt.name.toLowerCase().replace(/\s+/g, '_')}`] = opt.value;
        }
      }
    }

    if (vNode.compareAtPrice) {
      variantAttrs.compareAtPrice = String(vNode.compareAtPrice);
    }

    return {
      id: variantId,
      sku: (vNode.sku || '').trim(),
      title: (vNode.title || '').trim(),
      barcode: (vNode.barcode || '').trim(),
      price: parsedPrice.price,
      inventoryCount: typeof vNode.inventoryQuantity === 'number' ? vNode.inventoryQuantity : null,
      attributes: variantAttrs,
    };
  });

  // 2. Map primary image and additional assets
  const imageEdges = node.images?.edges || [];
  const primaryImageUrl = imageEdges[0]?.node?.url || imageEdges[0]?.node?.originalSrc || '';

  // 3. Clean and normalize description
  const rawDesc = node.descriptionHtml || node.description || '';
  const cleanDesc = rawDesc.replace(/<[^>]*>?/gm, '').trim();

  // 4. Map direct storefront offer using verified canonical store domain (never fabricate fake domain)
  const canonicalDomain = storeDomain
    ? storeDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '')
    : '';
  const productUrl = canonicalDomain ? `https://${canonicalDomain}/products/${node.handle || numericId}` : '';

  const offers: Offer[] = [];
  if (variants.length > 0 && variants[0].price !== null) {
    offers.push({
      id: `off_${prodId}_storefront`,
      channel: 'Direct Storefront',
      price: variants[0].price,
      currency,
      availability: variants.some(v => (v.inventoryCount ?? 1) > 0) ? 'in_stock' : 'out_of_stock',
      condition: 'new',
      url: productUrl,
      merchantId: 'shopify',
      lastSync: syncTimestamp,
    });
  }

  const normalizedTags = normalizeShopifyTags(node.tags);

  // 5. Build canonical Product entity
  const prod: Product = {
    id: prodId,
    title: (node.title || '').trim() || 'Untitled Product',
    brand: (node.vendor || '').trim(),
    category: (node.productType || '').trim(),
    description: cleanDesc,
    image: primaryImageUrl,
    status: node.status === 'ARCHIVED' ? 'archived' : node.status === 'DRAFT' ? 'draft' : 'active',
    completenessScore: 0,
    evidenceCoverageScore: 0,
    externalDiscoveryStatus: 'observed_in_sample',
    sourceClassification: 'shopify_oauth',
    sourceOrigin: canonicalDomain || undefined,
    acquisitionMethod: 'shopify_admin_graphql',
    attributes: {
      sourcePlatform: 'shopify',
      sourceProductId: numericId,
      shopifyGid: node.id,
      shopifyHandle: node.handle || '',
      shopifyStatus: node.status || 'ACTIVE',
      ...(node.updatedAt ? { shopifyUpdatedAt: node.updatedAt } : {}),
      ...(node.isGiftCard === true ? { shopifyIsGiftCard: 'true' } : {}),
      ...(normalizedTags.length > 0 ? { shopifyTags: normalizedTags.join(', ') } : {}),
      provenance: 'shopify_graphql_admin_api',
      canonicalProductUrl: productUrl,
      urlProvenance: canonicalDomain ? 'verified_shopify_store_domain' : 'unavailable_store_domain',
    },
    variants,
    offers,
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: new Date().toISOString(),
  };

  prod.completenessScore = calculateProductCompleteness(prod);
  return prod;
}

/**
 * Maps a Shopify REST-format webhook payload (which Shopify sends in webhooks)
 * into the AIXSHOP domain Product model.
 */
export function mapWebhookPayloadToDomainProduct(
  payload: any,
  currency = 'USD',
  storeDomain?: string
): Product {
  const numericId = String(payload.id || '');
  const prodId = `p_shopify_${numericId}`;

  const webhookSyncTimestamp = new Date().toISOString();

  const variants: Variant[] = (payload.variants || []).map((v: any, idx: number) => {
    const vNumId = String(v.id || `${numericId}_${idx}`);
    const parsedPrice = parseSourcePrice(v.price);
    const hasNumericInventory = typeof v.inventory_quantity === 'number';
    const variantAttrs: Record<string, string> = {
      sourceVariantId: vNumId,
      shopifyVariantGid: `gid://shopify/ProductVariant/${vNumId}`,
      ...(hasNumericInventory ? { inventoryLastSync: webhookSyncTimestamp } : {}),
    };
    if (
      v.compare_at_price !== undefined &&
      v.compare_at_price !== null &&
      String(v.compare_at_price).trim() !== ''
    ) {
      variantAttrs.compareAtPrice = String(v.compare_at_price);
    }

    return {
      id: `v_shopify_${vNumId}`,
      sku: (v.sku || '').trim(),
      title: (v.title || '').trim(),
      barcode: (v.barcode || '').trim(),
      price: parsedPrice.price,
      inventoryCount: hasNumericInventory ? v.inventory_quantity : null,
      attributes: variantAttrs,
    };
  });

  const images = payload.images || [];
  const primaryImageUrl = images[0]?.src || payload.image?.src || '';

  const cleanDesc = (payload.body_html || '')
    .replace(/<[^>]*>?/gm, '')
    .trim();

  const canonicalDomain = storeDomain
    ? normalizeShopDomain(storeDomain)
    : '';
  const productUrl = canonicalDomain && payload.handle
    ? `https://${canonicalDomain}/products/${payload.handle}`
    : canonicalDomain && numericId
    ? `https://${canonicalDomain}/products/${numericId}`
    : '';

  const normalizedTags = normalizeShopifyTags(payload.tags);

  const prod: Product = {
    id: prodId,
    title: (payload.title || '').trim() || 'Untitled Product',
    brand: (payload.vendor || '').trim(),
    category: (payload.product_type || '').trim(),
    description: cleanDesc,
    image: primaryImageUrl,
    status: payload.status === 'archived' ? 'archived' : payload.status === 'draft' ? 'draft' : 'active',
    completenessScore: 0,
    evidenceCoverageScore: 0,
    externalDiscoveryStatus: 'observed_in_sample',
    sourceClassification: 'shopify_oauth',
    sourceOrigin: canonicalDomain || undefined,
    acquisitionMethod: 'shopify_webhook',
    attributes: {
      sourcePlatform: 'shopify',
      sourceProductId: numericId,
      shopifyGid: `gid://shopify/Product/${numericId}`,
      shopifyHandle: payload.handle || '',
      shopifyStatus: payload.status || 'active',
      shopifyUpdatedAt: payload.updated_at || new Date().toISOString(),
      ...(payload.gift_card === true ? { shopifyIsGiftCard: 'true' } : {}),
      ...(normalizedTags.length > 0 ? { shopifyTags: normalizedTags.join(', ') } : {}),
      provenance: 'shopify_webhook',
      canonicalProductUrl: productUrl,
      urlProvenance: canonicalDomain ? 'verified_shopify_store_domain' : 'unavailable_store_domain',
    },
    variants,
    offers: variants.length > 0 && variants[0].price !== null ? [{
      id: `off_${prodId}_storefront`,
      channel: 'Direct Storefront',
      price: variants[0].price,
      currency,
      availability: variants.some(v => (v.inventoryCount ?? 1) > 0) ? 'in_stock' : 'out_of_stock',
      condition: 'new',
      url: productUrl,
      merchantId: 'shopify',
      lastSync: webhookSyncTimestamp,
    }] : [],
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: webhookSyncTimestamp,
  };

  prod.completenessScore = calculateProductCompleteness(prod);
  return prod;
}
