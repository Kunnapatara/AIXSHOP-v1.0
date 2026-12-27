import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Product } from '../../types';
import { createApp } from '../app';
import { MemoryRepository } from '../db/memoryRepository';
import { ProtectionPostgresStore } from '../db/protectionPostgresStore';
import { observeCommittedProduct } from './catalogChangeService';
import { ProtectionStoreError } from '../../domain/protection';
import type { Pool } from 'pg';

const VALID_GTIN = '012345678905';

function makeProduct(id: string, title: string, price: number, opts: { barcode?: string; inventoryCount?: number; canonicalUrl?: string } = {}): Product {
  return {
    id,
    title,
    brand: 'Northstar Goods',
    category: 'Kitchen & Dining',
    description: 'Precision product used in Deliverable D risk management verification.',
    image: 'https://cdn.example.com/item.jpg',
    status: 'active',
    completenessScore: 95,
    evidenceCoverageScore: 0,
    externalDiscoveryStatus: 'observed_in_sample',
    sourceClassification: 'shopify_oauth',
    attributes: {
      sourceProductId: id,
      canonicalProductUrl: opts.canonicalUrl ?? `https://merchant.example.com/products/${id}`,
    },
    variants: [
      {
        id: `var_${id}`,
        sku: `SKU-${id.toUpperCase()}`,
        title: 'Default',
        barcode: opts.barcode ?? VALID_GTIN,
        price,
        inventoryCount: opts.inventoryCount ?? 20,
        attributes: {},
      },
    ],
    offers: [],
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: '2026-12-01T10:00:00.000Z',
  };
}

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

async function seedPaidSubscription(
  repo: MemoryRepository,
  workspaceId: string,
  tier: 'Starter' | 'Growth' | 'Enterprise' | 'Free Audit',
  status: 'active' | 'trialing' | 'past_due' | 'canceled' | 'expired' | 'unpaid' | 'incomplete'
) {
  const now = new Date().toISOString();
  await repo.saveSubscription({
    id: `sub_${workspaceId}`,
    workspaceId,
    provider: 'sandbox',
    customerId: `cus_${workspaceId}`,
    subscriptionId: `sub_ext_${workspaceId}`,
    tier,
    status,
    currentPeriodStart: now,
    currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    cancelAtPeriodEnd: false,
    createdAt: now,
    updatedAt: now,
  });
  const store = await repo.getStoreByWorkspace(workspaceId);
  if (store) {
    await repo.saveStoreProfile(workspaceId, {
      ...store,
      tier,
      skuLimit: tier === 'Free Audit' ? 10 : 2500,
    });
  }
}

