import fs from 'node:fs';
import path from 'node:path';
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApp } from './app';
import {
  buildCanonicalUrl,
  buildLandingSchemaOrgJsonLd,
  injectSeoMetadataIntoHtml,
  normalizeCanonicalRoutePath,
  resolveCanonicalOrigin,
  resolveHtmlSeoMetadata,
  serializeJsonLdForHtml,
  SITE_NAME,
} from './seo/seoFoundation';
import { MemoryRepository } from './db/memoryRepository';
import { resolveNavigationPageFromLocation } from '../context/AppContext';
import { AppContext, AppContextType } from '../context/AppContext';
import { PrivacyPolicyPage } from '../pages/PrivacyPolicyPage';
import { TermsOfServicePage } from '../pages/TermsOfServicePage';
import { NotFoundPage } from '../pages/NotFoundPage';
import {
  createRequestCorrelationMiddleware,
  OpsAlertService,
  redactMonitoringText,
  sanitizeMonitoringPayload,
  structuredLog,
} from './services/monitoringService';

function createStubAppContext(overrides: Partial<AppContextType> = {}): AppContextType {
  return {
    currentPage: 'landing',
    previousPage: 'home',
    selectedProductId: null,
    selectedActionId: null,
    storeProfile: {
      name: 'Test Store',
      domain: 'test.example',
      websiteUrl: 'https://test.example',
      platform: 'shopify',
      sourceClassification: 'demo',
      shopifyConnected: false,
      currency: 'USD',
      skuCount: 0,
      skuLimit: 250,
      catalogCompletenessAvg: 0,
      truthBoundaryStrictness: 'standard',
      tier: 'Free Audit',
      connectors: [],
    },
    products: [],
    variantsCount: 0,
    offersCount: 0,
    findings: [],
    actionItems: [],
    evidenceCount: 0,
    toasts: [],
    quickCheckResult: null,
    lastIngestionResult: null,
    isCheckingStore: false,
    selectedProduct: null,
    mobileMenuOpen: false,
    isReadOnlyMode: false,
    readOnlyReason: null,
    storageLoadResult: null,
    isDurableStorage: false,
    isCloudWorkspace: false,
    cloudCatalogStatus: 'idle',
    demoOverwriteProtection: { shouldProtect: false, reason: 'none' } as any,
    setMobileMenuOpen: () => {},
    setSelectedActionId: () => {},
    navigateTo: () => {},
    viewProductDetail: () => {},
    returnFromProductDetail: () => {},
    runStoreCheck: async () => {},
    importDiscoveredProducts: async () => null,
    approveAction: () => {},
    dismissAction: () => {},
    recheckAction: () => {},
    recheckProduct: () => {},
    updateStoreProfile: () => ({ success: true }),
    toggleConnectorSync: () => ({ success: true }),
    migrateDemoDataToCloud: async () => false,
    runAudit: async () => null,
    addToast: () => {},
    removeToast: () => {},
    resetToSeedData: () => {},
    reloadWorkspaceCatalog: async () => {},
    ...overrides,
  };
}

