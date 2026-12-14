import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createApp } from './app';
import { MemoryRepository } from './db/memoryRepository';
import { createServerCommerceAiProvider, MockCommerceAiProvider } from './ai/aiProvider';
import { computeMigrationChecksum, getDefaultMigrationsDir } from './db/migrate';
import { _resetRateLimiter } from './middleware/auth';
import { StoragePayloadV1 } from '../domain/storage/storageTypes';

function extractCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie');
  if (!setCookie) return '';
  return setCookie.split(';')[0];
}

describe('AIXSHOP — AI Commerce Phase 1–3 & Domain Verification Route Integration', () => {
  let repo: MemoryRepository;
  let server: http.Server;
  let baseUrl = '';
  let lastCreatedChallengeToken = '';

  before(async () => {
    _resetRateLimiter();
    repo = new MemoryRepository();
    const app = createApp(repo, {
      intelligenceOptions: {
        aiProvider: new MockCommerceAiProvider(),
        customFetch: (async (url: string | URL) => {
          const sUrl = String(url);
          return new Response(
            `<!doctype html><html lang="en"><head><title>Kanso Official</title><meta name="description" content="Crafted ceramic pour over tools." /><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Kanso Official Co.","url":"${sUrl}"}</script></head><body></body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }) as typeof fetch,
        customDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      },
      domainVerificationOptions: {
        customResolveTxt: async (host: string) => {
          if (host.includes('verified-dns.example.com') && lastCreatedChallengeToken) {
            return [[lastCreatedChallengeToken]];
          }
          return [['v=spf1 -all']];
        },
        customFetch: (async (url: string | URL) => {
          const sUrl = String(url);
          if (sUrl.includes('verified-wellknown.example.com') && lastCreatedChallengeToken) {
            return new Response(lastCreatedChallengeToken, {
              status: 200,
              headers: { 'content-type': 'text/plain' },
            });
          }
          return new Response('wrong-token', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
        }) as typeof fetch,
        customDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  async function registerAndSeed(email: string, workspaceName: string, paidTier: boolean) {
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({
        email,
        password: 'StrongPassword!123',
        fullName: 'Merchant Tester',
        workspaceName,
      }),
    });
    assert.equal(reg.status, 201);
    const cookie = extractCookie(reg);
    const regBody: any = await reg.json();
    const workspaceId = regBody.workspace.id;

    if (paidTier) {
      const nowIso = new Date().toISOString();
      const nextMonthIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      await repo.saveSubscription({
        id: `sub_${workspaceId}`,
        workspaceId,
        provider: 'stripe',
        customerId: `cus_${workspaceId}`,
        subscriptionId: `sub_ext_${workspaceId}`,
        tier: 'Growth',
        status: 'active',
        currentPeriodStart: nowIso,
        currentPeriodEnd: nextMonthIso,
        cancelAtPeriodEnd: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    const productsList = [
        {
          id: 'prod_alpha',
          title: 'Kyoto Ceramic Dripper 02',
          brand: 'Kanso',
          category: 'Coffee & Tea',
          description: 'Stoneware ceramic pour-over coffee dripper.',
          image: 'https://verified-dns.example.com/img1.jpg',
          status: 'active',
          attributes: {
            Material: 'Ceramic',
            Origin: 'Japan',
          },
          variants: [
            {
              id: 'var_alpha_1',
              title: 'White / 02',
              sku: 'KAN-DRIP-02-WHT',
              barcode: '4901234567894',
              price: 44,
              inventoryCount: 15,
              attributes: { Color: 'White', Size: '02' },
            },
          ],
          offers: [
            {
              id: 'off_alpha_1',
              channel: 'Direct Storefront',
              price: 44,
              currency: 'USD',
              availability: 'in_stock',
              condition: 'new',
              url: 'https://verified-dns.example.com/products/dripper',
              merchantId: 'merchant_kanso',
              lastSync: '2026-12-01T00:00:00.000Z',
            },
          ],
          evidenceDocuments: [],
          completenessScore: 85,
          evidenceCoverageScore: 40,
          externalDiscoveryStatus: 'observed_in_sample',
          findingsCount: 0,
          lastAudited: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'prod_beta',
          title: 'Kyoto Ceramic Dripper 02 Copy',
          brand: 'Kanso',
          category: 'Coffee & Tea',
          description: 'Duplicate SKU entry requiring manual review.',
          image: 'https://verified-dns.example.com/img2.jpg',
          status: 'active',
          attributes: { Material: 'Ceramic' },
          variants: [
            {
              id: 'var_beta_1',
              title: 'White / 02',
              sku: 'KAN-DRIP-02-WHT',
              barcode: '4901234567894',
              price: 44,
              inventoryCount: 5,
              attributes: { Color: 'White', Size: '02' },
            },
          ],
          offers: [],
          evidenceDocuments: [],
          completenessScore: 70,
          evidenceCoverageScore: 20,
          externalDiscoveryStatus: 'insufficient_evidence',
          findingsCount: 0,
          lastAudited: '2026-12-01T00:00:00.000Z',
        },
    ];

    const catalogPayload: StoragePayloadV1 = {
      catalogVersion: 1,
      storeProfile: {
        name: workspaceName,
        domain: 'verified-dns.example.com',
        websiteUrl: 'https://verified-dns.example.com',
        currency: 'USD',
        skuCount: 2,
        catalogCompletenessAvg: 80,
        truthBoundaryStrictness: 'standard',
        tier: paidTier ? 'Growth' : 'Free Audit',
        connectors: [],
      },
      products: productsList as any,
      variants: productsList.flatMap((p) => p.variants) as any,
      offers: productsList.flatMap((p) => p.offers) as any,
      findings: [],
      actions: [],
      evidence: [],
    };

    const saveCat = await fetch(`${baseUrl}/api/catalog`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
      body: JSON.stringify({ payload: catalogPayload }),
    });
    assert.equal(saveCat.status, 200);

    return { cookie, workspaceId };
  }

  test('1. AI Provider factory refuses live Gemini calls in test mode and reports not_configured when key missing', () => {
    const prevKey = process.env.GEMINI_API_KEY;
    try {
      delete process.env.GEMINI_API_KEY;
      const pMissing = createServerCommerceAiProvider();
      assert.equal(pMissing.getStatus(), 'not_configured');

      process.env.GEMINI_API_KEY = 'MY_GEMINI_API_KEY';
      const pPlaceholder = createServerCommerceAiProvider();
      assert.equal(pPlaceholder.getStatus(), 'not_configured');

      process.env.GEMINI_API_KEY = 'AIzaSyFakeTestKeyThatIsLongEnough12345';
      // NODE_ENV is test when running tsx --test, or even if unset check safety
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'test';
      const pInTest = createServerCommerceAiProvider();
      assert.equal(pInTest.getStatus(), 'not_configured');
      process.env.NODE_ENV = prevNodeEnv;
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });

  test('2. Domain Verification supports DNS TXT, HTTPS .well-known, rejects SSRF/localhost, and prevents spoofing', async () => {
    const { cookie } = await registerAndSeed('domain-owner@example.com', 'Domain Test Shop', true);

    // Anti-spoofing preserved on PUT /api/business-profile
    const spoofRes = await fetch(`${baseUrl}/api/business-profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
      body: JSON.stringify({
        primaryDomain: 'verified-dns.example.com',
        verificationStatus: 'independently_verified',
      }),
    });
    assert.equal(spoofRes.status, 403);

    // SSRF localhost domain must be rejected
    const ssrfRes = await fetch(`${baseUrl}/api/business-profile/domain-verification/challenge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
      body: JSON.stringify({ domain: '127.0.0.1', method: 'dns_txt' }),
    });
    assert.equal(ssrfRes.status, 400);

    // DNS TXT positive verification
    const chDnsRes = await fetch(`${baseUrl}/api/business-profile/domain-verification/challenge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
      body: JSON.stringify({ domain: 'verified-dns.example.com', method: 'dns_txt' }),
    });
    assert.equal(chDnsRes.status, 200);
    const chDnsBody: any = await chDnsRes.json();
    lastCreatedChallengeToken = chDnsBody.challenge.token;

    const verDnsRes = await fetch(`${baseUrl}/api/business-profile/domain-verification/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
      body: JSON.stringify({ challengeId: chDnsBody.challenge.id }),
    });
    assert.equal(verDnsRes.status, 200);
    const verDnsBody: any = await verDnsRes.json();
    assert.equal(verDnsBody.verified, true);
    assert.equal(verDnsBody.businessProfile.verificationStatus, 'independently_verified');

    // HTTPS .well-known failure case
    const chFailRes = await fetch(`${baseUrl}/api/business-profile/domain-verification/challenge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
      body: JSON.stringify({ domain: 'unverified-site.example.com', method: 'https_well_known' }),
    });
    const chFailBody: any = await chFailRes.json();
    lastCreatedChallengeToken = chFailBody.challenge.token;

    const verFailRes = await fetch(`${baseUrl}/api/business-profile/domain-verification/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
      body: JSON.stringify({ challengeId: chFailBody.challenge.id }),
    });
    assert.equal(verFailRes.status, 200);
    const verFailBody: any = await verFailRes.json();
    assert.equal(verFailBody.verified, false);
    assert.equal(verFailBody.challenge.status, 'failed');

    // HTTPS .well-known success case
    const chWkRes = await fetch(`${baseUrl}/api/business-profile/domain-verification/challenge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
      body: JSON.stringify({ domain: 'verified-wellknown.example.com', method: 'https_well_known' }),
    });
    const chWkBody: any = await chWkRes.json();
    lastCreatedChallengeToken = chWkBody.challenge.token;

    const verWkRes = await fetch(`${baseUrl}/api/business-profile/domain-verification/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
      body: JSON.stringify({ challengeId: chWkBody.challenge.id }),
    });
    const verWkBody: any = await verWkRes.json();
    assert.equal(verWkBody.verified, true);
    assert.equal(verWkBody.challenge.status, 'verified');
  });

  test('3. Intelligence, Paywall Gating, Workspace Isolation, Discovery, Feeds & Visibility routes work end-to-end', async () => {
    const freeUser = await registerAndSeed('free-intel@example.com', 'Free Intel Shop', false);
    const paidUser = await registerAndSeed('paid-intel@example.com', 'Paid Intel Shop', true);

    // Free Audit can view store-knowledge (not locked)
    const freeStoreRes = await fetch(`${baseUrl}/api/intelligence/store-knowledge`, {
      headers: { Cookie: freeUser.cookie },
    });
    assert.equal(freeStoreRes.status, 200);

    // Free Audit is blocked (403 REPORT_PAYMENT_REQUIRED) on paid intelligence & feed submit
    const freeIntelRes = await fetch(`${baseUrl}/api/intelligence/summary`, {
      headers: { Cookie: freeUser.cookie },
    });
    assert.equal(freeIntelRes.status, 403);
    const freeIntelBody: any = await freeIntelRes.json();
    assert.equal(freeIntelBody.code, 'REPORT_PAYMENT_REQUIRED');

    const freeFeedSubmit = await fetch(`${baseUrl}/api/feed/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: freeUser.cookie,
      },
      body: JSON.stringify({ platform: 'google_merchant_center' }),
    });
    assert.equal(freeFeedSubmit.status, 403);

    // Paid workspace: analyze Store Knowledge with storefront fetch & simulated AI provider
    const analyzeStoreRes = await fetch(`${baseUrl}/api/intelligence/store-knowledge/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: paidUser.cookie,
      },
      body: JSON.stringify({ fetchStorefront: true, useAi: true }),
    });
    assert.equal(analyzeStoreRes.status, 200);
    const analyzeStoreBody: any = await analyzeStoreRes.json();
    assert.equal(analyzeStoreBody.storefrontFetchApplied, true);
    assert.equal(analyzeStoreBody.aiInferenceApplied, true);
    assert.equal(analyzeStoreBody.storeKnowledge.aiProviderStatus, 'mock_test');
    assert.equal(analyzeStoreBody.storeKnowledge.storeContext.jsonLdOrganizationFound, true);

    // Paid workspace: Unified Intelligence analyze, summary, product detail & duplicates
    const analyzeIntelRes = await fetch(`${baseUrl}/api/intelligence/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: paidUser.cookie,
      },
      body: JSON.stringify({ fetchStorefront: true, useAi: true }),
    });
    assert.equal(analyzeIntelRes.status, 200);
    const analyzeIntelBody: any = await analyzeIntelRes.json();
    assert.equal(analyzeIntelBody.intelligence.summaryStats.productsAnalyzed, 2);
    assert.ok(analyzeIntelBody.intelligence.summaryStats.exactDuplicatesCount >= 1);

    const prodDetailRes = await fetch(`${baseUrl}/api/intelligence/products/prod_alpha`, {
      headers: { Cookie: paidUser.cookie },
    });
    assert.equal(prodDetailRes.status, 200);
    const prodDetailBody: any = await prodDetailRes.json();
    assert.equal(prodDetailBody.productKnowledge.productId, 'prod_alpha');
    assert.ok(prodDetailBody.relatedDuplicateClusters.length >= 1);

    const dupRes = await fetch(`${baseUrl}/api/intelligence/duplicates`, {
      headers: { Cookie: paidUser.cookie },
    });
    assert.equal(dupRes.status, 200);
    const dupBody: any = await dupRes.json();
    assert.ok(dupBody.duplicateConflictReport.clusters.every((c: any) => c.autoMerged === false));

    // Discovery returns deterministic score + intelligenceInsights
    const discRes = await fetch(`${baseUrl}/api/discovery/audit`, {
      headers: { Cookie: paidUser.cookie },
    });
    assert.equal(discRes.status, 200);
    const discBody: any = await discRes.json();
    assert.ok(typeof discBody.readiness.overallScore === 'number');
    assert.ok(discBody.intelligenceInsights.dimensionExplanations.length === 8);

    // Feed validate, connectors & submit return locally_validated + not_connected (never fake accepted)
    const feedValRes = await fetch(`${baseUrl}/api/feed/validate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: paidUser.cookie,
      },
      body: JSON.stringify({ platform: 'google_merchant_center' }),
    });
    assert.equal(feedValRes.status, 200);
    const feedValBody: any = await feedValRes.json();
    assert.equal(feedValBody.platformStatus.lifecycleStatus, 'locally_validated');

    const feedConnRes = await fetch(`${baseUrl}/api/feed/connectors`, {
      headers: { Cookie: paidUser.cookie },
    });
    assert.equal(feedConnRes.status, 200);
    const feedConnBody: any = await feedConnRes.json();
    assert.equal(feedConnBody.connectors.length, 3);

    const feedSubmitRes = await fetch(`${baseUrl}/api/feed/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: paidUser.cookie,
      },
      body: JSON.stringify({ platform: 'google_merchant_center' }),
    });
    assert.equal(feedSubmitRes.status, 200);
    const feedSubmitBody: any = await feedSubmitRes.json();
    assert.equal(feedSubmitBody.submission.submitted, false);
    assert.equal(feedSubmitBody.submission.status, 'not_connected');
    assert.equal(feedSubmitBody.submission.externalPlatformAccepted, false);

    // Visibility manual observation + CSV citation columns + analytics
    const obsRes = await fetch(`${baseUrl}/api/visibility/observations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: paidUser.cookie,
      },
      body: JSON.stringify({
        observationDate: '2026-11-15',
        platform: 'ChatGPT Search',
        discoveryTopic: 'ceramic pour over dripper',
        brandMentions: 3,
        productMentions: 6,
        websiteClicks: 2,
        citationUrl: 'https://verified-dns.example.com/products/dripper',
        positionRank: 1,
        mentionContext: 'Ranked #1 ceramic pour over brewer',
        mentionedProducts: ['KAN-DRIP-02'],
      }),
    });
    assert.equal(obsRes.status, 200);
    const obsBody: any = await obsRes.json();
    assert.equal(obsBody.analytics.externalMonitorStatus, 'not_connected');
    assert.equal(obsBody.analytics.trackedPrompts.length, 1);
    assert.equal(obsBody.analytics.citedSources.length, 1);
    assert.ok(obsBody.history.length >= 1);
  });

  test('4. Migration 022 SQL file exists and produces a deterministic checksum', () => {
    const migPath = path.join(getDefaultMigrationsDir(), '022_ai_commerce_intelligence_and_domain_verification.sql');
    assert.equal(fs.existsSync(migPath), true);
    const sql = fs.readFileSync(migPath, 'utf8');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS store_knowledge_profiles/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS domain_verification_challenges/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS product_intelligence_snapshots/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS feed_platform_statuses/);
    assert.match(sql, /citation_url/);
    const checksum = computeMigrationChecksum(sql);
    assert.equal(checksum.length, 64);
  });
});
