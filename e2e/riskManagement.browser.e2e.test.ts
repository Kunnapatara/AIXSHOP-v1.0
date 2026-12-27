import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { chromium, type Browser } from 'playwright';
import type { Product } from '../src/types';
import { createApp } from '../src/server/app';
import { MemoryRepository } from '../src/server/db/memoryRepository';
import { observeCommittedProduct } from '../src/server/protection/catalogChangeService';
import { hashPassword } from '../src/server/security/passwords';

function resolveChromiumLaunchOptions(): { headless: true; executablePath?: string } {
  const defaultPath = chromium.executablePath();
  if (defaultPath && fs.existsSync(defaultPath)) {
    return { headless: true };
  }
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
  ].filter((p): p is string => Boolean(p && fs.existsSync(p)));
  return candidates.length > 0
    ? { headless: true, executablePath: candidates[0] }
    : { headless: true };
}

function makeProduct(id: string, title: string, price: number, inventoryCount: number): Product {
  return {
    id,
    title,
    brand: 'Northstar Goods',
    category: 'Kitchen & Dining',
    description: 'Real catalog product seeded for Deliverable D browser E2E verification.',
    image: 'https://cdn.example.com/item.jpg',
    status: 'active',
    completenessScore: 95,
    evidenceCoverageScore: 0,
    externalDiscoveryStatus: 'observed_in_sample',
    sourceClassification: 'shopify_oauth',
    attributes: {
      sourceProductId: id,
      canonicalProductUrl: `https://merchant.example.com/products/${id}`,
    },
    variants: [
      {
        id: `var_${id}`,
        sku: `SKU-${id.toUpperCase()}`,
        title: 'Standard',
        barcode: '012345678905',
        price,
        inventoryCount,
        attributes: {},
      },
    ],
    offers: [],
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: '2026-12-10T09:00:00.000Z',
  };
}

