import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Product } from '../../types';
import type { CatalogChangeEventRecord } from '../../domain/protection/changeEventTypes';
import {
  detectCriticalProductDataRisks,
  detectRisksFromChangeEvents,
  ProtectionStoreError,
} from '../../domain/protection';
import type { TrustedGtinVerificationContext } from '../../domain/audit/categoryApplicability';
import { MemoryRepository } from '../db/memoryRepository';
import { PostgresRepository } from '../db/postgresRepository';
import { ProtectionMemoryStore } from '../db/protectionMemoryStore';
import { encryptCredential } from '../security/encryption';
import { processShopifyWebhook } from '../shopify/webhookService';
import {
  observeCommittedCatalogBatch,
  observeCommittedProduct,
  observeCommittedProductDeletion,
  sha256Hex,
} from './catalogChangeService';
import { evaluateAndPersistRisksForChangeEvents } from './riskDetectionService';

const VALID_GTIN_A = '012345678905'; // valid UPC-A (GTIN-12)
const VALID_GTIN_B = '4006381333931'; // valid EAN-13 (GTIN-13)
const INVALID_GTIN = '012345678909'; // invalid check digit

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 'prod_risk_100',
    title: 'Ceramic Pour-Over Kettle',
    brand: 'Northstar Goods',
    category: 'Kitchen & Dining',
    description: 'Precision gooseneck electric kettle designed for daily pour-over coffee brewing.',
    image: 'https://cdn.example.com/kettle.jpg',
    status: 'active',
    completenessScore: 95,
    evidenceCoverageScore: 0,
    externalDiscoveryStatus: 'observed_in_sample',
    sourceClassification: 'shopify_oauth',
    attributes: {
      sourceProductId: '100',
      shopifyHandle: 'ceramic-pour-over-kettle',
      shopifyUpdatedAt: '2026-12-01T10:00:00Z',
      canonicalProductUrl: 'https://tenant-a.myshopify.com/products/ceramic-pour-over-kettle',
    },
    variants: [
      {
        id: 'var_100_a',
        sku: 'KET-BLK-01',
        title: 'Matte Black',
        barcode: VALID_GTIN_A,
        price: 100,
        inventoryCount: 15,
        attributes: { compareAtPrice: '120.00' },
      },
    ],
    offers: [],
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

function makeChangeEvent(overrides: Partial<CatalogChangeEventRecord> = {}): CatalogChangeEventRecord {
  return {
    id: 'chg_row_1',
    workspaceId: 'ws_a',
    storeId: 'store_ws_a',
    eventId: 'evt_1',
    productId: 'prod_risk_100',
    variantId: 'var_100_a',
    changeType: 'price_changed',
    fieldPath: 'variants.var_100_a.price',
    previousValue: 100,
    currentValue: 140,
    previousAvailability: 'present',
    currentAvailability: 'present',
    source: 'shopify_webhook',
    sourceEventRef: 'wh_deliv_1',
    previousSnapshotId: 'snap_before_1',
    currentSnapshotId: 'snap_after_1',
    detectedAt: '2026-12-01T11:00:00.000Z',
    createdAt: '2026-12-01T11:00:00.000Z',
    ...overrides,
  };
}

function signWebhook(body: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(body, 'utf8').digest('base64');
}

