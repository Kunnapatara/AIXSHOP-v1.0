import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { createApp } from './app';
import { MemoryRepository } from './db/memoryRepository';
import { StripeBillingProvider, setBillingProvider } from './billing/providerAdapter';
import { BillingService, retryFailedBillingEmails } from './services/billingService';
import { isSubscriptionPeriodExpired } from './services/entitlementService';
import {
  clearDevEmailOutbox,
  getDevEmailOutbox,
  sendTransactionalEmail,
  setCustomEmailTransport,
} from './services/emailService';
import { decryptCredential, encryptCredential, signShopifyWebhookHmac } from './security/encryption';
import { hashReviewerServiceSecret } from './security/reviewerAuth';
import { generateSessionToken, hashSessionToken } from './security/tokens';
import {
  handleShopifyCallback,
  initiateShopifyConnect,
} from './shopify/oauthService';
import {
  processShopifyComplianceWebhook,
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

function signStripeV1(rawBody: string, secret: string, ts: number): string {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

function buildShopifyCallbackHmac(params: Record<string, any>, secret: string): string {
  const keys = Object.keys(params)
    .filter((k) => k !== 'hmac' && k !== 'signature')
    .sort();
  const msg = keys
    .map((k) => {
      const val = params[k];
      if (Array.isArray(val)) {
        return `${k}=[${val.map((v) => JSON.stringify(String(v ?? ''))).join(', ')}]`;
      }
      return `${k}=${String(val ?? '')}`;
    })
    .join('&');
  return crypto.createHmac('sha256', secret).update(msg).digest('hex');
}

function makeSampleProduct(id: string, sku: string, price = 49.99): Product {
  return {
    id,
    title: `Product ${id}`,
    brand: 'AIXBrand',
    category: 'Apparel',
    description: 'Clean test catalog item for readiness audit',
    image: 'https://cdn.example.com/item.jpg',
    status: 'active',
    completenessScore: 85,
    evidenceCoverageScore: 0,
    externalDiscoveryStatus: 'unindexed',
    attributes: {},
    variants: [
      {
        id: `${id}_var_1`,
        sku,
        title: `${id} Default`,
        barcode: '00012345678905',
        price,
        attributes: { Size: 'M', mpn: `MPN-${sku}` },
      },
    ],
    offers: [],
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: new Date().toISOString(),
  };
}

describe('AIXSHOP v1.0 — Offline Commercial Readiness Verification (Domains A, B, D, E)', () => {
  const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const TEST_STRIPE_WEBHOOK_SECRET = 'whsec_offline_test_fixture_1234567890';
  const TEST_SHOPIFY_SECRET = 'shpss_offline_test_fixture_1234567890';
  const TEST_SHOPIFY_KEY = 'shpka_offline_test_fixture';
  const savedEnv = { ...process.env };

  let repo: MemoryRepository;
  let server: http.Server;
  let baseUrl: string;

  async function registerTenant(email: string, workspaceName: string, fullName = 'Tenant Owner') {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'StrongPassword#2026!',
        fullName,
        workspaceName,
      }),
    });
    assert.equal(res.status, 201, `Registration failed for ${email}`);
    const body = (await res.json()) as any;
    const cookie = extractSessionCookie(res);
    return {
      user: body.user,
      workspace: body.workspace,
      cookie,
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: `aixshop_session=${cookie}`,
      },
    };
  }

  before(async () => {
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = TEST_ENC_KEY;
    process.env.SHOPIFY_API_KEY = TEST_SHOPIFY_KEY;
    process.env.SHOPIFY_API_SECRET = TEST_SHOPIFY_SECRET;
    process.env.STRIPE_WEBHOOK_SECRET = TEST_STRIPE_WEBHOOK_SECRET;
    process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET = 'ops_diag_secret_offline_readiness_verification_32chars';

    repo = new MemoryRepository(false);
    const app = createApp(repo);
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as net.AddressInfo;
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
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  beforeEach(() => {
    setCustomEmailTransport(null);
    setBillingProvider(null as any);
    clearDevEmailOutbox();
    delete process.env.REQUIRE_EMAIL_VERIFICATION_FOR_BILLING;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.SMTP_FROM;
    delete process.env.SMTP_STARTTLS;
    delete process.env.SMTP_REJECT_UNAUTHORIZED;
  });

  // =========================================================================
  // DOMAIN A: Tenant Isolation & Security
  // =========================================================================
  describe('Domain A: Tenant Isolation, IDOR Defense, Reviewer Separation & Background Workers', () => {
    test('cross-tenant HTTP IDOR attempts across actions, audits, and guest transfers fail without leaking or mutating sibling workspace', async () => {
      const tenantA = await registerTenant('tenant_a_idor@example.com', 'Tenant A Store');
      const tenantB = await registerTenant('tenant_b_idor@example.com', 'Tenant B Store');

      // Give both workspaces paid Starter entitlements so report/audit endpoints are reachable
      for (const wsId of [tenantA.workspace.id, tenantB.workspace.id]) {
        await repo.saveSubscription({
          id: `sub_${wsId}`,
          workspaceId: wsId,
          provider: 'sandbox',
          customerId: `cus_${wsId}`,
          subscriptionId: `sub_ext_${wsId}`,
          tier: 'Starter',
          status: 'active',
          currentPeriodStart: new Date().toISOString(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86400_000).toISOString(),
          cancelAtPeriodEnd: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }

      // Seed Tenant A catalog with a product missing GTIN so audit generates a real actionable remediation item
      const prodA = makeSampleProduct('prod_a_1', 'SKU-A-1');
      prodA.variants[0].barcode = '';
      await repo.saveWorkspaceCatalog(tenantA.workspace.id, {
        products: [prodA],
        variants: [],
        offers: [],
        findings: [],
        actions: [],
        evidence: [],
        storeProfile: (await repo.getStoreByWorkspace(tenantA.workspace.id))!,
      });

      const auditARes = await fetch(`${baseUrl}/api/audit/run`, {
        method: 'POST',
        headers: tenantA.headers,
      });
      assert.equal(auditARes.status, 200);
      const auditABody = (await auditARes.json()) as any;
      const auditAId = auditABody.auditRun.id;

      const catalogABefore = await repo.loadWorkspaceCatalog(tenantA.workspace.id);
      assert.ok(catalogABefore!.actions.length > 0, 'Expected audit run to generate at least one action');
      const targetActionId = catalogABefore!.actions[0].id;
      const initialActionStatus = catalogABefore!.actions[0].status;

      // Tenant B tries to approve/dismiss/recheck Tenant A's real action ID
      for (const op of ['approve', 'dismiss', 'recheck']) {
        const res = await fetch(`${baseUrl}/api/catalog/actions/${targetActionId}/${op}`, {
          method: 'POST',
          headers: tenantB.headers,
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 404, `Expected 404 when Tenant B invokes ${op} on Tenant A action`);
      }

      // Tenant A action remains completely untouched
      const catalogA = await repo.loadWorkspaceCatalog(tenantA.workspace.id);
      assert.equal(catalogA!.actions[0].status, initialActionStatus);

      // Tenant B tries to fetch Tenant A's audit run snapshot or compare using Tenant A's audit ID
      const crossAuditRes = await fetch(`${baseUrl}/api/audit/${auditAId}`, {
        headers: tenantB.headers,
      });
      assert.equal(crossAuditRes.status, 404);

      const crossCompareRes = await fetch(
        `${baseUrl}/api/audit/compare?baseId=${auditAId}&targetId=${auditAId}`,
        { headers: tenantB.headers }
      );
      assert.equal(crossCompareRes.status, 404);

      // Guest transfer authorized for Tenant A cannot be committed by Tenant B
      const guestPayload = {
        products: [makeSampleProduct('guest_p1', 'GUEST-1')],
        variants: [],
        offers: [],
        findings: [],
        actions: [],
        evidence: [],
        storeProfile: { name: 'Guest', domain: '', websiteUrl: '', currency: 'USD', skuCount: 1, catalogCompletenessAvg: 0, truthBoundaryStrictness: 'standard', tier: 'Free Audit', connectors: [] },
      };

      const authGuestRes = await fetch(`${baseUrl}/api/catalog/guest-transfer/authorize`, {
        method: 'POST',
        headers: tenantA.headers,
        body: JSON.stringify({
          idempotencyKey: 'idem-cross-tenant-1',
          conflictStrategy: 'skip_existing',
          payload: guestPayload,
        }),
      });
      assert.equal(authGuestRes.status, 200);
      const authGuestBody = (await authGuestRes.json()) as any;

      const crossCommitRes = await fetch(`${baseUrl}/api/catalog/guest-transfer/commit`, {
        method: 'POST',
        headers: tenantB.headers,
        body: JSON.stringify({
          transferToken: authGuestBody.transferToken,
          idempotencyKey: 'idem-cross-tenant-1',
          conflictStrategy: 'skip_existing',
          payload: guestPayload,
        }),
      });
      assert.ok(crossCommitRes.status >= 400 && crossCommitRes.status < 500);
      const catalogB = await repo.loadWorkspaceCatalog(tenantB.workspace.id);
      assert.equal(catalogB?.products?.length || 0, 0);

      // Tenant B cannot override targetWorkspaceId on authorize or commit
      const overrideAuth = await fetch(`${baseUrl}/api/catalog/guest-transfer/authorize`, {
        method: 'POST',
        headers: tenantB.headers,
        body: JSON.stringify({
          targetWorkspaceId: tenantA.workspace.id,
          idempotencyKey: 'idem-override',
          payload: guestPayload,
        }),
      });
      assert.equal(overrideAuth.status, 403);
    });

    test('admin/diagnostics and platform reviewer authorization are strictly isolated from workspace owners', async () => {
      const tenant = await registerTenant('owner_not_reviewer@example.com', 'Owner Workspace');
      const prod = makeSampleProduct('prod_ev_1', 'SKU-EV-1');
      await repo.saveWorkspaceCatalog(tenant.workspace.id, {
        products: [prod],
        variants: [],
        offers: [],
        findings: [],
        actions: [],
        evidence: [],
        storeProfile: (await repo.getStoreByWorkspace(tenant.workspace.id))!,
      });

      const subEv = await repo.submitEvidenceDocument({
        workspaceId: tenant.workspace.id,
        productId: prod.id,
        title: 'GS1 Certificate',
        type: 'gtin_exemption_proof',
        issuer: 'GS1',
        submittedByUserId: tenant.user.id,
      });

      // Normal workspace owner session MUST be denied both /api/health/diagnostics and /api/catalog/evidence/:id/review
      const diagDenied = await fetch(`${baseUrl}/api/health/diagnostics`, {
        headers: { Authorization: `Bearer ${tenant.cookie}` },
      });
      assert.equal(diagDenied.status, 403);

      const reviewDenied = await fetch(
        `${baseUrl}/api/catalog/evidence/${subEv.evidence.id}/review`,
        {
          method: 'POST',
          headers: tenant.headers,
          body: JSON.stringify({ decision: 'approved', reason: 'Self-approval attempt' }),
        }
      );
      assert.equal(reviewDenied.status, 403);

      // Service reviewer principal works with explicit service credential & ops token grants diagnostics
      const reviewerSecret = 'srv_reviewer_offline_secret_token_9999';
      await repo.saveReviewerServicePrincipal({
        id: 'rev_sp_1',
        principalId: 'qa-reviewer',
        displayName: 'QA Reviewer',
        secretHash: hashReviewerServiceSecret(reviewerSecret),
        keyId: 'key_1',
        scopes: ['evidence:review', 'evidence:read'],
        status: 'active',
      });

      const reviewAllowed = await fetch(
        `${baseUrl}/api/catalog/evidence/${subEv.evidence.id}/review`,
        {
          method: 'POST',
          headers: {
            ...tenant.headers,
            'x-aixshop-reviewer-token': reviewerSecret,
          },
          body: JSON.stringify({ decision: 'approved', reason: 'Verified GS1 certificate' }),
        }
      );
      assert.equal(reviewAllowed.status, 200);

      const diagAllowed = await fetch(`${baseUrl}/api/health/diagnostics`, {
        headers: {
          'x-aixshop-ops-token': process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET!,
        },
      });
      assert.equal(diagAllowed.status, 200);
    });

    test('background recovery workers respect workspace filters and isolate tenant recipients/state', async () => {
      const tenantA = await registerTenant('bg_a@example.com', 'BG Tenant A');
      const tenantB = await registerTenant('bg_b@example.com', 'BG Tenant B');

      // Seed failed Shopify webhook events for both workspaces
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      await repo.saveShopifyConnection({
        id: 'sconn_a',
        workspaceId: tenantA.workspace.id,
        shopDomain: 'bg-a.myshopify.com',
        accessTokenEncrypted: encryptCredential('shpat_a_secret', TEST_ENC_KEY),
        grantedScopes: 'read_products',
        keyVersion: 'v1',
        status: 'connected',
        installedAt: pastIso,
        lastVerifiedAt: pastIso,
        createdAt: pastIso,
        updatedAt: pastIso,
      });
      await repo.saveShopifyConnection({
        id: 'sconn_b',
        workspaceId: tenantB.workspace.id,
        shopDomain: 'bg-b.myshopify.com',
        accessTokenEncrypted: encryptCredential('shpat_b_secret', TEST_ENC_KEY),
        grantedScopes: 'read_products',
        keyVersion: 'v1',
        status: 'connected',
        installedAt: pastIso,
        lastVerifiedAt: pastIso,
        createdAt: pastIso,
        updatedAt: pastIso,
      });

      const claimA = await repo.claimShopifyWebhookEvent({
        id: 'whevt_a_1',
        workspaceId: tenantA.workspace.id,
        shopDomain: 'bg-a.myshopify.com',
        eventId: 'evt_a_1',
        topic: 'app/uninstalled',
        payload: { id: 1 },
        status: 'processing',
        retryCount: 0,
        createdAt: pastIso,
        updatedAt: pastIso,
      });
      await repo.updateShopifyWebhookEventStatus(
        'evt_a_1',
        'bg-a.myshopify.com',
        'app/uninstalled',
        'failed',
        'transient timeout',
        claimA.leaseOwner,
        pastIso
      );

      const claimB = await repo.claimShopifyWebhookEvent({
        id: 'whevt_b_1',
        workspaceId: tenantB.workspace.id,
        shopDomain: 'bg-b.myshopify.com',
        eventId: 'evt_b_1',
        topic: 'app/uninstalled',
        payload: { id: 2 },
        status: 'processing',
        retryCount: 0,
        createdAt: pastIso,
        updatedAt: pastIso,
      });
      await repo.updateShopifyWebhookEventStatus(
        'evt_b_1',
        'bg-b.myshopify.com',
        'app/uninstalled',
        'failed',
        'transient timeout',
        claimB.leaseOwner,
        pastIso
      );

      // Recover ONLY Tenant A webhooks
      const recSummary = await recoverFailedShopifyWebhooks(repo, {
        workspaceId: tenantA.workspace.id,
      });
      assert.equal(recSummary.scanned, 1);
      assert.equal(recSummary.recovered, 1);

      // Tenant A disconnected by app/uninstalled replay, Tenant B remains connected & unrecovered
      const connA = await repo.getShopifyConnection(tenantA.workspace.id);
      const connB = await repo.getShopifyConnection(tenantB.workspace.id);
      assert.equal(connA?.status, 'disconnected');
      assert.equal(connB?.status, 'connected');
      assert.equal(await repo.countFailedShopifyWebhookEvents(tenantB.workspace.id), 1);

      // Billing email failure recovery targets exact workspace recipient only
      await repo.createOrClaimBillingEmailDelivery({
        id: 'bed_a_fail',
        workspaceId: tenantA.workspace.id,
        deliveryKey: 'del_key_a_1',
        eventType: 'initial_payment_confirmed',
        recipientEmail: tenantA.user.email,
        tier: 'Starter',
        amountCents: 4900,
        currency: 'USD',
      });
      await repo.updateBillingEmailDeliveryStatus('bed_a_fail', {
        status: 'failed',
        errorMessage: 'temporary outage',
        nextRetryAt: pastIso,
      });

      const deliveredTo: string[] = [];
      setCustomEmailTransport(async (mail) => {
        deliveredTo.push(mail.to);
        return { delivered: true, mode: 'custom_transport', messageId: 'msg_rec_1' };
      });

      const emailRecovery = await retryFailedBillingEmails(repo, { limit: 10 });
      assert.equal(emailRecovery.sent, 1);
      assert.deepEqual(deliveredTo, [tenantA.user.email]);
    });
  });

  // =========================================================================
  // DOMAIN B: Retention, Deletion & Data Integrity
  // =========================================================================
  describe('Domain B: Retention Cleanup, Cascading Deletion & Data Integrity', () => {
    test('deleteAccountAndOwnedWorkspaces removes all sole-owned workspace/user data without orphans, preserves shared workspaces & siblings, and is idempotent', async () => {
      const userA = await registerTenant('delete_a@example.com', 'Delete A Sole Workspace');
      const userB = await registerTenant('keep_b@example.com', 'Sibling B Workspace');

      // Create shared workspace C owned by B, with membership for A too
      const sharedWsRes = await repo.createWorkspace(
        { id: 'ws_shared_c', name: 'Shared C', slug: 'shared-c' },
        userB.user.id
      );
      assert.equal(sharedWsRes.workspace.id, 'ws_shared_c');
      // Add userA to shared workspace C by reaching into repository memberships
      (repo as any).memberships.set('mem_a_shared', {
        id: 'mem_a_shared',
        workspaceId: 'ws_shared_c',
        userId: userA.user.id,
        role: 'member',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Populate multi-domain records for Tenant A & Tenant B
      const prodA = makeSampleProduct('p_del_a', 'DEL-A-1');
      const prodB = makeSampleProduct('p_keep_b', 'KEEP-B-1');
      await repo.saveWorkspaceCatalog(userA.workspace.id, {
        products: [prodA],
        variants: [],
        offers: [],
        findings: [],
        actions: [],
        evidence: [],
        storeProfile: (await repo.getStoreByWorkspace(userA.workspace.id))!,
      });
      await repo.saveWorkspaceCatalog(userB.workspace.id, {
        products: [prodB],
        variants: [],
        offers: [],
        findings: [],
        actions: [],
        evidence: [],
        storeProfile: (await repo.getStoreByWorkspace(userB.workspace.id))!,
      });

      await repo.executeWorkspaceAudit(userA.workspace.id);
      await repo.executeWorkspaceAudit(userB.workspace.id);

      await repo.saveShopifyConnection({
        id: 'sc_del_a',
        workspaceId: userA.workspace.id,
        shopDomain: 'del-a.myshopify.com',
        accessTokenEncrypted: 'enc_a',
        grantedScopes: 'read_products',
        keyVersion: 'v1',
        status: 'connected',
        installedAt: new Date().toISOString(),
        lastVerifiedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await repo.saveShopifyConnection({
        id: 'sc_keep_b',
        workspaceId: userB.workspace.id,
        shopDomain: 'keep-b.myshopify.com',
        accessTokenEncrypted: 'enc_b',
        grantedScopes: 'read_products',
        keyVersion: 'v1',
        status: 'connected',
        installedAt: new Date().toISOString(),
        lastVerifiedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await repo.saveShopifyOAuthState({
        id: 'oauth_del_a',
        workspaceId: userA.workspace.id,
        shopDomain: 'del-a.myshopify.com',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      await repo.upsertProductProvenance({
        workspaceId: userA.workspace.id,
        productId: prodA.id,
        sourcePlatform: 'manual_import',
        externalProductId: 'ext_a',
        verifiedAt: new Date().toISOString(),
      } as any);
      await repo.acquireWorkspaceOperationLease(userA.workspace.id, 'shopify_sync', 'owner_a', 60_000);
      await repo.createPasswordResetToken({
        id: 'prt_a',
        userId: userA.user.id,
        tokenHash: 'hash_prt_a',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      await repo.createEmailVerificationToken({
        id: 'evt_a',
        userId: userA.user.id,
        tokenHash: 'hash_evt_a',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      await repo.saveWorkspaceBusinessProfile({
        workspaceId: userA.workspace.id,
        legalName: 'A Legal LLC',
      } as any);
      await repo.createOrClaimBillingEmailDelivery({
        id: 'bed_del_a',
        workspaceId: userA.workspace.id,
        deliveryKey: 'del_a_key',
        eventType: 'initial_payment_confirmed',
        recipientEmail: userA.user.email,
      });

      // Execute account & owned workspace deletion for User A
      const delResult = await repo.deleteAccountAndOwnedWorkspaces(userA.user.id);
      assert.equal(delResult.deletedUserId, userA.user.id);
      assert.deepEqual(delResult.deletedWorkspaceIds, [userA.workspace.id]);
      assert.deepEqual(delResult.preservedSharedWorkspaceIds, ['ws_shared_c']);
      assert.ok(delResult.deletedSessionsCount >= 1);

      // Zero orphaned records for User A & Workspace A
      assert.equal(await repo.getUserById(userA.user.id), null);
      assert.equal(await repo.getWorkspaceById(userA.workspace.id), null);
      assert.equal(await repo.getStoreByWorkspace(userA.workspace.id), null);
      assert.equal(await repo.loadWorkspaceCatalog(userA.workspace.id), null);
      assert.equal(await repo.getShopifyConnection(userA.workspace.id), null);
      assert.equal((await repo.getProductProvenance(userA.workspace.id)).length, 0);
      assert.equal((await repo.getAuditRunsHistory(userA.workspace.id)).totalCount, 0);
      assert.equal(await repo.getWorkspaceBusinessProfile(userA.workspace.id), null);
      assert.equal((await repo.listBillingEmailDeliveries(userA.workspace.id)).length, 0);

      // Verify user A session is rejected on /api/auth/me
      const meAfterDelete = await fetch(`${baseUrl}/api/auth/me`, { headers: userA.headers });
      assert.equal(meAfterDelete.status, 401);

      // Shared workspace C and Sibling Tenant B remain completely intact
      assert.ok(await repo.getWorkspaceById('ws_shared_c'));
      assert.ok(await repo.getMembership('ws_shared_c', userB.user.id));
      assert.equal(await repo.getMembership('ws_shared_c', userA.user.id), null);
      assert.ok(await repo.getWorkspaceById(userB.workspace.id));
      assert.equal((await repo.loadWorkspaceCatalog(userB.workspace.id))?.products.length, 1);
      assert.equal((await repo.getAuditRunsHistory(userB.workspace.id)).totalCount, 1);
      assert.ok(await repo.getShopifyConnection(userB.workspace.id));

      // Idempotent re-run causes no error or sibling impact
      const secondRun = await repo.deleteAccountAndOwnedWorkspaces(userA.user.id);
      assert.deepEqual(secondRun.deletedWorkspaceIds, []);
      assert.deepEqual(secondRun.preservedSharedWorkspaceIds, []);
      assert.equal(secondRun.deletedSessionsCount, 0);
      assert.ok(await repo.getWorkspaceById(userB.workspace.id));
    });

    test('purgeExpiredEphemeralRecords deletes only expired/stale ephemeral records, preserves active records, and is idempotent', async () => {
      const tenant = await registerTenant('retention@example.com', 'Retention Workspace');
      const now = new Date();
      const pastIso = new Date(now.getTime() - 60_000).toISOString();
      const futureIso = new Date(now.getTime() + 600_000).toISOString();
      const oldUsedIso = new Date(now.getTime() - 10 * 86400_000).toISOString();

      // Expired & active sessions
      await repo.createSession({
        id: 'sess_exp_1',
        sessionTokenHash: 'tok_sess_exp_1',
        userId: tenant.user.id,
        activeWorkspaceId: tenant.workspace.id,
        expiresAt: pastIso,
      });
      await repo.createSession({
        id: 'sess_act_1',
        sessionTokenHash: 'tok_sess_act_1',
        userId: tenant.user.id,
        activeWorkspaceId: tenant.workspace.id,
        expiresAt: futureIso,
      });

      const recentUsedIso = new Date(now.getTime() - 3600_000).toISOString();

      // Expired unused password reset & old used token vs recently-used & active tokens
      await repo.createPasswordResetToken({
        id: 'prt_exp',
        userId: tenant.user.id,
        tokenHash: 'hash_prt_exp',
        expiresAt: pastIso,
      });
      // Manipulate old used token
      await repo.createPasswordResetToken({
        id: 'prt_old_used',
        userId: tenant.user.id,
        tokenHash: 'hash_prt_old_used',
        expiresAt: futureIso,
      });
      (repo as any).passwordResetTokens.get('hash_prt_old_used').usedAt = oldUsedIso;

      // Recently used token within 7d retention window (must be preserved)
      await repo.createPasswordResetToken({
        id: 'prt_recent_used',
        userId: tenant.user.id,
        tokenHash: 'hash_prt_recent_used',
        expiresAt: futureIso,
      });
      (repo as any).passwordResetTokens.get('hash_prt_recent_used').usedAt = recentUsedIso;

      // Active token
      await repo.createPasswordResetToken({
        id: 'prt_act',
        userId: tenant.user.id,
        tokenHash: 'hash_prt_act',
        expiresAt: futureIso,
      });

      // Expired, old-used, recently-used, and active email verification tokens
      await repo.createEmailVerificationToken({
        id: 'ev_exp',
        userId: tenant.user.id,
        tokenHash: 'hash_ev_exp',
        expiresAt: pastIso,
      });
      await repo.createEmailVerificationToken({
        id: 'ev_old_used',
        userId: tenant.user.id,
        tokenHash: 'hash_ev_old_used',
        expiresAt: futureIso,
      });
      (repo as any).emailVerificationTokens.get('hash_ev_old_used').usedAt = oldUsedIso;
      await repo.createEmailVerificationToken({
        id: 'ev_recent_used',
        userId: tenant.user.id,
        tokenHash: 'hash_ev_recent_used',
        expiresAt: futureIso,
      });
      (repo as any).emailVerificationTokens.get('hash_ev_recent_used').usedAt = recentUsedIso;
      await repo.createEmailVerificationToken({
        id: 'ev_act',
        userId: tenant.user.id,
        tokenHash: 'hash_ev_act',
        expiresAt: futureIso,
      });

      // Expired vs active Shopify OAuth states
      await repo.saveShopifyOAuthState({
        id: 'state_exp',
        workspaceId: tenant.workspace.id,
        shopDomain: 'exp.myshopify.com',
        expiresAt: pastIso,
      });
      await repo.saveShopifyOAuthState({
        id: 'state_act',
        workspaceId: tenant.workspace.id,
        shopDomain: 'act.myshopify.com',
        expiresAt: futureIso,
      });

      // Expired vs active workspace operation lease
      (repo as any).workspaceOperationLeases.set(`${tenant.workspace.id}::expired_op`, {
        workspaceId: tenant.workspace.id,
        operationKey: 'expired_op',
        leaseOwner: 'old_owner',
        leaseExpiresAt: now.getTime() - 5000,
      });
      await repo.acquireWorkspaceOperationLease(tenant.workspace.id, 'active_op', 'cur_owner', 60_000);

      // Expired vs active rate limits
      await repo.consumeRateLimit('rl_exp', 5, -1000);
      await repo.consumeRateLimit('rl_act', 5, 60_000);

      // Expired pending, expired status, committed (preserved), and unexpired pending (preserved) guest transfers
      await repo.createGuestTransferAuthorization({
        id: 'gta_exp',
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        tokenHash: 'hash_gta_exp',
        idempotencyKey: 'k_exp',
        payloadSha256: 'sha_exp',
        conflictStrategy: 'skip_existing',
        status: 'pending',
        expiresAt: pastIso,
        createdAt: pastIso,
        updatedAt: pastIso,
      });
      await repo.createGuestTransferAuthorization({
        id: 'gta_expired_status',
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        tokenHash: 'hash_gta_expired_status',
        idempotencyKey: 'k_expired_status',
        payloadSha256: 'sha_expired_status',
        conflictStrategy: 'skip_existing',
        status: 'expired',
        expiresAt: pastIso,
        createdAt: pastIso,
        updatedAt: pastIso,
      });
      await repo.createGuestTransferAuthorization({
        id: 'gta_committed',
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        tokenHash: 'hash_gta_committed',
        idempotencyKey: 'k_comm',
        payloadSha256: 'sha_comm',
        conflictStrategy: 'skip_existing',
        status: 'committed',
        expiresAt: pastIso,
        committedAt: pastIso,
        createdAt: pastIso,
        updatedAt: pastIso,
      });
      await repo.createGuestTransferAuthorization({
        id: 'gta_active_pending',
        workspaceId: tenant.workspace.id,
        userId: tenant.user.id,
        tokenHash: 'hash_gta_active_pending',
        idempotencyKey: 'k_act_pending',
        payloadSha256: 'sha_act_pending',
        conflictStrategy: 'skip_existing',
        status: 'pending',
        expiresAt: futureIso,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      });

      const firstPurge = await repo.purgeExpiredEphemeralRecords({ now });
      assert.equal(firstPurge.expiredSessionsDeleted, 1);
      assert.equal(firstPurge.expiredPasswordResetTokensDeleted, 2);
      assert.equal(firstPurge.expiredEmailVerificationTokensDeleted, 2);
      assert.equal(firstPurge.expiredShopifyOAuthStatesDeleted, 1);
      assert.equal(firstPurge.expiredWorkspaceLeasesDeleted, 1);
      assert.equal(firstPurge.expiredRateLimitsDeleted, 1);
      assert.equal(firstPurge.expiredPendingGuestTransfersDeleted, 2);
      assert.equal(firstPurge.totalDeleted, 10);

      // Active records, recently-used tokens, active pending & committed guest transfer records remain preserved
      assert.ok(await repo.getSessionByTokenHash('tok_sess_act_1'));
      assert.ok((repo as any).passwordResetTokens.has('hash_prt_act'));
      assert.ok((repo as any).passwordResetTokens.has('hash_prt_recent_used'));
      assert.ok((repo as any).emailVerificationTokens.has('hash_ev_act'));
      assert.ok((repo as any).emailVerificationTokens.has('hash_ev_recent_used'));
      assert.ok((repo as any).shopifyOAuthStates.has('state_act'));
      assert.ok((repo as any).workspaceOperationLeases.has(`${tenant.workspace.id}::active_op`));
      assert.ok(await repo.getGuestTransferAuthorizationByTokenHash('hash_gta_committed'));
      assert.ok(await repo.getGuestTransferAuthorizationByTokenHash('hash_gta_active_pending'));

      // Re-run is completely idempotent
      const secondPurge = await repo.purgeExpiredEphemeralRecords({ now });
      assert.equal(secondPurge.totalDeleted, 0);
    });

    test('repeated catalog imports update deterministically without duplicating SKUs or leaving orphaned findings', async () => {
      const tenant = await registerTenant('import_integrity@example.com', 'Import Integrity Store');
      const importBody = {
        candidates: [makeSampleProduct('cand_tote_01', 'SKU-TOTE-01', 29.0)],
      };

      const res1 = await fetch(`${baseUrl}/api/catalog/import`, {
        method: 'POST',
        headers: tenant.headers,
        body: JSON.stringify(importBody),
      });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as any;
      assert.equal(body1.result.importedCount, 1);

      const res2 = await fetch(`${baseUrl}/api/catalog/import`, {
        method: 'POST',
        headers: tenant.headers,
        body: JSON.stringify(importBody),
      });
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as any;
      assert.equal(body2.result.importedCount, 0);
      assert.equal(body2.result.skippedCount, 1);

      const catalog = await repo.loadWorkspaceCatalog(tenant.workspace.id);
      assert.equal(catalog!.products.length, 1);
      assert.equal(catalog!.products[0].variants?.length ?? 0, 1);
    });
  });

  // =========================================================================
  // DOMAIN D: Stripe & Billing — Offline Verification
  // =========================================================================
  describe('Domain D: Stripe Webhook Signature Verification, Idempotency & Payment/Redaction Lifecycle', () => {
    test('Stripe fallback HMAC signature verification rejects wrong signature, modified bytes, and >300s timestamp without granting entitlement, while valid signature transitions Starter and deduplicates replay', async () => {
      const tenant = await registerTenant('stripe_offline@example.com', 'Stripe Offline Store');
      const fallbackStripe = new StripeBillingProvider(
        '',
        TEST_STRIPE_WEBHOOK_SECRET,
        undefined,
        { Starter: 'price_starter_offline' }
      );
      // Force fallback t=...,v1=... path without touching live Stripe network
      (fallbackStripe as any).stripe = undefined;
      setBillingProvider(fallbackStripe);

      const validPayloadObj = {
        id: 'evt_stripe_offline_1',
        type: 'checkout.session.completed',
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: 'cs_test_offline_1',
            customer: 'cus_offline_1',
            subscription: 'sub_offline_1',
            payment_status: 'paid',
            metadata: {
              workspaceId: tenant.workspace.id,
              tier: 'Starter',
            },
          },
        },
      };
      const rawBody = JSON.stringify(validPayloadObj);
      const nowSec = Math.floor(Date.now() / 1000);

      // 1. Wrong signature -> 400
      const badSigRes = await fetch(`${baseUrl}/api/billing/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'stripe-signature': `t=${nowSec},v1=${'a'.repeat(64)}`,
        },
        body: rawBody,
      });
      assert.equal(badSigRes.status, 400);
      assert.equal(await repo.getSubscriptionByWorkspace(tenant.workspace.id), null);

      // 2. Modified JSON bytes with original signature -> 400
      const validSig = signStripeV1(rawBody, TEST_STRIPE_WEBHOOK_SECRET, nowSec);
      const tamperedRes = await fetch(`${baseUrl}/api/billing/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'stripe-signature': validSig,
        },
        body: rawBody.replace('Starter', 'Enterprise'),
      });
      assert.equal(tamperedRes.status, 400);
      assert.equal(await repo.getSubscriptionByWorkspace(tenant.workspace.id), null);

      // 3. Expired timestamp (> 300s old) even with mathematically valid HMAC -> 400
      const oldTs = nowSec - 305;
      const oldSig = signStripeV1(rawBody, TEST_STRIPE_WEBHOOK_SECRET, oldTs);
      const oldRes = await fetch(`${baseUrl}/api/billing/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'stripe-signature': oldSig,
        },
        body: rawBody,
      });
      assert.equal(oldRes.status, 400);
      assert.equal(await repo.getBillingEventById('evt_stripe_offline_1'), null);

      // 4. Valid signature grants Starter
      const okRes = await fetch(`${baseUrl}/api/billing/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'stripe-signature': validSig,
        },
        body: rawBody,
      });
      assert.equal(okRes.status, 200);
      const subAfter = await repo.getSubscriptionByWorkspace(tenant.workspace.id);
      assert.equal(subAfter?.tier, 'Starter');
      assert.equal(subAfter?.status, 'active');

      // 5. Duplicate delivery with same event ID -> idempotent ignore, no double billing email delivery
      const replayRes = await fetch(`${baseUrl}/api/billing/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'stripe-signature': validSig,
        },
        body: rawBody,
      });
      assert.equal(replayRes.status, 200);
      const replayBody = (await replayRes.json()) as any;
      assert.equal(replayBody.action, 'duplicate');
      const deliveries = await repo.listBillingEmailDeliveries(tenant.workspace.id);
      assert.equal(deliveries.length, 1);
    });

    test('Free Audit, past_due, charge.refunded (canceled), and expired period fail-closed across catalog/audit/discovery/feed endpoints', async () => {
      const tenant = await registerTenant('redaction_matrix@example.com', 'Redaction Matrix Store');
      await repo.saveWorkspaceCatalog(tenant.workspace.id, {
        products: [makeSampleProduct('prod_red_1', 'RED-1')],
        variants: [],
        offers: [],
        findings: [
          {
            id: 'find_secret_1',
            productId: 'prod_red_1',
            ruleId: 'GTIN_REQUIRED',
            title: 'Detailed audit finding',
            description: 'Sensitive finding detail',
            severity: 'high',
            field: 'gtin',
            impactScore: 50,
            resolved: false,
          } as any,
        ],
        actions: [],
        evidence: [],
        storeProfile: {
          ...(await repo.getStoreByWorkspace(tenant.workspace.id))!,
          catalogCompletenessAvg: 78,
        },
      });

      const assertLocked = async (label: string) => {
        const catRes = await fetch(`${baseUrl}/api/catalog`, { headers: tenant.headers });
        assert.equal(catRes.status, 200, `${label}: catalog status`);
        const catBody = (await catRes.json()) as any;
        assert.equal(catBody.reportEntitlement.hasFullReportAccess, false, `${label}: entitlement locked`);
        assert.equal(catBody.catalog.findings.length, 0, `${label}: findings redacted`);
        assert.equal(catBody.catalog.storeProfile.catalogCompletenessAvg, 0, `${label}: score redacted`);

        const subRes = await fetch(`${baseUrl}/api/billing/subscription`, { headers: tenant.headers });
        assert.equal(subRes.status, 200);
        const subBody = (await subRes.json()) as any;
        assert.equal(subBody.reportEntitlement.hasFullReportAccess, false, `${label}: sub endpoint locked`);
        assert.equal(subBody.storeProfile.catalogCompletenessAvg, 0, `${label}: sub store score redacted`);

        const auditRunRes = await fetch(`${baseUrl}/api/audit/run`, {
          method: 'POST',
          headers: tenant.headers,
        });
        assert.equal(auditRunRes.status, 403, `${label}: /api/audit/run locked`);

        const discoveryRes = await fetch(`${baseUrl}/api/discovery/audit`, {
          headers: tenant.headers,
        });
        assert.equal(discoveryRes.status, 403, `${label}: /api/discovery/audit locked`);

        const feedRes = await fetch(`${baseUrl}/api/feed/validate`, {
          method: 'POST',
          headers: tenant.headers,
          body: JSON.stringify({ platform: 'google_merchant_center' }),
        });
        assert.equal(feedRes.status, 403, `${label}: /api/feed/validate locked`);
      };

      // 1. Free Audit baseline -> redacted / 403
      await assertLocked('Free Audit');

      // 2. Payment failed -> past_due -> redacted / 403
      await repo.saveSubscription({
        id: 'sub_mat_1',
        workspaceId: tenant.workspace.id,
        provider: 'stripe',
        customerId: 'cus_mat_1',
        subscriptionId: 'sub_ext_mat_1',
        tier: 'Starter',
        status: 'past_due',
        currentPeriodStart: new Date(Date.now() - 86400_000).toISOString(),
        currentPeriodEnd: new Date(Date.now() + 86400_000).toISOString(),
        cancelAtPeriodEnd: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await assertLocked('past_due');

      // 3. Full refund via BillingService -> canceled -> redacted / 403
      await repo.saveSubscription({
        id: 'sub_mat_1',
        workspaceId: tenant.workspace.id,
        provider: 'stripe',
        customerId: 'cus_mat_1',
        subscriptionId: 'sub_ext_mat_1',
        tier: 'Starter',
        status: 'active',
        currentPeriodStart: new Date(Date.now() - 86400_000).toISOString(),
        currentPeriodEnd: new Date(Date.now() + 86400_000).toISOString(),
        cancelAtPeriodEnd: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const fallbackStripe = new StripeBillingProvider(undefined as any, TEST_STRIPE_WEBHOOK_SECRET);
      (fallbackStripe as any).stripe = undefined;
      const billingSvc = new BillingService(repo, fallbackStripe);
      const refundBody = JSON.stringify({
        id: 'evt_refund_mat_1',
        type: 'charge.refunded',
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: 'ch_1',
            customer: 'cus_mat_1',
            amount: 4900,
            amount_refunded: 4900,
            refunded: true,
            metadata: {
              workspaceId: tenant.workspace.id,
              subscriptionId: 'sub_ext_mat_1',
            },
          },
        },
      });
      await billingSvc.handleWebhook(
        refundBody,
        signStripeV1(refundBody, TEST_STRIPE_WEBHOOK_SECRET, Math.floor(Date.now() / 1000))
      );
      const afterRefundSub = await repo.getSubscriptionByWorkspace(tenant.workspace.id);
      assert.equal(afterRefundSub?.status, 'canceled');
      await assertLocked('charge.refunded');

      // 4. Expired currentPeriodEnd (even if status says active) -> fail-closed redacted / 403
      const expiredSub = {
        ...afterRefundSub!,
        status: 'active' as const,
        currentPeriodStart: new Date(Date.now() - 40 * 86400_000).toISOString(),
        currentPeriodEnd: new Date(Date.now() - 2 * 86400_000).toISOString(),
      };
      await repo.saveSubscription(expiredSub);
      assert.equal(isSubscriptionPeriodExpired(expiredSub), true);
      await assertLocked('expired currentPeriodEnd');
    });
  });

  // =========================================================================
  // DOMAIN E: Email & Shopify — Offline Verification
  // =========================================================================
  describe('Domain E: Email Verification/SMTP Failures & Shopify Security Offline Checks', () => {
    test('email verification enforces expiry, resend rate limit, and fails closed on failed custom transport or failing local SMTP socket', async () => {
      process.env.REQUIRE_EMAIL_VERIFICATION_FOR_BILLING = 'true';
      const tenant = await registerTenant('email_edge@example.com', 'Email Edge Store');

      // Unverified account blocked from checkout
      const blockedCheckout = await fetch(`${baseUrl}/api/billing/checkout-session`, {
        method: 'POST',
        headers: tenant.headers,
        body: JSON.stringify({ tier: 'Starter' }),
      });
      assert.equal(blockedCheckout.status, 403);
      assert.equal(((await blockedCheckout.json()) as any).code, 'EMAIL_VERIFICATION_REQUIRED');

      // Expired verification token is rejected
      const rawExpiredToken = generateSessionToken();
      await repo.createEmailVerificationToken({
        id: 'emv_expired_1',
        userId: tenant.user.id,
        tokenHash: hashSessionToken(rawExpiredToken),
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      const expRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: rawExpiredToken }),
      });
      assert.equal(expRes.status, 400);

      // Failed custom transport does NOT add to devOutbox AND invalidates the generated token
      clearDevEmailOutbox();
      setCustomEmailTransport(async () => ({
        delivered: false,
        mode: 'custom_transport',
        error: 'Simulated SMTP 554 bounce',
      }));
      const failResend = await fetch(`${baseUrl}/api/auth/resend-verification`, {
        method: 'POST',
        headers: tenant.headers,
      });
      assert.equal(failResend.status, 503);
      assert.equal(
        getDevEmailOutbox().length,
        0,
        'Failed custom transport delivery must NEVER appear in devOutbox'
      );
      // Verify no active unused token remains for user after transport failure
      let activeUnused = 0;
      for (const tok of (repo as any).emailVerificationTokens.values()) {
        if (tok.userId === tenant.user.id && tok.usedAt === null) activeUnused++;
      }
      assert.equal(activeUnused, 0);

      // Local real TCP failing SMTP socket returns delivered: false
      const rejectSmtpServer = net.createServer((socket) => {
        socket.write('220 smtp.reject.test ESMTP\r\n');
        let buf = '';
        socket.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          while (buf.includes('\r\n')) {
            const idx = buf.indexOf('\r\n');
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const upper = line.toUpperCase();
            if (upper.startsWith('EHLO')) {
              socket.write('250 smtp.reject.test\r\n');
            } else if (upper.startsWith('MAIL FROM:')) {
              socket.write('250 OK\r\n');
            } else if (upper.startsWith('RCPT TO:')) {
              socket.write('550 5.1.1 Recipient mailbox unavailable\r\n');
            } else if (upper === 'QUIT') {
              socket.write('221 Bye\r\n');
              socket.end();
            } else {
              socket.write('500 Command rejected\r\n');
            }
          }
        });
      });
      await new Promise<void>((resolve) => rejectSmtpServer.listen(0, '127.0.0.1', resolve));
      const smtpPort = (rejectSmtpServer.address() as net.AddressInfo).port;
      try {
        setCustomEmailTransport(null);
        process.env.SMTP_HOST = '127.0.0.1';
        process.env.SMTP_PORT = String(smtpPort);
        process.env.SMTP_FROM = 'AIXSHOP <no-reply@aixshop.test>';
        process.env.SMTP_STARTTLS = 'off';
        process.env.SMTP_REJECT_UNAUTHORIZED = 'false';

        const smtpOutcome = await sendTransactionalEmail({
          to: 'bounce@example.com',
          subject: 'Verify AIXSHOP',
          text: 'Test message',
        });
        assert.equal(smtpOutcome.delivered, false);
        assert.equal(smtpOutcome.smtp_message_accepted, false);
      } finally {
        await new Promise<void>((resolve) => rejectSmtpServer.close(() => resolve()));
        delete process.env.SMTP_HOST;
        delete process.env.SMTP_PORT;
        delete process.env.SMTP_FROM;
        delete process.env.SMTP_STARTTLS;
        delete process.env.SMTP_REJECT_UNAUTHORIZED;
      }

      // Resend verification rate limit (max 5 per window -> 6th hits 429)
      setCustomEmailTransport(async () => ({
        delivered: true,
        mode: 'custom_transport',
        messageId: 'msg_ok',
      }));
      // Call 1 already counted above on failResend (1/5); calls 2..5 succeed, 6 hits 429
      for (let i = 0; i < 4; i++) {
        const r = await fetch(`${baseUrl}/api/auth/resend-verification`, {
          method: 'POST',
          headers: tenant.headers,
        });
        assert.equal(r.status, 200);
      }
      const rateLimited = await fetch(`${baseUrl}/api/auth/resend-verification`, {
        method: 'POST',
        headers: tenant.headers,
      });
      assert.equal(rateLimited.status, 429);
    });

    test('Shopify credential encryption, OAuth CSRF/replay protection, webhook HMAC & GDPR shop/redact sibling isolation', async () => {
      // 1. AES-256-GCM encryption: non-plaintext, wrong key rejected, tampered auth tag rejected
      const secretToken = 'shpat_sensitive_offline_token_xyz';
      const encrypted = encryptCredential(secretToken, TEST_ENC_KEY);
      assert.ok(encrypted.startsWith('v1:'));
      assert.equal(encrypted.includes(secretToken), false);
      assert.equal(decryptCredential(encrypted, TEST_ENC_KEY), secretToken);

      const wrongKey = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
      assert.throws(() => decryptCredential(encrypted, wrongKey));

      const parts = encrypted.split(':');
      parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith('ff') ? '00' : 'ff');
      assert.throws(() => decryptCredential(parts.join(':'), TEST_ENC_KEY));

      // 2. OAuth state CSRF & single-use replay rejection
      const tenantA = await registerTenant('shopify_a@example.com', 'Shopify A Store');
      const tenantB = await registerTenant('shopify_b@example.com', 'Shopify B Store');

      const { state } = await initiateShopifyConnect(repo, tenantA.workspace.id, 'alpha-shop.myshopify.com');
      const badStateParams: Record<string, string> = {
        shop: 'alpha-shop.myshopify.com',
        code: 'code_123',
        state: 'forged_csrf_state',
        timestamp: String(Math.floor(Date.now() / 1000)),
      };
      badStateParams.hmac = buildShopifyCallbackHmac(badStateParams, TEST_SHOPIFY_SECRET);
      await assert.rejects(
        () => handleShopifyCallback(repo, badStateParams, { skipAutoWebhookRegistration: true }),
        /Invalid or expired OAuth state nonce/
      );

      // Mismatched shop vs bound state consumes and rejects
      const wrongShopParams: Record<string, string> = {
        shop: 'attacker-shop.myshopify.com',
        code: 'code_123',
        state,
        timestamp: String(Math.floor(Date.now() / 1000)),
      };
      wrongShopParams.hmac = buildShopifyCallbackHmac(wrongShopParams, TEST_SHOPIFY_SECRET);
      await assert.rejects(
        () => handleShopifyCallback(repo, wrongShopParams, { skipAutoWebhookRegistration: true }),
        /State shop mismatch/
      );
      // Consumed state cannot be replayed even with right shop
      const replayStateParams: Record<string, string> = {
        shop: 'alpha-shop.myshopify.com',
        code: 'code_123',
        state,
        timestamp: String(Math.floor(Date.now() / 1000)),
      };
      replayStateParams.hmac = buildShopifyCallbackHmac(replayStateParams, TEST_SHOPIFY_SECRET);
      await assert.rejects(
        () => handleShopifyCallback(repo, replayStateParams, { skipAutoWebhookRegistration: true }),
        /Invalid or expired OAuth state nonce/
      );

      // 3. Invalid Shopify webhook HMAC over HTTP -> 401
      const badWhRes = await fetch(`${baseUrl}/api/shopify/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Topic': 'products/update',
          'X-Shopify-Shop-Domain': 'alpha-shop.myshopify.com',
          'X-Shopify-Hmac-Sha256': 'aW52YWxpZA==',
        },
        body: JSON.stringify({ id: 99 }),
      });
      assert.equal(badWhRes.status, 401);

      // 4. GDPR shop/redact isolates target tenant and replays idempotently
      await repo.saveShopifyConnection({
        id: 'sc_gdpr_a',
        workspaceId: tenantA.workspace.id,
        shopDomain: 'alpha-shop.myshopify.com',
        accessTokenEncrypted: encrypted,
        grantedScopes: 'read_products',
        keyVersion: 'v1',
        status: 'connected',
        installedAt: new Date().toISOString(),
        lastVerifiedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await repo.saveShopifyConnection({
        id: 'sc_gdpr_b',
        workspaceId: tenantB.workspace.id,
        shopDomain: 'beta-shop.myshopify.com',
        accessTokenEncrypted: encryptCredential('shpat_beta_secret', TEST_ENC_KEY),
        grantedScopes: 'read_products',
        keyVersion: 'v1',
        status: 'connected',
        installedAt: new Date().toISOString(),
        lastVerifiedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const redactBody = JSON.stringify({ shop_id: 1001, shop_domain: 'alpha-shop.myshopify.com' });
      const redactHeaders = {
        'x-shopify-topic': 'shop/redact',
        'x-shopify-shop-domain': 'alpha-shop.myshopify.com',
        'x-shopify-webhook-id': 'gdpr_shop_redact_1',
        'x-shopify-hmac-sha256': signShopifyWebhookHmac(redactBody, TEST_SHOPIFY_SECRET),
      };

      const r1 = await processShopifyComplianceWebhook(repo, redactBody, redactHeaders, 'shop/redact');
      assert.equal(r1.processed, true);
      assert.equal(r1.duplicate, false);

      const redactedConnA = await repo.getShopifyConnection(tenantA.workspace.id);
      assert.equal(redactedConnA?.status, 'disconnected');
      assert.equal(redactedConnA?.accessTokenEncrypted, '');

      // Sibling tenant B's Shopify connection remains completely untouched
      const intactConnB = await repo.getShopifyConnection(tenantB.workspace.id);
      assert.equal(intactConnB?.status, 'connected');
      assert.equal(decryptCredential(intactConnB!.accessTokenEncrypted, TEST_ENC_KEY), 'shpat_beta_secret');

      // Replay of same shop/redact webhook is idempotent
      const r2 = await processShopifyComplianceWebhook(repo, redactBody, redactHeaders, 'shop/redact');
      assert.equal(r2.duplicate, true);
    });
  });
});