describe('Deliverable D — Risk Management Browser & Mobile E2E', () => {
  let repo: MemoryRepository;
  let server: http.Server;
  let baseUrl: string;
  let browser: Browser;

  const tenantAEmail = 'e2e.merchant.a@risk.example.com';
  const tenantBEmail = 'e2e.merchant.b@risk.example.com';
  const password = 'StrongPassword123!';
  let criticalIssueIdA = '';
  let betaIssueId = '';

  before(async () => {
    const distDir = path.resolve(process.cwd(), 'dist');
    assert.ok(
      fs.existsSync(path.join(distDir, 'index.html')),
      'dist/index.html is missing. Run npm run build before running browser E2E.'
    );

    repo = new MemoryRepository();
    const now = new Date().toISOString();

    // Seed Tenant A (paid Growth, active)
    const userAId = 'u_e2e_a';
    const wsAId = 'ws_e2e_a';
    await repo.createUser({
      id: userAId,
      email: tenantAEmail,
      passwordHash: await hashPassword(password),
      fullName: 'Alpha Merchant',
    });
    await repo.createWorkspace(
      { id: wsAId, name: 'Alpha Coffee Shop', slug: 'alpha-coffee-shop' },
      userAId
    );
    await repo.saveStoreProfile(wsAId, {
      name: 'Alpha Coffee Shop',
      domain: 'alpha-coffee.myshopify.com',
      websiteUrl: 'https://alpha-coffee.myshopify.com',
      platform: 'Shopify',
      currency: 'USD',
      skuCount: 2,
      skuLimit: 2500,
      tier: 'Growth',
      catalogCompletenessAvg: 95,
      truthBoundaryStrictness: 'standard',
      connectors: [],
    });
    await repo.saveSubscription({
      id: `sub_${wsAId}`,
      workspaceId: wsAId,
      provider: 'sandbox',
      customerId: `cus_${wsAId}`,
      subscriptionId: `sub_ext_${wsAId}`,
      tier: 'Growth',
      status: 'active',
      currentPeriodStart: now,
      currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      cancelAtPeriodEnd: false,
      createdAt: now,
      updatedAt: now,
    });
    const storeA = await repo.getStoreByWorkspace(wsAId);
    const storeAId = `store_${wsAId}`;

    const critBefore = makeProduct('prod_e2e_crit', 'Barista Espresso Grinder', 200, 15);
    const critAfter = makeProduct('prod_e2e_crit', 'Barista Espresso Grinder', 40, 15); // 80% drop -> critical
    const invBefore = makeProduct('prod_e2e_inv', 'Ceramic Pour-Over Dripper', 85, 12);
    const invAfter = makeProduct('prod_e2e_inv', 'Ceramic Pour-Over Dripper', 85, 0); // drops to 0 -> high

    await repo.saveWorkspaceCatalog(wsAId, {
      products: [critAfter, invAfter],
      variants: [],
      offers: [],
      findings: [],
      actions: [],
      evidence: [],
      storeProfile: storeA!,
      catalogVersion: 1,
    });

    await observeCommittedProduct({
      repo,
      workspaceId: wsAId,
      storeId: storeAId,
      product: critBefore,
      source: 'shopify_admin_sync',
      sourceEventRef: 'e2e_sync_1',
      capturedAt: '2026-12-10T09:00:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId: wsAId,
      storeId: storeAId,
      product: critAfter,
      source: 'shopify_webhook',
      sourceEventRef: 'e2e_wh_1',
      capturedAt: '2026-12-10T10:00:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId: wsAId,
      storeId: storeAId,
      product: invBefore,
      source: 'shopify_admin_sync',
      sourceEventRef: 'e2e_sync_2',
      capturedAt: '2026-12-10T11:00:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId: wsAId,
      storeId: storeAId,
      product: invAfter,
      source: 'shopify_webhook',
      sourceEventRef: 'e2e_wh_2',
      capturedAt: '2026-12-10T12:00:00.000Z',
    });

    const aIssues = await repo.protection!.getRiskIssues(wsAId, { limit: 50 });
    const critIssue = aIssues.find((r) => r.productId === 'prod_e2e_crit' && r.severity === 'critical');
    assert.ok(critIssue, 'Expected critical Deliverable C risk issue seeded for Tenant A');
    criticalIssueIdA = critIssue!.id;

    // Seed Tenant B (paid Starter, active)
    const userBId = 'u_e2e_b';
    const wsBId = 'ws_e2e_b';
    await repo.createUser({
      id: userBId,
      email: tenantBEmail,
      passwordHash: await hashPassword(password),
      fullName: 'Beta Merchant',
    });
    await repo.createWorkspace(
      { id: wsBId, name: 'Beta Roasters', slug: 'beta-roasters' },
      userBId
    );
    await repo.saveStoreProfile(wsBId, {
      name: 'Beta Roasters',
      domain: 'beta-roasters.myshopify.com',
      websiteUrl: 'https://beta-roasters.myshopify.com',
      platform: 'Shopify',
      currency: 'USD',
      skuCount: 1,
      skuLimit: 500,
      tier: 'Starter',
      catalogCompletenessAvg: 95,
      truthBoundaryStrictness: 'standard',
      connectors: [],
    });
    await repo.saveSubscription({
      id: `sub_${wsBId}`,
      workspaceId: wsBId,
      provider: 'sandbox',
      customerId: `cus_${wsBId}`,
      subscriptionId: `sub_ext_${wsBId}`,
      tier: 'Starter',
      status: 'active',
      currentPeriodStart: now,
      currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      cancelAtPeriodEnd: false,
      createdAt: now,
      updatedAt: now,
    });
    const storeB = await repo.getStoreByWorkspace(wsBId);
    const storeBId = `store_${wsBId}`;
    const bBefore = makeProduct('prod_e2e_beta', 'Beta Secret Blend', 60, 10);
    const bAfter = makeProduct('prod_e2e_beta', 'Beta Secret Blend', 5, 10);
    await repo.saveWorkspaceCatalog(wsBId, {
      products: [bAfter],
      variants: [],
      offers: [],
      findings: [],
      actions: [],
      evidence: [],
      storeProfile: storeB!,
      catalogVersion: 1,
    });
    await observeCommittedProduct({
      repo,
      workspaceId: wsBId,
      storeId: storeBId,
      product: bBefore,
      source: 'shopify_admin_sync',
      sourceEventRef: 'e2e_b_sync',
      capturedAt: '2026-12-10T09:00:00.000Z',
    });
    await observeCommittedProduct({
      repo,
      workspaceId: wsBId,
      storeId: storeBId,
      product: bAfter,
      source: 'shopify_webhook',
      sourceEventRef: 'e2e_b_wh',
      capturedAt: '2026-12-10T10:00:00.000Z',
    });
    const bIssues = await repo.protection!.getRiskIssues(wsBId, { limit: 10 });
    assert.ok(bIssues.length >= 1, 'Expected real risk issue for Tenant B');
    betaIssueId = bIssues[0].id;

    // Serve real Express API + built production frontend bundle (no mocked routes)
    const app = createApp(repo);
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(distDir, 'index.html'));
    });

    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    browser = await chromium.launch(resolveChromiumLaunchOptions());
  });

  after(async () => {
    if (browser) await browser.close();
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('Completes full Merchant Risk Management workflow (login → filter → detail evidence → acknowledge → resolve → refresh persistence)', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    try {
      await page.goto(`${baseUrl}/?page=risks`, { waitUntil: 'networkidle' });

      // 1. Login as Merchant Tenant A via real AuthModal
      await page.getByRole('button', { name: 'Sign In' }).first().click();
      await page.locator('input[type="email"]').fill(tenantAEmail);
      await page.locator('input[type="password"]').fill(password);
      await page.locator('form button[type="submit"]').click();

      // 2 & 3. Wait for real Deliverable C risks and KPIs to load
      await page.waitForSelector(`[data-testid="risk-row-${criticalIssueIdA}"]`, { timeout: 15_000 });
      const totalActive = await page.getByTestId('kpi-total-active').innerText();
      assert.ok(Number(totalActive) >= 2, `Expected >= 2 active risks, got ${totalActive}`);
      assert.ok(await page.getByText('Barista Espresso Grinder').first().isVisible());

      // 4. Filter Critical risks
      await page.selectOption('#risk-filter-severity', 'critical');
      await page.waitForSelector(`[data-testid="risk-row-${criticalIssueIdA}"]`);
      const visibleRows = await page.locator('[data-testid="risk-issues-table"] tbody tr').count();
      assert.equal(visibleRows, 1, 'Expected exactly 1 critical risk row after filtering');

      // 5. Open Risk Detail
      await page.getByTestId(`risk-row-${criticalIssueIdA}`).getByRole('button', { name: /Inspect/i }).click();
      await page.waitForSelector('[data-testid="before-after-evidence-table"]', { timeout: 10_000 });

      // 6. Verify Before / After evidence displays real values (200 -> 40)
      const evidenceText = await page.getByTestId('before-after-evidence-table').innerText();
      assert.ok(evidenceText.includes('200'), `Expected previous price 200 in evidence table, got: ${evidenceText}`);
      assert.ok(evidenceText.includes('40'), `Expected current price 40 in evidence table, got: ${evidenceText}`);

      // 7. Acknowledge risk via real API
      await page.getByTestId('action-status-acknowledged').click();
      await page.fill('#transition-note', 'Investigating sharp price drop');
      await page.getByTestId('confirm-status-transition-btn').click();

      // 8. Verify status changed to Acknowledged in UI
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="detail-status-badge"]');
        return el?.textContent?.trim() === 'Acknowledged';
      }, { timeout: 10_000 });

      // 9. Resolve risk with verification evidence
      await page.getByTestId('action-status-resolved').click();
      await page.fill('#resolve-evidence-summary', 'Verified price corrected to 200 USD on live storefront.');
      await page.getByTestId('confirm-status-transition-btn').click();

      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="detail-status-badge"]');
        return el?.textContent?.trim() === 'Resolved';
      }, { timeout: 10_000 });

      // Close modal and refresh page
      await page.getByRole('button', { name: 'Close risk issue detail' }).click();

      // 10. Refresh page and verify Resolved status & KPI count persisted from backend
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('[data-testid="kpi-resolved"]', { timeout: 15_000 });
      const resolvedCount = await page.getByTestId('kpi-resolved').innerText();
      assert.equal(Number(resolvedCount), 1, `Expected 1 resolved risk after reload, got ${resolvedCount}`);
    } finally {
      await context.close();
    }
  });

  it('Enforces tenant isolation across separate merchant browser session', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    try {
      await page.goto(`${baseUrl}/?page=risks`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Sign In' }).first().click();
      await page.locator('input[type="email"]').fill(tenantBEmail);
      await page.locator('input[type="password"]').fill(password);
      await page.locator('form button[type="submit"]').click();

      // Wait for Tenant B's own risk to appear
      await page.waitForSelector(`[data-testid="risk-row-${betaIssueId}"]`, { timeout: 15_000 });
      const pageText = await page.textContent('main');
      assert.ok(pageText?.includes('Beta Secret Blend'));
      assert.ok(!pageText?.includes('Barista Espresso Grinder'), 'Tenant B must never see Tenant A products');
      assert.ok(!pageText?.includes('Ceramic Pour-Over Dripper'), 'Tenant B must never see Tenant A products');

      // Direct API read attempt for Tenant A's issue from Tenant B session must return 404
      const crossStatus = await page.evaluate(async (targetId) => {
        const res = await fetch(`/api/protection/risks/${targetId}`, {
          credentials: 'include',
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
        });
        return res.status;
      }, criticalIssueIdA);
      assert.equal(crossStatus, 404, 'Tenant B must receive 404 when requesting Tenant A risk detail');
    } finally {
      await context.close();
    }
  });

  it('Renders mobile viewport (390×844) with zero horizontal overflow', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();

    try {
      await page.goto(`${baseUrl}/?page=risks`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Sign In' }).first().click();
      await page.locator('input[type="email"]').fill(tenantAEmail);
      await page.locator('input[type="password"]').fill(password);
      await page.locator('form button[type="submit"]').click();

      await page.waitForSelector('[data-testid="risk-issues-mobile-list"]', { timeout: 15_000 });
      const overflow = await page.evaluate(() => {
        return document.documentElement.scrollWidth - document.documentElement.clientWidth;
      });
      assert.ok(overflow <= 1, `Expected zero horizontal overflow on 390x844 mobile viewport, got ${overflow}px`);

      // Open detail modal on mobile and verify still zero horizontal overflow
      await page.getByTestId('risk-issues-mobile-list').getByRole('button', { name: /Inspect/i }).first().click();
      await page.waitForSelector('[role="dialog"]', { timeout: 10_000 });
      const modalOverflow = await page.evaluate(() => {
        return document.documentElement.scrollWidth - document.documentElement.clientWidth;
      });
      assert.ok(modalOverflow <= 1, `Expected zero horizontal overflow with detail modal open on mobile, got ${modalOverflow}px`);
    } finally {
      await context.close();
    }
  });
});