describe('Approved Groups 2 & 3: Legal Drafts, SEO Assets, HTTP 404 & Lightweight Monitoring', () => {
  let server: http.Server;
  let baseUrl: string;
  let repo: MemoryRepository;

  before(async () => {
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
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  test('Group 2: /robots.txt, /sitemap.xml, and /favicon.svg serve valid SEO & brand responses', async () => {
    const robotsRes = await fetch(`${baseUrl}/robots.txt`);
    assert.equal(robotsRes.status, 200);
    assert.match(robotsRes.headers.get('content-type') || '', /text\/plain/i);
    const robotsText = await robotsRes.text();
    assert.match(robotsText, /User-agent:\s*\*/);
    assert.match(robotsText, /Allow:\s*\/landing/);
    assert.match(robotsText, /Allow:\s*\/privacy/);
    assert.match(robotsText, /Allow:\s*\/terms/);
    assert.match(robotsText, /Disallow:\s*\/api\//);
    assert.doesNotMatch(robotsText, /^Disallow:\s*\/settings/m);

    const sitemapRes = await fetch(`${baseUrl}/sitemap.xml`);
    assert.equal(sitemapRes.status, 200);
    assert.match(sitemapRes.headers.get('content-type') || '', /application\/xml/i);
    const sitemapXml = await sitemapRes.text();
    assert.match(sitemapXml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
    assert.match(sitemapXml, /<loc>https?:\/\/[^<]+\/landing<\/loc>/);
    const locMatches = sitemapXml.match(/<loc>[^<]+<\/loc>/g) || [];
    assert.equal(locMatches.length, 1);
    assert.doesNotMatch(sitemapXml, /<loc>https?:\/\/[^<]+\/(privacy|terms|settings|audit|products)?<\/loc>/);

    const faviconRes = await fetch(`${baseUrl}/favicon.svg`);
    assert.equal(faviconRes.status, 200);
    assert.match(faviconRes.headers.get('content-type') || '', /image\/svg\+xml/i);
    const faviconSvg = await faviconRes.text();
    assert.match(faviconSvg, /<svg/);
  });

  test('Group 2: Unknown /api/* routes return HTTP 404 JSON with API_ROUTE_NOT_FOUND and X-Request-Id', async () => {
    const getRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(getRes.status, 404);
    assert.match(getRes.headers.get('content-type') || '', /application\/json/i);
    const headerReqId = getRes.headers.get('x-request-id');
    assert.ok(headerReqId && headerReqId.startsWith('req_'));
    const body = await getRes.json();
    assert.equal(body.code, 'API_ROUTE_NOT_FOUND');
    assert.equal(body.requestId, headerReqId);

    const postRes = await fetch(`${baseUrl}/api/unknown/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({}),
    });
    assert.equal(postRes.status, 404);
    const postBody = await postRes.json();
    assert.equal(postBody.code, 'API_ROUTE_NOT_FOUND');
  });

  test('Group 2: Frontend route resolver resolves legal, known workspace, and 404 paths accurately', () => {
    assert.equal(resolveNavigationPageFromLocation('/', ''), 'home');
    assert.equal(resolveNavigationPageFromLocation('/landing', ''), 'landing');
    assert.equal(resolveNavigationPageFromLocation('/settings', ''), 'settings');
    assert.equal(resolveNavigationPageFromLocation('/privacy', ''), 'privacy');
    assert.equal(resolveNavigationPageFromLocation('/privacy-policy/', ''), 'privacy');
    assert.equal(resolveNavigationPageFromLocation('/terms', ''), 'terms');
    assert.equal(resolveNavigationPageFromLocation('/terms-of-service/', ''), 'terms');
    assert.equal(resolveNavigationPageFromLocation('/', '?page=privacy'), 'privacy');
    assert.equal(resolveNavigationPageFromLocation('/', '?page=terms'), 'terms');
    assert.equal(resolveNavigationPageFromLocation('/', '?page=audit'), 'audit');
    assert.equal(resolveNavigationPageFromLocation('/nonexistent-route', ''), 'not-found');
    assert.equal(resolveNavigationPageFromLocation('/', '?page=bogus_view'), 'not-found');
  });

  test('Group 2: Draft Privacy Policy, Draft Terms of Service, and Custom 404 render honest draft notices without guarantee claims', () => {
    const stubCtx = createStubAppContext();
    const privacyHtml = renderToStaticMarkup(
      React.createElement(
        AppContext.Provider,
        { value: stubCtx },
        React.createElement(PrivacyPolicyPage)
      )
    );
    assert.match(privacyHtml, /Draft Document — Legal Review Required Before Commercial Publication/i);
    assert.match(privacyHtml, /does not guarantee compliance/i);

    const termsHtml = renderToStaticMarkup(
      React.createElement(
        AppContext.Provider,
        { value: stubCtx },
        React.createElement(TermsOfServicePage)
      )
    );
    assert.match(termsHtml, /Draft Document — Legal Review Required Before Commercial Publication/i);
    assert.match(termsHtml, /does not guarantee compliance/i);

    const notFoundHtml = renderToStaticMarkup(
      React.createElement(
        AppContext.Provider,
        { value: stubCtx },
        React.createElement(NotFoundPage)
      )
    );
    assert.match(notFoundHtml, /HTTP 404/);
    assert.match(notFoundHtml, /Return to Store Overview/);
  });

  test('Group 3: Correlation ID validation, structured JSON logging, and secret/PII redaction', async () => {
    // Valid X-Request-Id is echoed back unchanged on minimal public probe without leaking diagnostics
    const validId = 'corr-trace-abc-12345';
    const okRes = await fetch(`${baseUrl}/api/health/live`, {
      headers: { 'X-Request-Id': validId },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('x-request-id'), validId);
    const liveJson = await okRes.json();
    assert.equal(liveJson.requestId, validId);
    assert.equal(liveJson.monitoring, undefined);

    const prevOpsSecret = process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET;
    process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET = 'legal_seo_ops_diag_secret_32_chars_ok';
    try {
      const diagRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
        headers: {
          'X-Request-Id': validId,
          'X-AIXSHOP-Ops-Token': process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET,
        },
      });
      assert.equal(diagRes.status, 200);
      const diagJson = await diagRes.json();
      assert.equal(diagJson.requestId, validId);
      assert.equal(diagJson.monitoring.structuredLogging, true);
      assert.equal(diagJson.monitoring.correlationHeader, 'X-Request-Id');
    } finally {
      if (prevOpsSecret === undefined) delete process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET;
      else process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET = prevOpsSecret;
    }

    // Malicious/invalid X-Request-Id is replaced by a fresh generated req_* ID
    const badRes = await fetch(`${baseUrl}/api/health/live`, {
      headers: { 'X-Request-Id': 'bad<script>id' },
    });
    const regeneratedId = badRes.headers.get('x-request-id') || '';
    assert.match(regeneratedId, /^req_[a-f0-9]{16}$/);

    // Secret & PII scrubbing check
    const dirty =
      'Failed connecting postgres://admin:super_pg_pw@db.internal:5432/prod with sk_live_51AbcDefGhi, whsec_topsecret123, shpat_1234567890, Bearer eyJhbGciOi.secret.tok, user alice.smith@merchant.com';
    const clean = redactMonitoringText(dirty);
    assert.doesNotMatch(clean, /super_pg_pw/);
    assert.doesNotMatch(clean, /sk_live_51AbcDefGhi/);
    assert.doesNotMatch(clean, /whsec_topsecret123/);
    assert.doesNotMatch(clean, /shpat_1234567890/);
    assert.doesNotMatch(clean, /eyJhbGciOi/);
    assert.doesNotMatch(clean, /alice\.smith@merchant\.com/);
    assert.match(clean, /a\*\*\*@merchant\.com/);

    const sanitizedObj = sanitizeMonitoringPayload({
      password: 'plain_password',
      recipientEmail: 'bob@example.com',
      nested: { authorization: 'Bearer secret_tok', safeCount: 3 },
    }) as Record<string, any>;
    assert.equal(sanitizedObj.password, '[REDACTED]');
    assert.equal(sanitizedObj.recipientEmail, 'b***@example.com');
    assert.equal(sanitizedObj.nested.authorization, '[REDACTED]');
    assert.equal(sanitizedObj.nested.safeCount, 3);

    // Structured JSON logger middleware sink test
    const capturedLines: string[] = [];
    const mw = createRequestCorrelationMiddleware({
      logRequests: true,
      logSink: (line) => capturedLines.push(line),
    });
    const fakeHeaders: Record<string, string> = {};
    const finishHandlers: Array<() => void> = [];
    const fakeReq: any = {
      method: 'GET',
      originalUrl: '/api/health/ready?token=secret_query_tok',
      path: '/api/health/ready',
      header: () => 'custom-req-98765432',
    };
    const fakeRes: any = {
      statusCode: 200,
      setHeader: (k: string, v: string) => {
        fakeHeaders[k] = v;
      },
      on: (ev: string, fn: () => void) => {
        if (ev === 'finish') finishHandlers.push(fn);
      },
    };
    mw(fakeReq, fakeRes, () => {});
    for (const fn of finishHandlers) fn();
    assert.equal(fakeHeaders['X-Request-Id'], 'custom-req-98765432');
    assert.equal(capturedLines.length, 1);
    const parsedLog = JSON.parse(capturedLines[0]);
    assert.equal(parsedLog.event, 'http_request');
    assert.equal(parsedLog.requestId, 'custom-req-98765432');
    assert.equal(parsedLog.path, '/api/health/ready');
    assert.doesNotMatch(capturedLines[0], /secret_query_tok/);

    const directLog = structuredLog(
      'warn',
      'custom_test_event',
      { email: 'owner@store.io', secret: 'do_not_leak' },
      () => {}
    );
    assert.equal(directLog.email, 'o***@store.io');
    assert.equal(directLog.secret, '[REDACTED]');
  });

  test('Group 3: OpsAlertService delivers redacted alerts, enforces dedup/throttling, and isolates network failures', async () => {
    const deliveredBodies: any[] = [];
    let currentTime = 1_000_000;
    let shouldFailFetch = false;

    const alertService = new OpsAlertService({
      webhookUrl: 'https://hooks.example.test/services/ops-alerts',
      throttleMs: 60_000,
      nowFn: () => currentTime,
      fetchImpl: (async (_url: any, init: any) => {
        if (shouldFailFetch) {
          throw new Error('ECONNREFUSED');
        }
        deliveredBodies.push(JSON.parse(init.body));
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });

    // First alert succeeds with redacted summary/details
    const first = await alertService.sendAlert({
      severity: 'error',
      alertKey: 'api_5xx:GET:/api/audit',
      title: 'Unhandled API 500',
      summary: 'Error for alice@merchant.com using sk_test_51SecretKeyValue',
      requestId: 'req_12345678',
      details: { token: 'secret_abc', skuCount: 12 },
    });
    assert.equal(first.sent, true);
    assert.equal(deliveredBodies.length, 1);
    assert.doesNotMatch(deliveredBodies[0].summary, /alice@merchant\.com/);
    assert.doesNotMatch(deliveredBodies[0].summary, /sk_test_51SecretKeyValue/);
    assert.equal(deliveredBodies[0].details.token, '[REDACTED]');
    assert.equal(deliveredBodies[0].details.skuCount, 12);

    // Same alertKey inside throttle window is deduplicated/throttled
    currentTime += 10_000;
    const second = await alertService.sendAlert({
      severity: 'error',
      alertKey: 'api_5xx:GET:/api/audit',
      title: 'Unhandled API 500',
      summary: 'Repeated error',
    });
    assert.equal(second.sent, false);
    assert.equal(second.reason, 'throttled');
    assert.equal(deliveredBodies.length, 1);

    // Different alertKey fires immediately
    const otherKey = await alertService.sendAlert({
      severity: 'critical',
      alertKey: 'health_readiness_degraded',
      title: 'Readiness degraded',
      summary: 'DB unreachable',
    });
    assert.equal(otherKey.sent, true);
    assert.equal(deliveredBodies.length, 2);

    // After throttle window expires, original alertKey can fire again
    currentTime += 65_000;
    shouldFailFetch = true;
    const afterCooldown = await alertService.sendAlert({
      severity: 'error',
      alertKey: 'api_5xx:GET:/api/audit',
      title: 'Unhandled API 500',
      summary: 'Error persisted after cooldown',
    });
    assert.equal(afterCooldown.sent, false);
    assert.equal(afterCooldown.reason, 'network_error');

    // Invalid non-HTTPS external URL rejected fail-closed
    const invalidService = new OpsAlertService({
      webhookUrl: 'http://insecure.external.example/hook',
    });
    const invalidRes = await invalidService.sendAlert({
      severity: 'warning',
      alertKey: 'test',
      title: 'test',
      summary: 'test',
    });
    assert.equal(invalidRes.sent, false);
    assert.equal(invalidRes.reason, 'invalid_webhook_url');
  });

  test('Phase 1 SEO: Canonical origin resolution enforces production HTTPS validation and ignores untrusted Host headers', () => {
    // Production rejects missing, placeholder, HTTP, localhost, credentials, and query/hash
    const invalidProdInputs = [
      undefined,
      '',
      'MY_APP_URL',
      'http://merchants.example.com',
      'https://localhost:3000',
      'http://127.0.0.1:3000',
      'https://example.com',
      'https://user:pass@merchants.example.com',
      'https://merchants.example.com/?foo=bar',
      'https://merchants.example.com/#section',
    ];
    for (const rawAppUrl of invalidProdInputs) {
      const res = resolveCanonicalOrigin({ nodeEnv: 'production', rawAppUrl, localPort: 3000 });
      assert.equal(res.available, false, `Expected production origin rejection for ${String(rawAppUrl)}`);
      assert.equal(res.origin, null);
    }

    // Production normalizes trailing slashes on valid HTTPS URL
    const validProd = resolveCanonicalOrigin({
      nodeEnv: 'production',
      rawAppUrl: 'https://catalog.aixshop-merchant.example///',
      localPort: 3000,
    });
    assert.equal(validProd.available, true);
    assert.equal(validProd.origin, 'https://catalog.aixshop-merchant.example');

    // Dev/test defaults to local port origin cleanly and accepts loopback APP_URL
    const devDefault = resolveCanonicalOrigin({ nodeEnv: 'development', rawAppUrl: '', localPort: 4321 });
    assert.equal(devDefault.available, true);
    assert.equal(devDefault.origin, 'http://localhost:4321');

    const devLoopback = resolveCanonicalOrigin({
      nodeEnv: 'test',
      rawAppUrl: 'http://localhost:5173/',
      localPort: 3000,
    });
    assert.equal(devLoopback.available, true);
    assert.equal(devLoopback.origin, 'http://localhost:5173');

    const devPlaceholder = resolveCanonicalOrigin({
      nodeEnv: 'development',
      rawAppUrl: 'https://example.com',
    });
    assert.equal(devPlaceholder.available, false);

    // Path normalization & legal alias canonicalization
    assert.equal(normalizeCanonicalRoutePath('/'), '/');
    assert.equal(normalizeCanonicalRoutePath('/landing/'), '/landing');
    assert.equal(normalizeCanonicalRoutePath('/privacy-policy/'), '/privacy');
    assert.equal(normalizeCanonicalRoutePath('/terms-of-service///'), '/terms');
    assert.equal(
      buildCanonicalUrl('https://catalog.aixshop-merchant.example/', '/privacy-policy/'),
      'https://catalog.aixshop-merchant.example/privacy'
    );
  });

  test('Phase 1 SEO: /sitemap.xml, /robots.txt, and /og-card.png enforce safe production rules and absolute URLs', async () => {
    // 1. Static public/sitemap.xml must never emit relative <loc> entries
    const staticSitemap = fs.readFileSync(path.resolve(process.cwd(), 'public', 'sitemap.xml'), 'utf-8');
    assert.doesNotMatch(staticSitemap, /<loc>\s*\//);

    // 2. Real OG PNG asset serves valid PNG bytes over HTTP
    const ogRes = await fetch(`${baseUrl}/og-card.png`);
    assert.equal(ogRes.status, 200);
    assert.match(ogRes.headers.get('content-type') || '', /image\/png/i);
    const ogBytes = Buffer.from(await ogRes.arrayBuffer());
    assert.ok(ogBytes.length > 1000, 'og-card.png must be a non-trivial valid image');
    assert.deepEqual(ogBytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    // 3. Production HTTP behavior with valid vs invalid APP_URL & untrusted Host/X-Forwarded-Host headers
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAppUrl = process.env.APP_URL;
    try {
      process.env.NODE_ENV = 'production';
      process.env.APP_URL = 'https://prod.aixshop-review.example/';

      const prodSitemapRes = await fetch(`${baseUrl}/sitemap.xml`, {
        headers: {
          Host: 'evil-spoofed-host.example',
          'X-Forwarded-Host': 'evil-forwarded-host.example',
        },
      });
      assert.equal(prodSitemapRes.status, 200);
      assert.match(prodSitemapRes.headers.get('content-type') || '', /application\/xml/i);
      const prodSitemapXml = await prodSitemapRes.text();
      assert.match(prodSitemapXml, /<loc>https:\/\/prod\.aixshop-review\.example\/landing<\/loc>/);
      const prodLocs = prodSitemapXml.match(/<loc>[^<]+<\/loc>/g) || [];
      assert.deepEqual(prodLocs, ['<loc>https://prod.aixshop-review.example/landing</loc>']);
      assert.doesNotMatch(
        prodSitemapXml,
        /\/privacy|\/terms|\/settings|\/audit|\/products|\/actions|\/api\/|localhost|evil-spoofed-host|evil-forwarded-host/i
      );
      assert.doesNotMatch(
        prodSitemapXml,
        /<loc>https:\/\/prod\.aixshop-review\.example\/<\/loc>/
      );

      const prodRobotsRes = await fetch(`${baseUrl}/robots.txt`, {
        headers: {
          Host: 'evil-spoofed-host.example',
          'X-Forwarded-Host': 'evil-forwarded-host.example',
        },
      });
      assert.equal(prodRobotsRes.status, 200);
      const prodRobots = await prodRobotsRes.text();
      assert.match(prodRobots, /Allow:\s*\//);
      assert.match(prodRobots, /Allow:\s*\/landing/);
      assert.match(prodRobots, /Allow:\s*\/privacy/);
      assert.match(prodRobots, /Allow:\s*\/terms/);
      assert.match(prodRobots, /Disallow:\s*\/api\//);
      assert.doesNotMatch(prodRobots, /^Disallow:\s*\/settings/m);
      assert.doesNotMatch(prodRobots, /^Disallow:\s*\/$/m);
      assert.doesNotMatch(prodRobots, /^Disallow:\s*\/privacy$/m);
      assert.doesNotMatch(prodRobots, /^Disallow:\s*\/terms$/m);
      assert.doesNotMatch(prodRobots, /^Disallow:\s*\/assets\/$/m);
      assert.match(prodRobots, /^Sitemap:\s*https:\/\/prod\.aixshop-review\.example\/sitemap\.xml$/m);
      assert.doesNotMatch(prodRobots, /evil-spoofed-host|evil-forwarded-host/i);

      const staticRobots = fs.readFileSync(path.resolve(process.cwd(), 'public', 'robots.txt'), 'utf-8');
      assert.match(staticRobots, /Disallow:\s*\/api\//);
      assert.doesNotMatch(staticRobots, /^Disallow:\s*\/settings/m);

      // Missing/invalid APP_URL in production must fail safely on sitemap (503) and omit Sitemap in robots.txt
      for (const badProdUrl of ['', 'MY_APP_URL', 'http://localhost:3000', 'https://example.com']) {
        process.env.APP_URL = badProdUrl;
        const failSitemapRes = await fetch(`${baseUrl}/sitemap.xml`, {
          headers: { 'X-Forwarded-Host': 'evil-forwarded-host.example' },
        });
        assert.equal(failSitemapRes.status, 503);
        assert.equal(failSitemapRes.headers.get('cache-control'), 'no-store');
        assert.match(failSitemapRes.headers.get('content-type') || '', /application\/xml/i);
        const failXml = await failSitemapRes.text();
        assert.doesNotMatch(failXml, /<loc>/);
        assert.doesNotMatch(failXml, /localhost|evil-forwarded-host/i);

        const safeRobotsRes = await fetch(`${baseUrl}/robots.txt`);
        assert.equal(safeRobotsRes.status, 200);
        assert.equal(safeRobotsRes.headers.get('cache-control'), 'no-store');
        const safeRobots = await safeRobotsRes.text();
        assert.doesNotMatch(safeRobots, /^Sitemap:/m);
      }
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = prevAppUrl;
    }
  });

  test('Phase 1 SEO: Public /landing canonical, root Workspace noindex, Draft legal noindex, and zero duplicate head tags', () => {
    const rawIndexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
    const origin = 'https://prod.aixshop-review.example';

    // Default raw index.html fallback must fail safe to noindex, nofollow
    assert.match(rawIndexHtml, /<meta\s+name="robots"\s+content="noindex,\s*nofollow"\s*\/>/i);

    // 1. Public Landing (/landing, /landing/, and /?page=landing) consolidates cleanly to single canonical /landing
    for (const landingCase of [
      { rawPath: '/landing', rawSearch: '' },
      { rawPath: '/landing/', rawSearch: '?utm_source=test' },
      { rawPath: '/', rawSearch: '?page=landing' },
    ]) {
      const landingMeta = resolveHtmlSeoMetadata({
        ...landingCase,
        isKnownRoute: true,
        canonicalOrigin: origin,
      });
      assert.equal(landingMeta.routeKey, 'landing');
      assert.equal(landingMeta.indexable, true);
      assert.equal(landingMeta.robots, 'index, follow');
      assert.equal(landingMeta.canonicalUrl, `${origin}/landing`);
      assert.equal(landingMeta.ogUrl, `${origin}/landing`);
      assert.equal(landingMeta.ogImageUrl, `${origin}/og-card.png`);
      assert.equal(landingMeta.twitterCard, 'summary_large_image');

      const landingHtml = injectSeoMetadataIntoHtml(rawIndexHtml, landingMeta);
      assert.equal((landingHtml.match(/<title>/gi) || []).length, 1);
      assert.equal((landingHtml.match(/<meta\s+name="description"/gi) || []).length, 1);
      assert.equal((landingHtml.match(/<meta\s+name="robots"/gi) || []).length, 1);
      assert.equal((landingHtml.match(/<link\s+rel="canonical"/gi) || []).length, 1);
      assert.equal((landingHtml.match(/<meta\s+property="og:url"/gi) || []).length, 1);
      assert.equal((landingHtml.match(/<meta\s+name="referrer"\s+content="no-referrer"/gi) || []).length, 1);
      assert.match(landingHtml, /<meta name="robots" content="index, follow" \/>/);
      assert.match(
        landingHtml,
        /<link rel="canonical" href="https:\/\/prod\.aixshop-review\.example\/landing" \/>/
      );
      assert.match(
        landingHtml,
        /<meta property="og:image" content="https:\/\/prod\.aixshop-review\.example\/og-card\.png" \/>/
      );

      // Re-injecting into already-injected HTML must never produce duplicate tags
      const reinjectedHtml = injectSeoMetadataIntoHtml(landingHtml, landingMeta);
      assert.equal((reinjectedHtml.match(/<title>/gi) || []).length, 1);
      assert.equal((reinjectedHtml.match(/<meta\s+name="robots"/gi) || []).length, 1);
      assert.equal((reinjectedHtml.match(/<link\s+rel="canonical"/gi) || []).length, 1);
    }

    // 2. Root / renders Workspace HomePage (not LandingPage) -> must return noindex, nofollow with NO canonical
    assert.equal(resolveNavigationPageFromLocation('/', ''), 'home');
    const rootHomeMeta = resolveHtmlSeoMetadata({
      rawPath: '/',
      rawSearch: '',
      isKnownRoute: true,
      canonicalOrigin: origin,
    });
    assert.equal(rootHomeMeta.routeKey, 'home');
    assert.equal(rootHomeMeta.indexable, false);
    assert.equal(rootHomeMeta.robots, 'noindex, nofollow');
    assert.equal(rootHomeMeta.canonicalUrl, null);
    assert.equal(rootHomeMeta.ogUrl, null);
    const rootHtml = injectSeoMetadataIntoHtml(rawIndexHtml, rootHomeMeta);
    assert.match(rootHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.doesNotMatch(rootHtml, /<link\s+rel="canonical"/i);
    assert.doesNotMatch(rootHtml, /<meta\s+property="og:url"/i);

    // 3. Draft legal pages and aliases (/privacy, /privacy-policy, /terms, /terms-of-service, ?page=privacy|terms)
    // must return noindex, nofollow and emit NO indexable canonical tag while preserving alias normalization
    for (const legalCase of [
      { rawPath: '/privacy', rawSearch: '', expectedKey: 'privacy' as const },
      { rawPath: '/privacy/', rawSearch: '', expectedKey: 'privacy' as const },
      { rawPath: '/privacy-policy', rawSearch: '', expectedKey: 'privacy' as const },
      { rawPath: '/privacy-policy/', rawSearch: '?utm_source=test', expectedKey: 'privacy' as const },
      { rawPath: '/', rawSearch: '?page=privacy', expectedKey: 'privacy' as const },
      { rawPath: '/terms', rawSearch: '', expectedKey: 'terms' as const },
      { rawPath: '/terms/', rawSearch: '', expectedKey: 'terms' as const },
      { rawPath: '/terms-of-service', rawSearch: '', expectedKey: 'terms' as const },
      { rawPath: '/terms-of-service/', rawSearch: '?utm_source=test', expectedKey: 'terms' as const },
      { rawPath: '/', rawSearch: '?page=terms', expectedKey: 'terms' as const },
    ]) {
      const meta = resolveHtmlSeoMetadata({
        rawPath: legalCase.rawPath,
        rawSearch: legalCase.rawSearch,
        isKnownRoute: true,
        canonicalOrigin: origin,
      });
      assert.equal(meta.routeKey, legalCase.expectedKey);
      assert.equal(meta.indexable, false);
      assert.equal(meta.robots, 'noindex, nofollow');
      assert.equal(meta.canonicalUrl, null);
      assert.equal(meta.ogUrl, null);
      const html = injectSeoMetadataIntoHtml(rawIndexHtml, meta);
      assert.equal((html.match(/<meta\s+name="robots"/gi) || []).length, 1);
      assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/);
      assert.doesNotMatch(html, /<link\s+rel="canonical"/i);
      assert.doesNotMatch(html, /<meta\s+property="og:url"/i);
    }

    // 4. Workspace path-based, query-based, Shopify callback, billing checkout, auth token, and 404 views
    // must ALL return noindex, nofollow and NEVER canonicalize to unrelated content
    const nonIndexableCases = [
      // Root & path-based Workspace routes
      { rawPath: '/', rawSearch: '', isKnownRoute: true },
      { rawPath: '/home', rawSearch: '', isKnownRoute: true },
      { rawPath: '/audit', rawSearch: '', isKnownRoute: true },
      { rawPath: '/products', rawSearch: '', isKnownRoute: true },
      { rawPath: '/products/prod_123', rawSearch: '', isKnownRoute: true },
      { rawPath: '/product-detail', rawSearch: '', isKnownRoute: true },
      { rawPath: '/actions', rawSearch: '', isKnownRoute: true },
      { rawPath: '/ai-discovery', rawSearch: '', isKnownRoute: true },
      { rawPath: '/feed-readiness', rawSearch: '', isKnownRoute: true },
      { rawPath: '/business-profile', rawSearch: '', isKnownRoute: true },
      { rawPath: '/ai-visibility', rawSearch: '', isKnownRoute: true },
      { rawPath: '/settings', rawSearch: '', isKnownRoute: true },
      { rawPath: '/settings/connectors', rawSearch: '', isKnownRoute: true },
      // Query-based Workspace routes
      { rawPath: '/', rawSearch: '?page=home', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=audit', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=products', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=product-detail', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=actions', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=ai-discovery', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=feed-readiness', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=business-profile', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=ai-visibility', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=settings', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?tab=connectors', isKnownRoute: true },
      // Shopify callback, billing checkout & auth token query views
      { rawPath: '/', rawSearch: '?shopify=demo.myshopify.com', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?shopify=connected&shop=demo.myshopify.com', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?shopify_error=hmac_failed', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=settings&tab=connectors&shopify=connected', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?checkout=success&session_id=cs_test_123', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?reset_token=tok_abc123', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?verify_email_token=tok_xyz789', isKnownRoute: true },
      { rawPath: '/landing', rawSearch: '?shopify=connected', isKnownRoute: true },
      { rawPath: '/landing', rawSearch: '?reset_token=tok_abc123', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=landing&shopify=1', isKnownRoute: true },
      // 404 unknown route
      { rawPath: '/unknown-route', rawSearch: '', isKnownRoute: false },
    ];
    for (const c of nonIndexableCases) {
      const meta = resolveHtmlSeoMetadata({ ...c, canonicalOrigin: origin });
      assert.equal(meta.indexable, false, `Expected noindex for ${c.rawPath}${c.rawSearch}`);
      assert.equal(meta.robots, 'noindex, nofollow');
      assert.equal(meta.canonicalUrl, null);
      assert.equal(meta.ogUrl, null);
      const html = injectSeoMetadataIntoHtml(rawIndexHtml, meta);
      assert.equal((html.match(/<meta\s+name="robots"/gi) || []).length, 1);
      assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/);
      assert.doesNotMatch(html, /<link\s+rel="canonical"/i);
      assert.doesNotMatch(html, /<meta\s+property="og:url"/i);
    }

    // 5. Missing canonical origin omits canonical, og:url, og:image, and twitter:image safely
    const noOriginMeta = resolveHtmlSeoMetadata({
      rawPath: '/landing',
      rawSearch: '',
      isKnownRoute: true,
      canonicalOrigin: null,
    });
    assert.equal(noOriginMeta.canonicalUrl, null);
    assert.equal(noOriginMeta.ogImageUrl, null);
    assert.equal(noOriginMeta.twitterCard, 'summary');
    const noOriginHtml = injectSeoMetadataIntoHtml(rawIndexHtml, noOriginMeta);
    assert.doesNotMatch(noOriginHtml, /<link\s+rel="canonical"/i);
    assert.doesNotMatch(noOriginHtml, /property="og:image"/i);
    assert.doesNotMatch(noOriginHtml, /name="twitter:image"/i);
  });

  test('Phase 2 SEO: Public /landing emits valid Schema.org JSON-LD graph while non-landing, private, and invalid-origin routes emit none', () => {
    const rawIndexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
    assert.doesNotMatch(rawIndexHtml, /<script\b[^>]*type=["']application\/ld\+json["']/i);

    const prodOriginResult = resolveCanonicalOrigin({
      nodeEnv: 'production',
      rawAppUrl: 'https://prod.aixshop-review.example///',
      localPort: 3000,
    });
    assert.equal(prodOriginResult.available, true);
    assert.equal(prodOriginResult.origin, 'https://prod.aixshop-review.example');

    const extractJsonLdScripts = (html: string): string[] => {
      const matches: string[] = [];
      const re = /<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
      let match: RegExpExecArray | null;
      while ((match = re.exec(html)) !== null) {
        matches.push(match[1]);
      }
      return matches;
    };

    // 1. Indexable /landing variants emit exactly one valid JSON-LD script matching canonical URL & verified metadata
    for (const landingCase of [
      { rawPath: '/landing', rawSearch: '' },
      { rawPath: '/landing/', rawSearch: '?utm_source=search' },
      { rawPath: '/', rawSearch: '?page=landing' },
    ]) {
      const meta = resolveHtmlSeoMetadata({
        ...landingCase,
        isKnownRoute: true,
        canonicalOrigin: prodOriginResult.origin,
      });
      assert.equal(meta.routeKey, 'landing');
      assert.equal(meta.indexable, true);
      assert.equal(meta.canonicalUrl, 'https://prod.aixshop-review.example/landing');
      assert.ok(meta.jsonLd);

      const html = injectSeoMetadataIntoHtml(rawIndexHtml, meta);
      const scripts = extractJsonLdScripts(html);
      assert.equal(scripts.length, 1, `Expected 1 JSON-LD script for ${landingCase.rawPath}${landingCase.rawSearch}`);

      const parsed = JSON.parse(scripts[0]);
      assert.equal(parsed['@context'], 'https://schema.org');
      assert.ok(Array.isArray(parsed['@graph']));
      assert.equal(parsed['@graph'].length, 2);

      const websiteNode = parsed['@graph'].find((n: any) => n['@type'] === 'WebSite');
      const softwareNode = parsed['@graph'].find((n: any) => n['@type'] === 'SoftwareApplication');
      assert.deepEqual(websiteNode, {
        '@type': 'WebSite',
        name: SITE_NAME,
        url: meta.canonicalUrl,
      });
      assert.deepEqual(softwareNode, {
        '@type': 'SoftwareApplication',
        name: SITE_NAME,
        applicationCategory: 'BusinessApplication',
        operatingSystem: 'Web',
        description: meta.description,
        url: meta.canonicalUrl,
      });

      // Data integrity: no fabricated org/offers/ratings
      const rawJsonText = scripts[0];
      assert.doesNotMatch(rawJsonText, /"Organization"|"Offer"|"aggregateRating"|"review"|"price"/);

      // Re-injecting into already-injected HTML never duplicates JSON-LD
      const reinjected = injectSeoMetadataIntoHtml(html, meta);
      assert.equal(extractJsonLdScripts(reinjected).length, 1);

      // Switching to a non-landing route strips any pre-existing JSON-LD script cleanly
      const homeMeta = resolveHtmlSeoMetadata({
        rawPath: '/',
        rawSearch: '',
        isKnownRoute: true,
        canonicalOrigin: prodOriginResult.origin,
      });
      const strippedHtml = injectSeoMetadataIntoHtml(html, homeMeta);
      assert.equal(extractJsonLdScripts(strippedHtml).length, 0);
    }

    // 2. Non-landing, root, workspace, settings, legal, auth, Shopify callback, private query, and 404 routes emit NO JSON-LD
    const excludedCases = [
      { rawPath: '/', rawSearch: '', isKnownRoute: true },
      { rawPath: '/home', rawSearch: '', isKnownRoute: true },
      { rawPath: '/settings', rawSearch: '', isKnownRoute: true },
      { rawPath: '/settings/connectors', rawSearch: '', isKnownRoute: true },
      { rawPath: '/privacy', rawSearch: '', isKnownRoute: true },
      { rawPath: '/privacy-policy', rawSearch: '', isKnownRoute: true },
      { rawPath: '/terms', rawSearch: '', isKnownRoute: true },
      { rawPath: '/terms-of-service', rawSearch: '', isKnownRoute: true },
      { rawPath: '/audit', rawSearch: '', isKnownRoute: true },
      { rawPath: '/products', rawSearch: '', isKnownRoute: true },
      { rawPath: '/products/prod_123', rawSearch: '', isKnownRoute: true },
      { rawPath: '/actions', rawSearch: '', isKnownRoute: true },
      { rawPath: '/ai-discovery', rawSearch: '', isKnownRoute: true },
      { rawPath: '/feed-readiness', rawSearch: '', isKnownRoute: true },
      { rawPath: '/business-profile', rawSearch: '', isKnownRoute: true },
      { rawPath: '/ai-visibility', rawSearch: '', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=home', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=audit', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=settings', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=privacy', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=terms', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?shopify=connected&shop=demo.myshopify.com', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?shopify_error=hmac_failed', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?checkout=success&session_id=cs_test_123', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?reset_token=tok_abc123', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?verify_email_token=tok_xyz789', isKnownRoute: true },
      { rawPath: '/landing', rawSearch: '?shopify=connected', isKnownRoute: true },
      { rawPath: '/landing', rawSearch: '?reset_token=tok_abc123', isKnownRoute: true },
      { rawPath: '/', rawSearch: '?page=landing&verify_email_token=tok_xyz', isKnownRoute: true },
      { rawPath: '/login', rawSearch: '', isKnownRoute: false },
      { rawPath: '/api/auth/login', rawSearch: '', isKnownRoute: false },
      { rawPath: '/api/shopify/callback', rawSearch: '?shop=demo.myshopify.com', isKnownRoute: false },
      { rawPath: '/unknown-route', rawSearch: '', isKnownRoute: false },
    ];
    for (const excluded of excludedCases) {
      const meta = resolveHtmlSeoMetadata({
        ...excluded,
        canonicalOrigin: prodOriginResult.origin,
      });
      assert.equal(meta.jsonLd, null, `Expected null jsonLd for ${excluded.rawPath}${excluded.rawSearch}`);
      const html = injectSeoMetadataIntoHtml(rawIndexHtml, meta);
      assert.equal(
        extractJsonLdScripts(html).length,
        0,
        `Expected 0 JSON-LD scripts for ${excluded.rawPath}${excluded.rawSearch}`
      );
    }

    // 3. Invalid or missing production APP_URL does not produce an untrusted canonical URL or JSON-LD
    for (const badProdUrl of [undefined, '', 'MY_APP_URL', 'http://localhost:3000', 'https://example.com']) {
      const originRes = resolveCanonicalOrigin({
        nodeEnv: 'production',
        rawAppUrl: badProdUrl,
        localPort: 3000,
      });
      assert.equal(originRes.available, false);
      assert.equal(originRes.origin, null);

      const meta = resolveHtmlSeoMetadata({
        rawPath: '/landing',
        rawSearch: '',
        isKnownRoute: true,
        canonicalOrigin: originRes.origin,
      });
      assert.equal(meta.canonicalUrl, null);
      assert.equal(meta.jsonLd, null);
      const html = injectSeoMetadataIntoHtml(rawIndexHtml, meta);
      assert.equal(extractJsonLdScripts(html).length, 0);
      assert.doesNotMatch(html, /evil-spoofed-host|example\.com|localhost:3000/i);
    }

    // 4. Safe HTML script escaping prevents </script> termination and HTML injection while remaining valid JSON
    const maliciousPayload = buildLandingSchemaOrgJsonLd({
      name: 'AIXSHOP </script><script>alert(1)</script><!-- $& -->',
      description: 'Catalog & schema check <img src=x onerror=alert(1)>',
      canonicalUrl: 'https://prod.aixshop-review.example/landing',
    });
    const escaped = serializeJsonLdForHtml(maliciousPayload);
    assert.doesNotMatch(escaped, /<\/script/i);
    assert.doesNotMatch(escaped, /<!--/);
    assert.doesNotMatch(escaped, /[<>]/);
    assert.deepEqual(JSON.parse(escaped), maliciousPayload);
  });

  test('Phase 3 SEO Audit: Root non-indexable canonical boundary, Sitemap-to-indexable consistency, and Host/X-Forwarded-Host spoofing immunity', async () => {
    const prodOrigin = 'https://app.aixshop-prod.example';
    const rawIndexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');

    // 1. Root (/) is Workspace Home (not public Landing) -> noindex, nofollow, no canonical, no JSON-LD
    const rootMeta = resolveHtmlSeoMetadata({
      rawPath: '/',
      rawSearch: '',
      isKnownRoute: true,
      canonicalOrigin: prodOrigin,
    });
    assert.equal(rootMeta.routeKey, 'home');
    assert.equal(rootMeta.indexable, false);
    assert.equal(rootMeta.robots, 'noindex, nofollow');
    assert.equal(rootMeta.canonicalUrl, null);
    assert.equal(rootMeta.jsonLd, null);

    // 2. Public /landing is the sole indexable route and consolidates canonical + Schema.org JSON-LD cleanly
    const landingMeta = resolveHtmlSeoMetadata({
      rawPath: '/landing',
      rawSearch: '',
      isKnownRoute: true,
      canonicalOrigin: prodOrigin,
    });
    assert.equal(landingMeta.routeKey, 'landing');
    assert.equal(landingMeta.indexable, true);
    assert.equal(landingMeta.robots, 'index, follow');
    assert.equal(landingMeta.canonicalUrl, `${prodOrigin}/landing`);
    assert.ok(landingMeta.jsonLd);

    // 3. Sitemap XML validity & exact 1:1 consistency with indexable routes (no duplicates, no root, no private, no draft legal)
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAppUrl = process.env.APP_URL;
    try {
      process.env.NODE_ENV = 'production';
      process.env.APP_URL = prodOrigin;

      const sitemapRes = await fetch(`${baseUrl}/sitemap.xml`, {
        headers: {
          Host: 'spoofed-host.attacker.example',
          'X-Forwarded-Host': 'forwarded-host.attacker.example',
        },
      });
      assert.equal(sitemapRes.status, 200);
      const xml = await sitemapRes.text();
      assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
      assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
      const locs = Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/g), (m) => m[1]);
      assert.deepEqual(locs, [landingMeta.canonicalUrl]);
      assert.equal(new Set(locs).size, locs.length, 'Sitemap must not contain duplicate URLs');
      assert.doesNotMatch(
        xml,
        /spoofed-host|forwarded-host|\/privacy|\/terms|\/settings|\/audit|\/products|\/actions|\/api\//i
      );
      assert.ok(!locs.includes(`${prodOrigin}/`), 'Non-indexable Root / must not appear in sitemap.xml');

      // 4. Robots.txt allows crawler inspection of noindex routes while pointing Sitemap to trusted origin only
      const robotsRes = await fetch(`${baseUrl}/robots.txt`, {
        headers: {
          Host: 'spoofed-host.attacker.example',
          'X-Forwarded-Host': 'forwarded-host.attacker.example',
        },
      });
      assert.equal(robotsRes.status, 200);
      const robotsText = await robotsRes.text();
      assert.match(robotsText, /^Allow:\s*\/$/m);
      assert.match(robotsText, /^Allow:\s*\/landing$/m);
      assert.match(robotsText, /^Disallow:\s*\/api\/$/m);
      assert.match(robotsText, new RegExp(`^Sitemap:\\s*${prodOrigin.replace(/\./g, '\\.')}/sitemap\\.xml$`, 'm'));
      assert.doesNotMatch(robotsText, /spoofed-host|forwarded-host/i);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = prevAppUrl;
    }

    // 5. HTML injection preserves Phase 2 Schema.org JSON-LD on /landing and omits it on /
    const landingHtml = injectSeoMetadataIntoHtml(rawIndexHtml, landingMeta);
    assert.match(landingHtml, /<script type="application\/ld\+json">/);
    const rootHtml = injectSeoMetadataIntoHtml(rawIndexHtml, rootMeta);
    assert.doesNotMatch(rootHtml, /<script type="application\/ld\+json">/);
    assert.doesNotMatch(rootHtml, /<link\s+rel="canonical"/i);
  });
});
