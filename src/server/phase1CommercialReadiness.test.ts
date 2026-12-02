import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApp } from './app';
import { MemoryRepository } from './db/memoryRepository';
import { PostgresRepository } from './db/postgresRepository';
import { StripeBillingProvider, setBillingProvider } from './billing/providerAdapter';
import { BillingService } from './services/billingService';
import {
  isSubscriptionPeriodExpired,
  resolveWorkspacePlanEntitlement,
  resolveReportEntitlement,
} from './services/entitlementService';
import {
  clearDevEmailOutbox,
  getDevEmailOutbox,
  resolveSmtpEhloDomain,
  setCustomEmailTransport,
} from './services/emailService';
import { defaultOpsAlertService, OpsAlertPayload } from './services/monitoringService';
import {
  disconnectShopify,
  handleShopifyCallback,
  refreshShopifyToken,
  verifyShopifyCallbackHmac,
} from './shopify/oauthService';
import { syncShopifyCatalog } from './shopify/syncService';
import {
  processShopifyComplianceWebhook,
  processShopifyWebhook,
  recoverFailedShopifyWebhooks,
} from './shopify/webhookService';
import { Product } from '../types';

function extractSessionCookie(res: Response): string {
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const m = raw.match(/aixshop_session=([^;]+)/);
    if (m?.[1]) return m[1];
  }
  const single = res.headers.get('set-cookie') || '';
  const m = single.match(/aixshop_session=([^;]+)/);
  return m?.[1] || '';
}

function signShopifyHmac(rawBody: string | Buffer, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
}

