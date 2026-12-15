import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { AddressInfo } from 'node:net';
import { createApp } from './app';
import { MemoryRepository } from './db/memoryRepository';
import { generateSessionToken, hashSessionToken } from './security/tokens';
import { ShopifyConnectionRecord } from './shopify/types';
import { DomainVerificationChallengeRecord } from '../domain/intelligence/types';
import { Product, StoreProfile } from '../types';

const NOW_ISO = '2026-04-01T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

interface SeedTenantOptions {
  workspaceId: string;
  userId: string;
  email: string;
  role?: 'owner' | 'admin' | 'member';
  shopDomain: string;
  connectionStatus?: ShopifyConnectionRecord['status'];
  verifiedCustomDomain?: string;
  unverifiedDomain?: string;
  storeName: string;
  products: Product[];
}

async function seedTenant(
  repo: MemoryRepository,
  opts: SeedTenantOptions
): Promise<{ sessionCookie: string }> {
  await repo.createUser({
    id: opts.userId,
    email: opts.email,
    passwordHash: 'hashed_test_secret',
    fullName: `Owner ${opts.workspaceId}`,
  });

  await repo.createWorkspace(
    {
      id: opts.workspaceId,
      name: opts.storeName,
      slug: opts.workspaceId,
    },
    opts.userId
  );

  if (opts.role && opts.role !== 'owner') {
    const membership = await repo.getMembership(opts.workspaceId, opts.userId);
    if (membership) {
      membership.role = opts.role;
    }
  }

  const rawToken = generateSessionToken();
  await repo.createSession({
    id: `sess_${opts.userId}`,
    userId: opts.userId,
    activeWorkspaceId: opts.workspaceId,
    sessionTokenHash: hashSessionToken(rawToken),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });

  const storeProfile: StoreProfile = {
    name: opts.storeName,
    domain: opts.unverifiedDomain || opts.shopDomain,
    platform: 'Shopify',
    sourceClassification: 'shopify_oauth',
    shopifyConnected: true,
    shopifyShopDomain: opts.shopDomain,
    skuCount: opts.products.length,
    tier: 'Growth',
    currency: 'USD',
    connectors: [],
    catalogCompletenessAvg: 92,
    truthBoundaryStrictness: 'strict',
    sourceMetadata: {
      classification: 'shopify_oauth',
      shopDomain: opts.shopDomain,
    },
  };

  await repo.saveWorkspaceCatalog(opts.workspaceId, {
    storeProfile,
    products: opts.products,
    variants: opts.products.flatMap((p) => p.variants || []),
    offers: opts.products.flatMap((p) => p.offers || []),
    evidence: [],
    findings: [],
    actions: [],
  });

  await repo.saveShopifyConnection({
    id: `conn_${opts.workspaceId}`,
    workspaceId: opts.workspaceId,
    shopDomain: opts.shopDomain,
    accessTokenEncrypted: 'enc_dummy_token',
    grantedScopes: 'read_products,read_inventory',
    keyVersion: 'v1',
    status: opts.connectionStatus || 'connected',
    installedAt: NOW_ISO,
    lastVerifiedAt: NOW_ISO,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  });

  if (opts.verifiedCustomDomain) {
    const ch: DomainVerificationChallengeRecord = {
      id: `dvc_${opts.workspaceId}_verified`,
      workspaceId: opts.workspaceId,
      domain: opts.verifiedCustomDomain,
      method: 'https_well_known',
      token: 'tok_verified',
      txtRecordHost: `_aixshop.${opts.verifiedCustomDomain}`,
      txtRecordValue: 'aixshop=tok_verified',
      wellKnownUrl: `https://${opts.verifiedCustomDomain}/.well-known/aixshop-verify.txt`,
      status: 'verified',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      verifiedAt: NOW_ISO,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };
    await repo.saveDomainVerificationChallenge(ch);
  }

  return { sessionCookie: `aixshop_session=${rawToken}` };
}

