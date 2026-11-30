import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ShopifySourceAdapter,
  shopifySourceAdapter,
  shopifyProvenanceToPlatformProvenance,
} from './shopifyAdapter';
import { CatalogAdapterError, toStorageProvenanceRecord } from '../../domain/ingestion/catalogAdapter';
import { MemoryRepository } from '../db/memoryRepository';
import { encryptCredential } from '../security/encryption';
import { ShopifyGraphQLProductNode } from './types';

function makeGraphQLNode(overrides: Partial<ShopifyGraphQLProductNode> = {}): ShopifyGraphQLProductNode {
  return {
    id: 'gid://shopify/Product/9001001',
    title: 'Ceramic Pour-Over Kettle',
    handle: 'ceramic-pour-over-kettle',
    description: 'Hand-glazed stoneware kettle for pour-over brewing.',
    descriptionHtml: '<p>Hand-glazed stoneware kettle for pour-over brewing.</p>',
    vendor: 'Solstice Goods',
    productType: 'Drinkware & Tableware',
    status: 'ACTIVE',
    isGiftCard: false,
    tags: ['tableware'],
    updatedAt: '2026-11-01T10:00:00Z',
    images: { edges: [{ node: { url: 'https://cdn.shopify.com/kettle.jpg', altText: 'Kettle' } }] },
    variants: {
      pageInfo: { hasNextPage: false, endCursor: null },
      edges: [
        {
          node: {
            id: 'gid://shopify/ProductVariant/101',
            sku: 'KTL-01',
            title: 'Default',
            barcode: '0850029381082',
            price: '48.00',
            inventoryQuantity: 12,
            selectedOptions: [],
          },
        },
      ],
    },
    ...overrides,
  };
}

