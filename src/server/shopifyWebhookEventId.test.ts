import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Pool } from 'pg';
import { MemoryRepository } from './db/memoryRepository';
import { PostgresRepository } from './db/postgresRepository';
import { getPostgresPoolConfig } from './db/index';
import { encryptCredential } from './security/encryption';
import {
  buildShopifyWebhookEventRecordId,
  processShopifyWebhook,
} from './shopify/webhookService';

describe('Deliverable B.1.1 — Durable Webhook ID Integrity', () => {
  const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const TEST_API_KEY = 'whid_test_api_key';
  const TEST_API_SECRET = 'whid_test_api_secret';
  const originalEnv = { ...process.env };

  before(() => {
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    process.env.SHOPIFY_API_KEY = TEST_API_KEY;
    process.env.SHOPIFY_API_SECRET = TEST_API_SECRET;
    process.env.SHOPIFY_APP_URL = 'https://whid-app.example.com';
  });

  after(() => {
    process.env = originalEnv;
  });

  function signWebhook(rawPayload: Buffer): string {
    return crypto.createHmac('sha256', TEST_API_SECRET).update(rawPayload).digest('base64');
  }

  async function seedMemoryShop(repo: MemoryRepository, suffix: string, shopDomain: string) {
    const userId = `u_whid_${suffix}`;
    const workspaceId = `ws_whid_${suffix}`;
    const nowIso = new Date().toISOString();

    await repo.createUser({
      id: userId,
      email: `whid_${suffix}@example.com`,
      passwordHash: 'hash_unused',
      fullName: 'Webhook ID Merchant',
    });
    await repo.createWorkspace(
      { id: workspaceId, name: `WHID Store ${suffix}`, slug: `whid-${suffix}` },
      userId
    );
    await repo.saveStoreProfile(workspaceId, {
      name: `WHID Store ${suffix}`,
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
      accessTokenEncrypted: encryptCredential('shpat_whid_test_token'),
      refreshTokenEncrypted: null,
      tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      refreshTokenExpiresAt: null,
      lastRefreshedAt: null,
      webhookSubscriptions: [],
      grantedScopes: 'read_products',
      keyVersion: 'v1',
      status: 'connected',
      installedAt: nowIso,
      lastVerifiedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    return { userId, workspaceId, shopDomain };
  }

  function makeProductWebhookBody(
    productId: number | null,
    title: string,
    updatedAt = '2026-12-20T10:00:00Z',
    variantId?: number
  ): Buffer {
    const resolvedProductId = productId ?? 901;
    const resolvedVariantId = variantId ?? resolvedProductId * 100 + 1;
    const payload: Record<string, unknown> = {
      title,
      body_html: `<p>${title}</p>`,
      vendor: 'WHID Vendor',
      product_type: 'Equipment',
      handle: 'whid-item',
      status: 'active',
      updated_at: updatedAt,
      images: [],
      variants: [
        {
          id: resolvedVariantId,
          product_id: resolvedProductId,
          title: 'Default',
          sku: `WHID-SKU-${resolvedProductId}`,
          barcode: '012345678905',
          price: '42.00',
        },
      ],
    };
    if (productId !== null) payload.id = productId;
    return Buffer.from(JSON.stringify(payload));
  }

  it('1-4. Produces fixed-length (<= 64 char) deterministic collision-resistant IDs from canonical tuples without delimiter ambiguity', () => {
    const longShop = 'very-long-merchant-subdomain-alpha-roasters.myshopify.com';
    const topic = 'products/update';
    const longDeliveryId = 'deliv_0123456789abcdef_0123456789abcdef_0123456789abcdef_end';
    const legacyId = `whevt_${longShop}_${topic.replace(/\//g, '_')}_${longDeliveryId}`;

    assert.ok(legacyId.length > 64, `Legacy ID should exceed 64 chars (got ${legacyId.length})`);

    const id1 = buildShopifyWebhookEventRecordId(longShop, topic, longDeliveryId);
    const id2 = buildShopifyWebhookEventRecordId(longShop, topic, longDeliveryId);

    assert.equal(id1, id2, 'Same tuple must always produce identical ID');
    assert.ok(id1.length <= 64, `ID must fit VARCHAR(64) (got ${id1.length})`);
    assert.equal(id1.length, 62, 'Expected fixed prefix + 56 hex char SHA-256 ID');
    assert.match(id1, /^whevt_[a-f0-9]{56}$/);

    // Different tuples must produce different IDs (including delimiter-ambiguous cases & long suffix changes)
    const idDiffSuffix = buildShopifyWebhookEventRecordId(
      longShop,
      topic,
      'deliv_0123456789abcdef_0123456789abcdef_0123456789abcdef_en2'
    );
    assert.notEqual(id1, idDiffSuffix, 'Diff beyond char 64 must never collide (no truncation)');

    const ambigA = buildShopifyWebhookEventRecordId('shop_a', 'b', 'c');
    const ambigB = buildShopifyWebhookEventRecordId('shop', 'a_b', 'c');
    const ambigC = buildShopifyWebhookEventRecordId('shop_a', 'b_c', 'd');
    const ambigD = buildShopifyWebhookEventRecordId('shop_a', 'b/c', 'd');
    assert.notEqual(ambigA, ambigB, 'Canonical JSON encoding must eliminate underscore ambiguity');
    assert.notEqual(ambigC, ambigD, 'Canonical JSON encoding must distinguish / from _ in topic');
  });

  it('5, 6, 7 & 8. Deduplicates long delivery IDs and payload-digest fallback IDs, blocks concurrent workers, retries failed deliveries, and skips processed events', async () => {
    const repo = new MemoryRepository(false);
    const longShop = 'long-store-name-for-webhook-id-test.myshopify.com';
    const { workspaceId } = await seedMemoryShop(repo, 'mem_long', longShop);

    const longDeliveryId = 'deliv_long_uuid_9f8e7d6c5b4a3210_9f8e7d6c5b4a3210_9f8e7d6c5b4a';
    const legacyId = `whevt_${longShop}_products_update_${longDeliveryId}`;
    assert.ok(legacyId.length > 64);

    // Track exact claim arguments passed by processShopifyWebhook
    const capturedClaims: any[] = [];
    const origClaim = repo.claimShopifyWebhookEvent.bind(repo);
    repo.claimShopifyWebhookEvent = async (evt, opts) => {
      capturedClaims.push({ ...evt });
      return origClaim(evt, opts);
    };

    const rawBody = makeProductWebhookBody(881, 'Long Delivery Product');
    const headers = {
      'x-shopify-topic': 'products/update',
      'x-shopify-shop-domain': longShop,
      'x-shopify-delivery-id': longDeliveryId,
      'x-shopify-hmac-sha256': signWebhook(rawBody),
    };

    // Initial processed delivery
    const first = await processShopifyWebhook(repo, rawBody, headers);
    assert.equal(first.processed, true);
    assert.equal(first.duplicate, false);
    assert.equal(capturedClaims[0].id, buildShopifyWebhookEventRecordId(longShop, 'products/update', longDeliveryId));
    assert.ok(capturedClaims[0].id.length <= 64);
    assert.equal(capturedClaims[0].eventId, longDeliveryId, 'eventId must remain untruncated');
    assert.equal(capturedClaims[0].deliveryId, longDeliveryId, 'deliveryId must remain untruncated');
    assert.equal(capturedClaims[0].shopDomain, longShop);
    assert.equal(capturedClaims[0].topic, 'products/update');

    // (5 & 8) Duplicate webhook after processed must NOT be re-processed
    const dup = await processShopifyWebhook(repo, rawBody, headers);
    assert.equal(dup.processed, true);
    assert.equal(dup.duplicate, true);
    assert.equal(dup.outcome, 'ALREADY_PROCESSED');

    // Payload-derived fallback eventId (no delivery ID, no payload.id -> sha256_<32 hex>)
    const noIdBody = makeProductWebhookBody(null, 'No Delivery Or Payload ID');
    assert.deepEqual(
      makeProductWebhookBody(881, 'Long Delivery Product'),
      rawBody,
      'Repeated webhook fixture generation must be deterministic'
    );
    assert.notEqual(
      JSON.parse(rawBody.toString('utf8')).variants[0].id,
      JSON.parse(noIdBody.toString('utf8')).variants[0].id,
      'Distinct products in the same workspace must have distinct variant IDs'
    );
    const digest = crypto
      .createHash('sha256')
      .update(`${longShop}:products/update:${noIdBody.toString('utf8')}`)
      .digest('hex')
      .slice(0, 32);
    const expectedFallbackEventId = `sha256_${digest}`;
    assert.ok(`whevt_${longShop}_products_update_${expectedFallbackEventId}`.length > 64);

    const noIdHeaders = {
      'x-shopify-topic': 'products/update',
      'x-shopify-shop-domain': longShop,
      'x-shopify-hmac-sha256': signWebhook(noIdBody),
    };
    const fallbackFirst = await processShopifyWebhook(repo, noIdBody, noIdHeaders);
    const fallbackDup = await processShopifyWebhook(repo, noIdBody, noIdHeaders);
    assert.equal(fallbackFirst.processed, true);
    assert.equal(fallbackDup.duplicate, true);
    assert.equal(fallbackDup.outcome, 'ALREADY_PROCESSED');
    assert.equal(capturedClaims[2].eventId, expectedFallbackEventId);
    assert.equal(
      capturedClaims[2].id,
      buildShopifyWebhookEventRecordId(longShop, 'products/update', expectedFallbackEventId)
    );
    assert.ok(capturedClaims[2].id.length <= 64);

    // (7) Concurrent in-flight processing blocks second worker with CURRENTLY_PROCESSING
    const inFlightDeliveryId = 'deliv_inflight_0123456789abcdef_0123456789abcdef_0123456789ab';
    const inFlightRecordId = buildShopifyWebhookEventRecordId(longShop, 'products/update', inFlightDeliveryId);
    const claimActive = await repo.claimShopifyWebhookEvent({
      id: inFlightRecordId,
      workspaceId,
      shopDomain: longShop,
      eventId: inFlightDeliveryId,
      topic: 'products/update',
      deliveryId: inFlightDeliveryId,
      payload: JSON.parse(rawBody.toString('utf8')),
      status: 'processing',
      retryCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    assert.equal(claimActive.claimed, true);

    const blocked = await processShopifyWebhook(repo, rawBody, {
      ...headers,
      'x-shopify-delivery-id': inFlightDeliveryId,
    });
    assert.equal(blocked.processed, false);
    assert.equal(blocked.duplicate, true);
    assert.equal(blocked.inProgress, true);
    assert.equal(blocked.outcome, 'CURRENTLY_PROCESSING');

    // (6) Retry after failed delivery succeeds and preserves exact surrogate ID
    await repo.updateShopifyWebhookEventStatus(
      inFlightDeliveryId,
      longShop,
      'products/update',
      'failed',
      'Transient downstream failure',
      claimActive.leaseOwner
    );
    const retried = await processShopifyWebhook(repo, rawBody, {
      ...headers,
      'x-shopify-delivery-id': inFlightDeliveryId,
    });
    assert.equal(retried.processed, true);
    assert.equal(retried.duplicate, false);
    assert.equal(capturedClaims[capturedClaims.length - 1].id, inFlightRecordId);
  });

  it('9. PostgresRepository (mock pool) matches MemoryRepository claim/retry/dedup behavior with fixed-length IDs and preserved tuple columns', async () => {
    const rows = new Map<string, any>();
    const insertedIds: string[] = [];

    const makeKey = (shop: string, topic: string, eventId: string) => `${shop}::${topic}::${eventId}`;
    const mockPool: any = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO shopify_webhook_events')) {
          const [id, workspaceId, shopDomain, eventId, topic, deliveryId, payloadJson, leaseOwner, leaseMs] = params as any[];
          assert.ok(String(id).length <= 64, `PG id exceeds VARCHAR(64): ${id}`);
          insertedIds.push(String(id));
          const key = makeKey(shopDomain, topic, eventId);
          const existing = rows.get(key);
          const now = Date.now();
          if (!existing) {
            const row = {
              id,
              workspaceId,
              shopDomain,
              eventId,
              topic,
              deliveryId,
              payload: JSON.parse(payloadJson),
              status: 'processing',
              retryCount: 0,
              leaseOwner,
              leaseExpiresAt: new Date(now + Number(leaseMs)).toISOString(),
              attemptCount: 1,
              lastError: null,
              nextRetryAt: null,
              processedAt: null,
              createdAt: new Date(now).toISOString(),
              updatedAt: new Date(now).toISOString(),
            };
            rows.set(key, row);
            return { rows: [row], rowCount: 1 };
          }
          const expired =
            existing.status === 'processing' &&
            existing.leaseExpiresAt &&
            new Date(existing.leaseExpiresAt).getTime() < now;
          if (existing.status === 'failed' || expired) {
            existing.status = 'processing';
            existing.leaseOwner = leaseOwner;
            existing.leaseExpiresAt = new Date(now + Number(leaseMs)).toISOString();
            existing.attemptCount = (existing.attemptCount || 1) + 1;
            existing.retryCount = (existing.retryCount || 0) + 1;
            return { rows: [existing], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM shopify_webhook_events') && sql.includes('WHERE shop_domain = $1 AND topic = $2 AND event_id = $3')) {
          const existing = rows.get(makeKey(String(params[0]), String(params[1]), String(params[2])));
          return { rows: existing ? [existing] : [], rowCount: existing ? 1 : 0 };
        }
        if (sql.includes('UPDATE shopify_webhook_events')) {
          const [shopDomain, topic, eventId, status, err, , leaseOwner] = params as any[];
          const existing = rows.get(makeKey(String(shopDomain), String(topic), String(eventId)));
          if (!existing) return { rows: [], rowCount: 0 };
          if (leaseOwner && (existing.leaseOwner !== leaseOwner || existing.status !== 'processing')) {
            return { rows: [], rowCount: 0 };
          }
          existing.status = String(status);
          existing.lastError = err;
          if (existing.status !== 'processing') existing.leaseExpiresAt = null;
          return { rows: [existing], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      end: async () => {},
    };

    const pgRepo = new PostgresRepository(mockPool);
    const longShop = 'pg-parity-very-long-shop-subdomain.myshopify.com';
    const topic = 'products/update';
    const longEventId = 'deliv_pg_parity_0123456789abcdef_0123456789abcdef_0123456789ab';
    assert.ok(`whevt_${longShop}_products_update_${longEventId}`.length > 64);

    const recordId = buildShopifyWebhookEventRecordId(longShop, topic, longEventId);
    const baseEvent = {
      id: recordId,
      workspaceId: 'ws_pg_whid',
      shopDomain: longShop,
      eventId: longEventId,
      topic,
      deliveryId: longEventId,
      payload: { id: 123 },
      status: 'processing' as const,
      retryCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const claim1 = await pgRepo.claimShopifyWebhookEvent(baseEvent);
    assert.equal(claim1.claimed, true);
    assert.equal(claim1.outcome, 'CLAIMED');
    assert.equal(claim1.event?.eventId, longEventId);
    assert.equal(claim1.event?.deliveryId, longEventId);

    const concurrent = await pgRepo.claimShopifyWebhookEvent(baseEvent);
    assert.equal(concurrent.claimed, false);
    assert.equal(concurrent.outcome, 'CURRENTLY_PROCESSING');

    await pgRepo.updateShopifyWebhookEventStatus(longEventId, longShop, topic, 'failed', 'err', claim1.leaseOwner);
    const retry = await pgRepo.claimShopifyWebhookEvent(baseEvent);
    assert.equal(retry.claimed, true);
    assert.equal(retry.outcome, 'RETRYABLE_FAILED');

    await pgRepo.updateShopifyWebhookEventStatus(longEventId, longShop, topic, 'processed', undefined, retry.leaseOwner);
    const afterDone = await pgRepo.claimShopifyWebhookEvent(baseEvent);
    assert.equal(afterDone.claimed, false);
    assert.equal(afterDone.outcome, 'ALREADY_PROCESSED');

    assert.ok(insertedIds.every((id) => id === recordId && id.length === 62));
  });

  const pgConfig = getPostgresPoolConfig();
  it(
    '10. Live PostgreSQL 16 integration: processShopifyWebhook() handles long delivery IDs and payload-digest fallbacks without VARCHAR(64) overflow',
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
      const userId = `u_whid_pg_${suffix}`;
      const wsId = `ws_whid_pg_${suffix}`;
      const shopDomain = `whid-live-long-${suffix.replace(/_/g, '-')}.myshopify.com`;
      const topic = 'products/update';
      const longDeliveryId = `deliv_live_pg_long_${suffix}_0123456789abcdef0123456789abcdef`;
      assert.ok(`whevt_${shopDomain}_products_update_${longDeliveryId}`.length > 64);

      try {
        await pgRepo.createUser({
          id: userId,
          email: `whid_pg_${suffix}@example.com`,
          passwordHash: 'hash_unused',
          fullName: 'WHID Live PG User',
        });
        await pgRepo.createWorkspace({ id: wsId, name: 'WHID Live PG Store', slug: `whid-pg-${suffix}` }, userId);
        await pgRepo.saveShopifyConnection({
          id: `conn_${wsId}`,
          workspaceId: wsId,
          shopDomain,
          accessTokenEncrypted: encryptCredential('shpat_whid_live_pg'),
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

        const rawBody = makeProductWebhookBody(9991, 'Live PG Long Delivery Product');
        const headers = {
          'x-shopify-topic': topic,
          'x-shopify-shop-domain': shopDomain,
          'x-shopify-delivery-id': longDeliveryId,
          'x-shopify-hmac-sha256': signWebhook(rawBody),
        };

        // Real processShopifyWebhook() end-to-end against PostgreSQL 16
        const first = await processShopifyWebhook(pgRepo, rawBody, headers);
        assert.equal(first.processed, true);
        assert.equal(first.duplicate, false);

        const rowRes = await pool.query<{
          id: string;
          shop_domain: string;
          topic: string;
          event_id: string;
          delivery_id: string;
          status: string;
        }>(
          `SELECT id, shop_domain, topic, event_id, delivery_id, status
           FROM shopify_webhook_events
           WHERE shop_domain = $1 AND topic = $2 AND event_id = $3`,
          [shopDomain, topic, longDeliveryId]
        );
        assert.equal(rowRes.rows.length, 1);
        assert.equal(rowRes.rows[0].id, buildShopifyWebhookEventRecordId(shopDomain, topic, longDeliveryId));
        assert.ok(rowRes.rows[0].id.length <= 64);
        assert.equal(rowRes.rows[0].event_id, longDeliveryId);
        assert.equal(rowRes.rows[0].delivery_id, longDeliveryId);
        assert.equal(rowRes.rows[0].status, 'processed');

        // Duplicate delivery is deduplicated cleanly
        const dup = await processShopifyWebhook(pgRepo, rawBody, headers);
        assert.equal(dup.processed, true);
        assert.equal(dup.duplicate, true);
        assert.equal(dup.outcome, 'ALREADY_PROCESSED');

        // Retry after failed status succeeds via processShopifyWebhook()
        await pool.query(
          `UPDATE shopify_webhook_events SET status = 'failed', lease_owner = NULL, lease_expires_at = NULL
           WHERE shop_domain = $1 AND topic = $2 AND event_id = $3`,
          [shopDomain, topic, longDeliveryId]
        );
        const retry = await processShopifyWebhook(pgRepo, rawBody, headers);
        assert.equal(retry.processed, true);
        assert.equal(retry.duplicate, false);

        // Payload-digest fallback eventId (no delivery header, no payload.id)
        const noIdBody = makeProductWebhookBody(null, 'Live PG Digest Fallback');
        const fallbackDigest = crypto
          .createHash('sha256')
          .update(`${shopDomain}:${topic}:${noIdBody.toString('utf8')}`)
          .digest('hex')
          .slice(0, 32);
        const expectedFallbackEventId = `sha256_${fallbackDigest}`;
        const fallbackRes = await processShopifyWebhook(pgRepo, noIdBody, {
          'x-shopify-topic': topic,
          'x-shopify-shop-domain': shopDomain,
          'x-shopify-hmac-sha256': signWebhook(noIdBody),
        });
        assert.equal(fallbackRes.processed, true);
        const fallbackRow = await pool.query<{ id: string; event_id: string }>(
          `SELECT id, event_id FROM shopify_webhook_events
           WHERE shop_domain = $1 AND topic = $2 AND event_id = $3`,
          [shopDomain, topic, expectedFallbackEventId]
        );
        assert.equal(fallbackRow.rows.length, 1);
        assert.ok(fallbackRow.rows[0].id.length <= 64);
        assert.equal(fallbackRow.rows[0].event_id, expectedFallbackEventId);
      } finally {
        await pool.query('DELETE FROM shopify_webhook_events WHERE workspace_id = $1', [wsId]).catch(() => {});
        await pool.query('DELETE FROM workspaces WHERE id = $1', [wsId]).catch(() => {});
        await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
        await pool.end();
      }
    }
  );
});
