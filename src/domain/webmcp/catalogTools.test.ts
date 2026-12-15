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