describe('Phase 1 Workstream A — ShopifySourceAdapter Contract & Preservation', () => {
  it('exposes accurate platform capabilities and converts legacy Shopify provenance losslessly', () => {
    assert.ok(shopifySourceAdapter instanceof ShopifySourceAdapter);
    assert.equal(shopifySourceAdapter.platform, 'shopify');
    assert.equal(shopifySourceAdapter.defaultSourceClassification, 'shopify_oauth');
    assert.equal(shopifySourceAdapter.capabilities.supportsOAuth, true);
    assert.equal(shopifySourceAdapter.capabilities.supportsPagination, true);
    assert.equal(shopifySourceAdapter.capabilities.supportsWebhooks, true);
    assert.equal(shopifySourceAdapter.capabilities.supportsWriteBack, true);
    assert.equal(shopifySourceAdapter.capabilities.supportsVariantPagination, true);

    const neutral = shopifyProvenanceToPlatformProvenance({
      workspaceId: 'ws_1',
      productId: 'prod_shopify_9001001',
      shopDomain: 'solstice-test.myshopify.com',
      shopifyProductId: '9001001',
      shopifyGid: 'gid://shopify/Product/9001001',
      isGiftCard: true,
      sourceType: 'shopify_graphql_admin_api',
      shopifyUpdatedAt: '2026-11-01T10:00:00Z',
      verifiedAt: '2026-11-01T10:01:00Z',
    });

    assert.equal(neutral.platform, 'shopify');
    assert.equal(neutral.sourceClassification, 'shopify_oauth');
    assert.equal(neutral.isGiftCard, true);
    assert.equal(neutral.gtinExempt, true);
    assert.equal(neutral.gtinExemptReason, 'Shopify Admin Gift Card');
    assert.equal(neutral.metadata?.shopDomain, 'solstice-test.myshopify.com');
    assert.equal(neutral.metadata?.shopifyGid, 'gid://shopify/Product/9001001');
  });

  it('normalizes GraphQL product nodes and detects gift cards + extraction warnings', () => {
    const giftCardNode = makeGraphQLNode({
      id: 'gid://shopify/Product/9002002',
      title: 'Store Gift Card',
      isGiftCard: true,
      variants: {
        pageInfo: { hasNextPage: true, endCursor: 'cur_v2' },
        edges: [
          {
            node: {
              id: 'gid://shopify/ProductVariant/202',
              sku: '',
              title: '$50',
              barcode: '',
              price: '50.00',
              inventoryQuantity: 99,
              selectedOptions: [],
            },
          },
        ],
      },
    });

    const normalized = shopifySourceAdapter.normalizeRecord(giftCardNode, {
      currency: 'USD',
      storeOrigin: 'solstice-test.myshopify.com',
      acquisitionMethod: 'shopify_admin_graphql',
    });

    assert.equal(normalized.externalId, '9002002');
    assert.equal(normalized.product.sourceClassification, 'shopify_oauth');
    assert.equal(normalized.provenance.isGiftCard, true);
    assert.equal(normalized.provenance.gtinExempt, true);
    assert.ok(normalized.warnings.some((w) => w.code === 'VARIANTS_PAGINATION_INCOMPLETE'));
    assert.ok(normalized.warnings.some((w) => w.code === 'MISSING_VARIANT_SKU'));

    const storageProv = shopifySourceAdapter.getProvenance(normalized, 'ws_norm');
    assert.equal(storageProv.workspaceId, 'ws_norm');
    assert.equal(storageProv.productId, normalized.product.id);
    assert.equal(storageProv.gtinExempt, true);

    const directStorageProv = toStorageProvenanceRecord('ws_norm', normalized.provenance, 'custom_pid');
    assert.equal(directStorageProv.productId, 'custom_pid');
  });

  it('throws non-retryable MALFORMED_PAYLOAD CatalogAdapterError on invalid GraphQL node', () => {
    assert.throws(
      () => shopifySourceAdapter.normalizeRecord({} as ShopifyGraphQLProductNode),
      (err: any) =>
        err instanceof CatalogAdapterError &&
        err.platform === 'shopify' &&
        err.code === 'MALFORMED_PAYLOAD' &&
        err.retryable === false
    );
  });

  it('validateConnection and fetchCatalogBatch handle connected and disconnected stores cleanly', async () => {
    const prevEncKey = process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY;
    const testKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = testKey;

    try {
      const repo = new MemoryRepository();
      await repo.createUser({
        id: 'user_1',
        email: 'adapter1@example.com',
        passwordHash: 'hash_unused',
        fullName: 'Adapter Test User',
      });
      const { workspace } = await repo.createWorkspace(
        { id: 'ws_adapter_1', name: 'Adapter Shop', slug: 'adapter-shop' },
        'user_1'
      );

      const disconnected = await shopifySourceAdapter.validateConnection({
        repo,
        workspaceId: workspace.id,
      });
      assert.equal(disconnected.connected, false);
      assert.equal(disconnected.platform, 'shopify');

      await assert.rejects(
        () =>
          shopifySourceAdapter.fetchCatalogBatch(
            { repo, workspaceId: workspace.id },
            { workspaceId: workspace.id }
          ),
        (err: any) => err instanceof CatalogAdapterError && err.code === 'AUTH_FAILED'
      );

      const nowIso = new Date().toISOString();
      const enc = encryptCredential('shpat_adapter_test_token_123456', testKey);
      await repo.saveShopifyConnection({
        id: 'sconn_1',
        workspaceId: workspace.id,
        shopDomain: 'adapter-test.myshopify.com',
        accessTokenEncrypted: enc,
        grantedScopes: 'read_products',
        keyVersion: 'v1',
        status: 'connected',
        installedAt: nowIso,
        lastVerifiedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

    const mockFetch = async (_url: string, init?: RequestInit) => {
      const bodyStr = String(init?.body || '');
      if (bodyStr.includes('shop {')) {
        return new Response(
          JSON.stringify({
            data: {
              shop: {
                name: 'Adapter Test Store',
                myshopifyDomain: 'adapter-test.myshopify.com',
                currencyCode: 'USD',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            products: {
              pageInfo: { hasNextPage: true, endCursor: 'cursor_page_2' },
              edges: [
                { node: makeGraphQLNode() },
              ],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const validated = await shopifySourceAdapter.validateConnection({
      repo,
      workspaceId: workspace.id,
      customFetch: mockFetch as any,
    });
    assert.equal(validated.connected, true);
    assert.equal(validated.storeName, 'Adapter Test Store');
    assert.equal(validated.storeCurrency, 'USD');

      const batch = await shopifySourceAdapter.fetchCatalogBatch(
        { repo, workspaceId: workspace.id, customFetch: mockFetch as any },
        { workspaceId: workspace.id, limit: 1 }
      );
      assert.equal(batch.platform, 'shopify');
      assert.equal(batch.records.length, 1);
      assert.equal(batch.hasMore, true);
      assert.equal(batch.nextCursor, 'cursor_page_2');
      assert.equal(batch.isComplete, false);
      assert.ok(batch.completenessReason?.includes('nextCursor'));
    } finally {
      if (prevEncKey === undefined) {
        delete process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY;
      } else {
        process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = prevEncKey;
      }
    }
  });
});
