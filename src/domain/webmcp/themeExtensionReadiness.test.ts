import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  executeCheckPriceAvailability,
  executeCompareProducts,
  executeGetProductDetails,
  executeSearchProducts,
  PublicCatalogSanitizationContext,
} from './catalogTools';
import { Product } from '../../types';

const ROOT_DIR = process.cwd();

function resolveTranslationKey(localeJson: Record<string, any>, tKey: string): string | undefined {
  const pathParts = tKey.replace(/^t:/, '').split('.');
  let current: any = localeJson;
  for (const part of pathParts) {
    if (!current || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return typeof current === 'string' && current.trim() ? current : undefined;
}

function extractLiquidSchemaJson(liquidSource: string): Record<string, any> {
  const match = liquidSource.match(/\{%\s*schema\s*%\}([\s\S]*?)\{%\s*endschema\s*%\}/);
  assert.ok(match, 'Liquid template must contain a valid {% schema %}...{% endschema %} block');
  return JSON.parse(match[1].trim());
}

describe('Shopify Development Store Theme Extension Readiness (Offline)', () => {
  it('verifies complete Theme App Extension structure, Liquid schema targets, defer JS loading, and locale translations', () => {
    const webmcpDir = path.join(ROOT_DIR, 'extensions/aixshop-webmcp');
    const schemaDir = path.join(ROOT_DIR, 'extensions/aixshop-structured-data');

    assert.equal(fs.existsSync(path.join(webmcpDir, 'shopify.extension.toml')), true);
    assert.equal(fs.existsSync(path.join(webmcpDir, 'blocks/webmcp-tools.liquid')), true);
    assert.equal(fs.existsSync(path.join(webmcpDir, 'assets/aixshop-webmcp.js')), true);
    assert.equal(fs.existsSync(path.join(webmcpDir, 'locales/en.default.json')), true);
    assert.equal(fs.existsSync(path.join(webmcpDir, 'locales/en.default.schema.json')), true);

    assert.equal(fs.existsSync(path.join(schemaDir, 'shopify.extension.toml')), true);
    assert.equal(fs.existsSync(path.join(schemaDir, 'blocks/product-schema.liquid')), true);
    assert.equal(fs.existsSync(path.join(schemaDir, 'locales/en.default.json')), true);
    assert.equal(fs.existsSync(path.join(schemaDir, 'locales/en.default.schema.json')), true);

    const webmcpToml = fs.readFileSync(path.join(webmcpDir, 'shopify.extension.toml'), 'utf8');
    assert.match(webmcpToml, /name\s*=\s*"aixshop-webmcp"/);
    assert.match(webmcpToml, /type\s*=\s*"theme"/);

    const webmcpLiquid = fs.readFileSync(path.join(webmcpDir, 'blocks/webmcp-tools.liquid'), 'utf8');
    const webmcpSchema = extractLiquidSchemaJson(webmcpLiquid);
    const webmcpLocales = JSON.parse(fs.readFileSync(path.join(webmcpDir, 'locales/en.default.schema.json'), 'utf8'));

    assert.equal(webmcpSchema.target, 'body');
    assert.equal(
      webmcpSchema.enabled_on,
      undefined,
      'App embed target body without enabled_on works on both product pages and storefront collection/home pages'
    );
    assert.ok(resolveTranslationKey(webmcpLocales, webmcpSchema.name));
    assert.equal(Array.isArray(webmcpSchema.settings), true);
    assert.equal(webmcpSchema.settings.length, 2);

    for (const setting of webmcpSchema.settings) {
      if (typeof setting.label === 'string' && setting.label.startsWith('t:')) {
        assert.ok(resolveTranslationKey(webmcpLocales, setting.label), `Missing locale key ${setting.label}`);
      }
      if (typeof setting.info === 'string' && setting.info.startsWith('t:')) {
        assert.ok(resolveTranslationKey(webmcpLocales, setting.info), `Missing locale key ${setting.info}`);
      }
    }

    assert.match(webmcpLiquid, /id="aixshop-webmcp-config"/);
    assert.match(webmcpLiquid, /\bhidden\b/, 'Config mount element must remain hidden with zero CSS/layout shift');
    assert.match(webmcpLiquid, /id="aixshop-webmcp-script"/);
    assert.match(webmcpLiquid, /src="\{\{\s*'aixshop-webmcp\.js'\s*\|\s*asset_url\s*\}\}"/);
    assert.match(webmcpLiquid, /\bdefer\b/);

    // Structured data extension validation
    const structuredLiquid = fs.readFileSync(path.join(schemaDir, 'blocks/product-schema.liquid'), 'utf8');
    const structuredSchema = extractLiquidSchemaJson(structuredLiquid);
    const structuredLocales = JSON.parse(
      fs.readFileSync(path.join(schemaDir, 'locales/en.default.schema.json'), 'utf8')
    );
    assert.equal(structuredSchema.target, 'head');
    assert.deepEqual(structuredSchema.enabled_on?.templates, ['product']);
    assert.ok(resolveTranslationKey(structuredLocales, structuredSchema.name));
  });

  it('never leaks Shopify Admin credentials, customer PII, or unauthorized mutation actions in extension assets', () => {
    const webmcpLiquid = fs.readFileSync(
      path.join(ROOT_DIR, 'extensions/aixshop-webmcp/blocks/webmcp-tools.liquid'),
      'utf8'
    );
    const webmcpJs = fs.readFileSync(
      path.join(ROOT_DIR, 'extensions/aixshop-webmcp/assets/aixshop-webmcp.js'),
      'utf8'
    );
    const structuredLiquid = fs.readFileSync(
      path.join(ROOT_DIR, 'extensions/aixshop-structured-data/blocks/product-schema.liquid'),
      'utf8'
    );

    const forbiddenSecretsOrPii = [
      'shpat_',
      'shpca_',
      'shpss_',
      'customer.email',
      'customer.phone',
      'customer.orders',
      'access_token',
      'Authorization',
      'credentials: \'include\'',
      'add_to_cart',
      'checkout',
      'create_order',
      'customer_id',
    ];

    for (const token of forbiddenSecretsOrPii) {
      assert.equal(webmcpLiquid.includes(token), false, `webmcp-tools.liquid must not reference ${token}`);
      assert.equal(webmcpJs.includes(token), false, `aixshop-webmcp.js must not contain ${token}`);
      assert.equal(structuredLiquid.includes(token), false, `product-schema.liquid must not reference ${token}`);
    }

    assert.match(webmcpJs, /credentials:\s*'omit'/);
    assert.match(webmcpJs, /readOnlyHint:\s*true/);
  });

  it('exposes complete sanitized public product discovery fields, provenance, and canonical URLs without admin internals', () => {
    const nowIso = '2026-04-01T12:00:00.000Z';
    const ctx: PublicCatalogSanitizationContext = {
      canonicalStoreHost: 'shop.devstore-example.com',
      allowedStoreHosts: new Set(['devstore-example.myshopify.com', 'shop.devstore-example.com']),
      defaultCurrency: 'USD',
      allowSkuDisclosure: false,
      nowMs: Date.parse(nowIso),
    };

    const productA: Product = {
      id: 'p_shopify_1001',
      title: 'DevStore <b>Merino</b> Tee',
      brand: 'DevBrand',
      category: 'Apparel',
      description: '<p>Lightweight merino t-shirt</p>',
      image: 'https://cdn.shopify.com/s/files/merino-tee.jpg',
      status: 'active',
      completenessScore: 95,
      evidenceCoverageScore: 95,
      externalDiscoveryStatus: 'observed_in_sample',
      sourceClassification: 'shopify_oauth',
      acquisitionMethod: 'shopify_admin_graphql',
      attributes: {
        sourceProductId: '1001',
        shopifyHandle: 'merino-tee',
        provenance: 'shopify_graphql_admin_api',
        shopifyUpdatedAt: '2026-04-01T11:30:00.000Z',
        inventoryLastSync: '2026-04-01T11:30:00.000Z',
        color: 'Charcoal',
        material: 'Merino Wool',
        internalCostMargin: '70%',
        adminNote: 'confidential supplier margin',
      },
      variants: [
        {
          id: 'v_shopify_2001',
          sku: 'DEV-MT-M',
          title: 'Charcoal / M',
          barcode: '0123456789012',
          price: 68,
          inventoryCount: 9,
          attributes: {
            sourceVariantId: '2001',
            option_color: 'Charcoal',
            option_size: 'M',
          },
        },
      ],
      offers: [
        {
          id: 'off_1',
          channel: 'Direct Storefront',
          price: 68,
          currency: 'USD',
          availability: 'in_stock',
          condition: 'new',
          url: 'https://shop.devstore-example.com/products/merino-tee',
          merchantId: 'ws_dev',
          lastSync: '2026-04-01T11:30:00.000Z',
        },
      ],
      evidenceDocuments: [],
      findingsCount: 0,
      lastAudited: nowIso,
    };

    const productB: Product = {
      ...productA,
      id: 'p_shopify_1002',
      title: 'DevStore Merino Hoodie',
      attributes: {
        ...productA.attributes,
        sourceProductId: '1002',
        shopifyHandle: 'merino-hoodie',
      },
      offers: [
        {
          ...productA.offers[0],
          id: 'off_2',
          price: 128,
          url: 'https://shop.devstore-example.com/products/merino-hoodie',
        },
      ],
    };

    const catalog = [productA, productB];

    const searchRes = executeSearchProducts(catalog, { query: 'merino' }, ctx);
    assert.equal(searchRes.total_matched, 2);
    assert.equal(searchRes.products[0].handle, 'merino-tee');
    assert.equal(searchRes.products[0].product_url, 'https://shop.devstore-example.com/products/merino-tee');
    assert.equal((searchRes.products[0] as any).internalCostMargin, undefined);
    assert.equal((searchRes.products[0] as any).adminNote, undefined);

    const detailRes = executeGetProductDetails(catalog, 'merino-tee', ctx);
    assert.equal(detailRes.product.product_id, 'p_shopify_1001');
    assert.equal(detailRes.product.variants.length, 1);
    assert.equal(detailRes.product.variants[0].price, 68);
    assert.equal(detailRes.product.variants[0].availability, 'in_stock');
    assert.equal(detailRes.product.sku_disclosed, false);

    const priceRes = executeCheckPriceAvailability(catalog, 'merino-tee', 'v_shopify_2001', ctx);
    assert.equal(priceRes.verification_status, 'VERIFIED');
    assert.equal(priceRes.data_source, 'aixshop_shopify_admin_sync');
    assert.equal(priceRes.price, 68);
    assert.equal(priceRes.currency, 'USD');
    assert.equal(priceRes.availability, 'in_stock');
    assert.equal(priceRes.freshness?.product_metadata, 'FRESH');
    assert.equal(priceRes.freshness?.price, 'FRESH');
    assert.equal(priceRes.freshness?.availability, 'FRESH');

    const cmpRes = executeCompareProducts(catalog, ['merino-tee', 'merino-hoodie'], ctx);
    assert.equal(cmpRes.products_compared, 2);
    assert.ok(cmpRes.comparable_spec_keys.includes('color'));
    assert.ok(cmpRes.comparable_spec_keys.includes('material'));
  });
});
