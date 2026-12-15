import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import { chromium, Browser } from 'playwright';
import { createApp } from '../src/server/app';
import { MemoryRepository } from '../src/server/db/memoryRepository';
import { generateSessionToken, hashSessionToken } from '../src/server/security/tokens';
import { Product, StoreProfile } from '../src/types';

const NOW_ISO = '2026-04-01T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const STALE_ISO = '2026-03-20T12:00:00.000Z';
const SHOP_DOMAIN = 'browser-harness.myshopify.com';
const STOREFRONT_ORIGIN = `https://${SHOP_DOMAIN}`;
const API_ORIGIN = 'https://api.aixshop.test';

function resolveChromiumLaunchOptions(): { headless: true; executablePath?: string } {
  const defaultPath = chromium.executablePath();
  if (defaultPath && fs.existsSync(defaultPath)) {
    return { headless: true };
  }
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
  ].filter((p): p is string => Boolean(p && fs.existsSync(p)));

  return candidates.length > 0 ? { headless: true, executablePath: candidates[0] } : { headless: true };
}

function makeProduct(
  id: string,
  title: string,
  sku: string,
  price: number,
  options: {
    shopifyUpdatedAt?: string;
    lastAudited?: string;
    color?: string;
    weight?: string;
  } = {}
): Product {
  const updatedAt = options.shopifyUpdatedAt ?? '2026-04-01T11:30:00.000Z';
  return {
    id,
    title,
    brand: 'AlpineWear',
    category: 'Outerwear',
    description: `${title} breathable shell`,
    image: `https://cdn.shopify.com/${id}.jpg`,
    status: 'active',
    completenessScore: 95,
    evidenceCoverageScore: 92,
    externalDiscoveryStatus: 'observed_in_sample',
    sourceClassification: 'shopify_oauth',
    acquisitionMethod: 'shopify_admin_graphql',
    attributes: {
      shopifyHandle: id,
      provenance: 'shopify_graphql_admin_api',
      shopifyUpdatedAt: updatedAt,
      inventoryLastSync: updatedAt,
      color: options.color || 'Navy',
      weight: options.weight || '380 g',
    },
    variants: [
      {
        id: `var_${id}`,
        sku,
        title: `${options.color || 'Navy'} / M`,
        barcode: '0123456789012',
        price,
        inventoryCount: 8,
        attributes: {
          option_color: options.color || 'Navy',
          option_size: 'M',
        },
      },
    ],
    offers: [
      {
        id: `off_${id}`,
        channel: 'Direct Storefront',
        price,
        currency: 'USD',
        availability: 'in_stock',
        condition: 'new',
        url: `${STOREFRONT_ORIGIN}/products/${id}`,
        merchantId: 'ws_browser',
        lastSync: updatedAt,
      },
    ],
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: options.lastAudited ?? NOW_ISO,
  };
}