describe('Deliverable D — Risk Management API, Security & Store Integrity', () => {
  let repo: MemoryRepository;
  let server: http.Server;
  let baseUrl: string;

  let tenantA: { cookie: string; workspaceId: string; userId: string; storeId: string };
  let tenantB: { cookie: string; workspaceId: string; userId: string; storeId: string };
  let tenantFree: { cookie: string; workspaceId: string; userId: string };
  let tenantCanceled: { cookie: string; workspaceId: string; userId: string };
  let tenantEmpty: { cookie: string; workspaceId: string; userId: string };

  let issueACriticalPriceId = '';
  let issueAHighInvId = '';
  let issueAMediumPriceId = '';
  let issueBId = '';

  async function registerMerchant(email: string, workspaceName: string) {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: baseUrl,
      },
      body: JSON.stringify({
        email,
        password: 'StrongPassword123!',
        fullName: 'Merchant Test',
        workspaceName,
      }),
    });
    assert.equal(res.status, 201, `Register failed for ${email}: ${await res.clone().text()}`);
    const data = (await res.json()) as any;
    const cookie = extractSessionCookie(res);
    assert.ok(cookie, 'Expected session cookie');
    return {
      cookie,
      workspaceId: data.workspace.id as string,
      userId: data.user.id as string,
    };
  }

  async function apiFetch(
    path: string,
    opts: {
      cookie?: string;
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      omitCsrf?: boolean;
    } = {}
  ) {
    const headers: Record<string, string> = {
      ...(opts.headers || {}),
    };
    if (opts.cookie) {
      headers['Cookie'] = `aixshop_session=${opts.cookie}`;
    }
    if (!opts.omitCsrf && opts.method && opts.method !== 'GET' && opts.method !== 'HEAD') {
      headers['X-Requested-With'] = 'XMLHttpRequest';
      headers['Origin'] = baseUrl;
    }
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    return fetch(`${baseUrl}${path}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  }

  before(async () => {
    repo = new MemoryRepository();
    const app = createApp(repo);
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Register tenants
    const regA = await registerMerchant('alpha@risktest.example.com', 'Alpha Store');
    const regB = await registerMerchant('beta@risktest.example.com', 'Beta Store');
    const regFree = await registerMerchant('free@risktest.example.com', 'Free Store');
    const regCanceled = await registerMerchant('canceled@risktest.example.com', 'Canceled Store');
    const regEmpty = await registerMerchant('empty@risktest.example.com', 'Empty Paid Store');

    await seedPaidSubscription(repo, regA.workspaceId, 'Growth', 'active');
    await seedPaidSubscription(repo, regB.workspaceId, 'Starter', 'trialing');
    await seedPaidSubscription(repo, regFree.workspaceId, 'Free Audit', 'active');
    await seedPaidSubscription(repo, regCanceled.workspaceId, 'Growth', 'canceled');
    await seedPaidSubscription(repo, regEmpty.workspaceId, 'Growth', 'active');

    tenantA = { ...regA, storeId: `store_${regA.workspaceId}` };
    tenantB = { ...regB, storeId: `store_${regB.workspaceId}` };
    tenantFree = regFree;
    tenantCanceled = regCanceled;
    tenantEmpty = regEmpty;

    // Seed real products into Tenant A catalog so product enrichment & links work
    const prodCritBase = makeProduct('prod_crit_1', 'Espresso Grinder Pro', 200, { inventoryCount: 25 });
    const prodCritAfter = makeProduct('prod_crit_1', 'Espresso Grinder Pro', 40, { inventoryCount: 25 }); // 80% drop -> critical
    const prodInvBase = makeProduct('prod_inv_1', 'Artisan Pour Over Kettle', 95, { inventoryCount: 18 });
    const prodInvAfter = makeProduct('prod_inv_1', 'Artisan Pour Over Kettle', 95, { inventoryCount: 0 }); // drops to 0 -> high
    const prodMedBase = makeProduct('prod_med_1', 'Thermal Glass Carafe', 100, { inventoryCount: 30 });
    const prodMedAfter = makeProduct('prod_med_1', 'Thermal Glass Carafe', 120, { inventoryCount: 30 }); // +20% -> medium

    const storeProfileA = await repo.getStoreByWorkspace(tenantA.workspaceId);
    await repo.saveWorkspaceCatalog(tenantA.workspaceId, {
      products: [prodCritAfter, prodInvAfter, prodMedAfter],
      variants: [],
      offers: [],
      findings: [],
      actions: [],
      evidence: [],
      storeProfile: storeProfileA!,
      catalogVersion: 1,
    });

    // Generate REAL Deliverable C risks via observeCommittedProduct (no hand-crafted mock risks)
    await observeCommittedProduct({
      repo,
      workspaceId: tenantA.workspaceId,
      storeId: tenantA.storeId,
      product: prodCritBase,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_crit_before',
      capturedAt: '2026-12-10T09:00:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId: tenantA.workspaceId,
      storeId: tenantA.storeId,
      product: prodCritAfter,
      source: 'shopify_webhook',
      sourceEventRef: 'wh_crit_after',
      capturedAt: '2026-12-10T10:00:00.000Z',
    });

    await observeCommittedProduct({
      repo,
      workspaceId: tenantA.workspaceId,
      storeId: tenantA.storeId,
      product: prodInvBase,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_inv_before',
      capturedAt: '2026-12-10T11:00:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId: tenantA.workspaceId,
      storeId: tenantA.storeId,
      product: prodInvAfter,
      source: 'shopify_webhook',
      sourceEventRef: 'wh_inv_after',
      capturedAt: '2026-12-10T12:00:00.000Z',
    });

    await observeCommittedProduct({
      repo,
      workspaceId: tenantA.workspaceId,
      storeId: tenantA.storeId,
      product: prodMedBase,
      source: 'shopify_admin_sync',
      sourceEventRef: 'sync_med_before',
      capturedAt: '2026-12-10T13:00:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId: tenantA.workspaceId,
      storeId: tenantA.storeId,
      product: prodMedAfter,
      source: 'shopify_webhook',
      sourceEventRef: 'wh_med_after',
      capturedAt: '2026-12-10T14:00:00.000Z',
    });

    const aIssues = await repo.protection!.getRiskIssues(tenantA.workspaceId, { limit: 50 });
    assert.ok(aIssues.length >= 3, `Expected >= 3 real Deliverable C risks for Tenant A, got ${aIssues.length}`);
    const crit = aIssues.find((r) => r.productId === 'prod_crit_1' && r.issueType === 'product_price_mismatch');
    const inv = aIssues.find((r) => r.productId === 'prod_inv_1' && (r.issueType === 'inventory_mismatch' || r.issueType === 'product_availability_mismatch'));
    const med = aIssues.find((r) => r.productId === 'prod_med_1' && r.issueType === 'product_price_mismatch');
    assert.ok(crit, 'Expected critical price anomaly risk');
    assert.ok(inv, 'Expected inventory/availability risk');
    assert.ok(med, 'Expected medium price anomaly risk');
    issueACriticalPriceId = crit!.id;
    issueAHighInvId = inv!.id;
    issueAMediumPriceId = med!.id;

    // Seed Tenant B risk issue
    const bBefore = makeProduct('prod_b_1', 'Secret Beta Product', 50);
    const bAfter = makeProduct('prod_b_1', 'Secret Beta Product', 5);
    const storeProfileB = await repo.getStoreByWorkspace(tenantB.workspaceId);
    await repo.saveWorkspaceCatalog(tenantB.workspaceId, {
      products: [bAfter],
      variants: [],
      offers: [],
      findings: [],
      actions: [],
      evidence: [],
      storeProfile: storeProfileB!,
      catalogVersion: 1,
    });
    await observeCommittedProduct({
      repo,
      workspaceId: tenantB.workspaceId,
      storeId: tenantB.storeId,
      product: bBefore,
      source: 'shopify_admin_sync',
      sourceEventRef: 'wh_b_before',
      capturedAt: '2026-12-10T09:00:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId: tenantB.workspaceId,
      storeId: tenantB.storeId,
      product: bAfter,
      source: 'shopify_webhook',
      sourceEventRef: 'wh_b_after',
      capturedAt: '2026-12-10T10:00:00.000Z',
    });
    const bIssues = await repo.protection!.getRiskIssues(tenantB.workspaceId, { limit: 10 });
    assert.ok(bIssues.length >= 1, 'Expected real risk issue for Tenant B');
    issueBId = bIssues[0].id;

    // Also seed a risk in Free Audit workspace to confirm API refuses to leak it
    const storeFreeId = `store_${tenantFree.workspaceId}`;
    await observeCommittedProduct({
      repo,
      workspaceId: tenantFree.workspaceId,
      storeId: storeFreeId,
      product: makeProduct('prod_free_1', 'Free Audit Product', 100),
      source: 'shopify_admin_sync',
      sourceEventRef: 'wh_free_before',
      capturedAt: '2026-12-10T09:00:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId: tenantFree.workspaceId,
      storeId: storeFreeId,
      product: makeProduct('prod_free_1', 'Free Audit Product', 10),
      source: 'shopify_webhook',
      sourceEventRef: 'wh_free_after',
      capturedAt: '2026-12-10T10:00:00.000Z',
    });
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('1. Authenticated Risk List returns real Deliverable C issues, product enrichment, and accurate KPI summary', async () => {
    const res = await apiFetch('/api/protection/risks', { cookie: tenantA.cookie });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const data = (await res.json()) as any;
    assert.equal(data.success, true);
    assert.equal(data.workspaceId, tenantA.workspaceId);
    assert.ok(data.total >= 3);
    assert.equal(data.summary.totalActive, data.total);
    const critItem = data.items.find((i: any) => i.id === issueACriticalPriceId);
    assert.ok(critItem);
    assert.equal(critItem.product?.title, 'Espresso Grinder Pro');
    assert.ok(Array.isArray(critItem.allowedNextStatuses));
    assert.ok(critItem.allowedNextStatuses.includes('acknowledged'));
    assert.ok(!critItem.allowedNextStatuses.includes('dismissed'));
  });

  it('2. Unauthenticated requests are rejected with 401 on list, detail, and mutations', async () => {
    const listRes = await apiFetch('/api/protection/risks');
    assert.equal(listRes.status, 401);
    const detailRes = await apiFetch(`/api/protection/risks/${issueACriticalPriceId}`);
    assert.equal(detailRes.status, 401);
    const ackRes = await apiFetch(`/api/protection/risks/${issueACriticalPriceId}/acknowledge`, {
      method: 'POST',
      body: {},
    });
    assert.equal(ackRes.status, 401);
  });

  it('3. Tenant A cannot read Tenant B risks via list or detail', async () => {
    const listRes = await apiFetch('/api/protection/risks', { cookie: tenantA.cookie });
    const listData = (await listRes.json()) as any;
    assert.ok(!listData.items.some((i: any) => i.id === issueBId || i.workspaceId === tenantB.workspaceId));

    const detailRes = await apiFetch(`/api/protection/risks/${issueBId}`, { cookie: tenantA.cookie });
    assert.equal(detailRes.status, 404);
  });

  it('4. Tenant A cannot update Tenant B risks via PATCH status or acknowledge', async () => {
    const patchRes = await apiFetch(`/api/protection/risks/${issueBId}/status`, {
      cookie: tenantA.cookie,
      method: 'PATCH',
      body: { status: 'acknowledged' },
    });
    assert.equal(patchRes.status, 404);

    const ackRes = await apiFetch(`/api/protection/risks/${issueBId}/acknowledge`, {
      cookie: tenantA.cookie,
      method: 'POST',
      body: { note: 'Unauthorized attempt' },
    });
    assert.equal(ackRes.status, 404);

    const checkB = await repo.protection!.getRiskIssueById(tenantB.workspaceId, issueBId);
    assert.equal(checkB?.status, 'open');
  });

  it('5. Tenant A cannot resolve Tenant B risks', async () => {
    const res = await apiFetch(`/api/protection/risks/${issueBId}/resolve`, {
      cookie: tenantA.cookie,
      method: 'POST',
      body: {
        verificationEvidence: {
          summary: 'Cross-tenant attempt',
          verificationOutcome: 'verified_match',
        },
      },
    });
    assert.equal(res.status, 404);
    const checkB = await repo.protection!.getRiskIssueById(tenantB.workspaceId, issueBId);
    assert.equal(checkB?.status, 'open');
  });

  it('6. Invalid status values including dismissed are rejected with 400', async () => {
    const dismissedQuery = await apiFetch('/api/protection/risks?status=dismissed', { cookie: tenantA.cookie });
    assert.equal(dismissedQuery.status, 400);

    const dismissedPatch = await apiFetch(`/api/protection/risks/${issueACriticalPriceId}/status`, {
      cookie: tenantA.cookie,
      method: 'PATCH',
      body: { status: 'dismissed' },
    });
    assert.equal(dismissedPatch.status, 400);

    const bogusPatch = await apiFetch(`/api/protection/risks/${issueACriticalPriceId}/status`, {
      cookie: tenantA.cookie,
      method: 'PATCH',
      body: { status: 'ignored_forever' },
    });
    assert.equal(bogusPatch.status, 400);
  });

  it('7. Invalid pagination parameters are rejected with 400', async () => {
    for (const qs of ['limit=0', 'limit=101', 'limit=abc', 'limit=-5', 'offset=-1', 'offset=xyz']) {
      const res = await apiFetch(`/api/protection/risks?${qs}`, { cookie: tenantA.cookie });
      assert.equal(res.status, 400, `Expected 400 for query ${qs}, got ${res.status}`);
    }
  });

  it('8. Severity filter returns only matching issues while preserving workspace summary counts', async () => {
    const res = await apiFetch('/api/protection/risks?severity=critical', { cookie: tenantA.cookie });
    assert.equal(res.status, 200);
    const data = (await res.json()) as any;
    assert.ok(data.items.length >= 1);
    assert.ok(data.items.every((i: any) => i.severity === 'critical'));
    assert.ok(data.summary.totalActive > data.items.length || data.summary.criticalActive === data.items.length);
  });

  it('9. Status filter returns only matching status issues', async () => {
    const res = await apiFetch('/api/protection/risks?status=open', { cookie: tenantA.cookie });
    assert.equal(res.status, 200);
    const data = (await res.json()) as any;
    assert.ok(data.items.length >= 3);
    assert.ok(data.items.every((i: any) => i.status === 'open'));

    const resolvedRes = await apiFetch('/api/protection/risks?status=resolved', { cookie: tenantA.cookie });
    const resolvedData = (await resolvedRes.json()) as any;
    assert.equal(resolvedData.items.length, 0);
  });

  it('10. Priority sorting works in both desc and asc order', async () => {
    const descRes = await apiFetch('/api/protection/risks?sortBy=priority_score&sortOrder=desc', { cookie: tenantA.cookie });
    const descData = (await descRes.json()) as any;
    for (let i = 1; i < descData.items.length; i++) {
      assert.ok(descData.items[i - 1].priorityScore >= descData.items[i].priorityScore);
    }

    const ascRes = await apiFetch('/api/protection/risks?sortBy=priority_score&sortOrder=asc', { cookie: tenantA.cookie });
    const ascData = (await ascRes.json()) as any;
    for (let i = 1; i < ascData.items.length; i++) {
      assert.ok(ascData.items[i - 1].priorityScore <= ascData.items[i].priorityScore);
    }

    const badSortRes = await apiFetch('/api/protection/risks?sortBy=DROP_TABLE', { cookie: tenantA.cookie });
    assert.equal(badSortRes.status, 400);
  });

  it('11. Pagination returns disjoint pages with accurate total and hasMore', async () => {
    const p1 = (await (await apiFetch('/api/protection/risks?limit=2&offset=0', { cookie: tenantA.cookie })).json()) as any;
    const p2 = (await (await apiFetch('/api/protection/risks?limit=2&offset=2', { cookie: tenantA.cookie })).json()) as any;
    assert.equal(p1.items.length, 2);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.total, p2.total);
    const ids1 = new Set(p1.items.map((x: any) => x.id));
    for (const item of p2.items) {
      assert.ok(!ids1.has(item.id), 'Pagination returned duplicate item across pages');
    }
  });

  it('12. Entitlement enforcement blocks Free Audit and canceled plans with 403 and zero leaked risk data', async () => {
    for (const cookie of [tenantFree.cookie, tenantCanceled.cookie]) {
      const res = await apiFetch('/api/protection/risks', { cookie });
      assert.equal(res.status, 403);
      const data = (await res.json()) as any;
      assert.equal(data.code, 'REPORT_PAYMENT_REQUIRED');
      assert.equal(data.items, undefined);
      assert.equal(data.summary, undefined);
    }

    // Paid trialing tenant B is allowed
    const resB = await apiFetch('/api/protection/risks', { cookie: tenantB.cookie });
    assert.equal(resB.status, 200);
  });

  it('13. API error handling rejects tenant overrides, missing resolve evidence, CSRF missing header, and non-object body', async () => {
    const queryOverride = await apiFetch(`/api/protection/risks?workspaceId=${tenantB.workspaceId}`, {
      cookie: tenantA.cookie,
    });
    assert.equal(queryOverride.status, 400);

    const headerOverride = await apiFetch('/api/protection/risks', {
      cookie: tenantA.cookie,
      headers: { 'X-Workspace-Id': tenantB.workspaceId },
    });
    assert.equal(headerOverride.status, 400);

    const bodyOverride = await apiFetch(`/api/protection/risks/${issueACriticalPriceId}/acknowledge`, {
      cookie: tenantA.cookie,
      method: 'POST',
      body: { workspaceId: tenantB.workspaceId },
    });
    assert.equal(bodyOverride.status, 400);

    const arrayBody = await apiFetch(`/api/protection/risks/${issueACriticalPriceId}/status`, {
      cookie: tenantA.cookie,
      method: 'PATCH',
      body: ['invalid'],
    });
    assert.equal(arrayBody.status, 400);

    const missingEvidence = await apiFetch(`/api/protection/risks/${issueACriticalPriceId}/resolve`, {
      cookie: tenantA.cookie,
      method: 'POST',
      body: { note: 'Trying to resolve without evidence' },
    });
    assert.equal(missingEvidence.status, 400);

    const noCsrf = await apiFetch(`/api/protection/risks/${issueACriticalPriceId}/acknowledge`, {
      cookie: tenantA.cookie,
      method: 'POST',
      body: {},
      omitCsrf: true,
    });
    assert.equal(noCsrf.status, 403);

    const notFound = await apiFetch('/api/protection/risks/risk_does_not_exist', {
      cookie: tenantA.cookie,
    });
    assert.equal(notFound.status, 404);
  });

  it('14. Concurrent status update rejects stale expectedStatus with 409 conflict and persists audit history', async () => {
    const ack1 = await apiFetch(`/api/protection/risks/${issueAHighInvId}/acknowledge`, {
      cookie: tenantA.cookie,
      method: 'POST',
      body: { expectedStatus: 'open', note: 'Operator 1 acknowledged' },
    });
    assert.equal(ack1.status, 200);
    const ack1Data = (await ack1.json()) as any;
    assert.equal(ack1Data.issue.status, 'acknowledged');

    // Concurrent stale update expecting 'open' must fail with 409
    const stale = await apiFetch(`/api/protection/risks/${issueAHighInvId}/acknowledge`, {
      cookie: tenantA.cookie,
      method: 'POST',
      body: { expectedStatus: 'open', note: 'Stale operator update' },
    });
    assert.equal(stale.status, 409);

    // Resolve with verification evidence succeeds
    const resolved = await apiFetch(`/api/protection/risks/${issueAHighInvId}/resolve`, {
      cookie: tenantA.cookie,
      method: 'POST',
      body: {
        expectedStatus: 'acknowledged',
        verificationEvidence: {
          summary: 'Restocked inventory and verified availability on storefront.',
          verificationOutcome: 'verified_match',
        },
      },
    });
    assert.equal(resolved.status, 200);
    const resolvedData = (await resolved.json()) as any;
    assert.equal(resolvedData.issue.status, 'resolved');

    // Invalid transition resolved -> acknowledged must return 409
    const invalidBack = await apiFetch(`/api/protection/risks/${issueAHighInvId}/status`, {
      cookie: tenantA.cookie,
      method: 'PATCH',
      body: { status: 'acknowledged' },
    });
    assert.equal(invalidBack.status, 409);
  });

  it('15. Empty state returns empty array, zero total, and all zero summary counts', async () => {
    const res = await apiFetch('/api/protection/risks', { cookie: tenantEmpty.cookie });
    assert.equal(res.status, 200);
    const data = (await res.json()) as any;
    assert.deepEqual(data.items, []);
    assert.equal(data.total, 0);
    assert.equal(data.hasMore, false);
    assert.equal(data.summary.totalActive, 0);
    assert.equal(data.summary.criticalActive, 0);
    assert.equal(data.summary.resolvedCount, 0);
  });

  it('16. Risk detail hydrates before/after evidence, change events, snapshots, and blocks cross-tenant evidence refs', async () => {
    const detailRes = await apiFetch(`/api/protection/risks/${issueACriticalPriceId}`, {
      cookie: tenantA.cookie,
    });
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as any;
    assert.equal(detail.issue.id, issueACriticalPriceId);
    assert.equal(detail.product?.title, 'Espresso Grinder Pro');
    assert.ok(detail.beforeAfterEvidence.length >= 1, 'Expected hydrated before/after evidence');
    const ev = detail.beforeAfterEvidence[0];
    assert.equal(ev.previousValue, 200);
    assert.equal(ev.currentValue, 40);
    assert.ok(detail.snapshots.length >= 1, 'Expected linked snapshot refs');
    assert.ok(detail.changeEvents.every((c: any) => c.workspaceId === tenantA.workspaceId));
    assert.ok(detail.snapshots.every((s: any) => s.workspaceId === tenantA.workspaceId));

    // Confirm resolved issue retains recovery history with verification evidence
    const resolvedDetail = (await (
      await apiFetch(`/api/protection/risks/${issueAHighInvId}`, { cookie: tenantA.cookie })
    ).json()) as any;
    assert.ok(resolvedDetail.recoveryHistory.length >= 2);
    assert.ok(
      resolvedDetail.recoveryHistory.some(
        (h: any) => h.recoveryStatus === 'resolved' && h.verificationEvidence?.summary?.includes('Restocked')
      )
    );
  });

  it('PostgresStore SQL contract: parameterized filters, allowlisted ORDER BY, summary aggregates, and atomic status conflict guard', async () => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const mockRow = {
      id: 'risk_pg_1',
      workspace_id: 'ws_pg_a',
      store_id: 'store_pg_a',
      product_id: 'prod_pg_1',
      variant_id: 'var_pg_1',
      issue_type: 'product_price_mismatch',
      severity: 'critical',
      title: 'Price dropped',
      description: 'Large drop',
      priority_score: 92,
      priority_reason: 'Critical drop',
      evidence_references: [],
      recommendations: [],
      financial_impact: { status: 'not_measured', estimatedLoss: null, currency: null, note: 'Not measured' },
      status: 'open',
      dedup_key: 'dk_1',
      detected_at: '2026-12-10T10:00:00.000Z',
      resolved_at: null,
      created_at: '2026-12-10T10:00:00.000Z',
      updated_at: '2026-12-10T10:00:00.000Z',
    };

    const fakePool = {
      async query(text: string, values: unknown[] = []) {
        calls.push({ text, values });
        if (text.includes('FILTER (WHERE')) {
          return {
            rows: [
              {
                total_active: 1,
                critical_active: 1,
                high_active: 0,
                medium_active: 0,
                low_active: 0,
                resolved_count: 0,
                open_count: 1,
                acknowledged_count: 0,
                in_progress_count: 0,
                verification_failed_count: 0,
                reopened_count: 0,
                total_count: 1,
              },
            ],
          };
        }
        if (text.includes('COUNT(*)::int AS total')) {
          return { rows: [{ total: 1 }] };
        }
        if (text.startsWith('UPDATE protection_risk_issues')) {
          // Simulate zero rows updated because status already moved concurrently
          return { rows: [], rowCount: 0 };
        }
        if (text.includes('SELECT status FROM protection_risk_issues')) {
          return { rows: [{ status: 'acknowledged' }], rowCount: 1 };
        }
        return { rows: [mockRow], rowCount: 1 };
      },
    } as unknown as Pool;

    const pgStore = new ProtectionPostgresStore({ pool: fakePool });
    const listRes = await pgStore.queryRiskIssues('ws_pg_a', {
      severity: 'critical',
      status: 'open',
      sortBy: 'priority_score',
      sortOrder: 'desc',
      limit: 10,
      offset: 0,
    });

    assert.equal(listRes.total, 1);
    assert.equal(listRes.summary.criticalActive, 1);
    assert.ok(calls.some((c) => c.text.includes('WHERE workspace_id = $1') && c.values[0] === 'ws_pg_a'));
    assert.ok(calls.some((c) => c.text.includes('ORDER BY priority_score DESC')));
    assert.ok(calls.some((c) => c.text.includes('FILTER (WHERE')));

    // Verify optimistic concurrency check raises 409 INVALID_RECOVERY_TRANSITION when status changed
    await assert.rejects(
      () =>
        pgStore.updateRiskIssueStatus('ws_pg_a', 'risk_pg_1', 'in_progress', {
          expectedStatus: 'open',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ProtectionStoreError);
        assert.equal(err.code, 'INVALID_RECOVERY_TRANSITION');
        assert.equal(err.statusCode, 409);
        return true;
      }
    );
    assert.ok(calls.some((c) => c.text.includes('AND status = $5')));
  });
});
