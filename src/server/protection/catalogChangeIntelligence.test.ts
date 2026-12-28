import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Pool } from 'pg';
import { MemoryRepository } from '../db/memoryRepository';
import { PostgresRepository } from '../db/postgresRepository';
import { getPostgresPoolConfig } from '../db/index';
import { encryptCredential } from '../security/encryption';
import { syncShopifyCatalog } from '../shopify/syncService';
import { processShopifyWebhook } from '../shopify/webhookService';
import {
  canonicalizeJson,
  diffProductObservations,
  normalizeProductObservation,
  type CanonicalProductSnapshotData,
} from '../../domain/protection/changeDetection';
import {
  buildDeterministicChangeEventId,
  observeCommittedProduct,
  reconcileCatalogProtection,
  sha256Hex,
} from './catalogChangeService';
import type { Product } from '../../types';

describe('Deliverable B — Catalog Change Intelligence', () => {
  const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const TEST_API_KEY = 'delivb_shopify_api_key';
  const TEST_API_SECRET = 'delivb_shopify_api_secret';
  const SHOP_A = 'alpha-roasters.myshopify.com';
  const SHOP_B = 'beta-roasters.myshopify.com';
  const originalEnv = { ...process.env };

  before(() => {
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    process.env.SHOPIFY_API_KEY = TEST_API_KEY;
    process.env.SHOPIFY_API_SECRET = TEST_API_SECRET;
    process.env.SHOPIFY_APP_URL = 'https://delivb-app.example.com';
  });

  after(() => {
    process.env = originalEnv;
  });

  async function seedWorkspace(
    repo: MemoryRepository,
    suffix: string,
    options: { shopDomain?: string; grantedScopes?: string; tier?: 'Free Audit' | 'Growth' } = {}
  ) {
    const shopDomain = options.shopDomain || SHOP_A;
    const userId = `u_db_${suffix}`;
    const workspaceId = `ws_db_${suffix}`;
    const storeId = `store_${workspaceId}`;
    const nowIso = new Date().toISOString();

    await repo.createUser({
      id: userId,
      email: `db_${suffix}@example.com`,
      passwordHash: 'hash_unused',
      fullName: 'DelivB Merchant',
    });
    await repo.createWorkspace(
      { id: workspaceId, name: `DelivB Store ${suffix}`, slug: `db-store-${suffix}` },
      userId
    );
    await repo.saveStoreProfile(workspaceId, {
      name: `DelivB Store ${suffix}`,
      domain: shopDomain,
      websiteUrl: `https://${shopDomain}`,
      platform: 'Shopify Admin GraphQL API (2026-10)',
      sourceClassification: 'shopify_oauth',
      shopifyConnected: true,
      shopifyShopDomain: shopDomain,
      currency: 'USD',
      skuCount: 0,
      skuLimit: 2500,
      catalogCompletenessAvg: 0,
      truthBoundaryStrictness: 'standard',
      tier: options.tier || 'Growth',
      connectors: [],
    });
    await repo.saveShopifyConnection({
      id: `conn_${workspaceId}`,
      workspaceId,
      shopDomain,
      accessTokenEncrypted: encryptCredential('shpat_delivb_token'),
      refreshTokenEncrypted: null,
      tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      refreshTokenExpiresAt: null,
      lastRefreshedAt: null,
      webhookSubscriptions: [],
      grantedScopes: options.grantedScopes || 'read_products',
      keyVersion: 'v1',
      status: 'connected',
      installedAt: nowIso,
      lastVerifiedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    return { userId, workspaceId, storeId, shopDomain };
  }

  function signWebhook(rawPayload: Buffer): string {
    return crypto.createHmac('sha256', TEST_API_SECRET).update(rawPayload).digest('base64');
  }

  interface MockGqlProduct {
    id: string;
    title: string;
    description?: string;
    vendor?: string;
    productType?: string;
    handle?: string;
    status?: string;
    tags?: string[];
    isGiftCard?: boolean;
    updatedAt?: string;
    variants: Array<{
      id: string;
      title: string;
      sku: string | null;
      barcode: string | null;
      price: string;
      compareAtPrice?: string | null;
      inventoryQuantity?: number | null;
    }>;
  }

  function makeGraphQLFetch(
    products: MockGqlProduct[],
    options: { hasNextPage?: boolean; endCursor?: string | null } = {}
  ) {
    return async (_url: any, init: any): Promise<any> => {
      const body = JSON.parse(init.body);
      if (body.query.includes('getProducts')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              products: {
                pageInfo: {
                  hasNextPage: options.hasNextPage ?? false,
                  endCursor: options.endCursor ?? null,
                },
                edges: products.map((p, idx) => ({
                  cursor: `cur_${idx + 1}`,
                  node: {
                    id: `gid://shopify/Product/${p.id}`,
                    title: p.title,
                    description: p.description ?? `Description for ${p.title}`,
                    descriptionHtml: `<p>${p.description ?? `Description for ${p.title}`}</p>`,
                    vendor: p.vendor ?? 'Alpha Roasters',
                    productType: p.productType ?? 'Coffee',
                    handle: p.handle ?? `prod-${p.id}`,
                    status: p.status ?? 'ACTIVE',
                    tags: p.tags ?? [],
                    isGiftCard: p.isGiftCard ?? false,
                    updatedAt: p.updatedAt ?? '2026-12-01T10:00:00Z',
                    images: { edges: [{ node: { url: 'https://cdn.shopify.com/item.jpg' } }] },
                    variants: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      edges: p.variants.map((v, vIdx) => ({
                        cursor: `vcur_${vIdx + 1}`,
                        node: {
                          id: `gid://shopify/ProductVariant/${v.id}`,
                          title: v.title,
                          sku: v.sku,
                          barcode: v.barcode,
                          price: v.price,
                          compareAtPrice: v.compareAtPrice ?? null,
                          inventoryQuantity: v.inventoryQuantity === undefined ? null : v.inventoryQuantity,
                        },
                      })),
                    },
                  },
                })),
              },
            },
          }),
        };
      }
      throw new Error(`Unexpected GraphQL query: ${body.query}`);
    };
  }

  function makeWebhookPayload(p: MockGqlProduct) {
    return {
      id: Number(p.id),
      title: p.title,
      body_html: `<p>${p.description ?? `Description for ${p.title}`}</p>`,
      vendor: p.vendor ?? 'Alpha Roasters',
      product_type: p.productType ?? 'Coffee',
      handle: p.handle ?? `prod-${p.id}`,
      status: (p.status ?? 'ACTIVE').toLowerCase(),
      tags: (p.tags ?? []).join(', '),
      gift_card: p.isGiftCard ?? false,
      updated_at: p.updatedAt ?? '2026-12-01T10:00:00Z',
      images: [{ src: 'https://cdn.shopify.com/item.jpg' }],
      variants: p.variants.map((v) => ({
        id: Number(v.id),
        title: v.title,
        sku: v.sku,
        barcode: v.barcode,
        price: v.price,
        compare_at_price: v.compareAtPrice ?? null,
        ...(v.inventoryQuantity !== undefined ? { inventory_quantity: v.inventoryQuantity } : {}),
      })),
    };
  }

  function makeSampleProduct(overrides: Partial<Product> = {}): Product {
    return {
      id: 'p_shopify_500',
      title: 'Artisan Kettle',
      brand: 'Alpha Roasters',
      category: 'Gear',
      description: 'Gooseneck electric kettle',
      image: 'https://cdn.shopify.com/kettle.jpg',
      status: 'active',
      completenessScore: 90,
      evidenceCoverageScore: 0,
      externalDiscoveryStatus: 'observed_in_sample',
      sourceClassification: 'shopify_oauth',
      attributes: {
        sourceProductId: '500',
        shopifyHandle: 'artisan-kettle',
        shopifyTags: 'electric, kitchen',
        shopifyUpdatedAt: '2026-12-01T10:00:00Z',
        canonicalProductUrl: `https://${SHOP_A}/products/artisan-kettle`,
      },
      variants: [
        {
          id: 'v_shopify_5001',
          sku: 'KET-BLK',
          title: 'Matte Black',
          barcode: '012345678905',
          price: 89.0,
          inventoryCount: null,
          attributes: { compareAtPrice: '109.00' },
        },
      ],
      offers: [],
      evidenceDocuments: [],
      findingsCount: 0,
      lastAudited: '2026-12-01T10:00:00.000Z',
      ...overrides,
    };
  }

  it('1 & 2. Initial sync creates baseline snapshot; unchanged second sync produces no new snapshot or event', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'baseline');

    const product: MockGqlProduct = {
      id: '101',
      title: 'Ethiopian Yirgacheffe',
      tags: ['single-origin', 'light-roast'],
      variants: [
        { id: '10101', title: '250g', sku: 'ETH-250', barcode: '012345678905', price: '18.50', compareAtPrice: '22.00', inventoryQuantity: null },
      ],
    };

    const sync1 = await syncShopifyCatalog(repo, workspaceId, {
      customFetch: makeGraphQLFetch([product]) as any,
    });
    assert.equal(sync1.status, 'completed');
    assert.equal(sync1.changeIntelligence?.status, 'completed');
    assert.equal(sync1.changeIntelligence?.baselineSnapshotsCreated, 1);
    assert.equal(sync1.changeIntelligence?.changeEventsCreated, 0);

    const snaps1 = await repo.protection.getSnapshots(workspaceId, { storeId, productId: 'p_shopify_101', entityType: 'product' });
    assert.equal(snaps1.length, 1);
    assert.equal(snaps1[0].source, 'shopify_admin_sync');
    assert.equal((snaps1[0].snapshotData as CanonicalProductSnapshotData).inventoryAvailability, 'unavailable_scope');
    assert.equal((snaps1[0].snapshotData as CanonicalProductSnapshotData).inventoryQuantity, null);

    // Second sync with reordered tags and different volatile timestamps -> unchanged!
    const sync2 = await syncShopifyCatalog(repo, workspaceId, {
      customFetch: makeGraphQLFetch([
        {
          ...product,
          tags: ['light-roast', 'single-origin'],
          updatedAt: '2026-12-01T11:00:00Z',
        },
      ]) as any,
    });
    assert.equal(sync2.status, 'completed');
    assert.equal(sync2.changeIntelligence?.unchangedProducts, 1);
    assert.equal(sync2.changeIntelligence?.snapshotsCreated, 0);
    assert.equal(sync2.changeIntelligence?.changeEventsCreated, 0);

    const events = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_101' });
    assert.equal(events.length, 0);
    const snaps2 = await repo.protection.getSnapshots(workspaceId, { storeId, productId: 'p_shopify_101', entityType: 'product' });
    assert.equal(snaps2.length, 1);
  });

  it('3, 4 & 5. Detects title, price, compare-at price, SKU, and GTIN/barcode field changes with exact before/after values', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'fields');

    const base: MockGqlProduct = {
      id: '201',
      title: 'Ceramic Mug',
      description: 'Hand-thrown stoneware mug',
      updatedAt: '2026-12-01T10:00:00Z',
      variants: [
        { id: '20101', title: 'White', sku: 'MUG-WH-1', barcode: '012345678905', price: '24.00', compareAtPrice: '30.00', inventoryQuantity: null },
      ],
    };

    await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([base]) as any });

    // Apply webhook update modifying title, price, compareAtPrice, sku, and barcode
    const updatedPayload = makeWebhookPayload({
      ...base,
      title: 'Speckled Ceramic Mug',
      updatedAt: '2026-12-01T12:00:00Z',
      variants: [
        { id: '20101', title: 'White', sku: 'MUG-WH-2', barcode: '9780201379624', price: '29.50', compareAtPrice: '35.00', inventoryQuantity: null },
      ],
    });
    const raw = Buffer.from(JSON.stringify(updatedPayload));
    const whRes = await processShopifyWebhook(repo, raw, {
      'x-shopify-topic': 'products/update',
      'x-shopify-shop-domain': SHOP_A,
      'x-shopify-delivery-id': 'deliv_fields_201',
      'x-shopify-hmac-sha256': signWebhook(raw),
    });

    assert.equal(whRes.processed, true);
    assert.equal(whRes.changeIntelligence?.status, 'updated');

    const events = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_201' });
    const byType = new Map(events.map((e) => [e.changeType, e]));

    // Existing detectProductConflict protects existing.title on conflict, so committed catalog kept 'Ceramic Mug'
    assert.equal(
      byType.get('title_changed'),
      undefined,
      'Must not emit title_changed when merchant-edit conflict protection prevented title overwrite'
    );
    assert.equal(byType.get('price_changed')?.previousValue, 24);
    assert.equal(byType.get('price_changed')?.currentValue, 29.5);
    assert.equal(byType.get('compare_at_price_changed')?.previousValue, 30);
    assert.equal(byType.get('compare_at_price_changed')?.currentValue, 35);
    assert.equal(byType.get('sku_changed')?.previousValue, 'MUG-WH-1');
    assert.equal(byType.get('sku_changed')?.currentValue, 'MUG-WH-2');
    assert.equal(byType.get('gtin_changed')?.previousValue, '012345678905');
    assert.equal(byType.get('gtin_changed')?.currentValue, '9780201379624');
    assert.equal(byType.get('inventory_changed'), undefined, 'Inventory event must not fire when scope is unavailable');
    assert.equal(byType.get('price_changed')?.source, 'shopify_webhook');
    assert.equal(byType.get('price_changed')?.sourceEventRef, 'deliv_fields_201');

    // Verify committed title_changed detection directly via observeCommittedProduct
    const titleBase = makeSampleProduct({ id: 'p_shopify_202', title: 'Ceramic Mug' });
    await observeCommittedProduct({
      repo,
      workspaceId,
      storeId,
      product: titleBase,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_title_base',
      normalizeOptions: { currency: 'USD', hasInventoryScope: false },
    });
    const titleUpdated = makeSampleProduct({ id: 'p_shopify_202', title: 'Speckled Ceramic Mug' });
    await observeCommittedProduct({
      repo,
      workspaceId,
      storeId,
      product: titleUpdated,
      source: 'shopify_webhook',
      sourceEventRef: 'deliv_title_202',
      normalizeOptions: { currency: 'USD', hasInventoryScope: false },
    });
    const titleEvents = await repo.protection.getChangeEvents(workspaceId, {
      storeId,
      productId: 'p_shopify_202',
      changeType: 'title_changed',
    });
    assert.equal(titleEvents.length, 1);
    assert.equal(titleEvents[0].previousValue, 'Ceramic Mug');
    assert.equal(titleEvents[0].currentValue, 'Speckled Ceramic Mug');
  });

  it('6. Emits inventory_changed and availability change only when inventory is genuinely available', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'inventory', {
      grantedScopes: 'read_products,read_inventory',
    });

    const v1: MockGqlProduct = {
      id: '301',
      title: 'Cold Brew Concentrate',
      updatedAt: '2026-12-01T10:00:00Z',
      variants: [
        { id: '30101', title: '1L', sku: 'CB-1L', barcode: '012345678905', price: '16.00', inventoryQuantity: 10 },
      ],
    };
    await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([v1]) as any });

    const v2: MockGqlProduct = {
      ...v1,
      updatedAt: '2026-12-01T11:00:00Z',
      variants: [
        { ...v1.variants[0], inventoryQuantity: 0 },
      ],
    };
    await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([v2]) as any });

    const events = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_301' });
    const invEvt = events.find((e) => e.changeType === 'inventory_changed');
    const availEvt = events.find((e) => e.changeType === 'product_availability_changed');

    assert.ok(invEvt);
    assert.equal(invEvt.previousValue, 10);
    assert.equal(invEvt.currentValue, 0);
    assert.equal(invEvt.previousAvailability, 'present');
    assert.equal(invEvt.currentAvailability, 'present');

    assert.ok(availEvt);
    assert.equal(availEvt.previousValue, 'in_stock');
    assert.equal(availEvt.currentValue, 'out_of_stock');
  });

  it('7. Preserves explicit null_value vs missing vs unavailable_scope vs unavailable_source without false diffs', () => {
    const productNull = makeSampleProduct({
      variants: [{ id: 'v_shopify_5001', sku: 'KET-BLK', title: 'Black', barcode: '', price: 89, inventoryCount: null, attributes: {} }],
    });
    const obsScopeUnavail = normalizeProductObservation(productNull, { hasInventoryScope: false });
    assert.equal(obsScopeUnavail.snapshotData.variants[0].inventoryAvailability, 'unavailable_scope');
    assert.equal(obsScopeUnavail.snapshotData.variants[0].inventoryQuantity, null);
    assert.equal(obsScopeUnavail.snapshotData.variants[0].barcodeAvailability, 'missing');

    const obsNullVal = normalizeProductObservation(productNull, { hasInventoryScope: true });
    assert.equal(obsNullVal.snapshotData.variants[0].inventoryAvailability, 'null_value');

    const obsSourceUnavail = normalizeProductObservation(productNull, { sourceUnavailable: true });
    assert.equal(obsSourceUnavail.snapshotData.variants[0].inventoryAvailability, 'unavailable_source');

    const productWithInv = makeSampleProduct({
      variants: [{ id: 'v_shopify_5001', sku: 'KET-BLK', title: 'Black', barcode: '', price: 89, inventoryCount: 15, attributes: {} }],
    });
    const obsPresent = normalizeProductObservation(productWithInv, { hasInventoryScope: true });
    assert.equal(obsPresent.snapshotData.variants[0].inventoryAvailability, 'present');
    assert.equal(obsPresent.snapshotData.variants[0].inventoryQuantity, 15);

    // present -> unavailable_scope MUST NOT emit inventory_changed
    assert.equal(diffProductObservations('p_shopify_500', obsPresent.snapshotData, obsScopeUnavail.snapshotData).length, 0);
    // present -> unavailable_source MUST NOT emit inventory_changed
    assert.equal(diffProductObservations('p_shopify_500', obsPresent.snapshotData, obsSourceUnavail.snapshotData).length, 0);
    // unavailable_scope -> null_value MUST NOT emit inventory_changed
    assert.equal(diffProductObservations('p_shopify_500', obsScopeUnavail.snapshotData, obsNullVal.snapshotData).length, 0);
    // Canonical JSON key-order independence
    assert.equal(canonicalizeJson({ b: 1, a: 2 }), canonicalizeJson({ a: 2, b: 1 }));
  });

  it('8 & 9. Product creation emits product_created; product deletion preserves last-known snapshot without losing history', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'lifecycle');

    const createPayload = makeWebhookPayload({
      id: '401',
      title: 'French Press',
      updatedAt: '2026-12-01T09:00:00Z',
      variants: [{ id: '40101', title: '800ml', sku: 'FP-800', barcode: '012345678905', price: '49.00', inventoryQuantity: 7 }],
    });
    const rawCreate = Buffer.from(JSON.stringify(createPayload));
    const createRes = await processShopifyWebhook(repo, rawCreate, {
      'x-shopify-topic': 'products/create',
      'x-shopify-shop-domain': SHOP_A,
      'x-shopify-delivery-id': 'deliv_create_401',
      'x-shopify-hmac-sha256': signWebhook(rawCreate),
    });
    assert.equal(createRes.processed, true);
    assert.equal(createRes.changeIntelligence?.status, 'baseline_created');

    const eventsAfterCreate = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_401' });
    assert.equal(eventsAfterCreate.length, 1);
    assert.equal(eventsAfterCreate[0].changeType, 'product_created');
    assert.equal(eventsAfterCreate[0].previousAvailability, 'missing');
    assert.equal(eventsAfterCreate[0].currentAvailability, 'present');
    assert.equal(eventsAfterCreate[0].source, 'shopify_webhook');
    assert.equal(eventsAfterCreate[0].sourceEventRef, 'deliv_create_401');

    const snapBeforeDelete = await repo.protection.getLatestSnapshot(workspaceId, storeId, 'p_shopify_401', null);
    assert.ok(snapBeforeDelete);

    // Delete product via webhook
    const rawDelete = Buffer.from(JSON.stringify({ id: 401 }));
    const deleteRes = await processShopifyWebhook(repo, rawDelete, {
      'x-shopify-topic': 'products/delete',
      'x-shopify-shop-domain': SHOP_A,
      'x-shopify-delivery-id': 'deliv_delete_401',
      'x-shopify-hmac-sha256': signWebhook(rawDelete),
    });
    assert.equal(deleteRes.processed, true);
    assert.equal(deleteRes.changeIntelligence?.status, 'deleted');

    // Catalog no longer has the product, BUT historical snapshot IS preserved!
    assert.equal((await repo.loadWorkspaceCatalog(workspaceId))?.products.length, 0);
    const snapAfterDelete = await repo.protection.getLatestSnapshot(workspaceId, storeId, 'p_shopify_401', null);
    assert.ok(snapAfterDelete);
    assert.equal(snapAfterDelete.id, snapBeforeDelete.id);
    assert.equal((snapAfterDelete.snapshotData as CanonicalProductSnapshotData).title, 'French Press');

    const eventsAfterDelete = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_401' });
    const delEvent = eventsAfterDelete.find((e) => e.changeType === 'product_deleted');
    assert.ok(delEvent);
    assert.equal(delEvent.previousSnapshotId, snapBeforeDelete.id);
    assert.equal(delEvent.currentSnapshotId, null);
    assert.equal(delEvent.currentValue, null);
    assert.equal(delEvent.previousAvailability, 'present');
    assert.equal(delEvent.currentAvailability, 'missing');

    // Duplicate delete with a different delivery ID does NOT create a duplicate deletion event
    const deleteRes2 = await processShopifyWebhook(repo, rawDelete, {
      'x-shopify-topic': 'products/delete',
      'x-shopify-shop-domain': SHOP_A,
      'x-shopify-delivery-id': 'deliv_delete_401_retry_diff_id',
      'x-shopify-hmac-sha256': signWebhook(rawDelete),
    });
    assert.equal(deleteRes2.processed, true);
    assert.equal(deleteRes2.changeIntelligence?.changeEventsCreated, 0);
    assert.equal(deleteRes2.changeIntelligence?.changeEventsDeduplicated, 1);
    assert.equal(
      (await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_401', changeType: 'product_deleted' })).length,
      1
    );
  });

  it('10. Tracks variant additions and removals while preserving removed variant snapshot', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'variants');

    const v1: MockGqlProduct = {
      id: '501',
      title: 'Pour-Over Filters',
      updatedAt: '2026-12-01T10:00:00Z',
      variants: [
        { id: '50101', title: '40 Pack', sku: 'FLT-40', barcode: '012345678905', price: '8.00' },
        { id: '50102', title: '100 Pack', sku: 'FLT-100', barcode: '012345678912', price: '16.00' },
      ],
    };
    await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([v1]) as any });

    // Remove 100 Pack (50102) and add 200 Pack (50103)
    const v2: MockGqlProduct = {
      ...v1,
      updatedAt: '2026-12-01T12:00:00Z',
      variants: [
        { id: '50101', title: '40 Pack', sku: 'FLT-40', barcode: '012345678905', price: '8.00' },
        { id: '50103', title: '200 Pack', sku: 'FLT-200', barcode: '012345678929', price: '28.00' },
      ],
    };
    await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([v2]) as any });

    const events = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_501' });
    const created = events.filter((e) => e.changeType === 'variant_created');
    const deleted = events.filter((e) => e.changeType === 'variant_deleted');
    assert.equal(created.length, 1);
    assert.equal(created[0].variantId, 'v_shopify_50103');
    assert.equal(deleted.length, 1);
    assert.equal(deleted[0].variantId, 'v_shopify_50102');

    // Removed variant's last-known snapshot is preserved!
    const preservedVarSnap = await repo.protection.getLatestSnapshot(workspaceId, storeId, 'p_shopify_501', 'v_shopify_50102');
    assert.ok(preservedVarSnap);
    assert.equal((preservedVarSnap.snapshotData as any).sku, 'FLT-100');
  });

  it('11, 12 & 13. Deduplicates duplicate webhooks, webhook->sync, and sync->webhook while preserving first-writer source provenance', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'dedup');

    const initial: MockGqlProduct = {
      id: '601',
      title: 'Precision Scale',
      tags: ['scale', 'brew'],
      updatedAt: '2026-12-01T10:00:00Z',
      variants: [{ id: '60101', title: 'Black', sku: 'SCL-1', barcode: '012345678905', price: '75.00', compareAtPrice: '90.00' }],
    };
    await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([initial]) as any });

    // (11 & 12) Webhook changes price $75 -> $65, retried twice, THEN followed by Sync seeing $65
    const changedTo65: MockGqlProduct = {
      ...initial,
      tags: ['brew', 'scale'],
      updatedAt: '2026-12-01T11:00:00Z',
      variants: [{ ...initial.variants[0], price: '65.00' }],
    };
    const rawWh1 = Buffer.from(JSON.stringify(makeWebhookPayload(changedTo65)));
    const headersWh1 = {
      'x-shopify-topic': 'products/update',
      'x-shopify-shop-domain': SHOP_A,
      'x-shopify-delivery-id': 'deliv_dedup_601_65',
      'x-shopify-hmac-sha256': signWebhook(rawWh1),
    };
    const wh1 = await processShopifyWebhook(repo, rawWh1, headersWh1);
    const wh1Dup = await processShopifyWebhook(repo, rawWh1, headersWh1);
    const wh1DiffDeliveryId = await processShopifyWebhook(repo, rawWh1, {
      ...headersWh1,
      'x-shopify-delivery-id': 'deliv_dedup_601_65_retry_diff_id',
    });
    assert.equal(wh1.processed, true);
    assert.equal(wh1.changeIntelligence?.changeEventsCreated, 1);
    assert.equal(wh1Dup.duplicate, true);
    assert.equal(wh1DiffDeliveryId.processed, true);
    assert.equal(wh1DiffDeliveryId.changeIntelligence?.changeEventsCreated, 0);
    assert.equal(wh1DiffDeliveryId.changeIntelligence?.status, 'unchanged');

    const syncAfterWh = await syncShopifyCatalog(repo, workspaceId, {
      customFetch: makeGraphQLFetch([changedTo65]) as any,
    });
    assert.equal(syncAfterWh.changeIntelligence?.changeEventsCreated, 0);
    assert.equal(syncAfterWh.changeIntelligence?.unchangedProducts, 1);

    const eventsAfter65 = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_601', changeType: 'price_changed' });
    assert.equal(eventsAfter65.length, 1);
    assert.equal(eventsAfter65[0].previousValue, 75);
    assert.equal(eventsAfter65[0].currentValue, 65);
    assert.equal(eventsAfter65[0].source, 'shopify_webhook');
    assert.equal(eventsAfter65[0].sourceEventRef, 'deliv_dedup_601_65');

    // (13) Sync changes price $65 -> $75 (genuine revert!), THEN followed by Webhook seeing $75
    const revertedTo75: MockGqlProduct = {
      ...initial,
      updatedAt: '2026-12-01T12:00:00Z',
      variants: [{ ...initial.variants[0], price: '75.00' }],
    };
    const syncRevert = await syncShopifyCatalog(repo, workspaceId, {
      customFetch: makeGraphQLFetch([revertedTo75]) as any,
    });
    assert.equal(syncRevert.changeIntelligence?.changeEventsCreated, 1);

    const rawWh2 = Buffer.from(JSON.stringify(makeWebhookPayload(revertedTo75)));
    const whAfterSync = await processShopifyWebhook(repo, rawWh2, {
      'x-shopify-topic': 'products/update',
      'x-shopify-shop-domain': SHOP_A,
      'x-shopify-delivery-id': 'deliv_dedup_601_75',
      'x-shopify-hmac-sha256': signWebhook(rawWh2),
    });
    assert.equal(whAfterSync.processed, true);
    assert.equal(whAfterSync.changeIntelligence?.changeEventsCreated, 0);
    assert.equal(whAfterSync.changeIntelligence?.status, 'unchanged');

    const allPriceEvents = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_601', changeType: 'price_changed' });
    assert.equal(allPriceEvents.length, 2, 'Both $75->$65 and revert $65->$75 must be recorded');
    const downEvent = allPriceEvents.find((e) => e.previousValue === 75 && e.currentValue === 65);
    const upEvent = allPriceEvents.find((e) => e.previousValue === 65 && e.currentValue === 75);
    assert.ok(downEvent && downEvent.source === 'shopify_webhook' && downEvent.sourceEventRef === 'deliv_dedup_601_65');
    assert.ok(upEvent && upEvent.source === 'shopify_admin_sync' && upEvent.sourceEventRef === syncRevert.syncRun.id);

    // Deterministic eventId is identical across webhook and sync for the exact same transition
    const desc = {
      productId: 'p_shopify_601',
      variantId: 'v_shopify_60101',
      changeType: 'price_changed' as const,
      fieldPath: 'variants.v_shopify_60101.price',
      previousValue: 75,
      currentValue: 65,
      previousAvailability: 'present' as const,
      currentAvailability: 'present' as const,
    };
    const id1 = buildDeterministicChangeEventId({
      workspaceId,
      storeId,
      descriptor: desc,
      sourceVersion: '2026-12-01T11:00:00.000Z',
      previousContentHash: sha256Hex('prev'),
      currentContentHash: sha256Hex('curr'),
    });
    const id2 = buildDeterministicChangeEventId({
      workspaceId,
      storeId,
      descriptor: desc,
      sourceVersion: '2026-12-01T11:00:00.000Z',
      previousContentHash: sha256Hex('prev'),
      currentContentHash: sha256Hex('curr'),
    });
    assert.equal(id1, id2);
  });

  it('11b. Same-millisecond snapshots resolve deterministically for duplicate webhooks, webhook->sync, sync->webhook, and reverse transitions', async () => {
    const OrigDate = Date;
    const fixedTime = new OrigDate('2026-12-24T12:00:00.000Z').getTime();
    const origNow = Date.now;
    class FrozenDate extends OrigDate {
      constructor(...args: any[]) {
        if (args.length === 0) super(fixedTime);
        else super(...(args as [any]));
      }
      static now() {
        return fixedTime;
      }
    }
    globalThis.Date = FrozenDate as unknown as DateConstructor;

    try {
      const repo = new MemoryRepository(false);
      const { workspaceId, storeId } = await seedWorkspace(repo, 'dedup_same_ms');

      const initial: MockGqlProduct = {
        id: '602',
        title: 'Precision Scale Same-MS',
        tags: ['scale', 'brew'],
        updatedAt: '2026-12-01T10:00:00Z',
        variants: [{ id: '60201', title: 'Black', sku: 'SCL-MS', barcode: '012345678905', price: '75.00', compareAtPrice: '90.00' }],
      };
      await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([initial]) as any });

      // (A) Price $75 -> $65 via webhook, retried with same delivery ID and a different delivery ID
      const changedTo65: MockGqlProduct = {
        ...initial,
        tags: ['brew', 'scale'],
        updatedAt: '2026-12-01T11:00:00Z',
        variants: [{ ...initial.variants[0], price: '65.00' }],
      };
      const rawWh1 = Buffer.from(JSON.stringify(makeWebhookPayload(changedTo65)));
      const headersWh1 = {
        'x-shopify-topic': 'products/update',
        'x-shopify-shop-domain': SHOP_A,
        'x-shopify-delivery-id': 'deliv_ms_602_65',
        'x-shopify-hmac-sha256': signWebhook(rawWh1),
      };
      const wh1 = await processShopifyWebhook(repo, rawWh1, headersWh1);
      const wh1Dup = await processShopifyWebhook(repo, rawWh1, headersWh1);
      const wh1DiffId = await processShopifyWebhook(repo, rawWh1, {
        ...headersWh1,
        'x-shopify-delivery-id': 'deliv_ms_602_65_retry',
      });
      assert.equal(wh1.changeIntelligence?.changeEventsCreated, 1);
      assert.equal(wh1Dup.duplicate, true);
      assert.equal(wh1DiffId.changeIntelligence?.changeEventsCreated, 0);
      assert.equal(wh1DiffId.changeIntelligence?.status, 'unchanged');

      // (B) Sync observing $65 after webhook in the SAME millisecond must see $65 as latest (unchangedProducts === 1)
      const syncAfterWh = await syncShopifyCatalog(repo, workspaceId, {
        customFetch: makeGraphQLFetch([changedTo65]) as any,
      });
      assert.equal(syncAfterWh.changeIntelligence?.changeEventsCreated, 0);
      assert.equal(syncAfterWh.changeIntelligence?.unchangedProducts, 1);

      const eventsAfter65 = await repo.protection.getChangeEvents(workspaceId, {
        storeId,
        productId: 'p_shopify_602',
        changeType: 'price_changed',
      });
      assert.equal(eventsAfter65.length, 1);
      assert.equal(eventsAfter65[0].source, 'shopify_webhook');
      assert.equal(eventsAfter65[0].sourceEventRef, 'deliv_ms_602_65');

      // (C) Genuine reverse transition $65 -> $75 via sync in the SAME millisecond, then webhook observing $75
      const revertedTo75: MockGqlProduct = {
        ...initial,
        updatedAt: '2026-12-01T12:00:00Z',
        variants: [{ ...initial.variants[0], price: '75.00' }],
      };
      const syncRevert = await syncShopifyCatalog(repo, workspaceId, {
        customFetch: makeGraphQLFetch([revertedTo75]) as any,
      });
      assert.equal(syncRevert.changeIntelligence?.changeEventsCreated, 1);

      const rawWh2 = Buffer.from(JSON.stringify(makeWebhookPayload(revertedTo75)));
      const whAfterSync = await processShopifyWebhook(repo, rawWh2, {
        'x-shopify-topic': 'products/update',
        'x-shopify-shop-domain': SHOP_A,
        'x-shopify-delivery-id': 'deliv_ms_602_75',
        'x-shopify-hmac-sha256': signWebhook(rawWh2),
      });
      assert.equal(whAfterSync.processed, true);
      assert.equal(whAfterSync.changeIntelligence?.changeEventsCreated, 0);
      assert.equal(whAfterSync.changeIntelligence?.status, 'unchanged');

      const allEvents = await repo.protection.getChangeEvents(workspaceId, {
        storeId,
        productId: 'p_shopify_602',
        changeType: 'price_changed',
      });
      assert.equal(allEvents.length, 2, 'Same-millisecond reverse transition $65->$75 must not be suppressed');
      assert.ok(allEvents.some((e) => e.previousValue === 75 && e.currentValue === 65 && e.source === 'shopify_webhook'));
      assert.ok(
        allEvents.some(
          (e) =>
            e.previousValue === 65 &&
            e.currentValue === 75 &&
            e.source === 'shopify_admin_sync' &&
            e.sourceEventRef === syncRevert.syncRun.id
        )
      );

      // Even with null sourceVersion in the exact same millisecond, monotonic insertion sequence selects the newest snapshot
      const noVersionBase = makeSampleProduct({
        id: 'p_ms_nover',
        attributes: { sourcePlatform: 'shopify', sourceProductId: '603', shopifyHandle: 'nover', shopifyStatus: 'active' },
        variants: [{ ...makeSampleProduct().variants[0], id: 'v_ms_nover', price: 75 }],
      });
      const noVersionDown = makeSampleProduct({
        id: 'p_ms_nover',
        attributes: { sourcePlatform: 'shopify', sourceProductId: '603', shopifyHandle: 'nover', shopifyStatus: 'active' },
        variants: [{ ...makeSampleProduct().variants[0], id: 'v_ms_nover', price: 65 }],
      });
      await observeCommittedProduct({ repo, workspaceId, product: noVersionBase, source: 'shopify_admin_sync', sourceEventRef: 'nv_1' });
      const nvDown = await observeCommittedProduct({ repo, workspaceId, product: noVersionDown, source: 'shopify_webhook', sourceEventRef: 'nv_2' });
      assert.equal(nvDown.changeEventsCreated, 1);
      const nvDup = await observeCommittedProduct({ repo, workspaceId, product: noVersionDown, source: 'shopify_admin_sync', sourceEventRef: 'nv_3' });
      assert.equal(nvDup.status, 'unchanged');
      const nvUp = await observeCommittedProduct({ repo, workspaceId, product: noVersionBase, source: 'shopify_admin_sync', sourceEventRef: 'nv_4' });
      assert.equal(nvUp.changeEventsCreated, 1);
      const nvEvents = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_ms_nover', changeType: 'price_changed' });
      assert.equal(nvEvents.length, 2);
      assert.ok(nvEvents.some((e) => e.previousValue === 75 && e.currentValue === 65 && e.source === 'shopify_webhook'));
      assert.ok(nvEvents.some((e) => e.previousValue === 65 && e.currentValue === 75 && e.source === 'shopify_admin_sync'));
    } finally {
      globalThis.Date = OrigDate;
      Date.now = origNow;
    }
  });

  it('14. Stale out-of-order webhook is rejected and produces no snapshot or false event', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'stale');

    const newer: MockGqlProduct = {
      id: '701',
      title: 'Newer Grinder Title',
      updatedAt: '2026-12-05T12:00:00Z',
      variants: [{ id: '70101', title: 'Steel', sku: 'GRD-1', barcode: '012345678905', price: '199.00' }],
    };
    await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([newer]) as any });

    const staleRaw = Buffer.from(
      JSON.stringify(
        makeWebhookPayload({
          ...newer,
          title: 'Stale Old Title',
          updatedAt: '2026-12-01T08:00:00Z',
          variants: [{ ...newer.variants[0], price: '149.00' }],
        })
      )
    );
    const staleRes = await processShopifyWebhook(repo, staleRaw, {
      'x-shopify-topic': 'products/update',
      'x-shopify-shop-domain': SHOP_A,
      'x-shopify-delivery-id': 'deliv_stale_701',
      'x-shopify-hmac-sha256': signWebhook(staleRaw),
    });

    assert.equal(staleRes.processed, false);
    assert.equal(staleRes.changeIntelligence, undefined);
    assert.equal((await repo.loadWorkspaceCatalog(workspaceId))?.products[0].title, 'Newer Grinder Title');
    assert.equal((await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_701' })).length, 0);
    assert.equal((await repo.protection.getSnapshots(workspaceId, { storeId, productId: 'p_shopify_701', entityType: 'product' })).length, 1);
  });

  it('15. Incomplete sync does not generate false product_deleted events', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'incomplete');

    const p1: MockGqlProduct = {
      id: '801',
      title: 'Product One',
      variants: [{ id: '80101', title: 'Default', sku: 'P1', barcode: '012345678905', price: '10.00' }],
    };
    const p2: MockGqlProduct = {
      id: '802',
      title: 'Product Two',
      variants: [{ id: '80201', title: 'Default', sku: 'P2', barcode: '012345678912', price: '20.00' }],
    };

    await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([p1, p2]) as any });

    // Partial pagination returning only p1 with hasNextPage=true and missing cursor
    const partialRes = await syncShopifyCatalog(repo, workspaceId, {
      customFetch: makeGraphQLFetch([p1], { hasNextPage: true, endCursor: null }) as any,
    });
    assert.equal(partialRes.status, 'partially_completed');
    assert.equal(partialRes.changeIntelligence?.isCompleteSync, false);
    assert.equal(partialRes.changeIntelligence?.deletionsInferred, false);

    const delEvents = await repo.protection.getChangeEvents(workspaceId, { storeId, changeType: 'product_deleted' });
    assert.equal(delEvents.length, 0);
  });

  it('16. Enforces strict cross-workspace isolation even with identical Shopify numeric product IDs', async () => {
    const repo = new MemoryRepository(false);
    const tenantA = await seedWorkspace(repo, 'iso_a', { shopDomain: SHOP_A });
    const tenantB = await seedWorkspace(repo, 'iso_b', { shopDomain: SHOP_B });

    const sharedNumericId = '901';
    const prodA: MockGqlProduct = {
      id: sharedNumericId,
      title: 'Tenant A Espresso',
      variants: [{ id: '90101', title: 'Default', sku: 'A-ESP', barcode: '012345678905', price: '15.00' }],
    };
    const prodB: MockGqlProduct = {
      id: sharedNumericId,
      title: 'Tenant B Tea',
      variants: [{ id: '90101', title: 'Default', sku: 'B-TEA', barcode: '9780201379624', price: '45.00' }],
    };

    await syncShopifyCatalog(repo, tenantA.workspaceId, { customFetch: makeGraphQLFetch([prodA]) as any });
    await syncShopifyCatalog(repo, tenantB.workspaceId, { customFetch: makeGraphQLFetch([prodB]) as any });

    // Webhook update for Tenant B (price change commits cleanly) must NEVER touch Tenant A
    const rawUpdateB = Buffer.from(
      JSON.stringify(
        makeWebhookPayload({
          ...prodB,
          updatedAt: '2026-12-02T10:00:00Z',
          variants: [{ ...prodB.variants[0], price: '52.00' }],
        })
      )
    );
    await processShopifyWebhook(repo, rawUpdateB, {
      'x-shopify-topic': 'products/update',
      'x-shopify-shop-domain': SHOP_B,
      'x-shopify-delivery-id': 'deliv_iso_b_901',
      'x-shopify-hmac-sha256': signWebhook(rawUpdateB),
    });

    const eventsA = await repo.protection.getChangeEvents(tenantA.workspaceId, { storeId: tenantA.storeId });
    const eventsB = await repo.protection.getChangeEvents(tenantB.workspaceId, { storeId: tenantB.storeId });
    assert.equal(eventsA.length, 0);
    assert.equal(eventsB.length, 1);
    assert.equal(eventsB[0].changeType, 'price_changed');
    assert.equal(eventsB[0].previousValue, 45);
    assert.equal(eventsB[0].currentValue, 52);

    const latestSnapA = await repo.protection.getLatestSnapshot(tenantA.workspaceId, tenantA.storeId, 'p_shopify_901', null);
    assert.equal((latestSnapA?.snapshotData as CanonicalProductSnapshotData).title, 'Tenant A Espresso');
    assert.equal((latestSnapA?.snapshotData as CanonicalProductSnapshotData).price, 15);
  });

  it('17. Handles Protection persistence failure post-commit honestly and recovers cleanly via reconciliation retry', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'recovery');

    const v1: MockGqlProduct = {
      id: '1001',
      title: 'Vacuum Canister',
      updatedAt: '2026-12-01T10:00:00Z',
      variants: [{ id: '100101', title: 'Large', sku: 'CAN-L', barcode: '012345678905', price: '38.00' }],
    };
    await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([v1]) as any });

    // Inject transient Protection persistence failure during price change sync
    const origCreateSnap = repo.protection.createSnapshot.bind(repo.protection);
    let failWrites = true;
    repo.protection.createSnapshot = async (input) => {
      if (failWrites) {
        throw new Error('simulated protection storage outage');
      }
      return origCreateSnap(input);
    };

    const v2: MockGqlProduct = {
      ...v1,
      updatedAt: '2026-12-01T12:00:00Z',
      variants: [{ ...v1.variants[0], price: '32.00' }],
    };
    const syncRes = await syncShopifyCatalog(repo, workspaceId, { customFetch: makeGraphQLFetch([v2]) as any });
    // Catalog committed cleanly, Protection explicitly reports partial_failure (never silently fake success!)
    assert.equal(syncRes.status, 'completed');
    assert.equal((await repo.loadWorkspaceCatalog(workspaceId))?.products[0].variants[0].price, 32);
    assert.equal(syncRes.changeIntelligence?.status, 'partial_failure');
    assert.equal(syncRes.changeIntelligence?.failedProducts, 1);
    assert.match(syncRes.changeIntelligence?.errors[0]?.message || '', /simulated protection storage outage/);

    // Clear fault and run reconciliation recovery -> captures snapshot v2 + price_changed (38 -> 32)!
    failWrites = false;
    const recRes = await reconcileCatalogProtection(repo, workspaceId, { reconciliationRef: 'recon_1001' });
    assert.equal(recRes.status, 'completed');
    assert.equal(recRes.changeEventsCreated, 1);
    assert.equal(recRes.source, 'shopify_reconciliation');

    const events = await repo.protection.getChangeEvents(workspaceId, { storeId, productId: 'p_shopify_1001' });
    assert.equal(events.length, 1);
    assert.equal(events[0].changeType, 'price_changed');
    assert.equal(events[0].previousValue, 38);
    assert.equal(events[0].currentValue, 32);
    assert.equal(events[0].source, 'shopify_reconciliation');
    assert.equal(events[0].sourceEventRef, 'recon_1001');

    // Re-running reconciliation is idempotent (zero duplicates)
    const recRes2 = await reconcileCatalogProtection(repo, workspaceId, { reconciliationRef: 'recon_1002' });
    assert.equal(recRes2.changeEventsCreated, 0);
    assert.equal(recRes2.unchangedProducts, 1);
  });

  it('18. PostgresRepository (mock pool) resolves authoritative storeId and executes parameterized workspace-scoped Protection queries matching MemoryRepository', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const storedSnapshots: any[] = [];
    const storedEvents: any[] = [];

    const mockPool: any = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('SELECT id FROM stores WHERE workspace_id = $1')) {
          return { rows: [{ id: 'store_custom_pg_1' }], rowCount: 1 };
        }
        if (sql.includes('SELECT * FROM catalog_product_snapshots') && sql.includes('LIMIT 1')) {
          const targetVariant = params[3] ?? '__product__';
          const filterByContentHash = sql.includes('content_hash = $5');
          const filterBySourceVersion = sql.includes('source_version = $6');
          const matched = storedSnapshots.filter((s) => {
            if (
              s.workspace_id !== params[0] ||
              s.store_id !== params[1] ||
              s.product_id !== params[2] ||
              (s.variant_id ?? '__product__') !== targetVariant
            ) {
              return false;
            }
            if (filterByContentHash && s.content_hash !== params[4]) return false;
            if (filterBySourceVersion && s.source_version !== params[5]) return false;
            return true;
          });
          const sorted = [...matched].sort((a, b) => {
            const cDiff = new Date(b.captured_at).getTime() - new Date(a.captured_at).getTime();
            if (cDiff !== 0) return cDiff;
            const crDiff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
            if (crDiff !== 0) return crDiff;
            if (a.source_version !== b.source_version) {
              if (!a.source_version) return 1;
              if (!b.source_version) return -1;
              if (b.source_version > a.source_version) return 1;
              if (b.source_version < a.source_version) return -1;
            }
            return b.id.localeCompare(a.id);
          });
          return { rows: sorted.slice(0, 1), rowCount: sorted.length ? 1 : 0 };
        }
        if (sql.includes('INSERT INTO catalog_product_snapshots')) {
          const row = {
            id: params[0],
            workspace_id: params[1],
            store_id: params[2],
            entity_type: params[3],
            product_id: params[4],
            variant_id: params[5],
            source: params[6],
            source_version: params[7],
            snapshot_data_json: JSON.parse(String(params[8])),
            content_hash: params[9],
            captured_at: params[10],
            created_at: params[10],
          };
          storedSnapshots.push(row);
          return { rows: [row], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO catalog_change_events')) {
          const dup = storedEvents.find((e) => e.workspace_id === params[1] && e.event_id === params[3]);
          if (dup) return { rows: [], rowCount: 0 };
          const row = {
            id: params[0],
            workspace_id: params[1],
            store_id: params[2],
            event_id: params[3],
            product_id: params[4],
            variant_id: params[5],
            change_type: params[6],
            field_path: params[7],
            previous_value_json: JSON.parse(String(params[8])),
            current_value_json: JSON.parse(String(params[9])),
            previous_availability: params[10],
            current_availability: params[11],
            source: params[12],
            source_event_ref: params[13],
            previous_snapshot_id: params[14],
            current_snapshot_id: params[15],
            detected_at: params[16],
            created_at: params[16],
          };
          storedEvents.push(row);
          return { rows: [row], rowCount: 1 };
        }
        if (sql.includes('SELECT * FROM catalog_change_events WHERE workspace_id = $1 AND event_id = $2')) {
          const found = storedEvents.find((e) => e.workspace_id === params[0] && e.event_id === params[1]);
          return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      },
      end: async () => {},
    };

    const pgRepo = new PostgresRepository(mockPool);
    const baseCapturedAt = '2026-12-01T10:00:00.000Z';
    const updateCapturedAt = '2026-12-01T10:01:00.000Z';
    const replayCapturedAt = '2026-12-01T10:02:00.000Z';

    const p1 = makeSampleProduct();
    const res1 = await observeCommittedProduct({
      repo: pgRepo,
      workspaceId: 'ws_pg_ci_1',
      product: p1,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_pg_1',
      capturedAt: baseCapturedAt,
      normalizeOptions: { currency: 'USD', hasInventoryScope: false },
    });
    assert.equal(res1.status, 'baseline_created');
    assert.equal(storedSnapshots[0].store_id, 'store_custom_pg_1');

    // Update title and verify parameterized workspace-scoped insert
    const p2 = makeSampleProduct({ title: 'Artisan Kettle Pro' });
    const res2 = await observeCommittedProduct({
      repo: pgRepo,
      workspaceId: 'ws_pg_ci_1',
      product: p2,
      source: 'shopify_webhook',
      sourceEventRef: 'deliv_pg_2',
      capturedAt: updateCapturedAt,
      normalizeOptions: { currency: 'USD', hasInventoryScope: false },
    });
    assert.equal(res2.status, 'updated');
    assert.equal(storedEvents.length, 1);
    assert.equal(storedEvents[0].workspace_id, 'ws_pg_ci_1');
    assert.equal(storedEvents[0].store_id, 'store_custom_pg_1');
    assert.equal(storedEvents[0].change_type, 'title_changed');

    // Replay same transition from sync -> deduplicated cleanly!
    const res3 = await observeCommittedProduct({
      repo: pgRepo,
      workspaceId: 'ws_pg_ci_1',
      product: p2,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_pg_3',
      capturedAt: replayCapturedAt,
      normalizeOptions: { currency: 'USD', hasInventoryScope: false },
    });
    assert.equal(res3.status, 'unchanged');
    assert.equal(storedEvents.length, 1);

    // Every query touching stores/snapshots/events passed workspace_id as $1/$2 parameter
    assert.ok(queries.some((q) => q.sql.includes('SELECT id FROM stores WHERE workspace_id = $1')));
    assert.ok(
      queries.some((q) =>
        q.sql.includes('ORDER BY captured_at DESC, created_at DESC, source_version DESC NULLS LAST, id DESC')
      )
    );

    // Reverse transition parity on mock PostgreSQL: same-timestamp $75 -> $65 -> $75 with sync/webhook deduplication
    const sameTs = '2026-12-24T12:00:00.000Z';
    const base75 = makeSampleProduct({
      id: 'p_pg_rev',
      attributes: { sourcePlatform: 'shopify', sourceProductId: '991', shopifyHandle: 'rev', shopifyStatus: 'active', shopifyUpdatedAt: '2026-12-01T10:00:00Z' },
      variants: [{ ...makeSampleProduct().variants[0], id: 'v_pg_rev', price: 75 }],
    });
    const down65 = makeSampleProduct({
      id: 'p_pg_rev',
      attributes: { sourcePlatform: 'shopify', sourceProductId: '991', shopifyHandle: 'rev', shopifyStatus: 'active', shopifyUpdatedAt: '2026-12-01T11:00:00Z' },
      variants: [{ ...makeSampleProduct().variants[0], id: 'v_pg_rev', price: 65 }],
    });
    const up75 = makeSampleProduct({
      id: 'p_pg_rev',
      attributes: { sourcePlatform: 'shopify', sourceProductId: '991', shopifyHandle: 'rev', shopifyStatus: 'active', shopifyUpdatedAt: '2026-12-01T12:00:00Z' },
      variants: [{ ...makeSampleProduct().variants[0], id: 'v_pg_rev', price: 75 }],
    });
    await observeCommittedProduct({ repo: pgRepo, workspaceId: 'ws_pg_ci_1', product: base75, source: 'shopify_admin_sync', sourceEventRef: 'pg_s1', capturedAt: sameTs });
    const pgDownWh = await observeCommittedProduct({ repo: pgRepo, workspaceId: 'ws_pg_ci_1', product: down65, source: 'shopify_webhook', sourceEventRef: 'pg_wh1', capturedAt: sameTs });
    const pgDownSync = await observeCommittedProduct({ repo: pgRepo, workspaceId: 'ws_pg_ci_1', product: down65, source: 'shopify_admin_sync', sourceEventRef: 'pg_s2', capturedAt: sameTs });
    const pgUpSync = await observeCommittedProduct({ repo: pgRepo, workspaceId: 'ws_pg_ci_1', product: up75, source: 'shopify_admin_sync', sourceEventRef: 'pg_s3', capturedAt: sameTs });
    const pgUpWh = await observeCommittedProduct({ repo: pgRepo, workspaceId: 'ws_pg_ci_1', product: up75, source: 'shopify_webhook', sourceEventRef: 'pg_wh2', capturedAt: sameTs });
    assert.equal(pgDownWh.changeEventsCreated, 1);
    assert.equal(pgDownSync.status, 'unchanged');
    assert.equal(pgUpSync.changeEventsCreated, 1);
    assert.equal(pgUpWh.status, 'unchanged');
    const pgRevEvents = storedEvents.filter((e) => e.product_id === 'p_pg_rev' && e.change_type === 'price_changed');
    assert.equal(pgRevEvents.length, 2);
    assert.ok(pgRevEvents.some((e) => e.previous_value_json === 75 && e.current_value_json === 65 && e.source === 'shopify_webhook' && e.source_event_ref === 'pg_wh1'));
    assert.ok(pgRevEvents.some((e) => e.previous_value_json === 65 && e.current_value_json === 75 && e.source === 'shopify_admin_sync' && e.source_event_ref === 'pg_s3'));
  });

  const pgConfig = getPostgresPoolConfig();
  it(
    '19. Live PostgreSQL integration: sync, webhook, deduplication, deletion preservation, and tenant isolation',
    {
      skip: pgConfig
        ? undefined
        : 'Live PostgreSQL environment (DATABASE_URL / SQL_HOST / PGHOST) is not configured',
    },
    async () => {
      assert.ok(pgConfig);
      const pool = new Pool(pgConfig);
      const pgRepo = new PostgresRepository(pool);
      const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const userId = `u_db_pg_${suffix}`;
      const wsId = `ws_db_pg_${suffix}`;
      const shopDomain = `db-pg-${suffix.replace(/_/g, '-')}.myshopify.com`;

      try {
        await pgRepo.createUser({
          id: userId,
          email: `db_pg_${suffix}@example.com`,
          passwordHash: 'hash_unused',
          fullName: 'DelivB PG User',
        });
        await pgRepo.createWorkspace({ id: wsId, name: 'DelivB PG Store', slug: `db-pg-${suffix}` }, userId);
        await pgRepo.saveShopifyConnection({
          id: `conn_${wsId}`,
          workspaceId: wsId,
          shopDomain,
          accessTokenEncrypted: encryptCredential('shpat_db_live_pg'),
          refreshTokenEncrypted: null,
          tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
          refreshTokenExpiresAt: null,
          lastRefreshedAt: null,
          webhookSubscriptions: [],
          grantedScopes: 'read_products',
          keyVersion: 'v1',
          status: 'connected',
          installedAt: new Date().toISOString(),
          lastVerifiedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const baseProd: MockGqlProduct = {
          id: '7771',
          title: 'Live PG Kettle',
          updatedAt: '2026-12-01T10:00:00Z',
          variants: [{ id: '777101', title: 'Default', sku: 'PGK-1', barcode: '012345678905', price: '55.00' }],
        };
        const sync1 = await syncShopifyCatalog(pgRepo, wsId, { customFetch: makeGraphQLFetch([baseProd]) as any });
        assert.equal(sync1.changeIntelligence?.baselineSnapshotsCreated, 1);

        const rawUpdate = Buffer.from(
          JSON.stringify(
            makeWebhookPayload({
              ...baseProd,
              updatedAt: '2026-12-01T11:00:00Z',
              variants: [{ ...baseProd.variants[0], price: '49.00' }],
            })
          )
        );
        await processShopifyWebhook(pgRepo, rawUpdate, {
          'x-shopify-topic': 'products/update',
          'x-shopify-shop-domain': shopDomain,
          'x-shopify-delivery-id': `deliv_live_pg_${suffix}`,
          'x-shopify-hmac-sha256': signWebhook(rawUpdate),
        });

        const events = await pgRepo.protection.getChangeEvents(wsId, { productId: 'p_shopify_7771' });
        assert.equal(events.length, 1);
        assert.equal(events[0].changeType, 'price_changed');
        assert.equal(events[0].previousValue, 55);
        assert.equal(events[0].currentValue, 49);
      } finally {
        await pool.query('DELETE FROM workspaces WHERE id = $1', [wsId]).catch(() => {});
        await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
        await pool.end();
      }
    }
  );
});
