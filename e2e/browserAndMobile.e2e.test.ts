import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawn, ChildProcess } from 'node:child_process';
import { chromium, Browser, BrowserContext, Page } from 'playwright';

const require = createRequire(import.meta.url);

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

function resolveNodeExecutable(): string {
  const execBase = path.basename(process.execPath).toLowerCase();
  if (execBase === 'node' || execBase === 'node.exe') {
    return process.execPath;
  }
  return 'node';
}

function resolveTsxLoaderUrl(): string {
  const tsxEntryPath = require.resolve('tsx');
  return pathToFileURL(tsxEntryPath).href;
}

function formatServerLogsTail(serverLogs: string[], maxLines: number = 40): string {
  const joined = serverLogs.join('').trim();
  if (!joined) return '(no server logs captured)';
  const lines = joined.split(/\r?\n/);
  return lines.slice(-maxLines).join('\n');
}

function signalProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (!proc.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ESRCH') return;
    }
  }
  try {
    proc.kill(signal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ESRCH') throw err;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForServerReady(
  baseUrl: string,
  proc: ChildProcess,
  serverLogs: string[],
  timeoutMs: number = 45_000
): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    throw new Error(
      `AIXSHOP server exited before becoming ready (exitCode=${proc.exitCode}, signal=${proc.signalCode}).\nServer logs:\n${formatServerLogsTail(serverLogs)}`
    );
  }

  let settled = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      settled = true;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      proc.off('error', onError);
      proc.off('exit', onEarlyExit);
    };

    const fail = (err: Error) => {
      if (settled) return;
      cleanup();
      reject(err);
    };

    const onError = (err: Error) => {
      fail(
        new Error(
          `AIXSHOP server process failed to start: ${err.message}\nServer logs:\n${formatServerLogsTail(serverLogs)}`
        )
      );
    };

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      fail(
        new Error(
          `AIXSHOP server exited before health check succeeded (exitCode=${code}, signal=${signal}).\nServer logs:\n${formatServerLogsTail(serverLogs)}`
        )
      );
    };

    proc.once('error', onError);
    proc.once('exit', onEarlyExit);

    timeoutTimer = setTimeout(() => {
      fail(
        new Error(
          `Timed out waiting for AIXSHOP server at ${baseUrl} after ${timeoutMs}ms.\nServer logs:\n${formatServerLogsTail(serverLogs)}`
        )
      );
    }, timeoutMs);

    const poll = async () => {
      if (settled) return;
      try {
        const res = await fetch(`${baseUrl}/api/health/live`);
        if (res.ok) {
          if (!settled) {
            cleanup();
            resolve();
          }
          return;
        }
      } catch {
        // Server still booting
      }
      if (!settled) {
        pollTimer = setTimeout(() => {
          void poll();
        }, 250);
      }
    };

    void poll();
  });
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth,
    `Horizontal overflow detected at "${label}": scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`
  );
}