function makeProduct(id: string, title: string, sku: string, price: number): Product {
  return {
    id,
    title,
    brand: 'AixBrand',
    category: 'Footwear',
    description: `${title} breathable cushioning`,
    image: `https://cdn.shopify.com/${id}.jpg`,
    status: 'active',
    completenessScore: 94,
    evidenceCoverageScore: 90,
    externalDiscoveryStatus: 'observed_in_sample',
    sourceClassification: 'shopify_oauth',
    acquisitionMethod: 'shopify_admin_graphql',
    attributes: {
      shopifyHandle: id,
      provenance: 'shopify_graphql_admin_api',
      shopifyUpdatedAt: '2026-04-01T11:30:00.000Z',
      inventoryLastSync: '2026-04-01T11:30:00.000Z',
      color: 'Charcoal',
      material: 'Merino Knit',
    },
    variants: [
      {
        id: `var_${id}`,
        sku,
        title: 'Charcoal / 10',
        barcode: '000111222333',
        price,
        inventoryCount: 7,
        attributes: {
          option_color: 'Charcoal',
          option_size: '10',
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
        url: `https://tenant-a.myshopify.com/products/${id}`,
        merchantId: 'merchant_1',
        lastSync: '2026-04-01T11:30:00.000Z',
      },
    ],
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: NOW_ISO,
  };
}

describe('WebMCP Phase 1 API Routes, Tenant Security, Rate Limits & Shopify Extension Verification', () => {
  let server: http.Server;
  let baseUrl = '';
  let repo: MemoryRepository;
  let ownerCookieA = '';
  let memberCookieC = '';

  before(async () => {
    repo = new MemoryRepository();
    const tenantA = await seedTenant(repo, {
      workspaceId: 'ws_tenant_a',
      userId: 'user_a',
      email: 'owner-a@example.com',
      shopDomain: 'tenant-a.myshopify.com',
      verifiedCustomDomain: 'store-a.example.com',
      unverifiedDomain: 'spoofed-unverified.example.com',
      storeName: 'Tenant A Store',
      products: [
        makeProduct('shoe-alpha', 'Alpha Runner', 'SKU-A-1', 140),
        makeProduct('shoe-beta', 'Beta Trainer', 'SKU-A-2', 160),
      ],
    });
    ownerCookieA = tenantA.sessionCookie;

    await seedTenant(repo, {
      workspaceId: 'ws_tenant_b',
      userId: 'user_b',
      email: 'owner-b@example.com',
      shopDomain: 'tenant-b.myshopify.com',
      storeName: 'Tenant B Store',
      products: [makeProduct('secret-b-item', 'Tenant B Private Jacket', 'SKU-B-SECRET', 299)],
    });

    const memberC = await seedTenant(repo, {
      workspaceId: 'ws_tenant_c',
      userId: 'user_c',
      email: 'member-c@example.com',
      role: 'member',
      shopDomain: 'tenant-c.myshopify.com',
      storeName: 'Tenant C Store',
      products: [makeProduct('cap-c', 'Cap C', 'SKU-C-1', 25)],
    });
    memberCookieC = memberC.sessionCookie;

    const app = createApp(repo, {
      webmcpOptions: {
        nowMs: NOW_MS,
        rateLimitMaxPerIp: 25,
        rateLimitMaxPerShop: 25,
        rateLimitWindowMs: 60_000,
      },
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('enforces strict tenant isolation and verified Origin allowlisting without trusting spoofed or unverified domains', async () => {
    // Missing Origin -> 403
    const missingOrigin = await fetch(
      `${baseUrl}/api/webmcp/public/products/search?shop=tenant-a.myshopify.com&query=Alpha`
    );
    assert.equal(missingOrigin.status, 403);
    assert.equal(missingOrigin.headers.get('access-control-allow-origin'), null);

    // Unverified custom store.domain -> 403
    const spoofedOrigin = await fetch(
      `${baseUrl}/api/webmcp/public/products/search?shop=tenant-a.myshopify.com&query=Alpha`,
      { headers: { Origin: 'https://spoofed-unverified.example.com' } }
    );
    assert.equal(spoofedOrigin.status, 403);
    assert.equal(spoofedOrigin.headers.get('access-control-allow-origin'), null);

    // Cross-tenant origin mismatch -> 403
    const crossTenant = await fetch(
      `${baseUrl}/api/webmcp/public/products/search?shop=tenant-b.myshopify.com&query=Jacket`,
      { headers: { Origin: 'https://tenant-a.myshopify.com' } }
    );
    assert.equal(crossTenant.status, 403);

    // Client-supplied tenant override rejected -> 400
    const overrideRes = await fetch(
      `${baseUrl}/api/webmcp/public/products/search?shop=tenant-a.myshopify.com&query=Alpha&workspaceId=ws_tenant_b`,
      { headers: { Origin: 'https://tenant-a.myshopify.com' } }
    );
    assert.equal(overrideRes.status, 400);
    const overrideBody = (await overrideRes.json()) as any;
    assert.equal(overrideBody.code, 'CLIENT_TENANT_OVERRIDE_FORBIDDEN');

    // Authorized verified custom origin -> 200 scoped only to Tenant A
    const verifiedRes = await fetch(
      `${baseUrl}/api/webmcp/public/products/search?shop=tenant-a.myshopify.com&query=Runner`,
      { headers: { Origin: 'https://store-a.example.com' } }
    );
    assert.equal(verifiedRes.status, 200);
    assert.equal(verifiedRes.headers.get('access-control-allow-origin'), 'https://store-a.example.com');
    const searchJson = (await verifiedRes.json()) as any;
    assert.equal(searchJson.products.length, 1);
    assert.equal(searchJson.products[0].product_id, 'shoe-alpha');

    // Cross-tenant lookup returns 404 from Tenant A
    const crossProduct = await fetch(
      `${baseUrl}/api/webmcp/public/products/secret-b-item?shop=tenant-a.myshopify.com`,
      { headers: { Origin: 'https://tenant-a.myshopify.com' } }
    );
    assert.equal(crossProduct.status, 404);
  });

  it('fails closed (409 AMBIGUOUS_SHOP_TENANT) if two active connections claim the same shopDomain', async () => {
    const iso = NOW_ISO;
    await repo.saveShopifyConnection({
      id: 'conn_dup_1',
      workspaceId: 'ws_dup_1',
      shopDomain: 'dup-shop.myshopify.com',
      accessTokenEncrypted: 'enc1',
      grantedScopes: 'read_products',
      keyVersion: 'v1',
      status: 'connected',
      installedAt: iso,
      lastVerifiedAt: iso,
      createdAt: iso,
      updatedAt: iso,
    });
    await repo.saveShopifyConnection({
      id: 'conn_dup_2',
      workspaceId: 'ws_dup_2',
      shopDomain: 'dup-shop.myshopify.com',
      accessTokenEncrypted: 'enc2',
      grantedScopes: 'read_products',
      keyVersion: 'v1',
      status: 'connected',
      installedAt: iso,
      lastVerifiedAt: iso,
      createdAt: iso,
      updatedAt: iso,
    });

    const res = await fetch(
      `${baseUrl}/api/webmcp/public/products/search?shop=dup-shop.myshopify.com&query=anything`,
      { headers: { Origin: 'https://dup-shop.myshopify.com' } }
    );
    assert.equal(res.status, 409);
    const json = (await res.json()) as any;
    assert.equal(json.code, 'AMBIGUOUS_SHOP_TENANT');
  });

  it('serves all 4 read-only endpoints and blocks any non-GET mutation method with HTTP 405', async () => {
    const originHeader = { Origin: 'https://tenant-a.myshopify.com' };

    // CORS Preflight OPTIONS
    const preflightRes = await fetch(
      `${baseUrl}/api/webmcp/public/products/search?shop=tenant-a.myshopify.com`,
      { method: 'OPTIONS', headers: originHeader }
    );
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get('access-control-allow-origin'), 'https://tenant-a.myshopify.com');

    // Tool 2: get_product_details (SKU hidden by default)
    const detailRes = await fetch(
      `${baseUrl}/api/webmcp/public/products/shoe-alpha?shop=tenant-a.myshopify.com`,
      { headers: originHeader }
    );
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as any;
    assert.equal(detailJson.product.sku_disclosed, false);
    assert.equal('sku' in detailJson.product, false);

    // Tool 3: check_price_availability
    const availRes = await fetch(
      `${baseUrl}/api/webmcp/public/products/shoe-alpha/availability?shop=tenant-a.myshopify.com&variant_id=var_shoe-alpha`,
      { headers: originHeader }
    );
    assert.equal(availRes.status, 200);
    const availJson = (await availRes.json()) as any;
    assert.equal(availJson.verification_status, 'VERIFIED');
    assert.equal(availJson.price, 140);
    assert.equal(availJson.availability, 'in_stock');

    // Tool 4: compare_products
    const cmpRes = await fetch(
      `${baseUrl}/api/webmcp/public/products/compare?shop=tenant-a.myshopify.com&product_ids=shoe-alpha,shoe-beta`,
      { headers: originHeader }
    );
    assert.equal(cmpRes.status, 200);
    const cmpJson = (await cmpRes.json()) as any;
    assert.equal(cmpJson.products_compared, 2);
    assert.deepEqual(cmpJson.comparable_spec_keys, ['color', 'material', 'size']);

    // Mutation attempts -> 405 Read-only enforced
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const mRes = await fetch(
        `${baseUrl}/api/webmcp/public/products/shoe-alpha?shop=tenant-a.myshopify.com`,
        {
          method,
          headers: { ...originHeader, 'Content-Type': 'application/json' },
          body: method === 'DELETE' ? undefined : JSON.stringify({ mutate: true }),
        }
      );
      assert.equal(mRes.status, 405, `Expected ${method} on public WebMCP endpoint to fail with 405`);
      const mJson = (await mRes.json()) as any;
      assert.equal(mJson.code, 'READ_ONLY_METHOD_REQUIRED');
    }
  });

  it('allows merchant owner/admin to toggle SKU disclosure and WebMCP kill-switch while forbidding member role', async () => {
    // Member role -> 403
    const memberPut = await fetch(`${baseUrl}/api/webmcp/settings`, {
      method: 'PUT',
      headers: {
        Cookie: memberCookieC,
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ allowSkuDisclosure: true }),
    });
    assert.equal(memberPut.status, 403);

    // Owner enables SKU disclosure -> reflected publicly
    const ownerEnableSku = await fetch(`${baseUrl}/api/webmcp/settings`, {
      method: 'PUT',
      headers: {
        Cookie: ownerCookieA,
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ allowSkuDisclosure: true }),
    });
    assert.equal(ownerEnableSku.status, 200);
    const skuBody = (await ownerEnableSku.json()) as any;
    assert.equal(skuBody.settings.allowSkuDisclosure, true);

    const pubDetail = await fetch(
      `${baseUrl}/api/webmcp/public/products/shoe-alpha?shop=tenant-a.myshopify.com`,
      { headers: { Origin: 'https://tenant-a.myshopify.com' } }
    );
    assert.equal(pubDetail.status, 200);
    const pubDetailJson = (await pubDetail.json()) as any;
    assert.equal(pubDetailJson.product.sku, 'SKU-A-1');

    // Owner disables WebMCP -> public endpoint returns 403 WEBMCP_DISABLED
    const disableRes = await fetch(`${baseUrl}/api/webmcp/settings`, {
      method: 'PUT',
      headers: {
        Cookie: ownerCookieA,
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);

    const blockedPublic = await fetch(
      `${baseUrl}/api/webmcp/public/products/search?shop=tenant-a.myshopify.com&query=Alpha`,
      { headers: { Origin: 'https://tenant-a.myshopify.com' } }
    );
    assert.equal(blockedPublic.status, 403);
    const blockedJson = (await blockedPublic.json()) as any;
    assert.equal(blockedJson.code, 'WEBMCP_DISABLED');

    // Re-enable for cleanliness
    const reenable = await fetch(`${baseUrl}/api/webmcp/settings`, {
      method: 'PUT',
      headers: {
        Cookie: ownerCookieA,
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ enabled: true, allowSkuDisclosure: false }),
    });
    assert.equal(reenable.status, 200);
  });

  it('enforces dual IP/shop rate limits with 429 Retry-After and verified CORS headers', async () => {
    const localRepo = new MemoryRepository();
    await seedTenant(localRepo, {
      workspaceId: 'ws_rl',
      userId: 'user_rl',
      email: 'rl@example.com',
      shopDomain: 'rl-shop.myshopify.com',
      storeName: 'RL Store',
      products: [makeProduct('rl-1', 'RL Item', 'SKU-RL', 50)],
    });

    const rlApp = createApp(localRepo, {
      webmcpOptions: {
        nowMs: NOW_MS,
        rateLimitMaxPerIp: 2,
        rateLimitMaxPerShop: 10,
        rateLimitWindowMs: 60_000,
      },
    });
    const rlServer = http.createServer(rlApp);
    await new Promise<void>((resolve) => rlServer.listen(0, '127.0.0.1', resolve));
    const rlUrl = `http://127.0.0.1:${(rlServer.address() as AddressInfo).port}`;

    try {
      const headers = { Origin: 'https://rl-shop.myshopify.com' };
      const r1 = await fetch(`${rlUrl}/api/webmcp/public/products/search?shop=rl-shop.myshopify.com&query=RL`, { headers });
      const r2 = await fetch(`${rlUrl}/api/webmcp/public/products/search?shop=rl-shop.myshopify.com&query=RL`, { headers });
      const r3 = await fetch(`${rlUrl}/api/webmcp/public/products/search?shop=rl-shop.myshopify.com&query=RL`, { headers });

      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
      assert.equal(r3.headers.get('access-control-allow-origin'), 'https://rl-shop.myshopify.com');
      assert.ok(r3.headers.get('retry-after'));
      const errJson = (await r3.json()) as any;
      assert.equal(errJson.code, 'WEBMCP_RATE_LIMIT_EXCEEDED');
    } finally {
      await new Promise<void>((resolve, reject) => rlServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('ships separate aixshop-webmcp Shopify theme extension with official imperative API and leaves structured data untouched', async () => {
    const rootDir = process.cwd();
    const webmcpJs = fs.readFileSync(path.join(rootDir, 'extensions/aixshop-webmcp/assets/aixshop-webmcp.js'), 'utf8');
    const webmcpLiquid = fs.readFileSync(path.join(rootDir, 'extensions/aixshop-webmcp/blocks/webmcp-tools.liquid'), 'utf8');
    const webmcpToml = fs.readFileSync(path.join(rootDir, 'extensions/aixshop-webmcp/shopify.extension.toml'), 'utf8');
    const structuredLiquid = fs.readFileSync(
      path.join(rootDir, 'extensions/aixshop-structured-data/blocks/product-schema.liquid'),
      'utf8'
    );

    assert.match(webmcpToml, /name\s*=\s*"aixshop-webmcp"/);
    assert.match(webmcpToml, /type\s*=\s*"theme"/);
    assert.match(webmcpLiquid, /aixshop-webmcp-config/);
    assert.match(webmcpLiquid, /aixshop-webmcp\.js/);
    assert.match(webmcpJs, /modelContext\.registerTool/);
    assert.match(webmcpJs, /readOnlyHint:\s*true/);
    assert.match(webmcpJs, /AbortController/);
    assert.match(webmcpJs, /pagehide/);

    // Verify runtime behavior: graceful degradation + imperative registration + teardown abort signal
    const localRequire = createRequire(import.meta.url);
    const runtimeApi = localRequire(path.join(rootDir, 'extensions/aixshop-webmcp/assets/aixshop-webmcp.js'));
    const unsupportedResult = await runtimeApi.initAixshopWebMcp({
      document: {},
      window: {},
    });
    assert.equal(unsupportedResult.registered, false);
    assert.equal(unsupportedResult.reason, 'WEBMCP_UNSUPPORTED');

    const registeredTools: any[] = [];
    let capturedSignal: AbortSignal | undefined;
    const listeners: Record<string, Function> = {};
    const supportedResult = await runtimeApi.initAixshopWebMcp({
      document: {
        modelContext: {
          registerTool: (def: any, opts: { signal?: AbortSignal }) => {
            registeredTools.push(def);
            capturedSignal = opts?.signal;
          },
        },
      },
      window: {
        addEventListener: (evt: string, fn: Function) => {
          listeners[evt] = fn;
        },
      },
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      config: {
        shopDomain: 'tenant-a.myshopify.com',
        apiBase: 'https://app.aixshop.example',
      },
    });
    assert.equal(supportedResult.registered, true);
    assert.deepEqual(
      registeredTools.map((t) => t.name),
      ['search_products', 'get_product_details', 'check_price_availability', 'compare_products']
    );
    assert.ok(registeredTools.every((t) => t.annotations?.readOnlyHint === true));
    assert.equal(capturedSignal?.aborted, false);
    listeners.pagehide?.();
    assert.equal((capturedSignal as AbortSignal | undefined)?.aborted, true);

    // Verify strictly no write/checkout tool names in extension script
    for (const forbidden of ['add_to_cart', 'remove_from_cart', 'checkout', 'place_order', 'create_discount', 'update_inventory']) {
      assert.equal(webmcpJs.includes(forbidden), false, `Extension JS must not contain write tool "${forbidden}"`);
    }

    // Verify existing Structured Data extension remains intact
    assert.match(structuredLiquid, /application\/ld\+json/);
    assert.equal(structuredLiquid.includes('modelContext'), false);
  });
});
