import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  executeCheckPriceAvailability,
  executeCompareProducts,
  executeGetProductDetails,
  executeSearchProducts,
  PublicCatalogSanitizationContext,
  WebMcpToolError,
} from './catalogTools';
import { Product } from '../../types';

const NOW_ISO = '2026-04-01T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const STALE_ISO = '2026-03-25T12:00:00.000Z';

function buildCtx(overrides: Partial<PublicCatalogSanitizationContext> = {}): PublicCatalogSanitizationContext {
  return {
    canonicalStoreHost: 'alpha-shop.myshopify.com',
    allowedStoreHosts: new Set(['alpha-shop.myshopify.com', 'shop.alpha-brand.com']),
    defaultCurrency: 'USD',
    allowSkuDisclosure: false,
    nowMs: NOW_MS,
    ...overrides,
  };
}

function buildProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 'prod_1',
    title: 'Organic Trail Jacket',
    brand: 'NorthPeak',
    category: 'Outerwear',
    description: '<p>Breathable waterproof shell</p><script>alert(1)</script>',
    image: 'https://cdn.shopify.com/s/files/jacket.jpg',
    status: 'active',
    completenessScore: 95,
    evidenceCoverageScore: 90,
    externalDiscoveryStatus: 'observed_in_sample',
    sourceClassification: 'shopify_oauth',
    acquisitionMethod: 'shopify_admin_graphql',
    attributes: {
      shopifyHandle: 'organic-trail-jacket',
      canonicalProductUrl: 'https://shop.alpha-brand.com/products/organic-trail-jacket',
      provenance: 'shopify_graphql_admin_api',
      shopifyUpdatedAt: '2026-04-01T10:00:00.000Z',
      color: 'Forest Green',
      material: 'Recycled Nylon',
      weight: '420 g',
      internalCostMargin: '64%',
      supplierEmail: 'secret-vendor@example.com',
    },
    variants: [
      {
        id: 'var_1m',
        sku: 'NP-OTJ-M',
        title: 'Forest Green / M',
        barcode: '0123456789012',
        price: 189,
        inventoryCount: 12,
        attributes: {
          option_color: 'Forest Green',
          option_size: 'M',
          imageUrl: 'https://cdn.shopify.com/s/files/jacket-green.jpg',
        },
      },
      {
        id: 'var_1l',
        sku: 'NP-OTJ-L',
        title: 'Forest Green / L',
        barcode: '0123456789013',
        price: 189,
        inventoryCount: 0,
        attributes: {
          option_color: 'Forest Green',
          option_size: 'L',
        },
      },
    ],
    offers: [
      {
        id: 'offer_1',
        channel: 'Direct Storefront',
        price: 189,
        currency: 'USD',
        availability: 'in_stock',
        condition: 'new',
        url: 'https://shop.alpha-brand.com/products/organic-trail-jacket',
        merchantId: 'ws_alpha',
        lastSync: '2026-04-01T10:00:00.000Z',
      },
    ],
    evidenceDocuments: [
      {
        id: 'ev_1',
        title: 'Internal Lab Report',
        type: 'lab_report',
        issuer: 'LabX',
        dateVerified: NOW_ISO,
        status: 'verified',
      },
    ],
    findingsCount: 2,
    lastAudited: NOW_ISO,
    ...overrides,
  };
}