describe('Approved Group 5: Real Browser & Mobile E2E Verification (Playwright Chromium)', () => {
  let serverProc: ChildProcess | null = null;
  let browser: Browser | null = null;
  let baseUrl = '';
  const serverLogs: string[] = [];
  let onStdoutData: ((chunk: Buffer | string) => void) | null = null;
  let onStderrData: ((chunk: Buffer | string) => void) | null = null;

  async function stopServerProcess(
    gracefulTimeoutMs: number = 5_000,
    killTimeoutMs: number = 3_000
  ): Promise<void> {
    const proc = serverProc;
    serverProc = null;
    if (!proc) return;

    const detachStreams = (destroyIfOpen: boolean) => {
      if (onStdoutData && proc.stdout) {
        proc.stdout.off('data', onStdoutData);
      }
      if (onStderrData && proc.stderr) {
        proc.stderr.off('data', onStderrData);
      }
      onStdoutData = null;
      onStderrData = null;

      if (destroyIfOpen) {
        if (proc.stdout && !proc.stdout.destroyed) {
          proc.stdout.destroy();
        }
        if (proc.stderr && !proc.stderr.destroyed) {
          proc.stderr.destroy();
        }
      }
    };

    const waitForCloseOrTimeout = (timeoutMs: number): Promise<boolean> => {
      const streamsClosed =
        (!proc.stdout || proc.stdout.closed || proc.stdout.destroyed) &&
        (!proc.stderr || proc.stderr.closed || proc.stderr.destroyed);
      const alreadyExited = proc.exitCode !== null || proc.signalCode !== null;
      if (alreadyExited && streamsClosed) {
        return Promise.resolve(true);
      }

      return new Promise<boolean>((resolve) => {
        let done = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finish = (closed: boolean) => {
          if (done) return;
          done = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          proc.off('close', onClose);
          proc.off('error', onError);
          resolve(closed);
        };

        const onClose = () => finish(true);
        const onError = () => finish(true);

        proc.once('close', onClose);
        proc.once('error', onError);

        timer = setTimeout(() => finish(false), timeoutMs);
      });
    };

    const alreadyExited = proc.exitCode !== null || proc.signalCode !== null;
    if (!alreadyExited) {
      signalProcessTree(proc, 'SIGTERM');
    }

    let closedCleanly = await waitForCloseOrTimeout(alreadyExited ? 1_000 : gracefulTimeoutMs);
    if (!closedCleanly) {
      signalProcessTree(proc, 'SIGKILL');
      closedCleanly = await waitForCloseOrTimeout(killTimeoutMs);
    }

    detachStreams(!closedCleanly);
  }

  async function cleanupResources(): Promise<void> {
    if (browser) {
      const activeBrowser = browser;
      browser = null;
      await activeBrowser.close().catch(() => {});
    }
    await stopServerProcess();
  }

  before(async () => {
    serverLogs.length = 0;
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const nodeExec = resolveNodeExecutable();
    const tsxLoaderUrl = resolveTsxLoaderUrl();
    const proc = spawn(nodeExec, ['--import', tsxLoaderUrl, 'server.ts'], {
      cwd: process.cwd(),
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: 'development',
        DISABLE_HMR: 'true',
        AIXSHOP_SILENCE_REQUEST_LOGS: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc = proc;

    onStdoutData = (chunk: Buffer | string) => serverLogs.push(chunk.toString());
    onStderrData = (chunk: Buffer | string) => serverLogs.push(chunk.toString());
    proc.stdout?.on('data', onStdoutData);
    proc.stderr?.on('data', onStderrData);

    try {
      await waitForServerReady(baseUrl, proc, serverLogs, 45_000);
      browser = await chromium.launch(resolveChromiumLaunchOptions());
    } catch (err) {
      await cleanupResources();
      throw err;
    }
  });

  after(async () => {
    await cleanupResources();
  });

  function attachErrorCollectors(page: Page, options: { allow404ConsoleError?: boolean } = {}) {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err.message || String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (options.allow404ConsoleError && /status of 404/i.test(text)) {
          return;
        }
        consoleErrors.push(text);
      }
    });
    return { pageErrors, consoleErrors };
  }

  test('Desktop (1280x800): Landing CTA, Legal Drafts, SEO/404 HTTP & Browser Navigation, Auth, Paywall, Shopify UI & Billing Settings', async () => {
    assert.ok(browser);
    const context: BrowserContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    const { pageErrors, consoleErrors } = attachErrorCollectors(page, {
      allow404ConsoleError: true,
    });

    try {
      // 1. Landing Page + Hero CTA above the fold + Single /landing canonical + Pricing & Footer Legal Links
      const landingNav = await page.goto(`${baseUrl}/?page=landing`, { waitUntil: 'networkidle' });
      assert.equal(landingNav?.status(), 200);
      assert.equal(landingNav?.headers()['x-robots-tag'], undefined);
      await page.waitForSelector('h1');
      const landingSeoState = await page.evaluate(() => ({
        robots: Array.from(document.querySelectorAll('meta[name="robots"]')).map((el) =>
          el.getAttribute('content')
        ),
        canonicals: Array.from(document.querySelectorAll('link[rel="canonical"]')).map((el) =>
          el.getAttribute('href')
        ),
        jsonLdScripts: Array.from(
          document.querySelectorAll('script[type="application/ld+json"]')
        ).map((el) => el.textContent || ''),
      }));
      assert.deepEqual(landingSeoState.robots, ['index, follow']);
      assert.equal(landingSeoState.canonicals.length, 1);
      assert.ok(landingSeoState.canonicals[0]?.endsWith('/landing'));
      assert.equal(landingSeoState.jsonLdScripts.length, 1);
      const browserJsonLd = JSON.parse(landingSeoState.jsonLdScripts[0]);
      assert.equal(browserJsonLd['@context'], 'https://schema.org');
      assert.equal(browserJsonLd['@graph'].length, 2);
      assert.equal(
        browserJsonLd['@graph'].find((n: any) => n['@type'] === 'WebSite')?.url,
        landingSeoState.canonicals[0]
      );
      assert.equal(
        browserJsonLd['@graph'].find((n: any) => n['@type'] === 'SoftwareApplication')?.url,
        landingSeoState.canonicals[0]
      );

      const heroCta = page.getByRole('link', { name: /Start Free Store Check/i });
      await heroCta.waitFor({ state: 'visible' });
      const ctaBox = await heroCta.boundingBox();
      assert.ok(ctaBox && ctaBox.y + ctaBox.height <= 800, 'Hero CTA must be visible above the fold at 1280x800');
      await assertNoHorizontalOverflow(page, 'Desktop Landing');

      // Validate invalid store URL error state on Landing
      const urlInput = page.getByLabel('Online store URL');
      await urlInput.fill('not-a-domain');
      await page.getByRole('button', { name: /Inspect Catalog/i }).click();
      await page.getByText(/Please enter a valid store domain/i).waitFor({ state: 'visible' });

      // 2. Navigate via Footer to Draft Privacy Policy & Draft Terms of Service
      await page.getByRole('button', { name: /Privacy \(Draft\)/i }).click();
      await page.getByText(/Draft Document — Legal Review Required Before Commercial Publication/i).waitFor({ state: 'visible' });
      assert.ok(page.url().includes('/privacy'));
      await assertNoHorizontalOverflow(page, 'Desktop Privacy Policy Draft');

      await page.getByRole('button', { name: /Terms of Service \(Draft\)/i }).click();
      await page.getByText(/Terms of Service \(Draft Template\)/i).waitFor({ state: 'visible' });
      assert.ok(page.url().includes('/terms'));
      await assertNoHorizontalOverflow(page, 'Desktop Terms of Service Draft');

      // 3. SEO, Sitemap, Draft Legal HTTP noindex, Workspace HTTP noindex & API 404 checks
      const robotsRes = await page.request.get(`${baseUrl}/robots.txt`, {
        headers: {
          Host: 'evil-spoofed-host.example',
          'X-Forwarded-Host': 'evil-forwarded-host.example',
        },
      });
      assert.equal(robotsRes.status(), 200);
      const robotsBody = await robotsRes.text();
      assert.match(robotsBody, /Disallow:\s*\/api\//);
      assert.doesNotMatch(robotsBody, /^Disallow:\s*\/settings/m);
      assert.doesNotMatch(robotsBody, /evil-spoofed-host|evil-forwarded-host/i);
      const sitemapRes = await page.request.get(`${baseUrl}/sitemap.xml`, {
        headers: {
          Host: 'evil-spoofed-host.example',
          'X-Forwarded-Host': 'evil-forwarded-host.example',
        },
      });
      assert.equal(sitemapRes.status(), 200);
      const sitemapBody = await sitemapRes.text();
      const sitemapLocs = sitemapBody.match(/<loc>[^<]+<\/loc>/g) || [];
      assert.equal(sitemapLocs.length, 1);
      assert.match(sitemapLocs[0], /\/landing<\/loc>$/);
      assert.doesNotMatch(sitemapBody, /\/(privacy|terms|settings|audit|products)<\/loc>/);
      assert.doesNotMatch(sitemapBody, /evil-spoofed-host|evil-forwarded-host/i);

      const landingDirectRes = await page.request.get(`${baseUrl}/landing`, {
        maxRedirects: 0,
        headers: {
          Accept: 'text/html',
          Host: 'evil-spoofed-host.example',
          'X-Forwarded-Host': 'evil-forwarded-host.example',
        },
      });
      assert.equal(landingDirectRes.status(), 200);
      assert.equal(landingDirectRes.headers()['x-robots-tag'], undefined);
      const landingDirectHtml = await landingDirectRes.text();
      assert.match(landingDirectHtml, /<meta name="robots" content="index, follow" \/>/);
      assert.equal((landingDirectHtml.match(/<link\s+rel="canonical"/gi) || []).length, 1);
      assert.match(landingDirectHtml, /<link rel="canonical" href="[^"]+\/landing" \/>/);
      const landingJsonLdMatches =
        landingDirectHtml.match(
          /<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi
        ) || [];
      assert.equal(landingJsonLdMatches.length, 1);
      const landingCanonicalHref =
        landingDirectHtml.match(/<link rel="canonical" href="([^"]+)"/i)?.[1] || '';
      const landingJsonLdRaw = landingJsonLdMatches[0]
        .replace(/^<script\b[^>]*>/i, '')
        .replace(/<\/script>$/i, '');
      const landingJsonLd = JSON.parse(landingJsonLdRaw);
      assert.equal(landingJsonLd['@context'], 'https://schema.org');
      assert.equal(landingJsonLd['@graph'].length, 2);
      assert.equal(
        landingJsonLd['@graph'].find((n: any) => n['@type'] === 'WebSite')?.url,
        landingCanonicalHref
      );
      assert.equal(
        landingJsonLd['@graph'].find((n: any) => n['@type'] === 'SoftwareApplication')?.url,
        landingCanonicalHref
      );
      assert.doesNotMatch(landingJsonLdRaw, /evil-spoofed-host|evil-forwarded-host/i);

      for (const noindexRoute of [
        '/',
        '/?page=audit',
        '/?shopify=connected&shop=demo.myshopify.com',
        '/settings',
        '/privacy',
        '/privacy-policy',
        '/terms',
        '/terms-of-service',
      ]) {
        const htmlRes = await page.request.get(`${baseUrl}${noindexRoute}`, {
          maxRedirects: 0,
          headers: {
            Accept: 'text/html',
            Host: 'evil-spoofed-host.example',
            'X-Forwarded-Host': 'evil-forwarded-host.example',
          },
        });
        assert.equal(htmlRes.status(), 200, `Expected non-redirect 200 HTML for ${noindexRoute}`);
        assert.equal(
          htmlRes.headers()['x-robots-tag'],
          'noindex, nofollow',
          `Expected X-Robots-Tag noindex, nofollow for ${noindexRoute}`
        );
        const bodyHtml = await htmlRes.text();
        assert.match(bodyHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
        assert.doesNotMatch(bodyHtml, /<link\s+rel="canonical"/i);
        assert.doesNotMatch(bodyHtml, /application\/ld\+json/i);
        assert.doesNotMatch(bodyHtml, /evil-spoofed-host|evil-forwarded-host/i);
      }

      const faviconRes = await page.request.get(`${baseUrl}/favicon.svg`);
      assert.equal(faviconRes.status(), 200);
      const api404Res = await page.request.get(`${baseUrl}/api/nonexistent-endpoint-e2e`);
      assert.equal(api404Res.status(), 404);
      const api404Json = await api404Res.json();
      assert.equal(api404Json.code, 'API_ROUTE_NOT_FOUND');

      // 4. Unknown Browser route -> HTTP 404 + noindex, nofollow + Custom 404 UI + Recovery navigation
      const notFoundNav = await page.goto(`${baseUrl}/nonexistent-browser-route-404`, {
        waitUntil: 'networkidle',
      });
      assert.equal(notFoundNav?.status(), 404);
      assert.equal(notFoundNav?.headers()['x-robots-tag'], 'noindex, nofollow');
      assert.equal(
        await page.locator('script[type="application/ld+json"]').count(),
        0
      );
      await page.getByText(/HTTP 404 · Page Not Found/i).waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Desktop Custom 404');
      await page.getByRole('button', { name: /Return to Store Overview/i }).click();
      await page.getByText(/Store Overview/i).first().waitFor({ state: 'visible' });

      // 5. Desktop Workspace Navigation (Demo mode initially)
      await page.getByRole('button', { name: /^Products$/i }).first().click();
      await assertNoHorizontalOverflow(page, 'Desktop Products');
      await page
        .getByRole('navigation', { name: 'Merchant Navigation' })
        .getByRole('button', { name: /^Actions(?:\s+\d+)?$/i })
        .click();
      await page.getByText(/Merchant Action Center/i).first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Desktop Actions');

      // 6. Auth Flow: Register new user & isolated Free Audit Cloud Workspace
      await page.getByRole('button', { name: /Sign In/i }).click();
      await page.getByRole('button', { name: /Sign Up/i }).click();
      const uniqueEmail = `e2e-desktop-${crypto.randomBytes(4).toString('hex')}@example.test`;
      await page.getByPlaceholder('Jane Merchant').fill('Desktop E2E Merchant');
      await page.getByPlaceholder('Solstice Mercantile').fill('Nordic Gear E2E');
      await page.getByPlaceholder('merchant@example.com').fill(uniqueEmail);
      await page.getByPlaceholder('••••••••').fill('StrongPass!2026');
      await page.getByRole('button', { name: /Create Workspace Account/i }).click();

      // Verify Cloud Workspace becomes active & fresh workspace shows locked audit paywall
      await page.getByText(/Cloud DB Active/i).waitFor({ state: 'visible' });
      await page.getByRole('button', { name: /Audit/i }).first().click();
      await page.getByText(/Paid Plan Required — Audit & Reports Locked/i).waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Desktop Audit Paywall');

      // 7. Upgrade button routes cleanly to Billing Settings tab
      await page.getByRole('button', { name: /Upgrade Plan to Unlock/i }).click();
      await page.getByText(/Store & Catalog Configuration/i).waitFor({ state: 'visible' });
      await page.getByText(/Free Audit/i).first().waitFor({ state: 'visible' });
      await page.getByText(/Starter Plan/i).first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Desktop Billing Settings');

      // 8. Shopify Connectors Tab UI & Honest Error Validation
      await page.getByRole('button', { name: /Connectors & Feeds/i }).click();
      const shopDomainInput = page.getByPlaceholder('e.g. solstice-mercantile.myshopify.com');
      await shopDomainInput.waitFor({ state: 'visible' });
      // Empty / invalid domain fails gracefully with inline alert without faking a store
      await page.getByRole('button', { name: /Connect Store/i }).click();
      await page.locator('[role="alert"]').first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Desktop Shopify Connectors Settings');

      // 9. Sign Out & Sign In Verification
      await page.getByRole('button', { name: /Desktop/i }).first().click();
      await page.getByRole('button', { name: /Sign Out/i }).click();
      await page.getByText(/Demo Mode · Enable Cloud/i).waitFor({ state: 'visible' });

      await page.getByRole('button', { name: /^Sign In$/i }).click();
      await page.getByPlaceholder('merchant@example.com').fill(uniqueEmail);
      await page.getByPlaceholder('••••••••').fill('StrongPass!2026');
      await page.locator('form button[type="submit"]').click();
      await page.getByText(/Cloud DB Active/i).waitFor({ state: 'visible' });

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(' | ')}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  test('Mobile (390x844): Responsive Layout, Hamburger Drawer, Bottom Nav, Landing CTA, Legal Drafts, 404 & Zero Horizontal Overflow', async () => {
    assert.ok(browser);
    const context: BrowserContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const { pageErrors, consoleErrors } = attachErrorCollectors(page, {
      allow404ConsoleError: true,
    });

    try {
      // 1. Mobile Landing Page + Hero CTA + Zero Overflow
      await page.goto(`${baseUrl}/?page=landing`, { waitUntil: 'networkidle' });
      await page.getByRole('link', { name: /Start Free Store Check/i }).waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Mobile Landing 390x844');

      // 2. Enter Merchant App & Verify Mobile Bottom Nav + Hamburger Drawer
      await page.getByRole('button', { name: /Enter Merchant App/i }).click();
      await page.getByText(/Store Overview/i).first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Mobile Home 390x844');

      const bottomNav = page.getByRole('navigation', { name: 'Mobile Bottom Navigation' });
      await bottomNav.waitFor({ state: 'visible' });
      await bottomNav.getByRole('button', { name: 'Audit' }).click();
      await assertNoHorizontalOverflow(page, 'Mobile Audit 390x844');

      // Open Hamburger Drawer
      await page.getByRole('button', { name: 'Open mobile navigation menu' }).click();
      await page.getByRole('button', { name: 'Close menu' }).waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Mobile Drawer Open 390x844');
      await page.getByRole('button', { name: /Store \/ Settings/i }).last().click();
      await page.getByText(/Store & Catalog Configuration/i).waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Mobile Settings 390x844');

      // 3. Mobile Legal & 404 Views
      await page.goto(`${baseUrl}/privacy`, { waitUntil: 'networkidle' });
      await page.getByText(/Draft Document — Legal Review Required/i).waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Mobile Privacy 390x844');

      await page.goto(`${baseUrl}/terms`, { waitUntil: 'networkidle' });
      await page.getByText(/Terms of Service \(Draft Template\)/i).waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Mobile Terms 390x844');

      const mobile404 = await page.goto(`${baseUrl}/mobile-missing-route-404`, {
        waitUntil: 'networkidle',
      });
      assert.equal(mobile404?.status(), 404);
      await page.getByText(/HTTP 404 · Page Not Found/i).waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Mobile Custom 404 390x844');

      assert.deepEqual(pageErrors, [], `Unexpected mobile page errors: ${pageErrors.join(' | ')}`);
      assert.deepEqual(consoleErrors, [], `Unexpected mobile console errors: ${consoleErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });
});