function signStripeWebhook(rawBody: string, secret: string, ts: number = Math.floor(Date.now() / 1000)): string {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

function buildShopifyCallbackHmac(params: Record<string, string | string[]>, secret: string): string {
  const canonical = Object.keys(params)
    .filter((k) => k !== 'hmac' && k !== 'signature')
    .sort()
    .map((k) => {
      const val = params[k];
      if (Array.isArray(val)) {
        return `${k}=[${val.map((v) => `"${v}"`).join(', ')}]`;
      }
      return `${k}=${val}`;
    })
    .join('&');
  return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
}

describe('AIXSHOP v1.0 — Phase 1 Commercial Readiness Remediation Suite', () => {
  const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const TEST_API_KEY = 'shopify_phase1_key';
  const TEST_API_SECRET = 'shopify_phase1_secret';

  const savedEnv = { ...process.env };
  let repo: MemoryRepository;
  let server: http.Server;
  let baseUrl: string;
  let capturedAlerts: OpsAlertPayload[] = [];
  let origAlertFetch: any;

  before(async () => {
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = TEST_ENC_KEY;
    process.env.SHOPIFY_API_KEY = TEST_API_KEY;
    process.env.SHOPIFY_API_SECRET = TEST_API_SECRET;
    process.env.SHOPIFY_APP_URL = 'http://127.0.0.1:3000';
    process.env.OPS_ALERT_WEBHOOK_URL = 'https://ops-alerts.invalid/webhook';

    repo = new MemoryRepository(false);
    const app = createApp(repo);
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        process.env.APP_URL = baseUrl;
        process.env.SHOPIFY_APP_URL = baseUrl;
        resolve();
      });
    });
  });

  after(async () => {
    setCustomEmailTransport(null);
    setBillingProvider(null as any);
    delete process.env.OPS_ALERT_WEBHOOK_URL;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) {
        delete process.env[k];
      }
    }
    Object.assign(process.env, savedEnv);
  });

  beforeEach(() => {
    capturedAlerts = [];
    clearDevEmailOutbox();
    (defaultOpsAlertService as any).lastSentByKey?.clear?.();
    origAlertFetch = (defaultOpsAlertService as any).fetchImpl;
    (defaultOpsAlertService as any).fetchImpl = async (_url: string, init: any) => {
      try {
        capturedAlerts.push(JSON.parse(String(init?.body || '{}')));
      } catch {
        // ignore
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
  });

  afterEach(() => {
    setCustomEmailTransport(null);
    delete process.env.REQUIRE_EMAIL_VERIFICATION_FOR_BILLING;
    delete process.env.SMTP_EHLO_DOMAIN;
    if (origAlertFetch) {
      (defaultOpsAlertService as any).fetchImpl = origAlertFetch;
    }
  });

  describe('1. Stripe Price ID Authoritative Plan Resolution & Period Expiry', () => {
    test('customer.subscription.updated prioritizes Price ID over stale metadata.tier and fails closed on unknown Price ID', async () => {
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({
          email: 'billing-price@example.com',
          password: 'Password123!',
          fullName: 'Billing Tester',
          workspaceName: 'Stripe Price WS',
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = await regRes.json();
      const wsId = regJson.workspace.id as string;

      const fakeStripeSdk: any = {
        webhooks: {
          constructEvent: (rawBody: Buffer | string) =>
            JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody)),
        },
      };
      const priceMap = {
        Starter: 'price_starter_auth_111',
        Growth: 'price_growth_auth_222',
        Enterprise: 'price_ent_auth_333',
      };
      const stripeProvider = new StripeBillingProvider('sk_test_fake', 'whsec_test_fake', fakeStripeSdk, priceMap);
      const billingService = new BillingService(repo, stripeProvider);

      const nowSec = Math.floor(Date.now() / 1000);
      const upgradePayload = JSON.stringify({
        id: 'evt_sub_price_upgrade_1',
        type: 'customer.subscription.updated',
        created: nowSec,
        data: {
          object: {
            id: 'sub_stripe_live_1',
            customer: 'cus_stripe_live_1',
            status: 'active',
            current_period_start: nowSec - 60,
            current_period_end: nowSec + 86400 * 30,
            cancel_at_period_end: false,
            metadata: {
              workspaceId: wsId,
              tier: 'Starter', // stale metadata must NOT override authoritative Price ID
            },
            items: {
              data: [{ price: { id: 'price_growth_auth_222' } }],
            },
          },
        },
      });

      const upgradeRes = await billingService.handleWebhook(
        upgradePayload,
        signStripeWebhook(upgradePayload, 'whsec_test_fake')
      );
      assert.equal(upgradeRes.success, true);
      assert.equal(upgradeRes.action, 'processed');
      assert.equal(upgradeRes.subscription?.tier, 'Growth');

      const storeAfter = await repo.getStoreByWorkspace(wsId);
      assert.equal(storeAfter?.tier, 'Growth');
      assert.equal(storeAfter?.skuLimit, 2500);

      // Unknown Price ID must fail closed without elevating tier
      const unknownPayload = JSON.stringify({
        id: 'evt_sub_price_unknown_2',
        type: 'customer.subscription.updated',
        created: nowSec + 10,
        data: {
          object: {
            id: 'sub_stripe_live_1',
            customer: 'cus_stripe_live_1',
            status: 'active',
            current_period_start: nowSec,
            current_period_end: nowSec + 86400 * 30,
            metadata: {
              workspaceId: wsId,
              tier: 'Enterprise',
            },
            items: {
              data: [{ price: { id: 'price_unmapped_attacker_999' } }],
            },
          },
        },
      });

      const unknownRes = await billingService.handleWebhook(
        unknownPayload,
        signStripeWebhook(unknownPayload, 'whsec_test_fake')
      );
      assert.equal(unknownRes.success, false);
      assert.equal(unknownRes.action, 'ignored');
      assert.match(unknownRes.message, /Unrecognized Stripe Price ID/i);

      const storeUnchanged = await repo.getStoreByWorkspace(wsId);
      assert.equal(storeUnchanged?.tier, 'Growth', 'Unrecognized Price ID must never mutate workspace tier');
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(
        capturedAlerts.some((a) => a.alertKey.includes('billing_unrecognized_price_id')),
        'Ops alert must be dispatched for unrecognized Stripe Price ID'
      );
    });

    test('isSubscriptionPeriodExpired enforces automatic Free Audit downgrade when currentPeriodEnd elapsed', () => {
      const pastEnd = new Date(Date.now() - 60_000).toISOString();
      const futureEnd = new Date(Date.now() + 86_400_000).toISOString();

      const expiredSub: any = {
        id: 'subrec_exp',
        workspaceId: 'ws_exp',
        provider: 'stripe',
        customerId: 'cus_exp',
        subscriptionId: 'sub_exp',
        tier: 'Starter',
        status: 'active',
        currentPeriodStart: new Date(Date.now() - 31 * 86_400_000).toISOString(),
        currentPeriodEnd: pastEnd,
        cancelAtPeriodEnd: false,
      };

      assert.equal(isSubscriptionPeriodExpired(expiredSub), true);
      assert.equal(isSubscriptionPeriodExpired({ ...expiredSub, currentPeriodEnd: futureEnd }), false);

      const store: any = {
        id: 'store_exp',
        name: 'Expired Store',
        domain: 'expired.example.com',
        currency: 'USD',
        tier: 'Starter',
        skuLimit: 250,
        skuCount: 10,
        catalogCompletenessAvg: 80,
        truthBoundaryStrictness: 'standard',
        connectors: [],
      };

      const wsEnt = resolveWorkspacePlanEntitlement(store, expiredSub);
      assert.equal(wsEnt.tier, 'Free Audit');
      assert.equal(wsEnt.subscriptionStatus, 'expired');

      const reportEnt = resolveReportEntitlement(store, expiredSub);
      assert.equal(reportEnt.hasFullReportAccess, false);
      assert.equal(reportEnt.reasonCode, 'SUBSCRIPTION_EXPIRED');
      assert.equal(reportEnt.subscriptionStatus, 'expired');
    });
  });

  describe('2. Account Email Verification Lifecycle & Checkout Gate', () => {
    test('resolveSmtpEhloDomain avoids localhost and honors priority chain', () => {
      process.env.SMTP_EHLO_DOMAIN = 'mail.aixshop.io';
      assert.equal(resolveSmtpEhloDomain('noreply@other.com'), 'mail.aixshop.io');
      delete process.env.SMTP_EHLO_DOMAIN;
      assert.equal(resolveSmtpEhloDomain('noreply@merchant-mail.com'), 'merchant-mail.com');
      assert.equal(resolveSmtpEhloDomain('no-reply@aixshop.local'), 'aixshop.app');
    });

    test('registration dispatches verification link, verifies single-use, updates /me, and enforces optional billing checkout gate', async () => {
      const sentEmails: Array<{ to: string; subject: string; text: string; html?: string }> = [];
      setCustomEmailTransport(async (email) => {
        sentEmails.push(email);
        return {
          delivered: true,
          mode: 'custom_transport',
          messageId: `msg_${sentEmails.length}`,
          smtp_configuration_valid: true,
          smtp_connection_verified: true,
          smtp_message_accepted: true,
          inbox_delivery_confirmed: false,
        };
      });

      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({
          email: 'verify-flow@example.com',
          password: 'Password123!',
          fullName: 'Vera Verify',
          workspaceName: 'Verify WS',
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = await regRes.json();
      assert.equal(regJson.emailVerificationSent, true);
      assert.equal(regJson.user.emailVerified, false);

      const sessionCookie = extractSessionCookie(regRes);
      assert.ok(sessionCookie);

      const verifyEmail = sentEmails.find((e) => e.to === 'verify-flow@example.com');
      assert.ok(verifyEmail, 'Verification email should be dispatched on registration');
      assert.ok(verifyEmail.html && verifyEmail.html.includes('Verify'), 'Multipart HTML template should render');
      const tokenMatch = verifyEmail.text.match(/verify_email_token=([A-Za-z0-9_-]+)/);
      assert.ok(tokenMatch?.[1], 'Verification URL should include single-use token');
      const verifyToken = decodeURIComponent(tokenMatch![1]);

      // Optional checkout gate while unverified
      process.env.REQUIRE_EMAIL_VERIFICATION_FOR_BILLING = 'true';
      const blockedCheckout = await fetch(`${baseUrl}/api/billing/checkout-session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `aixshop_session=${sessionCookie}`,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ tier: 'Starter' }),
      });
      assert.equal(blockedCheckout.status, 403);
      const blockedJson = await blockedCheckout.json();
      assert.equal(blockedJson.code, 'EMAIL_VERIFICATION_REQUIRED');

      // Resend verification issues a fresh token and invalidates prior pending token
      const resendRes = await fetch(`${baseUrl}/api/auth/resend-verification`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `aixshop_session=${sessionCookie}`,
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      assert.equal(resendRes.status, 200);
      const resendJson = await resendRes.json();
      assert.equal(resendJson.sent, true);

      const secondEmail = sentEmails[sentEmails.length - 1];
      const secondToken = decodeURIComponent(secondEmail.text.match(/verify_email_token=([A-Za-z0-9_-]+)/)![1]);
      assert.notEqual(secondToken, verifyToken);

      // Verify old invalidated token fails
      const oldConsumeRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: verifyToken }),
      });
      assert.equal(oldConsumeRes.status, 400);

      // Consume latest token
      const verifyRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: secondToken }),
      });
      assert.equal(verifyRes.status, 200);
      const verifyJson = await verifyRes.json();
      assert.equal(verifyJson.verified, true);
      assert.ok(verifyJson.emailVerifiedAt);

      // Single-use replay rejection
      const replayRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: secondToken }),
      });
      assert.equal(replayRes.status, 400);
      assert.equal((await replayRes.json()).code, 'INVALID_VERIFICATION_TOKEN');

      // /api/auth/me reflects verified state
      const meRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: `aixshop_session=${sessionCookie}` },
      });
      const meJson = await meRes.json();
      assert.equal(meJson.user.emailVerified, true);

      // Resend after already verified is a clean no-op
      const resendAfter = await fetch(`${baseUrl}/api/auth/resend-verification`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `aixshop_session=${sessionCookie}`,
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      const resendAfterJson = await resendAfter.json();
      assert.equal(resendAfterJson.alreadyVerified, true);

      // Checkout gate now passes for verified user
      const allowedCheckout = await fetch(`${baseUrl}/api/billing/checkout-session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `aixshop_session=${sessionCookie}`,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ tier: 'Starter' }),
      });
      assert.equal(allowedCheckout.status, 200);
    });
  });

  describe('3. Shopify OAuth Callback Auto-Webhooks, Reauth Alert, Disconnect Revocation, Sync & GDPR Webhooks', () => {
    test('verifyShopifyCallbackHmac supports array query parameters cleanly', () => {
      const query: Record<string, string | string[]> = {
        shop: 'array-shop.myshopify.com',
        code: 'code_123',
        ids: ['1', '2'],
        timestamp: '1700000000',
      };
      query.hmac = buildShopifyCallbackHmac(query, TEST_API_SECRET);
      assert.equal(verifyShopifyCallbackHmac(query, TEST_API_SECRET), true);
      assert.equal(verifyShopifyCallbackHmac({ ...query, code: 'tampered' }, TEST_API_SECRET), false);
    });

    test('callback auto-registers webhooks, reauth alerts on refresh failure, status reports enriched telemetry, and disconnect revokes remotely', async () => {
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({
          email: 'shopify-ops@example.com',
          password: 'Password123!',
          fullName: 'Sam Shopify',
          workspaceName: 'Shopify Ops WS',
        }),
      });
      const regJson = await regRes.json();
      const wsId = regJson.workspace.id as string;
      const cookie = extractSessionCookie(regRes);
      const shopDomain = 'ops-artisan.myshopify.com';

      await repo.saveShopifyOAuthState({
        id: 'state_auto_reg_1',
        workspaceId: wsId,
        shopDomain,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      const graphqlCalls: string[] = [];
      const mockFetch: typeof fetch = async (url: any, init: any) => {
        const u = String(url);
        if (u.includes('/admin/oauth/access_token')) {
          return new Response(
            JSON.stringify({
              access_token: 'shpat_live_auto_1',
              refresh_token: 'shprt_live_auto_1',
              scope: 'read_products',
              expires_in: 3600,
              refresh_token_expires_in: 86400,
            }),
            { status: 200 }
          );
        }
        if (u.includes('/admin/api/') && u.includes('/graphql.json')) {
          const bodyStr = String(init?.body || '');
          graphqlCalls.push(bodyStr);
          if (bodyStr.includes('shop {')) {
            return new Response(
              JSON.stringify({
                data: { shop: { name: 'Ops Artisan', myshopifyDomain: shopDomain, currencyCode: 'USD' } },
              }),
              { status: 200 }
            );
          }
          if (bodyStr.includes('webhookSubscriptionCreate')) {
            return new Response(
              JSON.stringify({
                data: {
                  webhookSubscriptionCreate: {
                    webhookSubscription: { id: 'gid://shopify/WebhookSubscription/101', topic: 'PRODUCTS_CREATE' },
                    userErrors: [],
                  },
                },
              }),
              { status: 200 }
            );
          }
          if (bodyStr.includes('webhookSubscriptions(')) {
            return new Response(
              JSON.stringify({
                data: {
                  webhookSubscriptions: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    edges: [
                      {
                        node: {
                          id: 'gid://shopify/WebhookSubscription/101',
                          topic: 'PRODUCTS_CREATE',
                          endpoint: { callbackUrl: `${baseUrl}/api/shopify/webhooks` },
                        },
                      },
                    ],
                  },
                },
              }),
              { status: 200 }
            );
          }
          if (bodyStr.includes('webhookSubscriptionDelete')) {
            return new Response(
              JSON.stringify({
                data: {
                  webhookSubscriptionDelete: {
                    deletedWebhookSubscriptionId: 'gid://shopify/WebhookSubscription/101',
                    userErrors: [],
                  },
                },
              }),
              { status: 200 }
            );
          }
        }
        if (u.includes('/admin/api_permissions/current.json') && init?.method === 'DELETE') {
          graphqlCalls.push('DELETE_API_PERMISSIONS');
          return new Response(null, { status: 204 });
        }
        return new Response('Not found', { status: 404 });
      };

      const query: Record<string, string> = {
        shop: shopDomain,
        code: 'auth_code_1',
        state: 'state_auto_reg_1',
        timestamp: String(Math.floor(Date.now() / 1000)),
      };
      query.hmac = buildShopifyCallbackHmac(query, TEST_API_SECRET);

      const cbResult = await handleShopifyCallback(repo, query, { customFetch: mockFetch });
      assert.equal(cbResult.shopDomain, shopDomain);
      assert.ok((cbResult.connection.webhookSubscriptions || []).length >= 1, 'Auto webhook registration should persist subscriptions');
      assert.equal(cbResult.connection.webhookVerificationStatus, 'registered_unverified');

      // Failed forced token refresh triggers reauthorization_required + ops alert + merchant email
      await assert.rejects(
        () =>
          refreshShopifyToken(repo, wsId, {
            force: true,
            customFetch: async () => new Response('invalid_grant', { status: 401 }),
          }),
        /reauthorization required/i
      );

      await new Promise((r) => setTimeout(r, 15));
      assert.ok(
        capturedAlerts.some((a) => a.alertKey === `shopify_reauth_required:${wsId}`),
        'Shopify reauthorization alert should fire'
      );
      const outbox = getDevEmailOutbox();
      assert.ok(
        outbox.some(
          (e) =>
            e.to === 'shopify-ops@example.com' &&
            /Reconnect Shopify/i.test(e.subject) &&
            /reauthorization/i.test(e.text)
        ),
        'Merchant email should notify about Shopify reauthorization requirement'
      );

      // GET /api/shopify/status returns reauthorizationRequired + entitlement + lastSync + failedWebhooksCount
      const statusRes = await fetch(`${baseUrl}/api/shopify/status`, {
        headers: { Cookie: `aixshop_session=${cookie}` },
      });
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      assert.equal(statusJson.reauthorizationRequired, true);
      assert.equal(statusJson.status, 'reauthorization_required');
      assert.equal(statusJson.entitlement.tier, 'Free Audit');
      assert.equal(statusJson.failedWebhooksCount, 0);
      assert.ok(Array.isArray(statusJson.recentSyncRuns));

      // Disconnect removes remote webhooks & revokes Admin API permissions cleanly
      const discRes = await disconnectShopify(repo, wsId, { customFetch: mockFetch, revokeRemote: true });
      assert.equal(discRes.success, true);
      assert.equal(discRes.remoteRevoked, true);
      assert.ok((discRes.remoteWebhooksRemoved ?? 0) >= 1);
      assert.ok(graphqlCalls.includes('DELETE_API_PERMISSIONS'));
    });

    test('syncShopifyCatalog checks variantDelta on existing products and stops fetching pages once quota hits', async () => {
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({
          email: 'sync-quota@example.com',
          password: 'Password123!',
          fullName: 'Sync Quota',
          workspaceName: 'Sync Quota WS',
        }),
      });
      const regJson = await regRes.json();
      const wsId = regJson.workspace.id as string;

      const shop = 'sync-quota.myshopify.com';
      await repo.saveStoreProfile(wsId, {
        ...(await repo.getStoreByWorkspace(wsId))!,
        tier: 'Starter',
        skuLimit: 3, // tight quota for test via Starter override
        skuCount: 2,
      });

      const existingProduct: Product = {
        id: 'p_shopify_1001',
        title: 'Existing Tee',
        brand: 'QuotaBrand',
        category: 'Apparel',
        description: 'Existing shirt',
        image: '',
        status: 'active',
        completenessScore: 80,
        evidenceCoverageScore: 0,
        findingsCount: 0,
        externalDiscoveryStatus: 'insufficient_evidence',
        lastAudited: new Date().toISOString(),
        attributes: { sourceProductId: '1001', shopifyGid: 'gid://shopify/Product/1001' },
        variants: [
          { id: 'v1', sku: 'TEE-S', title: 'S', barcode: '', price: 25, attributes: {} },
          { id: 'v2', sku: 'TEE-M', title: 'M', barcode: '', price: 25, attributes: {} },
        ],
        offers: [],
        evidenceDocuments: [],
      };
      const existingCat = (await repo.loadWorkspaceCatalog(wsId))!;
      await repo.saveWorkspaceCatalog(wsId, { ...existingCat, products: [existingProduct] });

      await repo.saveShopifyConnection({
        id: `conn_shopify_${wsId}`,
        workspaceId: wsId,
        shopDomain: shop,
        accessTokenEncrypted: (await import('./security/encryption')).encryptCredential('shpat_sync_1'),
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

      let fetchedPages = 0;
      const syncFetch: typeof fetch = async (_url, init) => {
        const body = String(init?.body || '');
        if (body.includes('products(')) {
          fetchedPages += 1;
          return new Response(
            JSON.stringify({
              data: {
                products: {
                  pageInfo: { hasNextPage: true, endCursor: 'cursor_page_2' },
                  edges: [
                    {
                      // Existing product gaining 2 extra variants (+2 delta > remaining 1 slot) -> triggers planLimitHit!
                      node: {
                        id: 'gid://shopify/Product/1001',
                        title: 'Existing Tee',
                        vendor: 'QuotaBrand',
                        productType: 'Apparel',
                        descriptionHtml: '<p>Existing shirt</p>',
                        updatedAt: new Date().toISOString(),
                        variants: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          edges: [
                            { node: { id: 'gid://shopify/ProductVariant/1', sku: 'TEE-S', title: 'S', price: '25.00' } },
                            { node: { id: 'gid://shopify/ProductVariant/2', sku: 'TEE-M', title: 'M', price: '25.00' } },
                            { node: { id: 'gid://shopify/ProductVariant/3', sku: 'TEE-L', title: 'L', price: '25.00' } },
                            { node: { id: 'gid://shopify/ProductVariant/4', sku: 'TEE-XL', title: 'XL', price: '25.00' } },
                          ],
                        },
                        images: { edges: [] },
                      },
                    },
                  ],
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      };

      const syncRes = await syncShopifyCatalog(repo, wsId, { customFetch: syncFetch, maxPages: 5, pageSize: 10 });
      assert.equal(fetchedPages, 1, 'Pagination loop must break immediately after page when planLimitHit is true');
      assert.equal(syncRes.status, 'partially_completed');
      assert.equal(syncRes.excludedByPlan, 2);
      assert.equal(syncRes.productsImported, 0);
    });

    test('GDPR webhooks validate HMAC, deduplicate replays, enforce strict CSRF separation, and shop/redact cleans up even post-uninstall', async () => {
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({
          email: 'gdpr-merchant@example.com',
          password: 'Password123!',
          fullName: 'Gary GDPR',
          workspaceName: 'GDPR WS',
        }),
      });
      const regJson = await regRes.json();
      const wsId = regJson.workspace.id as string;
      const cookie = extractSessionCookie(regRes);
      const shop = 'gdpr-merchant.myshopify.com';

      const { encryptCredential } = await import('./security/encryption');
      await repo.saveShopifyConnection({
        id: `conn_shopify_${wsId}`,
        workspaceId: wsId,
        shopDomain: shop,
        accessTokenEncrypted: encryptCredential('shpat_gdpr_secret_token'),
        refreshTokenEncrypted: encryptCredential('shprt_gdpr_refresh'),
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
      await repo.saveShopifyOAuthState({
        id: 'state_gdpr_leftover',
        workspaceId: wsId,
        shopDomain: shop,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      // 1. customers/data_request rejects bad HMAC (401)
      const dataReqBody = JSON.stringify({
        shop_id: 99,
        shop_domain: shop,
        orders_requested: [1001, 1002],
        customer: { id: 55, email: 'buyer@example.com' },
        data_request: { id: 77 },
      });
      const badHmacRes = await fetch(`${baseUrl}/api/shopify/webhooks/customers/data_request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': 'tampered-hmac',
          'X-Shopify-Shop-Domain': shop,
          'X-Shopify-Topic': 'customers/data_request',
        },
        body: dataReqBody,
      });
      assert.equal(badHmacRes.status, 401);

      // 2. Valid customers/data_request without browser CSRF headers succeeds and deduplicates
      const dataReqHmac = signShopifyHmac(dataReqBody, TEST_API_SECRET);
      const validReq1 = await fetch(`${baseUrl}/api/shopify/webhooks/customers/data_request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': dataReqHmac,
          'X-Shopify-Shop-Domain': shop,
          'X-Shopify-Topic': 'customers/data_request',
          'X-Shopify-Delivery-Id': 'deliv_gdpr_dr_1',
        },
        body: dataReqBody,
      });
      assert.equal(validReq1.status, 200);
      const validReq1Json = await validReq1.json();
      assert.equal(validReq1Json.duplicate, false);

      const validReq2 = await fetch(`${baseUrl}/api/shopify/webhooks/customers/data_request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': dataReqHmac,
          'X-Shopify-Shop-Domain': shop,
          'X-Shopify-Topic': 'customers/data_request',
          'X-Shopify-Delivery-Id': 'deliv_gdpr_dr_1',
        },
        body: dataReqBody,
      });
      assert.equal(validReq2.status, 200);
      assert.equal((await validReq2.json()).duplicate, true);

      // 3. customers/redact
      const custRedactBody = JSON.stringify({
        shop_id: 99,
        shop_domain: shop,
        customer: { id: 55, email: 'buyer@example.com' },
        orders_to_redact: [1001],
      });
      const custRedactRes = await fetch(`${baseUrl}/api/shopify/webhooks/customers/redact`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': signShopifyHmac(custRedactBody, TEST_API_SECRET),
          'X-Shopify-Shop-Domain': shop,
        },
        body: custRedactBody,
      });
      assert.equal(custRedactRes.status, 200);
      assert.equal((await custRedactRes.json()).actionTaken, 'verified_no_end_customer_pii_to_redact');

      // 4. Uninstall app first, then send shop/redact 48h later -> must still redact cleanly
      const uninstallBody = JSON.stringify({ id: 99, domain: shop });
      const uninstallRes = await fetch(`${baseUrl}/api/shopify/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': signShopifyHmac(uninstallBody, TEST_API_SECRET),
          'X-Shopify-Shop-Domain': shop,
          'X-Shopify-Topic': 'app/uninstalled',
          'X-Shopify-Delivery-Id': 'deliv_uninstall_gdpr_1',
        },
        body: uninstallBody,
      });
      assert.equal(uninstallRes.status, 200);

      const shopRedactBody = JSON.stringify({ shop_id: 99, shop_domain: shop });
      const shopRedactRes = await fetch(`${baseUrl}/api/shopify/webhooks/shop/redact`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Hmac-Sha256': signShopifyHmac(shopRedactBody, TEST_API_SECRET),
          'X-Shopify-Shop-Domain': shop,
        },
        body: shopRedactBody,
      });
      assert.equal(shopRedactRes.status, 200);
      const shopRedactJson = await shopRedactRes.json();
      assert.equal(shopRedactJson.actionTaken, 'redacted_shop_connections_states_and_provenance');
      assert.ok(shopRedactJson.redacted.clearedOauthStates >= 1);
      const redactedConn = await repo.getShopifyConnectionByShop(shop);
      assert.ok(redactedConn);
      assert.equal(redactedConn.status, 'disconnected');
      assert.equal(redactedConn.accessTokenEncrypted, '');
      assert.equal(redactedConn.refreshTokenEncrypted, null);
      assert.equal(redactedConn.webhookVerificationDetails?.reason, 'shop/redact');

      const complianceEvents = await repo.listShopifyComplianceEvents(shop);
      assert.equal(complianceEvents.length, 3);

      // 5. CSRF MUST remain enforced on browser /api/shopify/webhooks/register & /recover when cookie is used without X-Requested-With or Origin
      const csrfBlockedRegister = await fetch(`${baseUrl}/api/shopify/webhooks/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `aixshop_session=${cookie}`,
        },
        body: '{}',
      });
      assert.equal(csrfBlockedRegister.status, 403);

      const csrfBlockedRecover = await fetch(`${baseUrl}/api/shopify/webhooks/recover`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `aixshop_session=${cookie}`,
        },
        body: '{}',
      });
      assert.equal(csrfBlockedRecover.status, 403);
    });

    test('webhookService derives SHA-256 eventId fallback, enforces variantDelta, and recovers failed webhooks with POST /webhooks/recover', async () => {
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({
          email: 'webhook-recover@example.com',
          password: 'Password123!',
          fullName: 'Wendy Webhook',
          workspaceName: 'Webhook Recover WS',
        }),
      });
      const regJson = await regRes.json();
      const wsId = regJson.workspace.id as string;
      const cookie = extractSessionCookie(regRes);
      const shop = 'recover-store.myshopify.com';

      await repo.saveStoreProfile(wsId, {
        ...(await repo.getStoreByWorkspace(wsId))!,
        tier: 'Starter',
        skuLimit: 2,
      });
      const { encryptCredential } = await import('./security/encryption');
      await repo.saveShopifyConnection({
        id: `conn_shopify_${wsId}`,
        workspaceId: wsId,
        shopDomain: shop,
        accessTokenEncrypted: encryptCredential('shpat_recover_1'),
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

      // No delivery header AND no payload.id -> deterministic SHA-256 fallback eventId prevents duplicate reprocessing
      const noIdBody = JSON.stringify({
        title: 'Deterministic Widget',
        vendor: 'RecoverCo',
        variants: [{ id: 11, title: 'Default', price: '19.99', sku: 'REC-1' }],
      });
      const hmacNoId = signShopifyHmac(noIdBody, TEST_API_SECRET);
      const firstNoId = await processShopifyWebhook(repo, noIdBody, {
        'X-Shopify-Hmac-Sha256': hmacNoId,
        'X-Shopify-Topic': 'products/create',
        'X-Shopify-Shop-Domain': shop,
      });
      assert.equal(firstNoId.processed, true);
      assert.equal(firstNoId.duplicate, false);

      const secondNoId = await processShopifyWebhook(repo, noIdBody, {
        'X-Shopify-Hmac-Sha256': hmacNoId,
        'X-Shopify-Topic': 'products/create',
        'X-Shopify-Shop-Domain': shop,
      });
      assert.equal(secondNoId.duplicate, true);

      // Seed failed recoverable webhook + future-scheduled failed webhook
      const dueEvt = {
        id: 'whevt_due_1',
        workspaceId: wsId,
        shopDomain: shop,
        eventId: 'evt_due_1',
        topic: 'products/create',
        deliveryId: 'deliv_due_1',
        payload: {
          id: 9001,
          title: 'Recovered Lamp',
          vendor: 'RecoverCo',
          product_type: 'Lighting',
          body_html: '<p>Brass lamp</p>',
          updated_at: new Date().toISOString(),
          variants: [{ id: 90011, title: 'Brass', price: '49.00', sku: 'LAMP-1' }],
        },
        status: 'failed' as const,
        retryCount: 1,
        attemptCount: 1,
        nextRetryAt: new Date(Date.now() - 5000).toISOString(),
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 10_000).toISOString(),
      };
      const futureEvt = {
        ...dueEvt,
        id: 'whevt_future_2',
        eventId: 'evt_future_2',
        deliveryId: 'deliv_future_2',
        nextRetryAt: new Date(Date.now() + 300_000).toISOString(),
      };
      await repo.claimShopifyWebhookEvent(dueEvt as any);
      await repo.updateShopifyWebhookEventStatus('evt_due_1', shop, 'products/create', 'failed', 'Transient outage', undefined, dueEvt.nextRetryAt);
      await repo.claimShopifyWebhookEvent(futureEvt as any);
      await repo.updateShopifyWebhookEventStatus('evt_future_2', shop, 'products/create', 'failed', 'Transient outage', undefined, futureEvt.nextRetryAt);

      assert.equal(await repo.countFailedShopifyWebhookEvents(wsId), 2);

      // Authenticated POST /api/shopify/webhooks/recover replays only the due event
      const recRes = await fetch(`${baseUrl}/api/shopify/webhooks/recover`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `aixshop_session=${cookie}`,
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      assert.equal(recRes.status, 200);
      const recJson = await recRes.json();
      assert.equal(recJson.scanned, 1);
      assert.equal(recJson.recovered, 1);
      assert.equal(await repo.countFailedShopifyWebhookEvents(wsId), 1);

      const cat = await repo.loadWorkspaceCatalog(wsId);
      assert.ok(cat?.products.some((p) => p.title === 'Recovered Lamp'));

      // products/update exceeding remaining variantDelta quota fails closed as ignored
      const overQuotaUpdate = JSON.stringify({
        id: 9001,
        title: 'Recovered Lamp',
        vendor: 'RecoverCo',
        updated_at: new Date(Date.now() + 1000).toISOString(),
        variants: [
          { id: 90011, title: 'Brass', price: '49.00', sku: 'LAMP-1' },
          { id: 90012, title: 'Copper', price: '49.00', sku: 'LAMP-2' },
          { id: 90013, title: 'Bronze', price: '49.00', sku: 'LAMP-3' },
        ],
      });
      const overRes = await processShopifyWebhook(repo, overQuotaUpdate, {
        'X-Shopify-Hmac-Sha256': signShopifyHmac(overQuotaUpdate, TEST_API_SECRET),
        'X-Shopify-Topic': 'products/update',
        'X-Shopify-Shop-Domain': shop,
        'X-Shopify-Delivery-Id': 'deliv_over_delta_1',
      });
      assert.equal(overRes.processed, false);
      assert.match(overRes.message || '', /variant SKU\(s\) exceeds workspace limit/i);

      // Unused import sanity check
      assert.equal(typeof recoverFailedShopifyWebhooks, 'function');
      assert.equal(typeof processShopifyComplianceWebhook, 'function');
    });
  });

  describe('4. HTTP Security Headers, Hardened Preview Exception, Health Diagnostics RBAC & Artifact Blocking', () => {
    test('HTTP responses enforce strict preview exception boundaries across dev, AI Studio preview, spoofed headers, and external production', async () => {
      const envKeys = [
        'NODE_ENV',
        'APP_URL',
        'APPLET_ID',
        'K_SERVICE',
        'ALLOW_AISTUDIO_PREVIEW_IFRAME',
        'TRUST_PROXY',
      ] as const;
      const prevEnv: Record<string, string | undefined> = {};
      for (const k of envKeys) prevEnv[k] = process.env[k];

      const withTempServer = async (fn: (srvUrl: string) => Promise<void>) => {
        const tempApp = createApp(repo);
        const srv = http.createServer(tempApp);
        await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
        try {
          const port = (srv.address() as any).port;
          await fn(`http://127.0.0.1:${port}`);
        } finally {
          await new Promise<void>((r) => srv.close(() => r()));
        }
      };

      try {
        // 1. Development allows AI Studio Preview iframe while blocking arbitrary third-party origins
        process.env.NODE_ENV = 'development';
        delete process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME;
        await withTempServer(async (srvUrl) => {
          const devRes = await fetch(`${srvUrl}/api/health/live`);
          assert.equal(devRes.status, 200);
          assert.equal(devRes.headers.get('x-frame-options'), null);
          assert.match(
            devRes.headers.get('content-security-policy') || '',
            /frame-ancestors 'self' https:\/\/aistudio\.google\.com/
          );
        });

        // 2. Authentic AI Studio Shared Preview (NODE_ENV=production + matching preview APP_URL + AI Studio runtime + matching forwarded host)
        process.env.NODE_ENV = 'production';
        process.env.TRUST_PROXY = '1';
        process.env.APP_URL = 'https://ais-pre-sample123.asia-southeast1.run.app';
        process.env.APPLET_ID = '71a4fe4d-fe53-4d38-95f5-061a022374b0';
        process.env.K_SERVICE = 'ais-pre-sample123';
        delete process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME;
        await withTempServer(async (srvUrl) => {
          const previewRes = await fetch(`${srvUrl}/api/health/live`, {
            headers: {
              'X-Forwarded-Host': 'ais-pre-sample123.asia-southeast1.run.app',
              'X-Forwarded-Proto': 'https',
            },
          });
          assert.equal(previewRes.status, 200);
          assert.equal(previewRes.headers.get('x-frame-options'), null);
          assert.match(
            previewRes.headers.get('content-security-policy') || '',
            /frame-ancestors 'self' https:\/\/aistudio\.google\.com/
          );

          // Comma-chained spoofed X-Forwarded-Host MUST NOT receive preview exception
          const chainedRes = await fetch(`${srvUrl}/api/health/live`, {
            headers: { 'X-Forwarded-Host': 'ais-pre-sample123.asia-southeast1.run.app, evil.example.com' },
          });
          assert.equal(chainedRes.headers.get('x-frame-options'), 'DENY');
          assert.match(chainedRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

          // Misconfigured APP_URL pointing to preview while serving external Host MUST NOT receive preview exception
          const mismatchRes = await fetch(`${srvUrl}/api/health/live`, {
            headers: { 'X-Forwarded-Host': 'app.merchant.com' },
          });
          assert.equal(mismatchRes.headers.get('x-frame-options'), 'DENY');
          assert.match(mismatchRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        });

        // 3. Matching preview APP_URL without AI Studio runtime markers or explicit opt-in MUST still deny framing in production
        delete process.env.APPLET_ID;
        delete process.env.K_SERVICE;
        delete process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME;
        await withTempServer(async (srvUrl) => {
          const noRuntimeRes = await fetch(`${srvUrl}/api/health/live`, {
            headers: { 'X-Forwarded-Host': 'ais-pre-sample123.asia-southeast1.run.app' },
          });
          assert.equal(noRuntimeRes.headers.get('x-frame-options'), 'DENY');
          assert.match(noRuntimeRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        });

        // 4. External Production host with spoofed X-Forwarded-Host MUST enforce DENY + frame-ancestors 'none'
        process.env.APP_URL = 'https://app.merchant.com';
        process.env.TRUST_PROXY = '1';
        await withTempServer(async (srvUrl) => {
          const spoofRes = await fetch(`${srvUrl}/api/health/live`, {
            headers: { 'X-Forwarded-Host': 'ais-pre-sample123.asia-southeast1.run.app' },
          });
          assert.equal(spoofRes.headers.get('x-frame-options'), 'DENY');
          assert.match(spoofRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

          const res = await fetch(`${srvUrl}/api/health/live`);
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('x-frame-options'), 'DENY');
          assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
          assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
          assert.equal(res.headers.get('x-permitted-cross-domain-policies'), 'none');
          assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/);
          assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        });

        // 5. TRUST_PROXY=false ignores X-Forwarded-Host completely even in AI Studio runtime
        process.env.TRUST_PROXY = 'false';
        process.env.APP_URL = 'https://ais-pre-sample123.asia-southeast1.run.app';
        process.env.APPLET_ID = '71a4fe4d-fe53-4d38-95f5-061a022374b0';
        process.env.K_SERVICE = 'ais-pre-sample123';
        await withTempServer(async (srvUrl) => {
          const untrustedProxyRes = await fetch(`${srvUrl}/api/health/live`, {
            headers: { 'X-Forwarded-Host': 'ais-pre-sample123.asia-southeast1.run.app' },
          });
          assert.equal(untrustedProxyRes.headers.get('x-frame-options'), 'DENY');
          assert.match(untrustedProxyRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        });
      } finally {
        for (const k of envKeys) {
          if (prevEnv[k] === undefined) delete process.env[k];
          else process.env[k] = prevEnv[k];
        }
      }
    });

    test('Public health endpoints omit internal diagnostics, /api/health/diagnostics requires platform operator auth & redacts DB errors, and artifact bypasses return 404', async () => {
      const prevOpsSecret = process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET;
      const OPS_SECRET = 'phase1_ops_diagnostics_secret_32_chars_ok';
      process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET = OPS_SECRET;

      // Register a normal merchant workspace owner to prove ordinary customers receive 403 on /api/health/diagnostics
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: `merchant-diag-${Date.now()}@example.com`,
          password: 'MerchantDiagPassword123!',
          fullName: 'Normal Owner',
          workspaceName: 'Normal Store',
        }),
      });
      assert.equal(regRes.status, 201);
      const merchantCookie = extractSessionCookie(regRes);
      const regJson = await regRes.json();

      // Verify artifact path + image_cf1e2776.png + double-encoded bypasses return 404
      for (const blockedPath of [
        '/assets/aistudio/image_cf1e2776.png',
        '/assets/%2561istudio/image_cf1e2776.png',
        '/image_cf1e2776.png',
      ]) {
        const artRes = await fetch(`${baseUrl}${blockedPath}`);
        assert.equal(artRes.status, 404);
      }

      // Redacted /api/health/diagnostics failure reason and minimal public /api/health/ready
      const leakyRepo: any = Object.create(repo);
      leakyRepo.getBackendType = () => 'postgres';
      leakyRepo.ping = async () => true;
      leakyRepo.checkSchemaReadiness = async () => {
        throw new Error('Failed connecting to postgres://admin:SuperSecretPass99@db.internal:5432/aixshop');
      };
      const leakyApp = createApp(leakyRepo);
      const leakySrv = http.createServer(leakyApp);
      await new Promise<void>((r) => leakySrv.listen(0, '127.0.0.1', () => r()));
      try {
        const port = (leakySrv.address() as any).port;
        const leakyBase = `http://127.0.0.1:${port}`;

        // Public endpoints must remain minimal (no database/config/monitoring/authRateLimiter/uptime)
        for (const pubPath of ['/api/health/live', '/api/health/ready', '/api/health']) {
          const pubRes = await fetch(`${leakyBase}${pubPath}`);
          const pubJson = await pubRes.json();
          assert.deepEqual(
            Object.keys(pubJson).sort(),
            ['probe', 'requestId', 'service', 'status', 'timestamp', 'version']
          );
          assert.equal(pubJson.database, undefined);
          assert.equal(pubJson.config, undefined);
          assert.equal(pubJson.monitoring, undefined);
          assert.equal(pubJson.authRateLimiter, undefined);
          assert.equal(pubJson.uptime, undefined);
        }

        // Unauthenticated diagnostics -> 401
        const unauthDiag = await fetch(`${leakyBase}/api/health/diagnostics`);
        assert.equal(unauthDiag.status, 401);

        // Normal workspace owner -> 403
        const merchantDiag = await fetch(`${leakyBase}/api/health/diagnostics`, {
          headers: { Cookie: `aixshop_session=${merchantCookie}` },
        });
        assert.equal(merchantDiag.status, 403);
        const merchantDiagJson = await merchantDiag.json();
        assert.equal(merchantDiagJson.code, 'FORBIDDEN_OPS_DIAGNOSTICS_REQUIRED');

        // Grant platform_reviewer -> 200 with redacted DB reason
        await repo.setPlatformReviewerGrant({
          userId: regJson.user.id,
          platformRole: 'platform_reviewer',
          scopes: ['evidence:read'],
        });
        const grantedDiag = await fetch(`${leakyBase}/api/health/diagnostics`, {
          headers: { Cookie: `aixshop_session=${merchantCookie}` },
        });
        assert.equal(grantedDiag.status, 200);
        const grantedJson = await grantedDiag.json();
        assert.equal(grantedJson.database.backend, 'postgres');
        assert.doesNotMatch(grantedJson.database.reason, /SuperSecretPass99/);
        assert.match(grantedJson.database.reason, /\*\*\*:\*\*\*@/);

        // Dedicated ops token -> 200 with redacted DB reason
        const tokenDiag = await fetch(`${leakyBase}/api/health/diagnostics`, {
          headers: { 'X-AIXSHOP-Ops-Token': OPS_SECRET },
        });
        assert.equal(tokenDiag.status, 200);
        const tokenJson = await tokenDiag.json();
        assert.doesNotMatch(tokenJson.database.reason, /SuperSecretPass99/);
        assert.match(tokenJson.database.reason, /\*\*\*:\*\*\*@/);
      } finally {
        if (prevOpsSecret === undefined) delete process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET;
        else process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET = prevOpsSecret;
        await new Promise<void>((r) => leakySrv.close(() => r()));
      }
    });

    test('PostgresRepository SQL contracts handle email verification tokens, GDPR redaction, and webhook recovery cleanly', async () => {
      const queries: Array<{ sql: string; params?: any[] }> = [];
      const mockClient = {
        query: async (sql: string, params?: any[]) => {
          queries.push({ sql, params });
          if (sql.includes('UPDATE email_verification_tokens') && sql.includes('RETURNING')) {
            return { rowCount: 1, rows: [{ id: 'emv_1', userId: 'usr_1' }] };
          }
          if (sql.includes('UPDATE users') && sql.includes('email_verified_at')) {
            return { rowCount: 1, rows: [{ emailVerifiedAt: '2026-12-01T00:00:00.000Z' }] };
          }
          if (sql.includes('SELECT DISTINCT workspace_id')) {
            return { rowCount: 1, rows: [{ workspace_id: 'ws_pg_1' }] };
          }
          if (sql.includes('UPDATE shopify_connections')) {
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes('DELETE FROM shopify_oauth_states')) {
            return { rowCount: 2, rows: [] };
          }
          if (sql.includes('DELETE FROM shopify_product_provenance')) {
            return { rowCount: 4, rows: [] };
          }
          return { rowCount: 0, rows: [] };
        },
        release: () => {},
      };
      const mockPool: any = {
        connect: async () => mockClient,
        query: async (sql: string, params?: any[]) => {
          queries.push({ sql, params });
          if (sql.includes('COUNT(*)::int AS count')) {
            return { rows: [{ count: 3 }], rowCount: 1 };
          }
          if (sql.includes('FROM shopify_webhook_events')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: 'whevt_pg_1',
                  workspaceId: 'ws_pg_1',
                  shopDomain: 'pg-shop.myshopify.com',
                  eventId: 'evt_pg_1',
                  topic: 'products/create',
                  deliveryId: 'deliv_pg_1',
                  payload: { id: 10 },
                  status: 'failed',
                  retryCount: 1,
                  attemptCount: 1,
                  leaseOwner: null,
                  leaseExpiresAt: null,
                  lastError: 'timeout',
                  nextRetryAt: '2026-12-01T00:00:00.000Z',
                  processedAt: null,
                  createdAt: '2026-12-01T00:00:00.000Z',
                  updatedAt: '2026-12-01T00:00:00.000Z',
                },
              ],
            };
          }
          if (sql.includes('INSERT INTO shopify_compliance_events')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: 'gdpr_pg_1',
                  topic: 'shop/redact',
                  shopDomain: 'pg-shop.myshopify.com',
                  workspaceId: 'ws_pg_1',
                  deliveryId: 'deliv_1',
                  eventKey: 'deliv_1',
                  customerId: null,
                  ordersRequestedCount: 0,
                  payload: { shop_domain: 'pg-shop.myshopify.com' },
                  actionTaken: 'redacted_shop_connections_states_and_provenance',
                  processedAt: '2026-12-01T00:00:00.000Z',
                  createdAt: '2026-12-01T00:00:00.000Z',
                },
              ],
            };
          }
          return { rows: [], rowCount: 0 };
        },
        end: async () => {},
      };

      const pgRepo = new PostgresRepository(mockPool);

      await pgRepo.createEmailVerificationToken({
        id: 'emv_1',
        userId: 'usr_1',
        tokenHash: 'hash_abc',
        expiresAt: '2026-12-02T00:00:00.000Z',
        requestedIp: '127.0.0.1',
      });
      assert.ok(queries.some((q) => q.sql.includes('INSERT INTO email_verification_tokens')));

      const consumed = await pgRepo.consumeEmailVerificationToken('hash_abc');
      assert.deepEqual(consumed, { userId: 'usr_1', emailVerifiedAt: '2026-12-01T00:00:00.000Z' });

      const failedCount = await pgRepo.countFailedShopifyWebhookEvents('ws_pg_1');
      assert.equal(failedCount, 3);

      const recoverable = await pgRepo.listRecoverableShopifyWebhookEvents({ workspaceId: 'ws_pg_1' });
      assert.equal(recoverable.length, 1);
      assert.equal(recoverable[0].eventId, 'evt_pg_1');
      assert.equal(recoverable[0].nextRetryAt, '2026-12-01T00:00:00.000Z');

      const compliance = await pgRepo.recordShopifyComplianceEvent({
        id: 'gdpr_pg_1',
        topic: 'shop/redact',
        shopDomain: 'pg-shop.myshopify.com',
        workspaceId: 'ws_pg_1',
        deliveryId: 'deliv_1',
        eventKey: 'deliv_1',
        customerId: null,
        ordersRequestedCount: 0,
        payload: { shop_domain: 'pg-shop.myshopify.com' },
        actionTaken: 'redacted_shop_connections_states_and_provenance',
        processedAt: '2026-12-01T00:00:00.000Z',
        createdAt: '2026-12-01T00:00:00.000Z',
      });
      assert.equal(compliance.recorded, true);
      assert.equal(compliance.duplicate, false);

      const redacted = await pgRepo.redactShopifyShopData('pg-shop.myshopify.com');
      assert.deepEqual(redacted, {
        workspacesAffected: ['ws_pg_1'],
        redactedConnections: 1,
        clearedOauthStates: 2,
        deletedProvenanceRows: 4,
      });
    });
  });
});