describe('WebMCP Read-Only Catalog Tools (Domain Unit Tests)', () => {
  it('search_products filters active products only, sanitizes HTML/URLs, and caps limit', () => {
    const activeJacket = buildProduct();
    const activeCap = buildProduct({
      id: 'prod_2',
      title: 'Trail Runner Cap',
      brand: 'NorthPeak',
      category: 'Accessories',
      description: 'Lightweight sun cap',
      attributes: {
        shopifyHandle: 'trail-runner-cap',
        canonicalProductUrl: 'javascript:alert(1)',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: '2026-04-01T10:00:00.000Z',
      },
      offers: [
        {
          id: 'offer_2',
          channel: 'Direct Storefront',
          price: 34,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://evil-phishing.example/steal',
          merchantId: 'ws_alpha',
          lastSync: NOW_ISO,
        },
      ],
      variants: [
        {
          id: 'var_cap',
          sku: 'NP-CAP-OS',
          title: 'One Size',
          barcode: '',
          price: 34,
          inventoryCount: 5,
          attributes: { option_size: 'One Size' },
        },
      ],
    });
    const draftProduct = buildProduct({
      id: 'prod_draft',
      title: 'Unreleased Trail Prototype',
      status: 'draft',
    });

    const res = executeSearchProducts(
      [activeJacket, activeCap, draftProduct],
      { query: 'trail', brand: 'NorthPeak', limit: 99 },
      buildCtx()
    );

    assert.equal(res.tool, 'search_products');
    assert.equal(res.limit_applied, 20);
    assert.equal(res.total_matched, 2);
    assert.equal(res.products.length, 2);
    assert.equal(res.products.some((p) => p.product_id === 'prod_draft'), false);

    const jacketOut = res.products.find((p) => p.product_id === 'prod_1')!;
    assert.equal(jacketOut.description, 'Breathable waterproof shell alert(1)');
    assert.equal(jacketOut.product_url, 'https://shop.alpha-brand.com/products/organic-trail-jacket');
    assert.equal((jacketOut as any).internalCostMargin, undefined);
    assert.equal((jacketOut as any).evidenceDocuments, undefined);

    const capOut = res.products.find((p) => p.product_id === 'prod_2')!;
    assert.equal(
      capOut.product_url,
      'https://alpha-shop.myshopify.com/products/trail-runner-cap',
      'Untrusted off-origin or javascript: URLs must be rejected and safely derived from canonical host + handle'
    );
  });

  it('search_products throws validation error when neither query nor filters are supplied', () => {
    assert.throws(
      () => executeSearchProducts([buildProduct()], {}, buildCtx()),
      (err: unknown) => err instanceof WebMcpToolError && err.statusCode === 400 && err.code === 'SEARCH_CRITERIA_REQUIRED'
    );
  });

  it('get_product_details conceals SKU by default and exposes SKU only when merchant opt-in is enabled', () => {
    const product = buildProduct();

    const hiddenSkuRes = executeGetProductDetails([product], 'organic-trail-jacket', buildCtx({ allowSkuDisclosure: false }));
    assert.equal(hiddenSkuRes.product.sku_disclosed, false);
    assert.equal('sku' in hiddenSkuRes.product, false);
    assert.equal('sku' in hiddenSkuRes.product.variants[0], false);
    assert.deepEqual(hiddenSkuRes.product.variants[0].options, { color: 'Forest Green', size: 'M' });
    assert.equal(hiddenSkuRes.product.variants[1].availability, 'out_of_stock');

    const disclosedSkuRes = executeGetProductDetails([product], 'prod_1', buildCtx({ allowSkuDisclosure: true }));
    assert.equal(disclosedSkuRes.product.sku_disclosed, true);
    assert.equal(disclosedSkuRes.product.sku, 'NP-OTJ-M');
    assert.equal(disclosedSkuRes.product.variants[0].sku, 'NP-OTJ-M');

    assert.throws(
      () => executeGetProductDetails([buildProduct({ status: 'archived' })], 'prod_1', buildCtx()),
      (err: unknown) => err instanceof WebMcpToolError && err.statusCode === 404
    );
  });

  it('check_price_availability returns VERIFIED for fresh authoritative Shopify records and NOT_VERIFIED when stale or unverified', () => {
    const verifiedProduct = buildProduct();
    const verifiedRes = executeCheckPriceAvailability([verifiedProduct], 'prod_1', 'var_1l', buildCtx());
    assert.equal(verifiedRes.verification_status, 'VERIFIED');
    assert.equal(verifiedRes.price, 189);
    assert.equal(verifiedRes.currency, 'USD');
    assert.equal(verifiedRes.availability, 'out_of_stock');
    assert.equal(verifiedRes.data_source, 'aixshop_shopify_admin_sync');
    assert.ok(verifiedRes.last_updated_at);

    const staleProduct = buildProduct({
      id: 'prod_stale',
      attributes: {
        shopifyHandle: 'stale-jacket',
        provenance: 'shopify_webhook',
        shopifyUpdatedAt: STALE_ISO,
      },
      offers: [
        {
          id: 'offer_stale',
          channel: 'Direct Storefront',
          price: 199,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/stale-jacket',
          merchantId: 'ws_alpha',
          lastSync: STALE_ISO,
        },
      ],
      lastAudited: STALE_ISO,
    });
    const staleRes = executeCheckPriceAvailability([staleProduct], 'prod_stale', undefined, buildCtx());
    assert.equal(staleRes.verification_status, 'NOT_VERIFIED');
    assert.equal(staleRes.price, null);
    assert.equal(staleRes.availability, 'NOT_VERIFIED');
    assert.equal(staleRes.data_source, 'unverified');
    assert.match(staleRes.reliability_note, /freshness verification window/i);

    const manualProduct = buildProduct({
      id: 'prod_manual',
      sourceClassification: 'manual_import',
      acquisitionMethod: 'manual_import',
      attributes: {
        shopifyHandle: 'manual-item',
        provenance: 'manual_entry',
      },
    });
    const manualRes = executeCheckPriceAvailability([manualProduct], 'prod_manual', undefined, buildCtx());
    assert.equal(manualRes.verification_status, 'NOT_VERIFIED');
    assert.equal(manualRes.price, null);
    assert.equal(manualRes.availability, 'NOT_VERIFIED');
    assert.match(manualRes.reliability_note, /authoritative Shopify/i);

    assert.throws(
      () => executeCheckPriceAvailability([verifiedProduct], 'prod_1', 'var_does_not_exist', buildCtx()),
      (err: unknown) => err instanceof WebMcpToolError && err.statusCode === 404 && err.code === 'VARIANT_NOT_FOUND'
    );
  });

  it('check_price_availability regression: never treats product.lastAudited as Shopify price sync freshness and enforces 24h boundary', () => {
    // Case A & D: Stale Shopify sync (>24h), even with fresh catalog audit (lastAudited = NOW_ISO) -> NOT_VERIFIED
    const staleShopifyFreshAudit = buildProduct({
      id: 'prod_stale_sync_fresh_audit',
      attributes: {
        shopifyHandle: 'stale-sync-fresh-audit',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: STALE_ISO,
      },
      offers: [
        {
          id: 'offer_stale_sync',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/stale-sync-fresh-audit',
          merchantId: 'ws_alpha',
          lastSync: STALE_ISO,
        },
      ],
      lastAudited: NOW_ISO,
    });
    const caseAD = executeCheckPriceAvailability(
      [staleShopifyFreshAudit],
      'prod_stale_sync_fresh_audit',
      undefined,
      buildCtx()
    );
    assert.equal(caseAD.verification_status, 'NOT_VERIFIED');
    assert.equal(caseAD.price, null);
    assert.equal(caseAD.availability, 'NOT_VERIFIED');
    assert.equal(caseAD.last_updated_at, STALE_ISO);
    assert.match(caseAD.reliability_note, /freshness verification window/i);

    // Case: Only product.lastAudited present, missing Shopify sync timestamps -> NOT_VERIFIED
    const auditOnlyProduct = buildProduct({
      id: 'prod_audit_only',
      attributes: {
        shopifyHandle: 'audit-only',
        provenance: 'shopify_graphql_admin_api',
      },
      offers: [
        {
          id: 'offer_no_sync',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/audit-only',
          merchantId: 'ws_alpha',
          lastSync: '',
        },
      ],
      lastAudited: NOW_ISO,
    });
    const missingSyncRes = executeCheckPriceAvailability([auditOnlyProduct], 'prod_audit_only', undefined, buildCtx());
    assert.equal(missingSyncRes.verification_status, 'NOT_VERIFIED');
    assert.equal(missingSyncRes.last_updated_at, null);
    assert.match(missingSyncRes.reliability_note, /Missing last-updated timestamp/i);

    // Case B: Fresh Shopify Webhook sync with valid provenance -> VERIFIED
    const webhookFreshProduct = buildProduct({
      id: 'prod_webhook_fresh',
      acquisitionMethod: 'shopify_webhook',
      attributes: {
        shopifyHandle: 'webhook-fresh',
        provenance: 'shopify_webhook',
        shopifyUpdatedAt: new Date(NOW_MS - 60_000).toISOString(),
      },
      lastAudited: STALE_ISO,
    });
    const caseB = executeCheckPriceAvailability([webhookFreshProduct], 'prod_webhook_fresh', undefined, buildCtx());
    assert.equal(caseB.verification_status, 'VERIFIED');
    assert.equal(caseB.data_source, 'aixshop_shopify_webhook');
    assert.equal(caseB.price, 189);

    // Case C: Price present + fresh timestamp, but missing authoritative Shopify provenance -> NOT_VERIFIED
    const noProvenanceProduct = buildProduct({
      id: 'prod_no_prov',
      sourceClassification: 'csv_import',
      acquisitionMethod: 'csv_upload',
      attributes: {
        shopifyHandle: 'csv-item',
        shopifyUpdatedAt: NOW_ISO,
      },
    });
    const caseC = executeCheckPriceAvailability([noProvenanceProduct], 'prod_no_prov', undefined, buildCtx());
    assert.equal(caseC.verification_status, 'NOT_VERIFIED');
    assert.equal(caseC.price, null);
    assert.equal(caseC.last_updated_at, null);
    assert.match(caseC.reliability_note, /authoritative Shopify/i);

    // Case E: Invalid timestamp strings -> NOT_VERIFIED
    const invalidTsProduct = buildProduct({
      id: 'prod_invalid_ts',
      attributes: {
        shopifyHandle: 'invalid-ts',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: 'not-a-valid-date',
      },
      offers: [
        {
          id: 'offer_invalid_ts',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/invalid-ts',
          merchantId: 'ws_alpha',
          lastSync: 'invalid-timestamp',
        },
      ],
    });
    const caseE = executeCheckPriceAvailability([invalidTsProduct], 'prod_invalid_ts', undefined, buildCtx());
    assert.equal(caseE.verification_status, 'NOT_VERIFIED');
    assert.equal(caseE.last_updated_at, null);

    // Boundary check: exactly 24h -> VERIFIED; 24h + 1ms -> NOT_VERIFIED
    const exact24hIso = new Date(NOW_MS - 24 * 60 * 60 * 1000).toISOString();
    const over24hIso = new Date(NOW_MS - 24 * 60 * 60 * 1000 - 1).toISOString();

    const exactBoundaryProduct = buildProduct({
      id: 'prod_exact_24h',
      attributes: {
        shopifyHandle: 'exact-24h',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: exact24hIso,
      },
      offers: [
        {
          id: 'o_exact',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/exact-24h',
          merchantId: 'ws_alpha',
          lastSync: exact24hIso,
        },
      ],
    });
    assert.equal(
      executeCheckPriceAvailability([exactBoundaryProduct], 'prod_exact_24h', undefined, buildCtx()).verification_status,
      'VERIFIED'
    );

    const overBoundaryProduct = buildProduct({
      id: 'prod_over_24h',
      attributes: {
        shopifyHandle: 'over-24h',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: over24hIso,
      },
      offers: [
        {
          id: 'o_over',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/over-24h',
          merchantId: 'ws_alpha',
          lastSync: over24hIso,
        },
      ],
    });
    assert.equal(
      executeCheckPriceAvailability([overBoundaryProduct], 'prod_over_24h', undefined, buildCtx()).verification_status,
      'NOT_VERIFIED'
    );
  });

  it('check_price_availability separated freshness regression: never lets fresh product metadata mask stale/unverified price or unverified availability', () => {
    const oneHourAgoIso = new Date(NOW_MS - 60 * 60 * 1000).toISOString();
    const thirtyHoursAgoIso = new Date(NOW_MS - 30 * 60 * 60 * 1000).toISOString();

    // 1 & 8. Product Updated 1h ago (FRESH) / Offer Last Sync 30h ago (STALE) -> Price MUST NOT be Fresh
    const freshMetaStalePrice = buildProduct({
      id: 'prod_fresh_meta_stale_price',
      attributes: {
        shopifyHandle: 'fresh-meta-stale-price',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: oneHourAgoIso,
      },
      offers: [
        {
          id: 'offer_30h',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/fresh-meta-stale-price',
          merchantId: 'ws_alpha',
          lastSync: thirtyHoursAgoIso,
        },
      ],
    });
    const res1 = executeCheckPriceAvailability([freshMetaStalePrice], 'prod_fresh_meta_stale_price', undefined, buildCtx());
    assert.equal(res1.verification_status, 'NOT_VERIFIED');
    assert.equal(res1.price, null);
    assert.equal(res1.currency, null);
    assert.equal(res1.availability, 'NOT_VERIFIED');
    assert.equal(res1.data_source, 'unverified');
    assert.equal(res1.last_updated_at, thirtyHoursAgoIso);
    assert.equal(res1.freshness?.authoritative_shopify_source, true);
    assert.equal(res1.freshness?.product_metadata, 'FRESH');
    assert.equal(res1.freshness?.price, 'STALE');
    assert.equal(res1.freshness?.availability, 'STALE');
    assert.equal(res1.freshness?.timestamps.product_updated_at, oneHourAgoIso);
    assert.equal(res1.freshness?.timestamps.price_last_sync, thirtyHoursAgoIso);

    // 2. Product Updated 30h ago (STALE) / Offer Last Sync 1h ago (FRESH) on authoritative Shopify record -> Price/Availability pass, metadata marked STALE
    const staleMetaFreshOffer = buildProduct({
      id: 'prod_stale_meta_fresh_offer',
      attributes: {
        shopifyHandle: 'stale-meta-fresh-offer',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: thirtyHoursAgoIso,
      },
      offers: [
        {
          id: 'offer_1h',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/stale-meta-fresh-offer',
          merchantId: 'ws_alpha',
          lastSync: oneHourAgoIso,
        },
      ],
    });
    const res2 = executeCheckPriceAvailability([staleMetaFreshOffer], 'prod_stale_meta_fresh_offer', undefined, buildCtx());
    assert.equal(res2.verification_status, 'VERIFIED');
    assert.equal(res2.price, 189);
    assert.equal(res2.availability, 'in_stock');
    assert.equal(res2.last_updated_at, oneHourAgoIso);
    assert.equal(res2.freshness?.product_metadata, 'STALE');
    assert.equal(res2.freshness?.price, 'FRESH');
    assert.equal(res2.freshness?.availability, 'FRESH');

    // 3. Fresh metadata (1h) but missing offer lastSync timestamp -> UNVERIFIED, NOT FRESH
    const freshMetaMissingOfferSync = buildProduct({
      id: 'prod_fresh_meta_missing_offer_sync',
      attributes: {
        shopifyHandle: 'fresh-meta-missing-offer-sync',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: oneHourAgoIso,
      },
      offers: [
        {
          id: 'offer_missing_sync',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/fresh-meta-missing-offer-sync',
          merchantId: 'ws_alpha',
          lastSync: '',
        },
      ],
    });
    const res3 = executeCheckPriceAvailability(
      [freshMetaMissingOfferSync],
      'prod_fresh_meta_missing_offer_sync',
      undefined,
      buildCtx()
    );
    assert.equal(res3.verification_status, 'NOT_VERIFIED');
    assert.equal(res3.price, null);
    assert.equal(res3.availability, 'NOT_VERIFIED');
    assert.equal(res3.last_updated_at, null);
    assert.equal(res3.freshness?.product_metadata, 'FRESH');
    assert.equal(res3.freshness?.price, 'UNVERIFIED');
    assert.equal(res3.freshness?.availability, 'UNVERIFIED');

    // 4. Fresh metadata (1h) + malformed offer lastSync -> price/availability UNVERIFIED (even with numeric inventoryCount)
    const freshMetaMalformedOfferSync = buildProduct({
      id: 'prod_fresh_meta_malformed_offer_sync',
      attributes: {
        shopifyHandle: 'fresh-meta-malformed-offer-sync',
        provenance: 'shopify_webhook',
        shopifyUpdatedAt: oneHourAgoIso,
      },
      offers: [
        {
          id: 'offer_bad_sync',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/fresh-meta-malformed-offer-sync',
          merchantId: 'ws_alpha',
          lastSync: 'not-a-timestamp',
        },
      ],
    });
    const res4 = executeCheckPriceAvailability(
      [freshMetaMalformedOfferSync],
      'prod_fresh_meta_malformed_offer_sync',
      undefined,
      buildCtx()
    );
    assert.equal(res4.verification_status, 'NOT_VERIFIED');
    assert.equal(res4.last_updated_at, null);
    assert.equal(res4.freshness?.product_metadata, 'FRESH');
    assert.equal(res4.freshness?.price, 'UNVERIFIED');
    assert.equal(res4.freshness?.availability, 'UNVERIFIED');

    // 5 & 6. Exact 24h boundary & 24h + 1ms specifically on Offer Last Sync while metadata is 1h fresh
    const exact24hIso = new Date(NOW_MS - 24 * 60 * 60 * 1000).toISOString();
    const over24hIso = new Date(NOW_MS - 24 * 60 * 60 * 1000 - 1).toISOString();

    const offerExact24hFreshMeta = buildProduct({
      id: 'prod_offer_exact_24h',
      attributes: {
        shopifyHandle: 'offer-exact-24h',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: oneHourAgoIso,
      },
      offers: [
        {
          id: 'o_24h',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/offer-exact-24h',
          merchantId: 'ws_alpha',
          lastSync: exact24hIso,
        },
      ],
    });
    const res5 = executeCheckPriceAvailability([offerExact24hFreshMeta], 'prod_offer_exact_24h', undefined, buildCtx());
    assert.equal(res5.verification_status, 'VERIFIED');
    assert.equal(res5.freshness?.price, 'FRESH');
    assert.equal(res5.freshness?.availability, 'FRESH');

    const offerOver24hFreshMeta = buildProduct({
      id: 'prod_offer_over_24h',
      attributes: {
        shopifyHandle: 'offer-over-24h',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: oneHourAgoIso,
      },
      offers: [
        {
          id: 'o_over_24h',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/offer-over-24h',
          merchantId: 'ws_alpha',
          lastSync: over24hIso,
        },
      ],
    });
    const res6 = executeCheckPriceAvailability([offerOver24hFreshMeta], 'prod_offer_over_24h', undefined, buildCtx());
    assert.equal(res6.verification_status, 'NOT_VERIFIED');
    assert.equal(res6.freshness?.product_metadata, 'FRESH');
    assert.equal(res6.freshness?.price, 'STALE');
    assert.equal(res6.freshness?.availability, 'STALE');

    // 7. Non-Shopify imported product with forged fresh timestamps -> never promoted to authoritative Shopify data
    const forgedNonShopify = buildProduct({
      id: 'prod_forged_non_shopify',
      sourceClassification: 'csv_import',
      acquisitionMethod: 'csv_upload',
      attributes: {
        shopifyHandle: 'forged-csv',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: oneHourAgoIso,
      },
      offers: [
        {
          id: 'o_forged',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/forged-csv',
          merchantId: 'ws_alpha',
          lastSync: oneHourAgoIso,
        },
      ],
    });
    const res7 = executeCheckPriceAvailability([forgedNonShopify], 'prod_forged_non_shopify', undefined, buildCtx());
    assert.equal(res7.verification_status, 'NOT_VERIFIED');
    assert.equal(res7.data_source, 'unverified');
    assert.equal(res7.freshness?.authoritative_shopify_source, false);
    assert.equal(res7.freshness?.product_metadata, 'UNVERIFIED');
    assert.equal(res7.freshness?.price, 'UNVERIFIED');
    assert.equal(res7.freshness?.availability, 'UNVERIFIED');

    // 9a. Numeric variant inventoryCount without any offer/inventory sync timestamp -> availability must be UNVERIFIED
    const variantCountNoSync = buildProduct({
      id: 'prod_inv_count_no_sync',
      attributes: {
        shopifyHandle: 'inv-no-sync',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: oneHourAgoIso,
      },
      offers: [],
    });
    const res9a = executeCheckPriceAvailability([variantCountNoSync], 'prod_inv_count_no_sync', 'var_1m', buildCtx());
    assert.equal(res9a.verification_status, 'NOT_VERIFIED');
    assert.equal(res9a.availability, 'NOT_VERIFIED');
    assert.equal(res9a.freshness?.product_metadata, 'FRESH');
    assert.equal(res9a.freshness?.availability, 'UNVERIFIED');

    // 9b. Fresh price sync (1h) + explicit unverified/missing availability evidence (no inventoryCount & offer NOT_VERIFIED)
    const freshPriceUnverifiedAvail = buildProduct({
      id: 'prod_fresh_price_unverified_avail',
      attributes: {
        shopifyHandle: 'fresh-price-unverified-avail',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: oneHourAgoIso,
      },
      variants: [
        {
          id: 'var_no_inv',
          sku: 'NP-NO-INV',
          title: 'Default',
          barcode: '0123456789012',
          price: 189,
          inventoryCount: null,
          attributes: {},
        },
      ],
      offers: [
        {
          id: 'o_fresh_price',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: undefined as any,
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/fresh-price-unverified-avail',
          merchantId: 'ws_alpha',
          lastSync: oneHourAgoIso,
        },
      ],
    });
    const res9b = executeCheckPriceAvailability(
      [freshPriceUnverifiedAvail],
      'prod_fresh_price_unverified_avail',
      'var_no_inv',
      buildCtx()
    );
    assert.equal(res9b.verification_status, 'NOT_VERIFIED');
    assert.equal(res9b.availability, 'NOT_VERIFIED');
    assert.equal(res9b.freshness?.price, 'FRESH');
    assert.equal(res9b.freshness?.availability, 'UNVERIFIED');

    // 9c. Fresh price sync (1h) + explicit variant inventoryLastSync that is 30h STALE
    const freshPriceStaleInventory = buildProduct({
      id: 'prod_fresh_price_stale_inv',
      attributes: {
        shopifyHandle: 'fresh-price-stale-inv',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: oneHourAgoIso,
      },
      variants: [
        {
          id: 'var_stale_inv',
          sku: 'NP-STALE-INV',
          title: 'Default',
          barcode: '0123456789012',
          price: 189,
          inventoryCount: 5,
          attributes: {
            inventoryLastSync: thirtyHoursAgoIso,
          },
        },
      ],
      offers: [
        {
          id: 'o_fresh_price_2',
          channel: 'Direct Storefront',
          price: 189,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/fresh-price-stale-inv',
          merchantId: 'ws_alpha',
          lastSync: oneHourAgoIso,
        },
      ],
    });
    const res9c = executeCheckPriceAvailability(
      [freshPriceStaleInventory],
      'prod_fresh_price_stale_inv',
      'var_stale_inv',
      buildCtx()
    );
    assert.equal(res9c.verification_status, 'NOT_VERIFIED');
    assert.equal(res9c.availability, 'NOT_VERIFIED');
    assert.equal(res9c.last_updated_at, thirtyHoursAgoIso);
    assert.equal(res9c.freshness?.price, 'FRESH');
    assert.equal(res9c.freshness?.availability, 'STALE');
  });

  it('compare_products enforces count bounds and flags differing currencies, differing units, and missing specs without fabrication', () => {
    const p1 = buildProduct({
      id: 'cmp_1',
      title: 'Pack 20L',
      category: 'Backpacks',
      attributes: {
        shopifyHandle: 'pack-20l',
        color: 'Black',
        weight: '850 g',
        internalSkuTier: 'tier_a',
      },
      variants: [
        {
          id: 'v_cmp_1',
          sku: 'S1',
          title: 'Black',
          barcode: '',
          price: 120,
          inventoryCount: 4,
          attributes: { option_color: 'Black' },
        },
      ],
      offers: [
        {
          id: 'o_cmp_1',
          channel: 'Direct Storefront',
          price: 120,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/pack-20l',
          merchantId: 'ws_alpha',
          lastSync: NOW_ISO,
        },
      ],
    });

    const p2 = buildProduct({
      id: 'cmp_2',
      title: 'Pack 35L',
      category: 'Backpacks',
      attributes: {
        shopifyHandle: 'pack-35l',
        color: 'Slate',
        weight: '2.4 lbs',
        material: 'Cordura 500D',
      },
      variants: [
        {
          id: 'v_cmp_2',
          sku: 'S2',
          title: 'Slate',
          barcode: '',
          price: 165,
          inventoryCount: 9,
          attributes: { option_color: 'Slate' },
        },
      ],
      offers: [
        {
          id: 'o_cmp_2',
          channel: 'Direct Storefront',
          price: 165,
          currency: 'EUR',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://alpha-shop.myshopify.com/products/pack-35l',
          merchantId: 'ws_alpha',
          lastSync: NOW_ISO,
        },
      ],
    });

    const res = executeCompareProducts([p1, p2], ['cmp_1', 'cmp_2'], buildCtx());
    assert.equal(res.products_compared, 2);
    assert.deepEqual(res.comparable_spec_keys, ['color']);
    assert.equal(res.products[0].specifications.material, null);
    assert.equal((res.products[0].specifications as any).internalSkuTier, undefined);
    assert.ok(res.comparison_limitations.some((line) => /Multiple currencies detected/i.test(line)));
    assert.ok(res.comparison_limitations.some((line) => /differing measurement units/i.test(line)));
    assert.ok(res.comparison_limitations.some((line) => /Specification "material" is missing/i.test(line)));

    assert.throws(
      () => executeCompareProducts([p1, p2], ['cmp_1'], buildCtx()),
      (err: unknown) => err instanceof WebMcpToolError && err.code === 'TOO_FEW_PRODUCTS_TO_COMPARE'
    );

    assert.throws(
      () => executeCompareProducts([p1, p2], ['cmp_1', 'pack-20l'], buildCtx()),
      (err: unknown) => err instanceof WebMcpToolError && err.code === 'DUPLICATE_PRODUCT_REFERENCE'
    );
  });
});
