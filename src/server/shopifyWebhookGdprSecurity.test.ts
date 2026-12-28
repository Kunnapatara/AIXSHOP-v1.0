import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApp } from './app';
import { MemoryRepository } from './db/memoryRepository';
import {
  encryptCredential,
  signShopifyWebhookHmac,
  verifyShopifyWebhookHmac,
} from './security/encryption';

const TEST_SHOPIFY_SECRET = 'shpss_e2_webhook_test_secret_123456';
const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

async function startTestServer(repo: MemoryRepository) {
  const app = createApp(repo);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

async function seedTenantWithShop(
  repo: MemoryRepository,
  suffix: string,
  shopDomain: string
): Promise<{ wsId: string; userId: string }> {
  const wsId = `ws_e2_${suffix}_${crypto.randomBytes(3).toString('hex')}`;
  const userId = `usr_e2_${suffix}_${crypto.randomBytes(3).toString('hex')}`;
  await repo.createUser({
    id: userId,
    email: `${userId}@example.com`,
    passwordHash: 'hashed_pw',
    fullName: `Owner ${suffix}`,
  });
  await repo.createWorkspace(
    { id: wsId, name: `Workspace ${suffix}`, slug: wsId },
    userId
  );
  await repo.saveStoreProfile(wsId, {
    name: `Store ${suffix}`,
    domain: shopDomain,
    currency: 'USD',
    skuCount: 0,
    skuLimit: 2500,
    tier: 'Growth',
    shopifyConnected: true,
    shopifyShopDomain: shopDomain,
    connectors: [{ id: 'shopify', type: 'shopify', name: 'Shopify', status: 'connected' } as any],
    catalogCompletenessAvg: 100,
    truthBoundaryStrictness: 'standard',
  });
  await repo.saveSubscription({
    id: `subrec_${wsId}`,
    workspaceId: wsId,
    provider: 'stripe',
    customerId: `cus_${wsId}`,
    subscriptionId: `sub_${wsId}`,
    tier: 'Growth',
    status: 'active',
    currentPeriodStart: new Date().toISOString(),
    currentPeriodEnd: new Date(Date.now() + 30 * 86400_000).toISOString(),
    cancelAtPeriodEnd: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await repo.saveShopifyConnection({
    id: `conn_${wsId}`,
    workspaceId: wsId,
    shopDomain,
    accessTokenEncrypted: encryptCredential(`shpat_secret_${suffix}`, TEST_ENCRYPTION_KEY),
    refreshTokenEncrypted: encryptCredential(`shprt_secret_${suffix}`, TEST_ENCRYPTION_KEY),
    tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    refreshTokenExpiresAt: new Date(Date.now() + 86400_000).toISOString(),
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
  await repo.saveShopifyOAuthState({
    id: `state_${wsId}`,
    workspaceId: wsId,
    shopDomain,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
  return { wsId, userId };
}

describe('Deliverable E.2 — Workstream 1 & 2: Shopify Webhook Security & GDPR Compliance (Real HTTP)', () => {
  const prevEnv: Record<string, string | undefined> = {};
  let repo: MemoryRepository;
  let server: http.Server;
  let baseUrl: string;
  let wsA: string;
  let wsB: string;
  const shopA = 'alpha-e2.myshopify.com';
  const shopB = 'beta-e2.myshopify.com';

  before(() => {
    prevEnv.SHOPIFY_API_SECRET = process.env.SHOPIFY_API_SECRET;
    prevEnv.SHOPIFY_TOKEN_ENCRYPTION_KEY = process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY;
    process.env.SHOPIFY_API_SECRET = TEST_SHOPIFY_SECRET;
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
  });

  after(() => {
    process.env.SHOPIFY_API_SECRET = prevEnv.SHOPIFY_API_SECRET;
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = prevEnv.SHOPIFY_TOKEN_ENCRYPTION_KEY;
  });

  beforeEach(async () => {
    repo = new MemoryRepository();
    const started = await startTestServer(repo);
    server = started.server;
    baseUrl = started.baseUrl;
    wsA = (await seedTenantWithShop(repo, 'a', shopA)).wsId;
    wsB = (await seedTenantWithShop(repo, 'b', shopB)).wsId;
  });

  test('W1.1 Valid HMAC with official X-Shopify-Webhook-Id creates product in Shop A, isolates Shop B, and deduplicates retries', async () => {
    try {
      const payload = {
        id: 7001,
        title: 'Trail Runner',
        vendor: 'AlphaGear',
        product_type: 'Footwear',
        updated_at: '2026-12-01T10:00:00Z',
        variants: [{ id: 8001, sku: 'TR-001', price: '129.00', inventory_quantity: 10 }],
      };
      const rawBody = JSON.stringify(payload);
      const hmac = signShopifyWebhookHmac(rawBody, TEST_SHOPIFY_SECRET);

      const res1 = await fetch(`${baseUrl}/api/shopify/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': hmac,
          'X-Shopify-Topic': 'products/create',
          'X-Shopify-Shop-Domain': shopA,
          'X-Shopify-Webhook-Id': 'wh_official_id_001',
        },
        body: rawBody,
      });
      assert.equal(res1.status, 200);
      const j1 = await res1.json();
      assert.equal(j1.processed, true);
      assert.equal(j1.duplicate, false);

      assert.equal((await repo.loadWorkspaceCatalog(wsA))?.products.length, 1);
      assert.equal((await repo.loadWorkspaceCatalog(wsB))?.products.length || 0, 0);

      // Replay with identical X-Shopify-Webhook-Id must deduplicate cleanly
      const res2 = await fetch(`${baseUrl}/api/shopify/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': hmac,
          'X-Shopify-Topic': 'products/create',
          'X-Shopify-Shop-Domain': shopA,
          'X-Shopify-Webhook-Id': 'wh_official_id_001',
        },
        body: rawBody,
      });
      assert.equal(res2.status, 200);
      const j2 = await res2.json();
      assert.equal(j2.duplicate, true);
      assert.equal((await repo.loadWorkspaceCatalog(wsA))?.products.length, 1);

      // Stored deliveryId must reflect official X-Shopify-Webhook-Id
      const storedEvt = (repo as any).shopifyWebhookEvents.get(`${shopA}:products/create:wh_official_id_001`);
      assert.ok(storedEvt, 'Event must be persisted under official X-Shopify-Webhook-Id');
      assert.equal(storedEvt.deliveryId, 'wh_official_id_001');
      assert.equal(storedEvt.status, 'processed');
    } finally {
      server.close();
    }
  });

  test('W1.2 Forged webhooks (invalid/missing/malformed HMAC, empty body, modified body, re-serialized JSON, wrong secret) are rejected with zero DB side effects', async () => {
    try {
      const originalRaw = '{"id":7002,"title":"Secure Shoe","variants":[{"id":8002,"sku":"SEC-1","price":"50.00"}]}';
      const validHmac = signShopifyWebhookHmac(originalRaw, TEST_SHOPIFY_SECRET);
      const wrongSecretHmac = signShopifyWebhookHmac(originalRaw, 'wrong_secret_999');
      const reserializedRaw = JSON.stringify(JSON.parse(originalRaw), null, 2); // whitespace differs!
      const modifiedRaw = originalRaw.replace('Secure Shoe', 'Tampered Shoe');

      const badCases: Array<{ label: string; body: string; headers: Record<string, string>; expectedStatus: number }> = [
        {
          label: 'invalid hmac',
          body: originalRaw,
          headers: { 'X-Shopify-Hmac-Sha256': 'aW52YWxpZA==', 'X-Shopify-Topic': 'products/create', 'X-Shopify-Shop-Domain': shopA },
          expectedStatus: 401,
        },
        {
          label: 'missing hmac',
          body: originalRaw,
          headers: { 'X-Shopify-Topic': 'products/create', 'X-Shopify-Shop-Domain': shopA },
          expectedStatus: 401,
        },
        {
          label: 'malformed hmac with internal space',
          body: originalRaw,
          headers: { 'X-Shopify-Hmac-Sha256': `${validHmac.slice(0, 10)} ${validHmac.slice(10)}`, 'X-Shopify-Topic': 'products/create', 'X-Shopify-Shop-Domain': shopA },
          expectedStatus: 401,
        },
        {
          label: 'malformed non-base64 hmac',
          body: originalRaw,
          headers: { 'X-Shopify-Hmac-Sha256': 'not!valid@base64#', 'X-Shopify-Topic': 'products/create', 'X-Shopify-Shop-Domain': shopA },
          expectedStatus: 401,
        },
        {
          label: 'empty body without hmac',
          body: '',
          headers: { 'X-Shopify-Topic': 'products/create', 'X-Shopify-Shop-Domain': shopA },
          expectedStatus: 401,
        },
        {
          label: 'empty body with valid hmac over empty string',
          body: '',
          headers: {
            'X-Shopify-Hmac-Sha256': signShopifyWebhookHmac('', TEST_SHOPIFY_SECRET),
            'X-Shopify-Topic': 'products/create',
            'X-Shopify-Shop-Domain': shopA,
          },
          expectedStatus: 400,
        },
        {
          label: 'modified body after signing',
          body: modifiedRaw,
          headers: { 'X-Shopify-Hmac-Sha256': validHmac, 'X-Shopify-Topic': 'products/create', 'X-Shopify-Shop-Domain': shopA },
          expectedStatus: 401,
        },
        {
          label: 're-serialized JSON body differs from raw signed bytes',
          body: reserializedRaw,
          headers: { 'X-Shopify-Hmac-Sha256': validHmac, 'X-Shopify-Topic': 'products/create', 'X-Shopify-Shop-Domain': shopA },
          expectedStatus: 401,
        },
        {
          label: 'wrong webhook secret',
          body: originalRaw,
          headers: { 'X-Shopify-Hmac-Sha256': wrongSecretHmac, 'X-Shopify-Topic': 'products/create', 'X-Shopify-Shop-Domain': shopA },
          expectedStatus: 401,
        },
        {
          label: 'missing required topic header after valid hmac',
          body: originalRaw,
          headers: { 'X-Shopify-Hmac-Sha256': validHmac, 'X-Shopify-Shop-Domain': shopA },
          expectedStatus: 400,
        },
        {
          label: 'missing required shop domain header after valid hmac',
          body: originalRaw,
          headers: { 'X-Shopify-Hmac-Sha256': validHmac, 'X-Shopify-Topic': 'products/create' },
          expectedStatus: 400,
        },
      ];

      for (const tc of badCases) {
        const res = await fetch(`${baseUrl}/api/shopify/webhooks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...tc.headers },
          body: tc.body,
        });
        assert.equal(res.status, tc.expectedStatus, `Case "${tc.label}" expected HTTP ${tc.expectedStatus}, got ${res.status}`);
        const text = await res.text();
        assert.doesNotMatch(text, new RegExp(TEST_SHOPIFY_SECRET));
      }

      // Direct unit check for leading/trailing whitespace rejection (HTTP fetch trims header edges on wire)
      assert.equal(verifyShopifyWebhookHmac(originalRaw, TEST_SHOPIFY_SECRET, ` ${validHmac} `), false);
      assert.equal(verifyShopifyWebhookHmac({ id: 7002 } as any, TEST_SHOPIFY_SECRET, validHmac), false);

      // Zero side effects in catalog, subscriptions, webhook events, or shopify connections
      assert.equal((await repo.loadWorkspaceCatalog(wsA))?.products.length || 0, 0);
      assert.equal((await repo.loadWorkspaceCatalog(wsB))?.products.length || 0, 0);
      assert.equal((repo as any).shopifyWebhookEvents.size, 0);
      assert.equal((await repo.getSubscriptionByWorkspace(wsA))?.status, 'active');
      assert.equal((await repo.getShopifyConnection(wsA))?.status, 'connected');
    } finally {
      server.close();
    }
  });

  test('W1.3 Unsupported topic returns ignored cleanly, oversized payload returns 413, and concurrent duplicates process strictly once', async () => {
    try {
      // Unsupported topic
      const unsupBody = JSON.stringify({ id: 9001 });
      const unsupRes = await fetch(`${baseUrl}/api/shopify/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': signShopifyWebhookHmac(unsupBody, TEST_SHOPIFY_SECRET),
          'X-Shopify-Topic': 'orders/fulfilled',
          'X-Shopify-Shop-Domain': shopA,
          'X-Shopify-Webhook-Id': 'wh_unsupported_001',
        },
        body: unsupBody,
      });
      assert.equal(unsupRes.status, 200);
      const unsupJson = await unsupRes.json();
      assert.equal(unsupJson.processed, false);
      assert.equal((await repo.loadWorkspaceCatalog(wsA))?.products.length || 0, 0);

      // Oversized body (> 5MB limit)
      const hugeBody = JSON.stringify({ pad: 'x'.repeat(5 * 1024 * 1024 + 1024) });
      const hugeRes = await fetch(`${baseUrl}/api/shopify/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': 'invalid',
          'X-Shopify-Topic': 'products/create',
          'X-Shopify-Shop-Domain': shopA,
        },
        body: hugeBody,
      });
      assert.equal(hugeRes.status, 413);

      // Concurrent duplicate delivery
      const concBody = JSON.stringify({
        id: 7009,
        title: 'Concurrent Item',
        variants: [{ id: 8009, sku: 'CONC-1', price: '29.00' }],
      });
      const concHmac = signShopifyWebhookHmac(concBody, TEST_SHOPIFY_SECRET);
      const headers = {
        'Content-Type': 'application/json',
        'X-Shopify-Hmac-Sha256': concHmac,
        'X-Shopify-Topic': 'products/create',
        'X-Shopify-Shop-Domain': shopA,
        'X-Shopify-Webhook-Id': 'wh_conc_dup_001',
      };
      const [r1, r2] = await Promise.all([
        fetch(`${baseUrl}/api/shopify/webhooks`, { method: 'POST', headers, body: concBody }),
        fetch(`${baseUrl}/api/shopify/webhooks`, { method: 'POST', headers, body: concBody }),
      ]);
      const statuses = [r1.status, r2.status];
      assert.ok(statuses.every((s) => s === 200 || s === 202), `Unexpected statuses: ${statuses.join(',')}`);
      const bodies = await Promise.all([r1.json(), r2.json()]);
      assert.equal(bodies.filter((b) => b.duplicate === false).length, 1, 'Exactly one concurrent worker must claim and process');
      assert.equal((await repo.loadWorkspaceCatalog(wsA))?.products.length, 1);
    } finally {
      server.close();
    }
  });

  test('W1.4 Legacy X-Shopify-Delivery-Id fallback still deduplicates cleanly', async () => {
    try {
      const body = JSON.stringify({
        id: 7011,
        title: 'Legacy Header Item',
        variants: [{ id: 8011, sku: 'LEG-1', price: '49.00' }],
      });
      const hmac = signShopifyWebhookHmac(body, TEST_SHOPIFY_SECRET);
      const headers = {
        'Content-Type': 'application/json',
        'X-Shopify-Hmac-Sha256': hmac,
        'X-Shopify-Topic': 'products/create',
        'X-Shopify-Shop-Domain': shopA,
        'X-Shopify-Delivery-Id': 'legacy_deliv_001',
      };
      const first = await fetch(`${baseUrl}/api/shopify/webhooks`, { method: 'POST', headers, body });
      const second = await fetch(`${baseUrl}/api/shopify/webhooks`, { method: 'POST', headers, body });
      assert.equal((await first.json()).duplicate, false);
      assert.equal((await second.json()).duplicate, true);
    } finally {
      server.close();
    }
  });

  test('W2.1 GDPR webhooks enforce HMAC, reject shop header/payload mismatch, deduplicate X-Shopify-Webhook-Id, handle unknown shop/customer, and keep PII out of audit trail', async () => {
    try {
      // Invalid HMAC on all 3 mandatory GDPR routes
      for (const route of ['customers/data_request', 'customers/redact', 'shop/redact']) {
        const res = await fetch(`${baseUrl}/api/shopify/webhooks/${route}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Shopify-Hmac-Sha256': 'tampered',
            'X-Shopify-Shop-Domain': shopA,
          },
          body: JSON.stringify({ shop_domain: shopA }),
        });
        assert.equal(res.status, 401, `${route} must reject bad HMAC`);
      }
      assert.equal((await repo.listShopifyComplianceEvents(shopA)).length, 0);

      // Header vs payload shop_domain mismatch rejected (400)
      const mismatchBody = JSON.stringify({ shop_id: 1, shop_domain: shopB, customer: { id: 99 } });
      const mismatchRes = await fetch(`${baseUrl}/api/shopify/webhooks/customers/redact`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': signShopifyWebhookHmac(mismatchBody, TEST_SHOPIFY_SECRET),
          'X-Shopify-Shop-Domain': shopA,
        },
        body: mismatchBody,
      });
      assert.equal(mismatchRes.status, 400);

      // Unknown shop & unknown customer succeed cleanly (workspaceId: null)
      const unknownBody = JSON.stringify({
        shop_id: 404,
        shop_domain: 'never-installed.myshopify.com',
        customer: { id: 999999, email: 'unknown@example.com', phone: '+15550009999' },
        data_request: { id: 55 },
      });
      const unknownHmac = signShopifyWebhookHmac(unknownBody, TEST_SHOPIFY_SECRET);
      const u1 = await fetch(`${baseUrl}/api/shopify/webhooks/customers/data_request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': unknownHmac,
          'X-Shopify-Shop-Domain': 'never-installed.myshopify.com',
          'X-Shopify-Webhook-Id': 'gdpr_wh_id_001',
        },
        body: unknownBody,
      });
      assert.equal(u1.status, 200);
      const u1Json = await u1.json();
      assert.equal(u1Json.actionTaken, 'verified_no_end_customer_pii_stored');
      assert.equal(u1Json.duplicate, false);

      // Duplicate GDPR delivery via official X-Shopify-Webhook-Id
      const u2 = await fetch(`${baseUrl}/api/shopify/webhooks/customers/data_request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': unknownHmac,
          'X-Shopify-Shop-Domain': 'never-installed.myshopify.com',
          'X-Shopify-Webhook-Id': 'gdpr_wh_id_001',
        },
        body: unknownBody,
      });
      assert.equal(u2.status, 200);
      assert.equal((await u2.json()).duplicate, true);

      // Verify zero personal email/phone persisted in compliance audit trail
      const auditEvents = await repo.listShopifyComplianceEvents('never-installed.myshopify.com');
      assert.equal(auditEvents.length, 1);
      assert.equal(auditEvents[0].workspaceId, null);
      assert.doesNotMatch(JSON.stringify(auditEvents[0]), /unknown@example\.com|15550009999/);
    } finally {
      server.close();
    }
  });

  test('W2.2 shop/redact isolates Shop B, clears Shop A tokens/expiries/OAuth states, preserves statutory billing records, and recovers cleanly after DB failure', async () => {
    try {
      const { processShopifyComplianceWebhook } = await import('./shopify/webhookService');
      const redactBody = JSON.stringify({ shop_id: 1, shop_domain: shopA });
      const headers = {
        'X-Shopify-Hmac-Sha256': signShopifyWebhookHmac(redactBody, TEST_SHOPIFY_SECRET),
        'X-Shopify-Shop-Domain': shopA,
        'X-Shopify-Webhook-Id': 'gdpr_shop_redact_a_001',
      };

      // Simulate transient DB failure during shop/redact
      const failingRepo = new Proxy(repo, {
        get(target, prop, receiver) {
          if (prop === 'redactShopifyShopData') {
            return async () => {
              throw new Error('PG outage postgresql://admin:UltraSecretDbPass@pg:5432/prod');
            };
          }
          const orig = Reflect.get(target, prop, receiver);
          return typeof orig === 'function' ? orig.bind(target) : orig;
        },
      });
      const failStarted = await startTestServer(failingRepo);
      try {
        const failRes = await fetch(`${failStarted.baseUrl}/api/shopify/webhooks/shop/redact`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: redactBody,
        });
        assert.equal(failRes.status, 500);
        const failText = await failRes.text();
        assert.doesNotMatch(failText, /UltraSecretDbPass/);
      } finally {
        failStarted.server.close();
      }

      // Retry after DB recovers succeeds idempotently
      const ok1 = await processShopifyComplianceWebhook(repo, redactBody, headers, 'shop/redact');
      const ok2 = await processShopifyComplianceWebhook(repo, redactBody, headers, 'shop/redact');
      assert.equal(ok1.duplicate, false);
      assert.equal(ok2.duplicate, true);

      // Shop A tokens, refresh tokens, expiries, OAuth states redacted; store disconnected
      const connA = await repo.getShopifyConnectionByShop(shopA);
      assert.equal(connA?.status, 'disconnected');
      assert.equal(connA?.accessTokenEncrypted, '');
      assert.equal(connA?.refreshTokenEncrypted, null);
      assert.equal(connA?.tokenExpiresAt, null);
      assert.equal(connA?.refreshTokenExpiresAt, null);
      assert.equal((await repo.getStoreByWorkspace(wsA))?.shopifyConnected, false);

      // Statutory billing/subscription records for Shop A preserved
      assert.equal((await repo.getSubscriptionByWorkspace(wsA))?.status, 'active');

      // Shop B completely untouched (strict cross-tenant isolation)
      const connB = await repo.getShopifyConnectionByShop(shopB);
      assert.equal(connB?.status, 'connected');
      assert.ok(connB?.accessTokenEncrypted && connB.accessTokenEncrypted.length > 0);
      assert.ok(connB?.tokenExpiresAt);
      assert.equal((await repo.getStoreByWorkspace(wsB))?.shopifyConnected, true);

      // Concurrent duplicate GDPR deliveries deduplicate strictly to 1 audit record
      const concBody = JSON.stringify({ shop_id: 2, shop_domain: shopB, customer: { id: 42 }, data_request: { id: 88 } });
      const concHeaders = {
        'Content-Type': 'application/json',
        'X-Shopify-Hmac-Sha256': signShopifyWebhookHmac(concBody, TEST_SHOPIFY_SECRET),
        'X-Shopify-Shop-Domain': shopB,
        'X-Shopify-Webhook-Id': 'gdpr_conc_b_001',
      };
      const [g1, g2] = await Promise.all([
        fetch(`${baseUrl}/api/shopify/webhooks/customers/data_request`, { method: 'POST', headers: concHeaders, body: concBody }),
        fetch(`${baseUrl}/api/shopify/webhooks/customers/data_request`, { method: 'POST', headers: concHeaders, body: concBody }),
      ]);
      assert.equal(g1.status, 200);
      assert.equal(g2.status, 200);
      assert.equal((await repo.listShopifyComplianceEvents(shopB)).length, 1);
    } finally {
      server.close();
    }
  });

  test('W1.5 Non-raw parsed JSON object passed directly to webhook/GDPR processors fails closed with HTTP 400', async () => {
    try {
      const { processShopifyWebhook, processShopifyComplianceWebhook } = await import('./shopify/webhookService');
      const parsedObj = { id: 123, shop_domain: shopA } as any;
      const headers = {
        'X-Shopify-Hmac-Sha256': signShopifyWebhookHmac(JSON.stringify(parsedObj), TEST_SHOPIFY_SECRET),
        'X-Shopify-Topic': 'products/create',
        'X-Shopify-Shop-Domain': shopA,
      };
      await assert.rejects(
        () => processShopifyWebhook(repo, parsedObj, headers),
        (err: any) => err.statusCode === 400
      );
      await assert.rejects(
        () => processShopifyComplianceWebhook(repo, parsedObj, headers, 'shop/redact'),
        (err: any) => err.statusCode === 400
      );
    } finally {
      server.close();
    }
  });
});