async function seedBrowserTenant(repo: MemoryRepository) {
  await repo.createUser({
    id: 'user_browser',
    email: 'browser-owner@example.com',
    passwordHash: 'hashed_test_secret',
    fullName: 'Browser Test Owner',
  });
  await repo.createWorkspace(
    {
      id: 'ws_browser',
      name: 'Browser Harness Store',
      slug: 'ws-browser',
    },
    'user_browser'
  );
  const rawToken = generateSessionToken();
  await repo.createSession({
    id: 'sess_browser',
    userId: 'user_browser',
    activeWorkspaceId: 'ws_browser',
    sessionTokenHash: hashSessionToken(rawToken),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });

  const products: Product[] = [
    makeProduct('summit-parka', 'Summit Parka', 'SKU-PARKA-1', 220, { color: 'Navy', weight: '420 g' }),
    makeProduct('ridge-vest', 'Ridge Vest', 'SKU-VEST-1', 145, {
      color: 'Olive',
      weight: '1.1 lbs',
      shopifyUpdatedAt: STALE_ISO,
      lastAudited: NOW_ISO,
    }),
  ];

  const storeProfile: StoreProfile = {
    name: 'Browser Harness Store',
    domain: SHOP_DOMAIN,
    platform: 'Shopify',
    sourceClassification: 'shopify_oauth',
    shopifyConnected: true,
    shopifyShopDomain: SHOP_DOMAIN,
    skuCount: products.length,
    tier: 'Growth',
    currency: 'USD',
    connectors: [],
    catalogCompletenessAvg: 94,
    truthBoundaryStrictness: 'strict',
    sourceMetadata: {
      classification: 'shopify_oauth',
      shopDomain: SHOP_DOMAIN,
    },
  };

  await repo.saveWorkspaceCatalog('ws_browser', {
    storeProfile,
    products,
    variants: products.flatMap((p) => p.variants || []),
    offers: products.flatMap((p) => p.offers || []),
    evidence: [],
    findings: [],
    actions: [],
  });

  await repo.saveShopifyConnection({
    id: 'conn_browser',
    workspaceId: 'ws_browser',
    shopDomain: SHOP_DOMAIN,
    accessTokenEncrypted: 'enc_browser_dummy',
    grantedScopes: 'read_products,read_inventory',
    keyVersion: 'v1',
    status: 'connected',
    installedAt: NOW_ISO,
    lastVerifiedAt: NOW_ISO,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  });
}

