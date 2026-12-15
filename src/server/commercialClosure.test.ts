import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApp } from './app';
import { MemoryRepository } from './db/memoryRepository';
import { SandboxBillingProvider, setBillingProvider } from './billing/providerAdapter';
import { retryFailedBillingEmails } from './services/billingService';
import { OutgoingEmail, setCustomEmailTransport } from './services/emailService';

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

function makeSkuCandidates(count: number, prefix: string) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}_prod_${idx}`,
    title: `${prefix} Product ${idx}`,
    brand: 'TestBrand',
    category: 'Apparel',
    description: 'Clean test description',
    image: 'https://cdn.shopify.com/test.jpg',
    status: 'active',
    completenessScore: 80,
    evidenceCoverageScore: 70,
    externalDiscoveryStatus: 'observed_in_sample',
    attributes: { sourceProductId: `${prefix}_${idx}` },
    variants: [
      {
        id: `${prefix}_var_${idx}`,
        sku: `${prefix}-SKU-${idx}`,
        title: 'Default',
        barcode: '',
        price: 29.99,
        attributes: { sourceVariantId: `${prefix}_var_${idx}` },
      },
    ],
    offers: [],
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: new Date().toISOString(),
  }));
}

describe('Commercial Verification Closure Suite (Offline Contracts — Non-Live)', () => {
  let repo: MemoryRepository;
  let server: http.Server;
  let baseUrl = '';
  const sandboxProvider = new SandboxBillingProvider();

  before(async () => {
    setBillingProvider(sandboxProvider);
    repo = new MemoryRepository(false);
    const app = createApp(repo);
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    setBillingProvider(null);
    setCustomEmailTransport(null);
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  async function registerMerchant(tag: string) {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({
        email: `commercial-${tag}-${crypto.randomBytes(3).toString('hex')}@aixshop.io`,
        password: 'StrongPassword!123',
        fullName: `Merchant ${tag}`,
        workspaceName: `Store ${tag}`,
      }),
    });
    assert.equal(res.status, 201);
    const json = (await res.json()) as any;
    const cookie = extractSessionCookie(res);
    assert.ok(cookie);
    return { workspaceId: json.workspace.id as string, cookie };
  }

  function signWebhook(rawBody: string): string {
    return crypto
      .createHmac('sha256', 'sandbox_test_webhook_secret_key_123')
      .update(rawBody)
      .digest('hex');
  }

  test('1. Free Audit lock, client-side tier spoofing prevention, and invalid webhook signature rejection', async () => {
    const sentEmails: OutgoingEmail[] = [];
    setCustomEmailTransport(async (email) => {
      sentEmails.push(email);
      return { delivered: true, mode: 'custom_transport', messageId: `<m_${sentEmails.length}@test>` };
    });

    try {
      const m = await registerMerchant('free-lock');
      const authHeaders = {
        Cookie: `aixshop_session=${m.cookie}`,
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      };

      // Free Audit default blocks premium audit/report routes
      const reportRes = await fetch(`${baseUrl}/api/audit/history`, {
        headers: { Cookie: `aixshop_session=${m.cookie}` },
      });
      assert.equal(reportRes.status, 403);
      const reportJson = (await reportRes.json()) as any;
      assert.equal(reportJson.code, 'REPORT_PAYMENT_REQUIRED');

      // Attempt client-side spoofing via PUT /api/store/profile -> must ignore tier/skuLimit/subscriptionStatus
      const spoofRes = await fetch(`${baseUrl}/api/store/profile`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'Spoofed Store',
          tier: 'Enterprise',
          skuLimit: 999999,
          subscriptionStatus: 'active',
        }),
      });
      assert.equal(spoofRes.status, 200);
      const subAfterSpoofRes = await fetch(`${baseUrl}/api/billing/subscription`, {
        headers: { Cookie: `aixshop_session=${m.cookie}` },
      });
      const subAfterSpoof = (await subAfterSpoofRes.json()) as any;
      assert.equal(subAfterSpoof.subscription.tier, 'Free Audit');
      assert.equal(subAfterSpoof.reportEntitlement.hasFullReportAccess, false);

      // Invalid webhook signature MUST return 400 and never unlock subscription
      const invalidSigRes = await fetch(`${baseUrl}/api/billing/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'stripe-signature': 't=123,v1=invalid_hmac_signature',
        },
        body: JSON.stringify({
          id: 'evt_bad_sig_1',
          type: 'checkout.session.completed',
          created: Math.floor(Date.now() / 1000),
          data: { object: { metadata: { workspaceId: m.workspaceId, tier: 'Growth' } } },
        }),
      });
      assert.equal(invalidSigRes.status, 400);

      const subStillFree = await (
        await fetch(`${baseUrl}/api/billing/subscription`, {
          headers: { Cookie: `aixshop_session=${m.cookie}` },
        })
      ).json();
      assert.equal(subStillFree.subscription.tier, 'Free Audit');
    } finally {
      setCustomEmailTransport(null);
    }
  });

  test('2. Full lifecycle transitions: Checkout -> Duplicate Webhook Dedup -> Upgrade -> Downgrade Quota Cap -> Past Due Lock -> Full vs Partial Refund & SMTP Failure Non-Fake-Success', async () => {
    let failEmailTransport = false;
    const sentEmails: OutgoingEmail[] = [];
    setCustomEmailTransport(async (email) => {
      if (failEmailTransport) {
        throw new Error('SMTP 554 simulated outage');
      }
      sentEmails.push(email);
      return { delivered: true, mode: 'custom_transport', messageId: `<msg_${sentEmails.length}@test>` };
    });

    try {
      const m = await registerMerchant('full-lifecycle');
      sentEmails.length = 0; // clear email verification message

      const cookieHeader = { Cookie: `aixshop_session=${m.cookie}` };
      const postWebhook = async (event: any) => {
        const raw = JSON.stringify(event);
        return fetch(`${baseUrl}/api/billing/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'stripe-signature': signWebhook(raw),
          },
          body: raw,
        });
      };

      const baseTs = Math.floor(Date.now() / 1000);
      const subId = `sub_cc_${crypto.randomBytes(4).toString('hex')}`;

      // A. Activate Starter via signed webhook + verify deduplicated duplicate event
      const checkoutEvt = {
        id: `evt_cc_co_${crypto.randomBytes(3).toString('hex')}`,
        type: 'checkout.session.completed',
        created: baseTs + 1,
        data: {
          object: {
            id: `cs_cc_${crypto.randomBytes(3).toString('hex')}`,
            client_reference_id: m.workspaceId,
            customer: 'cus_cc_1',
            subscription: subId,
            payment_status: 'paid',
            metadata: { workspaceId: m.workspaceId, tier: 'Starter' },
          },
        },
      };
      const coRes1 = await postWebhook(checkoutEvt);
      assert.equal(coRes1.status, 200);
      const coRes2 = await postWebhook(checkoutEvt);
      assert.equal(coRes2.status, 200);
      assert.equal(((await coRes2.json()) as any).action, 'duplicate');
      assert.equal(sentEmails.length, 1);
      assert.match(sentEmails[0].subject, /Active|Confirmed/i);

      // B. Upgrade Starter -> Growth expands quota to 2500
      const upgRes = await postWebhook({
        id: `evt_cc_upg_${crypto.randomBytes(3).toString('hex')}`,
        type: 'customer.subscription.updated',
        created: baseTs + 2,
        data: {
          object: {
            id: subId,
            customer: 'cus_cc_1',
            status: 'active',
            cancel_at_period_end: false,
            metadata: { workspaceId: m.workspaceId, tier: 'Growth' },
          },
        },
      });
      assert.equal(upgRes.status, 200);
      let subJson = (await (await fetch(`${baseUrl}/api/billing/subscription`, { headers: cookieHeader })).json()) as any;
      assert.equal(subJson.subscription.tier, 'Growth');
      assert.equal(subJson.storeProfile.skuLimit, 2500);
      assert.equal(subJson.reportEntitlement.hasFullReportAccess, true);

      // C. Downgrade Growth -> Starter tightens skuLimit back to 250 and blocks >250 SKU import
      const dngRes = await postWebhook({
        id: `evt_cc_dng_${crypto.randomBytes(3).toString('hex')}`,
        type: 'customer.subscription.updated',
        created: baseTs + 3,
        data: {
          object: {
            id: subId,
            customer: 'cus_cc_1',
            status: 'active',
            cancel_at_period_end: false,
            metadata: { workspaceId: m.workspaceId, tier: 'Starter' },
          },
        },
      });
      assert.equal(dngRes.status, 200);
      subJson = (await (await fetch(`${baseUrl}/api/billing/subscription`, { headers: cookieHeader })).json()) as any;
      assert.equal(subJson.subscription.tier, 'Starter');
      assert.equal(subJson.storeProfile.skuLimit, 250);

      const overQuotaProducts = makeSkuCandidates(255, 'dng');
      const overQuotaImport = await fetch(`${baseUrl}/api/catalog`, {
        method: 'PUT',
        headers: {
          ...cookieHeader,
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          payload: {
            products: overQuotaProducts,
            variants: overQuotaProducts.flatMap((p) => p.variants),
            offers: [],
            evidence: [],
            findings: [],
            actions: [],
          },
        }),
      });
      assert.equal(overQuotaImport.status, 403);
      const quotaJson = (await overQuotaImport.json()) as any;
      assert.equal(quotaJson.code, 'PLAN_QUOTA_EXCEEDED');

      // D. Partial refund preserves active tier
      const partialRefundRes = await postWebhook({
        id: `evt_cc_pref_${crypto.randomBytes(3).toString('hex')}`,
        type: 'charge.refunded',
        created: baseTs + 4,
        data: {
          object: {
            id: 'ch_partial_1',
            customer: 'cus_cc_1',
            amount: 4900,
            amount_refunded: 1000,
            refunded: false,
            metadata: { workspaceId: m.workspaceId },
          },
        },
      });
      assert.equal(partialRefundRes.status, 200);
      subJson = (await (await fetch(`${baseUrl}/api/billing/subscription`, { headers: cookieHeader })).json()) as any;
      assert.equal(subJson.subscription.tier, 'Starter');
      assert.equal(subJson.reportEntitlement.hasFullReportAccess, true);

      // E. Failed payment -> past_due re-locks reports AND SMTP failure records 'failed' without fake 'sent'
      failEmailTransport = true;
      const failPayRes = await postWebhook({
        id: `evt_cc_fail_${crypto.randomBytes(3).toString('hex')}`,
        type: 'invoice.payment_failed',
        created: baseTs + 5,
        data: {
          object: {
            id: 'in_cc_fail_1',
            subscription: subId,
            amount_due: 4900,
            currency: 'usd',
            metadata: { workspaceId: m.workspaceId },
          },
        },
      });
      assert.equal(failPayRes.status, 200);

      subJson = (await (await fetch(`${baseUrl}/api/billing/subscription`, { headers: cookieHeader })).json()) as any;
      assert.equal(subJson.subscription.status, 'past_due');
      assert.equal(subJson.reportEntitlement.hasFullReportAccess, false);

      const lockedAfterFail = await fetch(`${baseUrl}/api/audit/history`, { headers: cookieHeader });
      assert.equal(lockedAfterFail.status, 403);

      // Confirm SMTP outage was NOT logged as fake 'sent'
      const deliveries = await repo.listBillingEmailDeliveries(m.workspaceId);
      const failedEmailRecord = deliveries.find((d) => d.eventType === 'payment_failed');
      assert.ok(failedEmailRecord);
      assert.equal(failedEmailRecord.status, 'failed');
      assert.equal(failedEmailRecord.smtpMessageAccepted, false);

      // Recover SMTP and retry -> now delivers honestly
      await repo.updateBillingEmailDeliveryStatus(failedEmailRecord.id, {
        status: 'failed',
        nextRetryAt: new Date(Date.now() - 1000).toISOString(),
      });
      failEmailTransport = false;
      const retryOut = await retryFailedBillingEmails(repo);
      assert.equal(retryOut.sent >= 1, true);

      // F. Full refund revokes access back to Free Audit and marks status='refunded'
      const fullRefundRes = await postWebhook({
        id: `evt_cc_fref_${crypto.randomBytes(3).toString('hex')}`,
        type: 'charge.refunded',
        created: baseTs + 6,
        data: {
          object: {
            id: 'ch_full_1',
            customer: 'cus_cc_1',
            amount: 4900,
            amount_refunded: 4900,
            refunded: true,
            metadata: { workspaceId: m.workspaceId },
          },
        },
      });
      assert.equal(fullRefundRes.status, 200);
      subJson = (await (await fetch(`${baseUrl}/api/billing/subscription`, { headers: cookieHeader })).json()) as any;
      assert.equal(subJson.subscription.status, 'canceled');
      assert.equal(subJson.storeProfile.tier, 'Free Audit');
      assert.equal(subJson.storeProfile.skuLimit, 2500);
      assert.equal(subJson.reportEntitlement.hasFullReportAccess, false);
      const lockedAfterRefund = await fetch(`${baseUrl}/api/audit/history`, { headers: cookieHeader });
      assert.equal(lockedAfterRefund.status, 403);
      const lockedAfterJson = (await lockedAfterRefund.json()) as any;
      assert.equal(lockedAfterJson.code, 'REPORT_PAYMENT_REQUIRED');
    } finally {
      setCustomEmailTransport(null);
    }
  });
});