describe('Deliverable C — Commerce Risk Detection Engine', () => {
  const TEST_ENCRYPTION_KEY = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  const TEST_API_KEY = 'delivc_shopify_api_key';
  const TEST_API_SECRET = 'delivc_shopify_api_secret';
  const SHOP_A = 'risk-alpha.myshopify.com';
  const originalEnv = { ...process.env };

  before(() => {
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    process.env.SHOPIFY_API_KEY = TEST_API_KEY;
    process.env.SHOPIFY_API_SECRET = TEST_API_SECRET;
    process.env.SHOPIFY_APP_URL = 'https://delivc-app.example.com';
  });

  after(() => {
    process.env = originalEnv;
  });

  async function seedWorkspace(repo: MemoryRepository, suffix: string, shopDomain = SHOP_A) {
    const userId = `u_rc_${suffix}`;
    const workspaceId = `ws_rc_${suffix}`;
    const storeId = `store_${workspaceId}`;
    const nowIso = new Date().toISOString();

    await repo.createUser({
      id: userId,
      email: `rc_${suffix}@example.com`,
      passwordHash: 'hash_unused',
      fullName: 'DelivC Merchant',
    });
    await repo.createWorkspace(
      { id: workspaceId, name: `DelivC Store ${suffix}`, slug: `rc-store-${suffix}` },
      userId
    );
    await repo.saveStoreProfile(workspaceId, {
      name: `DelivC Store ${suffix}`,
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
      tier: 'Growth',
      connectors: [],
    });
    await repo.saveShopifyConnection({
      id: `conn_${workspaceId}`,
      workspaceId,
      shopDomain,
      accessTokenEncrypted: encryptCredential('shpat_delivc_token'),
      refreshTokenEncrypted: null,
      tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      refreshTokenExpiresAt: null,
      lastRefreshedAt: null,
      webhookSubscriptions: [],
      grantedScopes: 'read_products,read_inventory',
      keyVersion: 'v1',
      status: 'connected',
      installedAt: nowIso,
      lastVerifiedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    return { userId, workspaceId, storeId, shopDomain };
  }

  it('1. Detects abnormal price increase risks deterministically with before/after evidence', () => {
    const mediumUp = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [makeChangeEvent({ eventId: 'evt_up_15', previousValue: 100, currentValue: 118 })],
      hashFn: sha256Hex,
    });
    assert.equal(mediumUp.length, 1);
    assert.equal(mediumUp[0].issueType, 'product_price_mismatch');
    assert.equal(mediumUp[0].ruleCode, 'PRICE_CHANGE_SIGNIFICANT');
    assert.equal(mediumUp[0].severity, 'medium');
    assert.match(mediumUp[0].priorityReason, /100\.00 -> 118\.00/);
    assert.ok(mediumUp[0].evidenceReferences.some((e) => e.referenceType === 'change_event' && e.referenceId === 'evt_up_15'));

    const highUp = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [makeChangeEvent({ eventId: 'evt_up_35', previousValue: 100, currentValue: 135 })],
      hashFn: sha256Hex,
    });
    assert.equal(highUp.length, 1);
    assert.equal(highUp[0].ruleCode, 'PRICE_INCREASE_HIGH');
    assert.equal(highUp[0].severity, 'high');

    const critUp = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [makeChangeEvent({ eventId: 'evt_up_120', previousValue: 100, currentValue: 220 })],
      hashFn: sha256Hex,
    });
    assert.equal(critUp.length, 1);
    assert.equal(critUp[0].ruleCode, 'PRICE_INCREASE_CRITICAL');
    assert.equal(critUp[0].severity, 'critical');

    // Small / unchanged / null-to-null / unavailable scope produce NO risk
    const benign = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [
        makeChangeEvent({ eventId: 'evt_small', previousValue: 100, currentValue: 105 }),
        makeChangeEvent({ eventId: 'evt_same', previousValue: 100, currentValue: 100 }),
        makeChangeEvent({ eventId: 'evt_null', previousValue: null, currentValue: null, previousAvailability: 'missing', currentAvailability: 'null_value' }),
        makeChangeEvent({ eventId: 'evt_unavail', previousValue: 100, currentValue: 500, currentAvailability: 'unavailable_scope' }),
      ],
      hashFn: sha256Hex,
    });
    assert.equal(benign.length, 0);
  });

  it('2. Detects abnormal price decrease risks (drop to zero, critical drop, high drop, removed price)', () => {
    const dropZero = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [makeChangeEvent({ eventId: 'evt_zero', previousValue: 100, currentValue: 0 })],
      hashFn: sha256Hex,
    });
    assert.equal(dropZero.length, 1);
    assert.equal(dropZero[0].ruleCode, 'PRICE_DROP_TO_ZERO');
    assert.equal(dropZero[0].severity, 'critical');
    assert.equal(dropZero[0].priorityScore, 95);

    const dropCrit = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [makeChangeEvent({ eventId: 'evt_dn_60', previousValue: 100, currentValue: 40 })],
      hashFn: sha256Hex,
    });
    assert.equal(dropCrit.length, 1);
    assert.equal(dropCrit[0].ruleCode, 'PRICE_DECREASE_CRITICAL');
    assert.equal(dropCrit[0].severity, 'critical');

    const dropHigh = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [makeChangeEvent({ eventId: 'evt_dn_25', previousValue: 100, currentValue: 75 })],
      hashFn: sha256Hex,
    });
    assert.equal(dropHigh.length, 1);
    assert.equal(dropHigh[0].ruleCode, 'PRICE_DECREASE_HIGH');
    assert.equal(dropHigh[0].severity, 'high');

    const priceRemoved = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [
        makeChangeEvent({
          eventId: 'evt_price_rm',
          previousValue: 100,
          currentValue: null,
          previousAvailability: 'present',
          currentAvailability: 'null_value',
        }),
      ],
      hashFn: sha256Hex,
    });
    assert.equal(priceRemoved.length, 1);
    assert.equal(priceRemoved[0].ruleCode, 'PRICE_REMOVED');
    assert.equal(priceRemoved[0].severity, 'high');
  });

  it('3. Detects variant-level price changes with variantId and snapshot evidence via observeCommittedProduct', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'var_price');

    const base = makeProduct({
      variants: [
        { id: 'v_small', sku: 'KET-SM', title: 'Small', barcode: VALID_GTIN_A, price: 80, inventoryCount: 10, attributes: {} },
        { id: 'v_large', sku: 'KET-LG', title: 'Large', barcode: VALID_GTIN_B, price: 120, inventoryCount: 8, attributes: {} },
      ],
    });
    await observeCommittedProduct({
      repo,
      workspaceId,
      storeId,
      product: base,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_1',
      capturedAt: '2026-12-01T10:00:00.000Z',
    });

    const updated = makeProduct({
      attributes: { ...base.attributes, shopifyUpdatedAt: '2026-12-01T11:00:00Z' },
      variants: [
        base.variants[0],
        { ...base.variants[1], price: 60 }, // -50% drop on variant v_large only
      ],
    });
    const res = await observeCommittedProduct({
      repo,
      workspaceId,
      storeId,
      product: updated,
      source: 'shopify_webhook',
      sourceEventRef: 'wh_var_drop',
      capturedAt: '2026-12-01T11:00:00.000Z',
    });

    assert.equal(res.status, 'updated');
    const issues = await repo.protection.getRiskIssues(workspaceId, { issueType: 'product_price_mismatch' });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].variantId, 'v_large');
    assert.equal(issues[0].severity, 'critical');
    assert.equal(issues[0].financialImpact.status, 'not_measured');
    assert.equal(issues[0].financialImpact.amountMinorUnits, null);
    assert.ok(issues[0].evidenceReferences.some((r) => r.referenceType === 'change_event'));
    assert.ok(issues[0].evidenceReferences.some((r) => r.referenceType === 'snapshot'));
  });

  it('4. Detects explicit committed product deletion while preserving last-known snapshot evidence', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'del_prod');

    const base = makeProduct();
    await observeCommittedProduct({
      repo,
      workspaceId,
      storeId,
      product: base,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_before_del',
      capturedAt: '2026-12-01T10:00:00.000Z',
    });

    const delRes = await observeCommittedProductDeletion({
      repo,
      workspaceId,
      storeId,
      productId: base.id,
      deletedProduct: base,
      source: 'shopify_webhook',
      sourceEventRef: 'wh_del_1',
      capturedAt: '2026-12-01T12:00:00.000Z',
    });

    assert.equal(delRes.status, 'deleted');
    const issues = await repo.protection.getRiskIssues(workspaceId, { issueType: 'product_availability_mismatch' });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].productId, base.id);
    assert.equal(issues[0].severity, 'critical');
    assert.ok(issues[0].evidenceReferences.some((r) => r.referenceType === 'change_event'));
    assert.ok(issues[0].evidenceReferences.some((r) => r.referenceType === 'snapshot' && r.referenceId === delRes.previousSnapshotId));
  });

  it('5. Detects product deactivation (active -> draft/archived) and ignores reactivation (draft -> active)', () => {
    const results = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [
        makeChangeEvent({
          eventId: 'evt_to_draft',
          variantId: null,
          changeType: 'product_status_changed',
          fieldPath: 'status',
          previousValue: 'active',
          currentValue: 'draft',
        }),
        makeChangeEvent({
          eventId: 'evt_to_archived',
          variantId: null,
          changeType: 'product_status_changed',
          fieldPath: 'status',
          previousValue: 'active',
          currentValue: 'archived',
        }),
        makeChangeEvent({
          eventId: 'evt_reactivate',
          variantId: null,
          changeType: 'product_status_changed',
          fieldPath: 'status',
          previousValue: 'draft',
          currentValue: 'active',
        }),
        makeChangeEvent({
          eventId: 'evt_null_status',
          variantId: null,
          changeType: 'product_status_changed',
          fieldPath: 'status',
          previousValue: null,
          currentValue: 'draft',
          previousAvailability: 'missing',
        }),
      ],
      hashFn: sha256Hex,
    });

    assert.equal(results.length, 2);
    assert.ok(results.every((r) => r.ruleCode === 'PRODUCT_DEACTIVATED'));
    assert.ok(results.every((r) => r.issueType === 'product_availability_mismatch'));
    assert.equal(results.find((r) => r.priorityReason.includes('archived'))?.priorityScore, 85);
    assert.equal(results.find((r) => r.priorityReason.includes('draft'))?.priorityScore, 78);
  });

  it('6. Detects variant deletion and genuine out_of_stock availability transition', () => {
    const results = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [
        makeChangeEvent({
          eventId: 'evt_var_del',
          changeType: 'variant_deleted',
          fieldPath: 'variants.var_100_a',
          previousValue: { variantId: 'var_100_a' },
          currentValue: null,
          previousAvailability: 'present',
          currentAvailability: 'missing',
        }),
        makeChangeEvent({
          eventId: 'evt_oos',
          changeType: 'product_availability_changed',
          fieldPath: 'variants.var_100_a.availability',
          previousValue: 'in_stock',
          currentValue: 'out_of_stock',
          previousAvailability: 'present',
          currentAvailability: 'present',
        }),
        makeChangeEvent({
          eventId: 'evt_oos_unavail_scope',
          changeType: 'product_availability_changed',
          fieldPath: 'variants.var_100_a.availability',
          previousValue: 'in_stock',
          currentValue: 'out_of_stock',
          previousAvailability: 'unavailable_scope',
          currentAvailability: 'present',
        }),
      ],
      hashFn: sha256Hex,
    });

    assert.equal(results.length, 2);
    assert.ok(results.some((r) => r.ruleCode === 'VARIANT_DELETED' && r.severity === 'high'));
    assert.ok(results.some((r) => r.ruleCode === 'VARIANT_UNAVAILABLE' && r.severity === 'high'));
  });

  it('7. Detects SKU change and SKU removal while ignoring first-time SKU addition from null/missing', () => {
    const results = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [
        makeChangeEvent({
          eventId: 'evt_sku_chg',
          changeType: 'sku_changed',
          fieldPath: 'variants.var_100_a.sku',
          previousValue: 'OLD-SKU-1',
          currentValue: 'NEW-SKU-2',
        }),
        makeChangeEvent({
          eventId: 'evt_sku_rm',
          changeType: 'sku_changed',
          fieldPath: 'variants.var_100_a.sku',
          previousValue: 'OLD-SKU-1',
          currentValue: null,
          currentAvailability: 'null_value',
        }),
        makeChangeEvent({
          eventId: 'evt_sku_added',
          changeType: 'sku_changed',
          fieldPath: 'variants.var_100_a.sku',
          previousValue: null,
          currentValue: 'FIRST-SKU',
          previousAvailability: 'missing',
        }),
        makeChangeEvent({
          eventId: 'evt_sku_unchanged',
          changeType: 'sku_changed',
          fieldPath: 'variants.var_100_a.sku',
          previousValue: 'SAME',
          currentValue: 'SAME',
        }),
      ],
      hashFn: sha256Hex,
    });

    assert.equal(results.length, 2);
    assert.ok(results.some((r) => r.ruleCode === 'SKU_CHANGED' && r.severity === 'medium' && r.issueType === 'invalid_product_identifiers'));
    assert.ok(results.some((r) => r.ruleCode === 'SKU_REMOVED' && r.severity === 'high' && r.issueType === 'invalid_product_identifiers'));
  });

  it('8. Detects GTIN change, invalid GTIN replacement, and GTIN removal while ignoring valid first-time addition', () => {
    const results = detectRisksFromChangeEvents({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      events: [
        makeChangeEvent({
          eventId: 'evt_gtin_valid_change',
          changeType: 'gtin_changed',
          fieldPath: 'variants.var_100_a.barcode',
          previousValue: VALID_GTIN_A,
          currentValue: VALID_GTIN_B,
        }),
        makeChangeEvent({
          eventId: 'evt_gtin_invalid_change',
          changeType: 'gtin_changed',
          fieldPath: 'variants.var_100_a.barcode',
          previousValue: VALID_GTIN_A,
          currentValue: INVALID_GTIN,
        }),
        makeChangeEvent({
          eventId: 'evt_gtin_removed',
          changeType: 'gtin_changed',
          fieldPath: 'variants.var_100_a.barcode',
          previousValue: VALID_GTIN_A,
          currentValue: null,
          currentAvailability: 'missing',
        }),
        makeChangeEvent({
          eventId: 'evt_gtin_first_valid',
          changeType: 'gtin_changed',
          fieldPath: 'variants.var_100_a.barcode',
          previousValue: null,
          currentValue: VALID_GTIN_A,
          previousAvailability: 'missing',
        }),
        makeChangeEvent({
          eventId: 'evt_gtin_first_invalid',
          changeType: 'gtin_changed',
          fieldPath: 'variants.var_100_a.barcode',
          previousValue: null,
          currentValue: INVALID_GTIN,
          previousAvailability: 'missing',
        }),
      ],
      hashFn: sha256Hex,
    });

    assert.equal(results.length, 4);
    assert.ok(results.some((r) => r.ruleCode === 'GTIN_CHANGED'));
    assert.ok(results.some((r) => r.ruleCode === 'GTIN_CHANGED_INVALID' && r.priorityScore === 86));
    assert.ok(results.some((r) => r.ruleCode === 'GTIN_REMOVED'));
    assert.ok(results.some((r) => r.ruleCode === 'GTIN_INVALID_FORMAT'));
  });

  it('9. Detects missing critical product fields (title, description, image, category, sku)', () => {
    const incomplete = makeProduct({
      id: 'prod_incomplete',
      title: 'Untitled Product',
      description: 'Short',
      image: '   ',
      category: 'General Merchandise',
      variants: [
        {
          id: 'v_inc_1',
          sku: '',
          title: 'Default',
          barcode: VALID_GTIN_A,
          price: 25,
          inventoryCount: 5,
          attributes: {},
        },
      ],
    });

    const risks = detectCriticalProductDataRisks({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      product: incomplete,
      hashFn: sha256Hex,
    });

    const rules = new Set(risks.map((r) => r.ruleCode));
    assert.equal(rules.has('MISSING_TITLE'), true);
    assert.equal(rules.has('MISSING_DESCRIPTION'), true);
    assert.equal(rules.has('MISSING_IMAGE'), true);
    assert.equal(rules.has('MISSING_CATEGORY'), true);
    assert.equal(rules.has('MISSING_SKU'), true);
    assert.equal(rules.has('MISSING_GTIN'), false);
    assert.ok(risks.every((r) => r.issueType === 'missing_product_data'));

    // Fields marked unavailable_scope must NOT be flagged as missing
    const scoped = detectCriticalProductDataRisks({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      product: incomplete,
      normalizeOptions: {
        fieldAvailability: {
          image: 'unavailable_scope',
          description: 'unavailable_source',
        },
      },
      hashFn: sha256Hex,
    });
    assert.equal(scoped.some((r) => r.ruleCode === 'MISSING_IMAGE'), false);
    assert.equal(scoped.some((r) => r.ruleCode === 'MISSING_DESCRIPTION'), false);
  });

  it('10. Respects Category Applicability Rules for GTIN (exemptions, digital goods, unknown category, declared absence)', () => {
    // a) Verified Shopify Gift Card -> NO missing GTIN risk
    const giftCard = makeProduct({
      id: 'prod_gc',
      title: 'Store Gift Card $50',
      category: 'Gift Cards',
      attributes: { sourceProductId: '777', shopifyGid: 'gid://shopify/Product/777' },
      variants: [{ id: 'v_gc', sku: 'GC-50', title: '$50', barcode: '', price: 50, attributes: {} }],
    });
    const trustedCtx: TrustedGtinVerificationContext = {
      workspaceId: 'ws_a',
      verifiedGiftCardByProductId: new Map([
        [
          'prod_gc',
          {
            shopDomain: SHOP_A,
            shopifyProductId: '777',
            shopifyGid: 'gid://shopify/Product/777',
            isGiftCard: true,
            sourceType: 'shopify_graphql_admin_api',
            verifiedAt: '2026-12-01T10:00:00.000Z',
          },
        ],
      ]),
    };
    const gcRisks = detectCriticalProductDataRisks({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      product: giftCard,
      trustedGtinContext: trustedCtx,
      hashFn: sha256Hex,
    });
    assert.equal(gcRisks.some((r) => r.ruleCode === 'MISSING_GTIN'), false);

    // b) Digital goods category -> NO missing GTIN risk
    const digital = makeProduct({
      id: 'prod_dig',
      title: 'Minimalist Budget Template',
      category: 'Digital Goods',
      variants: [{ id: 'v_dig', sku: 'DIG-01', title: 'PDF', barcode: '', price: 19, attributes: {} }],
    });
    assert.equal(
      detectCriticalProductDataRisks({ workspaceId: 'ws_a', storeId: 'store_ws_a', product: digital, hashFn: sha256Hex }).some(
        (r) => r.ruleCode === 'MISSING_GTIN'
      ),
      false
    );

    // c) Unmapped/unknown category -> MUST NOT force GTIN without category applicability basis
    const unknownCat = makeProduct({
      id: 'prod_unk',
      title: 'Bespoke Workshop Voucher',
      category: 'Custom Artisan Experiences',
      variants: [{ id: 'v_unk', sku: 'EXP-01', title: 'Standard', barcode: '', price: 120, attributes: {} }],
    });
    assert.equal(
      detectCriticalProductDataRisks({ workspaceId: 'ws_a', storeId: 'store_ws_a', product: unknownCat, hashFn: sha256Hex }).some(
        (r) => r.ruleCode === 'MISSING_GTIN'
      ),
      false
    );

    // d) Merchant explicitly declared identifier absence -> NO missing GTIN risk
    const declaredAbsent = makeProduct({
      id: 'prod_decl',
      category: 'Apparel',
      attributes: { identifierExists: 'no' },
      variants: [{ id: 'v_decl', sku: 'APP-01', title: 'L', barcode: '', price: 45, attributes: {} }],
    });
    assert.equal(
      detectCriticalProductDataRisks({ workspaceId: 'ws_a', storeId: 'store_ws_a', product: declaredAbsent, hashFn: sha256Hex }).some(
        (r) => r.ruleCode === 'MISSING_GTIN'
      ),
      false
    );

    // e) Known physical retail category without barcode & without exemption -> flags MISSING_GTIN
    const electronics = makeProduct({
      id: 'prod_elec',
      title: 'Wireless Noise-Canceling Headphones',
      category: 'Electronics',
      variants: [{ id: 'v_elec', sku: 'ELC-01', title: 'Black', barcode: '', price: 199, attributes: {} }],
    });
    const elecRisks = detectCriticalProductDataRisks({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      product: electronics,
      hashFn: sha256Hex,
    });
    assert.equal(elecRisks.some((r) => r.ruleCode === 'MISSING_GTIN'), true);

    // f) Invalid GTIN format -> flagged regardless of category
    const badGtin = makeProduct({
      id: 'prod_bad_gtin',
      category: 'Custom Artisan Experiences',
      variants: [{ id: 'v_bad', sku: 'EXP-02', title: 'Default', barcode: INVALID_GTIN, price: 40, attributes: {} }],
    });
    const badRisks = detectCriticalProductDataRisks({
      workspaceId: 'ws_a',
      storeId: 'store_ws_a',
      product: badGtin,
      hashFn: sha256Hex,
    });
    assert.equal(badRisks.some((r) => r.ruleCode === 'GTIN_INVALID_FORMAT' && r.issueType === 'invalid_product_identifiers'), true);
  });

  it('11. Partial sync MUST NOT create false product_deleted or variant_deleted risk issues', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'partial_sync');

    const p1 = makeProduct({ id: 'p_keep' });
    const p2 = makeProduct({ id: 'p_unseen_in_partial', title: 'Secondary Kettle' });

    await observeCommittedCatalogBatch({
      repo,
      workspaceId,
      products: [p1, p2],
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_full_1',
      isCompleteSync: true,
    });

    // Partial sync returns only p1 (p2 is absent because batch is incomplete)
    const partialRes = await observeCommittedCatalogBatch({
      repo,
      workspaceId,
      products: [p1],
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_partial_2',
      isCompleteSync: false,
    });

    assert.equal(partialRes.deletionsInferred, false);
    const issues = await repo.protection.getRiskIssues(workspaceId, { issueType: 'product_availability_mismatch' });
    assert.equal(issues.length, 0);

    // Even direct engine evaluation rejects deletion events marked partial or inferred
    const suppressed = detectRisksFromChangeEvents({
      workspaceId,
      storeId,
      events: [
        makeChangeEvent({
          workspaceId,
          storeId,
          eventId: 'evt_fake_del',
          productId: p2.id,
          variantId: null,
          changeType: 'product_deleted',
          previousValue: { title: p2.title },
          currentValue: null,
          source: 'shopify_admin_sync',
        }),
      ],
      syncContext: { isPartialSync: true, deletionsInferred: false },
      hashFn: sha256Hex,
    });
    assert.equal(suppressed.length, 0);
  });

  it('12. Duplicate events (webhook replay, webhook -> sync, reconciliation) MUST NOT create duplicate risk issues', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'dedup_evt');

    const base = makeProduct({ variants: [{ ...makeProduct().variants[0], price: 100 }] });
    await observeCommittedProduct({
      repo,
      workspaceId,
      storeId,
      product: base,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_init',
      capturedAt: '2026-12-01T10:00:00.000Z',
    });

    const dropped = makeProduct({
      attributes: { ...base.attributes, shopifyUpdatedAt: '2026-12-01T11:00:00Z' },
      variants: [{ ...base.variants[0], price: 45 }],
    });

    await observeCommittedProduct({
      repo,
      workspaceId,
      storeId,
      product: dropped,
      source: 'shopify_webhook',
      sourceEventRef: 'wh_1',
      capturedAt: '2026-12-01T11:00:00.000Z',
    });
    // Replay via webhook and sync
    await observeCommittedProduct({
      repo,
      workspaceId,
      storeId,
      product: dropped,
      source: 'shopify_webhook',
      sourceEventRef: 'wh_1_retry',
      capturedAt: '2026-12-01T11:05:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId,
      storeId,
      product: dropped,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_replay',
      capturedAt: '2026-12-01T11:10:00.000Z',
    });

    const priceIssues = await repo.protection.getRiskIssues(workspaceId, { issueType: 'product_price_mismatch' });
    assert.equal(priceIssues.length, 1);

    // Direct replay of same event record is also deduplicated
    const storedEvents = await repo.protection.getChangeEvents(workspaceId, { changeType: 'price_changed' });
    assert.equal(storedEvents.length, 1);
    const replaySummary = await evaluateAndPersistRisksForChangeEvents({
      repo,
      workspaceId,
      storeId,
      events: storedEvents,
    });
    assert.equal(replaySummary.issuesCreated, 0);
    assert.equal(replaySummary.issuesDeduplicated, 1);
  });

  it('13. Genuinely new events MUST NOT be deduplicated against prior distinct transitions', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, storeId } = await seedWorkspace(repo, 'new_evt');

    const v1 = makeProduct({ variants: [{ ...makeProduct().variants[0], price: 100 }] });
    const v2 = makeProduct({
      attributes: { ...v1.attributes, shopifyUpdatedAt: '2026-12-01T11:00:00Z' },
      variants: [{ ...v1.variants[0], price: 70 }], // -30% high
    });
    const v3 = makeProduct({
      attributes: { ...v1.attributes, shopifyUpdatedAt: '2026-12-01T12:00:00Z' },
      variants: [{ ...v1.variants[0], price: 30 }], // -57.14% critical
    });

    await observeCommittedProduct({ repo, workspaceId, storeId, product: v1, source: 'shopify_admin_sync', sourceEventRef: 's1' });
    await observeCommittedProduct({ repo, workspaceId, storeId, product: v2, source: 'shopify_webhook', sourceEventRef: 'w2' });
    await observeCommittedProduct({ repo, workspaceId, storeId, product: v3, source: 'shopify_webhook', sourceEventRef: 'w3' });

    const priceIssues = await repo.protection.getRiskIssues(workspaceId, { issueType: 'product_price_mismatch' });
    assert.equal(priceIssues.length, 2);
    assert.ok(priceIssues.some((i) => i.severity === 'high' && i.priorityReason.includes('100.00 -> 70.00')));
    assert.ok(priceIssues.some((i) => i.severity === 'critical' && i.priorityReason.includes('70.00 -> 30.00')));
  });

  it('14. Enforces strict tenant isolation even with identical product IDs and dedup seeds', async () => {
    const repo = new MemoryRepository(false);
    const a = await seedWorkspace(repo, 'iso_a', 'iso-a.myshopify.com');
    const b = await seedWorkspace(repo, 'iso_b', 'iso-b.myshopify.com');

    const sharedProdId = 'prod_shared_numeric_999';
    const baseA = makeProduct({ id: sharedProdId, variants: [{ ...makeProduct().variants[0], id: 'v_shared', price: 100 }] });
    const dropA = makeProduct({
      id: sharedProdId,
      attributes: { ...baseA.attributes, shopifyUpdatedAt: '2026-12-01T11:00:00Z' },
      variants: [{ ...baseA.variants[0], price: 20 }],
    });
    const baseB = makeProduct({ id: sharedProdId, variants: [{ ...makeProduct().variants[0], id: 'v_shared', price: 100 }] });
    const dropB = makeProduct({
      id: sharedProdId,
      attributes: { ...baseB.attributes, shopifyUpdatedAt: '2026-12-01T11:00:00Z' },
      variants: [{ ...baseB.variants[0], price: 20 }],
    });

    await observeCommittedProduct({ repo, workspaceId: a.workspaceId, storeId: a.storeId, product: baseA, source: 'shopify_admin_sync', sourceEventRef: 'sa1' });
    await observeCommittedProduct({ repo, workspaceId: a.workspaceId, storeId: a.storeId, product: dropA, source: 'shopify_webhook', sourceEventRef: 'wa1' });
    await observeCommittedProduct({ repo, workspaceId: b.workspaceId, storeId: b.storeId, product: baseB, source: 'shopify_admin_sync', sourceEventRef: 'sb1' });
    await observeCommittedProduct({ repo, workspaceId: b.workspaceId, storeId: b.storeId, product: dropB, source: 'shopify_webhook', sourceEventRef: 'wb1' });

    const issuesA = await repo.protection.getRiskIssues(a.workspaceId);
    const issuesB = await repo.protection.getRiskIssues(b.workspaceId);
    assert.equal(issuesA.length, 1);
    assert.equal(issuesB.length, 1);
    assert.notEqual(issuesA[0].id, issuesB[0].id);
    assert.notEqual(issuesA[0].dedupKey, issuesB[0].dedupKey);
    assert.equal(await repo.protection.getRiskIssueById(a.workspaceId, issuesB[0].id), null);

    await assert.rejects(
      () => repo.protection.updateRiskIssueStatus(a.workspaceId, issuesB[0].id, 'acknowledged'),
      (err: unknown) => err instanceof ProtectionStoreError && err.code === 'RECORD_NOT_FOUND'
    );
  });

  it('15. MemoryStore and PostgresStore (mock parameterized pool) behave consistently for risk detection & dedup', async () => {
    const memStore = new ProtectionMemoryStore();
    const pgRows: any[] = [];
    const pgCalls: Array<{ sql: string; params?: unknown[] }> = [];
    const mockPool: any = {
      query: async (sql: string, params: unknown[] = []) => {
        pgCalls.push({ sql, params });
        if (sql.includes('SELECT id FROM stores WHERE workspace_id = $1')) {
          return { rows: [{ id: 'store_ws_cons' }], rowCount: 1 };
        }
        if (sql.includes('SELECT * FROM protection_risk_issues') && sql.includes('dedup_key = $2')) {
          const found = pgRows.filter(
            (r) => r.workspace_id === params[0] && r.dedup_key === params[1] && r.status !== 'resolved'
          );
          return { rows: found.slice(0, 1), rowCount: found.length ? 1 : 0 };
        }
        if (sql.includes('INSERT INTO protection_risk_issues')) {
          const dup = pgRows.find(
            (r) => r.workspace_id === params[1] && r.dedup_key === params[3] && r.status !== 'resolved'
          );
          if (dup) return { rows: [], rowCount: 0 };
          const row = {
            id: params[0],
            workspace_id: params[1],
            store_id: params[2],
            dedup_key: params[3],
            product_id: params[4],
            variant_id: params[5],
            issue_type: params[6],
            severity: params[7],
            priority_score: params[8],
            priority_reason: params[9],
            evidence_references_json: JSON.parse(String(params[10])),
            recommendations_json: JSON.parse(String(params[11])),
            financial_impact_status: params[12],
            financial_impact_amount_minor: params[13],
            financial_impact_currency: params[14],
            financial_impact_source: params[15],
            financial_impact_window_start: params[16],
            financial_impact_window_end: params[17],
            status: params[18],
            detected_at: params[19],
            last_seen_at: params[20],
            resolved_at: null,
            created_at: params[19],
            updated_at: params[19],
          };
          pgRows.push(row);
          return { rows: [row], rowCount: 1 };
        }
        if (sql.includes('SELECT * FROM protection_risk_issues') && sql.includes('WHERE workspace_id = $1')) {
          const found = pgRows.filter((r) => r.workspace_id === params[0]);
          return { rows: found, rowCount: found.length };
        }
        return { rows: [], rowCount: 0 };
      },
      end: async () => {},
    };

    const pgRepo = new PostgresRepository(mockPool);
    const memRepo = new MemoryRepository(false);
    (memRepo as any).protection = memStore;

    const event = makeChangeEvent({
      workspaceId: 'ws_cons',
      storeId: 'store_ws_cons',
      eventId: 'evt_cons_price_drop',
      previousValue: 100,
      currentValue: 45,
    });

    const memRun1 = await evaluateAndPersistRisksForChangeEvents({ repo: memRepo, workspaceId: 'ws_cons', storeId: 'store_ws_cons', events: [event] });
    const memRun2 = await evaluateAndPersistRisksForChangeEvents({ repo: memRepo, workspaceId: 'ws_cons', storeId: 'store_ws_cons', events: [event] });
    const pgRun1 = await evaluateAndPersistRisksForChangeEvents({ repo: pgRepo, workspaceId: 'ws_cons', storeId: 'store_ws_cons', events: [event] });
    const pgRun2 = await evaluateAndPersistRisksForChangeEvents({ repo: pgRepo, workspaceId: 'ws_cons', storeId: 'store_ws_cons', events: [event] });

    assert.equal(memRun1.issuesCreated, 1);
    assert.equal(memRun2.issuesDeduplicated, 1);
    assert.equal(pgRun1.issuesCreated, 1);
    assert.equal(pgRun2.issuesDeduplicated, 1);

    const memIssues = await memStore.getRiskIssues('ws_cons');
    const pgIssues = await pgRepo.protection.getRiskIssues('ws_cons');
    assert.equal(memIssues.length, 1);
    assert.equal(pgIssues.length, 1);
    assert.equal(memIssues[0].dedupKey, pgIssues[0].dedupKey);
    assert.equal(memIssues[0].issueType, pgIssues[0].issueType);
    assert.equal(memIssues[0].severity, pgIssues[0].severity);
    assert.equal(memIssues[0].priorityScore, pgIssues[0].priorityScore);
    assert.equal(memIssues[0].priorityReason, pgIssues[0].priorityReason);
    assert.equal(pgCalls.every((c) => !c.sql.includes('ws_cons')), true); // strictly parameterized
  });

  it('16. Shopify webhook processing MUST NOT fail when risk detection throws an error', async () => {
    const repo = new MemoryRepository(false);
    const { workspaceId, shopDomain } = await seedWorkspace(repo, 'wh_resilience');

    const originalCreateRisk = repo.protection.createRiskIssue.bind(repo.protection);
    (repo.protection as any).createRiskIssue = async () => {
      throw new Error('Simulated risk issue DB outage');
    };

    try {
      const payload = JSON.stringify({
        id: 8801,
        title: 'Resilient Kettle',
        body_html: '<p>Built to survive transient risk detection failures cleanly.</p>',
        vendor: 'Northstar Goods',
        product_type: 'Kitchen & Dining',
        handle: 'resilient-kettle',
        status: 'active',
        tags: 'kettle',
        gift_card: false,
        updated_at: '2026-12-01T10:00:00Z',
        images: [{ src: 'https://cdn.example.com/resilient.jpg' }],
        variants: [
          {
            id: 880101,
            title: 'Default',
            sku: 'RES-001',
            barcode: VALID_GTIN_A,
            price: '120.00',
            compare_at_price: null,
          },
        ],
      });

      const res = await processShopifyWebhook(repo, Buffer.from(payload, 'utf8'), {
        'x-shopify-topic': 'products/create',
        'x-shopify-shop-domain': shopDomain,
        'x-shopify-hmac-sha256': signWebhook(payload, TEST_API_SECRET),
        'x-shopify-webhook-id': 'deliv_resilience_1',
      });

      assert.equal(res.processed, true);
      assert.equal(res.duplicate, false);
      assert.equal(res.changeIntelligence?.status, 'baseline_created');

      const catalog = await repo.loadWorkspaceCatalog(workspaceId);
      assert.ok(catalog?.products.some((p) => p.title === 'Resilient Kettle'));

      // Update with huge price drop while risk persistence keeps throwing
      const updatePayload = JSON.stringify({
        id: 8801,
        title: 'Resilient Kettle',
        body_html: '<p>Built to survive transient risk detection failures cleanly.</p>',
        vendor: 'Northstar Goods',
        product_type: 'Kitchen & Dining',
        handle: 'resilient-kettle',
        status: 'active',
        tags: 'kettle',
        gift_card: false,
        updated_at: '2026-12-01T11:00:00Z',
        images: [{ src: 'https://cdn.example.com/resilient.jpg' }],
        variants: [
          {
            id: 880101,
            title: 'Default',
            sku: 'RES-001',
            barcode: VALID_GTIN_A,
            price: '10.00',
            compare_at_price: null,
          },
        ],
      });

      const updateRes = await processShopifyWebhook(repo, Buffer.from(updatePayload, 'utf8'), {
        'x-shopify-topic': 'products/update',
        'x-shopify-shop-domain': shopDomain,
        'x-shopify-hmac-sha256': signWebhook(updatePayload, TEST_API_SECRET),
        'x-shopify-webhook-id': 'deliv_resilience_2',
      });

      assert.equal(updateRes.processed, true);
      assert.equal(updateRes.duplicate, false);
      assert.equal(updateRes.changeIntelligence?.status, 'updated');
      assert.equal(updateRes.changeIntelligence?.riskDetection?.status, 'partial_failure');
      assert.ok((updateRes.changeIntelligence?.riskDetection?.failedCount ?? 0) >= 1);
    } finally {
      (repo.protection as any).createRiskIssue = originalCreateRisk;
    }
  });
});