describe('Isolated Browser WebMCP Integration Suite (Mock Harness + Unsupported Chromium)', () => {
  let server: http.Server;
  let apiLocalUrl = '';
  let browser: Browser;
  let webmcpJsSource = '';

  before(async () => {
    const repo = new MemoryRepository();
    await seedBrowserTenant(repo);

    const app = createApp(repo, {
      webmcpOptions: {
        nowMs: NOW_MS,
        rateLimitMaxPerIp: 200,
        rateLimitMaxPerShop: 200,
        rateLimitWindowMs: 60_000,
      },
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    apiLocalUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    webmcpJsSource = fs.readFileSync(
      path.join(process.cwd(), 'extensions/aixshop-webmcp/assets/aixshop-webmcp.js'),
      'utf8'
    );

    browser = await chromium.launch(resolveChromiumLaunchOptions());
  });

  after(async () => {
    await browser?.close();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  async function wireStorefrontAndApiRoutes(page: import('playwright').Page, delayPaths: Set<string> = new Set()) {
    await page.route(`${STOREFRONT_ORIGIN}/**`, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/assets/aixshop-webmcp.js') {
        return route.fulfill({
          status: 200,
          contentType: 'application/javascript; charset=utf-8',
          body: webmcpJsSource,
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
<html>
  <head><title>Storefront WebMCP Harness</title></head>
  <body>
    <main id="storefront-main" data-ready="true"><h1>Storefront Ready</h1></main>
    <div id="aixshop-webmcp-config"
      data-shop-domain="${SHOP_DOMAIN}"
      data-api-base="${API_ORIGIN}"
      data-currency="USD"
      data-locale="en"></div>
    <script id="aixshop-webmcp-script" src="${STOREFRONT_ORIGIN}/assets/aixshop-webmcp.js"></script>
  </body>
</html>`,
      });
    });

    await page.route(`${API_ORIGIN}/**`, async (route) => {
      const req = route.request();
      const parsed = new URL(req.url());
      const targetUrl = `${apiLocalUrl}${parsed.pathname}${parsed.search}`;

      const delayKey = `${parsed.pathname}${parsed.search}`;
      const shouldDelay = Array.from(delayPaths).some((pattern) => delayKey.includes(pattern));
      if (shouldDelay) {
        await new Promise((r) => setTimeout(r, 200));
      }

      try {
        const headers: Record<string, string> = {
          Origin: STOREFRONT_ORIGIN,
          Accept: 'application/json',
        };
        const upstream = await fetch(targetUrl, {
          method: req.method(),
          headers,
        });
        const text = await upstream.text();
        const respHeaders: Record<string, string> = {};
        upstream.headers.forEach((v, k) => {
          respHeaders[k] = v;
        });
        await route.fulfill({
          status: upstream.status,
          headers: respHeaders,
          body: text,
        });
      } catch {
        try {
          await route.abort('aborted');
        } catch {
          // Ignore already-handled route after page abort or context close
        }
      }
    });
  }

  it('REAL CHROMIUM UNSUPPORTED BROWSER: degrades gracefully with zero runtime errors or unhandled rejections when document.modelContext is absent', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();

    const pageErrors: string[] = [];
    const unhandledRejections: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      (window as any).__unhandledRejections = [];
      window.addEventListener('unhandledrejection', (ev) => {
        (window as any).__unhandledRejections.push(String(ev.reason));
      });
    });

    await wireStorefrontAndApiRoutes(page);
    await page.goto(`${STOREFRONT_ORIGIN}/`, { waitUntil: 'networkidle' });

    const diagnostics = await page.evaluate(async () => {
      const win = window as any;
      const runtime = {
        hasDocModelContext: typeof (document as any).modelContext !== 'undefined',
        hasNavModelContext: typeof (navigator as any).modelContext !== 'undefined',
        storefrontReady: document.getElementById('storefront-main')?.getAttribute('data-ready'),
        unhandledRejections: win.__unhandledRejections,
      };
      const el = document.getElementById('aixshop-webmcp-config')!;
      return { runtime, hasConfigEl: Boolean(el) };
    });

    assert.equal(diagnostics.runtime.hasDocModelContext, false);
    assert.equal(diagnostics.runtime.hasNavModelContext, false);
    assert.equal(diagnostics.runtime.storefrontReady, 'true');
    assert.equal(diagnostics.hasConfigEl, true);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(diagnostics.runtime.unhandledRejections, []);
    assert.deepEqual(unhandledRejections, []);

    await context.close();
  });

  it('MOCK / HARNESS BROWSER: verifies async registration, discovery, real backend tool execution, input/output validation, cancellation, duplicate init, and lifecycle cleanup', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Install realistic WebMCP mock harness before storefront script loads
    await page.addInitScript(() => {
      const toolRegistry = new Map<string, any>();
      let registerCalls = 0;
      let waitUntilCalls = 0;
      let lastWaitPromise: Promise<unknown> | null = null;
      let mode: 'async_ok' | 'reject_compare' = 'async_ok';

      (window as any).__webmcpHarness = {
        setMode(nextMode: 'async_ok' | 'reject_compare') {
          mode = nextMode;
        },
        listTools() {
          return Array.from(toolRegistry.values()).map((def) => ({
            name: def.name,
            title: def.title,
            description: def.description,
            inputSchema: def.inputSchema,
            outputSchema: def.outputSchema,
            annotations: def.annotations,
          }));
        },
        getMetrics() {
          return {
            registerCalls,
            waitUntilCalls,
            registeredCount: toolRegistry.size,
            hasWaitPromise: Boolean(lastWaitPromise),
          };
        },
        async invokeTool(name: string, input: any, client?: { signal?: AbortSignal }) {
          const def = toolRegistry.get(name);
          if (!def) {
            throw new Error(`Tool "${name}" is not registered`);
          }
          return def.execute(input, client);
        },
      };

      (window as any).module = { exports: {} };

      Object.defineProperty(document, 'modelContext', {
        configurable: true,
        value: {
          registerTool(def: any, opts?: { signal?: AbortSignal }) {
            registerCalls += 1;
            const signal = opts?.signal;
            return new Promise<void>((resolve, reject) => {
              setTimeout(() => {
                if (mode === 'reject_compare' && def.name === 'compare_products') {
                  reject(new Error('Simulated browser policy rejection for compare_products'));
                  return;
                }
                if (signal?.aborted) {
                  reject(new Error('Registration aborted'));
                  return;
                }
                toolRegistry.set(def.name, def);
                if (signal) {
                  signal.addEventListener(
                    'abort',
                    () => {
                      toolRegistry.delete(def.name);
                    },
                    { once: true }
                  );
                }
                resolve();
              }, 20);
            });
          },
          unregisterTool(name: string) {
            toolRegistry.delete(name);
          },
          waitForToolsUntil(promise: Promise<unknown>) {
            waitUntilCalls += 1;
            lastWaitPromise = promise;
          },
        },
      });
    });

    await wireStorefrontAndApiRoutes(page, new Set(['query=SlowCancel']));
    await page.goto(`${STOREFRONT_ORIGIN}/`, { waitUntil: 'networkidle' });

    // Wait briefly for the 20ms async registerTool promises from auto-init to settle
    await page.waitForFunction(() => (window as any).__webmcpHarness.listTools().length === 4);

    // 1. Verify Discovery, Schemas, Read-Only Annotations & waitForToolsUntil invocation
    const discovery = await page.evaluate(() => {
      const harness = (window as any).__webmcpHarness;
      return {
        tools: harness.listTools(),
        metrics: harness.getMetrics(),
        state: (window as any).module.exports.getRegistrationState(),
      };
    });

    assert.equal(discovery.metrics.registerCalls, 4);
    assert.equal(discovery.metrics.waitUntilCalls, 1);
    assert.equal(discovery.state.state, 'registered');
    assert.deepEqual(
      discovery.tools.map((t: any) => t.name),
      ['search_products', 'get_product_details', 'check_price_availability', 'compare_products']
    );
    assert.ok(discovery.tools.every((t: any) => t.annotations?.readOnlyHint === true));
    assert.ok(discovery.tools.every((t: any) => t.inputSchema?.type === 'object' && t.outputSchema?.type === 'object'));

    // 2. Duplicate Initialization must NOT register extra tools
    const dupInit = await page.evaluate(async () => {
      const api = (window as any).module.exports;
      const res = await api.initAixshopWebMcp();
      return {
        res,
        metrics: (window as any).__webmcpHarness.getMetrics(),
      };
    });
    assert.equal(dupInit.res.registered, true);
    assert.equal(dupInit.res.deduplicated, true);
    assert.equal(dupInit.metrics.registerCalls, 4);

    // 3. Tool Execution for ALL 4 tools against REAL Express backend + Output/Input Validation
    const execResults = await page.evaluate(async () => {
      const harness = (window as any).__webmcpHarness;
      const searchOk = await harness.invokeTool('search_products', { query: 'Parka' });
      const searchInvalid = await harness.invokeTool('search_products', {});
      const detailsOk = await harness.invokeTool('get_product_details', { product_id: 'summit-parka' });
      const detailsInvalid = await harness.invokeTool('get_product_details', { product_id: 'bad/id!' });
      const availFresh = await harness.invokeTool('check_price_availability', { product_id: 'summit-parka' });
      const availStaleAudit = await harness.invokeTool('check_price_availability', { product_id: 'ridge-vest' });
      const compareOk = await harness.invokeTool('compare_products', {
        product_ids: ['summit-parka', 'ridge-vest'],
      });
      const compareInvalid = await harness.invokeTool('compare_products', {
        product_ids: ['summit-parka'],
      });

      // Test AbortSignal cancellation on delayed search request
      const abortCtrl = new AbortController();
      setTimeout(() => abortCtrl.abort(new Error('Agent cancelled')), 30);
      const cancelledSearch = await harness.invokeTool(
        'search_products',
        { query: 'SlowCancel' },
        { signal: abortCtrl.signal }
      );
      // Allow delayed route handler to finish before test teardown
      await new Promise((r) => setTimeout(r, 250));

      return {
        searchOk,
        searchInvalid,
        detailsOk,
        detailsInvalid,
        availFresh,
        availStaleAudit,
        compareOk,
        compareInvalid,
        cancelledSearch,
      };
    });

    assert.equal(execResults.searchOk.tool, 'search_products');
    assert.equal(execResults.searchOk.products.length, 1);
    assert.equal(execResults.searchOk.products[0].product_id, 'summit-parka');

    assert.equal(execResults.searchInvalid.status, 'INVALID_INPUT');
    assert.equal(execResults.searchInvalid.code, 'SEARCH_CRITERIA_REQUIRED');

    assert.equal(execResults.detailsOk.tool, 'get_product_details');
    assert.equal(execResults.detailsOk.product.sku_disclosed, false);
    assert.equal('sku' in execResults.detailsOk.product, false);

    assert.equal(execResults.detailsInvalid.status, 'INVALID_INPUT');
    assert.equal(execResults.detailsInvalid.code, 'INVALID_PRODUCT_REF');

    assert.equal(execResults.availFresh.verification_status, 'VERIFIED');
    assert.equal(execResults.availFresh.price, 220);

    // Stale Shopify sync + fresh lastAudited must return NOT_VERIFIED in browser E2E too
    assert.equal(execResults.availStaleAudit.verification_status, 'NOT_VERIFIED');
    assert.equal(execResults.availStaleAudit.price, null);

    // Tool 4: compare_products success & limitations
    assert.equal(execResults.compareOk.tool, 'compare_products');
    assert.equal(execResults.compareOk.products_compared, 2);
    assert.ok(
      execResults.compareOk.comparison_limitations.some((line: string) => /differing measurement units/i.test(line))
    );
    assert.equal(execResults.compareInvalid.status, 'INVALID_INPUT');
    assert.equal(execResults.compareInvalid.code, 'INVALID_COMPARE_COUNT');

    // Cancellation via AbortSignal
    assert.equal(execResults.cancelledSearch.status, 'ABORTED');
    assert.equal(execResults.cancelledSearch.code, 'REQUEST_ABORTED');

    // 4. Disallowed tool invocation rejects + Lifecycle Cleanup (`pagehide`) unregisters tools via AbortSignal & unregisterTool
    const afterPagehide = await page.evaluate(async () => {
      const harness = (window as any).__webmcpHarness;
      let disallowedErr = '';
      try {
        await harness.invokeTool('update_inventory', { product_id: 'summit-parka' });
      } catch (err: any) {
        disallowedErr = err?.message || String(err);
      }

      window.dispatchEvent(new Event('pagehide'));

      let postCleanupErr = '';
      try {
        await harness.invokeTool('search_products', { query: 'Parka' });
      } catch (err: any) {
        postCleanupErr = err?.message || String(err);
      }

      return {
        disallowedErr,
        postCleanupErr,
        toolsRemaining: harness.listTools().length,
        state: (window as any).module.exports.getRegistrationState().state,
      };
    });
    assert.match(afterPagehide.disallowedErr, /is not registered/i);
    assert.match(afterPagehide.postCleanupErr, /is not registered/i);
    assert.equal(afterPagehide.toolsRemaining, 0);
    assert.equal(afterPagehide.state, 'idle');

    // 5. Partial Registration Rejection rolls back and reports registered: false
    const partialReject = await page.evaluate(async () => {
      (window as any).__webmcpHarness.setMode('reject_compare');
      const api = (window as any).module.exports;
      const res = await api.initAixshopWebMcp();
      return {
        res,
        toolsRemaining: (window as any).__webmcpHarness.listTools().length,
        state: api.getRegistrationState().state,
      };
    });
    assert.equal(partialReject.res.registered, false);
    assert.equal(partialReject.res.reason, 'PARTIAL_REGISTRATION_FAILED');
    assert.deepEqual(partialReject.res.failedTools, ['compare_products']);
    assert.equal(partialReject.toolsRemaining, 0);
    assert.equal(partialReject.state, 'failed');

    // 6. Recovery re-initialization succeeds cleanly after partial failure
    const recovered = await page.evaluate(async () => {
      (window as any).__webmcpHarness.setMode('async_ok');
      const api = (window as any).module.exports;
      const res = await api.initAixshopWebMcp();
      return {
        res,
        discovered: (window as any).__webmcpHarness.listTools().map((t: any) => t.name),
      };
    });
    assert.equal(recovered.res.registered, true);
    assert.deepEqual(recovered.discovered, [
      'search_products',
      'get_product_details',
      'check_price_availability',
      'compare_products',
    ]);
    assert.deepEqual(pageErrors, []);

    await context.close();
  });
});
