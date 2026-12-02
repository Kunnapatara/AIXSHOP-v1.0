import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApp, resolvePreviewIframePolicy } from './app';
import { MemoryRepository } from './db/memoryRepository';
import { hashSessionToken } from './security/tokens';

function extractCookie(res: Response): string {
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const m = raw.match(/aixshop_session=([^;]+)/);
    if (m?.[1]) return m[1];
  }
  const single = res.headers.get('set-cookie') || '';
  const m = single.match(/aixshop_session=([^;]+)/);
  return m?.[1] || '';
}

async function withTempAppServer(
  repo: MemoryRepository,
  fn: (baseUrl: string, app: ReturnType<typeof createApp>) => Promise<void>
): Promise<void> {
  const app = createApp(repo);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const addr = server.address() as { port: number };
    await fn(`http://127.0.0.1:${addr.port}`, app);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

describe('AIXSHOP v1.0 — Stage 2 Security Regression Suite (Preview Policy, Diagnostics Auth, Public Health)', () => {
  const ENV_KEYS = [
    'NODE_ENV',
    'APP_URL',
    'ALLOW_AISTUDIO_PREVIEW_IFRAME',
    'APPLET_ID',
    'K_SERVICE',
    'TRUST_PROXY',
    'AIXSHOP_OPS_DIAGNOSTICS_SECRET',
    'AIXSHOP_PLATFORM_REVIEWER_SECRET',
    'AIXSHOP_PLATFORM_REVIEWER_REVOKED_KEY_IDS',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  before(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
  });

  after(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  describe('A. Preview iframe Policy & Reverse Proxy Trust Boundaries', () => {
    const PREVIEW_HOST = 'ais-pre-sample123.asia-southeast1.run.app';
    const PREVIEW_URL = `https://${PREVIEW_HOST}`;

    function setAuthenticPreviewEnv() {
      process.env.NODE_ENV = 'production';
      process.env.APP_URL = PREVIEW_URL;
      process.env.APPLET_ID = '71a4fe4d-fe53-4d38-95f5-061a022374b0';
      process.env.K_SERVICE = 'ais-pre-sample123';
      process.env.TRUST_PROXY = '1';
      delete process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME;
    }

    test('Valid Preview Host with matching APP_URL, AI Studio runtime, and trusted proxy opens AI Studio frame-ancestors', async () => {
      setAuthenticPreviewEnv();
      const repo = new MemoryRepository(false);
      await withTempAppServer(repo, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/health/live`, {
          headers: {
            'X-Forwarded-Host': PREVIEW_HOST,
            'X-Forwarded-Proto': 'https',
          },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-frame-options'), null);
        assert.match(
          res.headers.get('content-security-policy') || '',
          /frame-ancestors 'self' https:\/\/aistudio\.google\.com https:\/\/\*\.aistudio\.google\.com/
        );
      });
    });

    test('Production default deny enforces X-Frame-Options: DENY and frame-ancestors none', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.APP_URL;
      delete process.env.APPLET_ID;
      delete process.env.K_SERVICE;
      delete process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME;
      delete process.env.TRUST_PROXY;

      const repo = new MemoryRepository(false);
      await withTempAppServer(repo, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/health/live`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
      });
    });

    test('Invalid Host, Forged Host, Forged X-Forwarded-Host, and Host mismatch against APP_URL are denied in production', async () => {
      setAuthenticPreviewEnv();
      const repo = new MemoryRepository(false);
      await withTempAppServer(repo, async (baseUrl) => {
        // 1. Mismatched X-Forwarded-Host (different preview host or external host)
        for (const badHost of [
          'ais-pre-other999.asia-southeast1.run.app',
          'app.merchant.com',
          'ais-pre-sample123.asia-southeast1.run.app, evil.com',
          'ais-pre-sample123.asia-southeast1.run.app/path',
          'user@ais-pre-sample123.asia-southeast1.run.app',
          'ais-pre-sample123.asia-southeast1.run.app.evil.com',
        ]) {
          const r = await fetch(`${baseUrl}/api/health/live`, {
            headers: { 'X-Forwarded-Host': badHost, 'X-Forwarded-Proto': 'https' },
          });
          assert.equal(r.headers.get('x-frame-options'), 'DENY', `Expected DENY for X-Forwarded-Host="${badHost}"`);
          assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        }

        // 2. Non-HTTPS X-Forwarded-Proto downgrade rejected
        const httpDowngradeRes = await fetch(`${baseUrl}/api/health/live`, {
          headers: { 'X-Forwarded-Host': PREVIEW_HOST, 'X-Forwarded-Proto': 'http' },
        });
        assert.equal(httpDowngradeRes.headers.get('x-frame-options'), 'DENY');
        assert.match(httpDowngradeRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
      });

      // 3. Forged Host / X-Forwarded-Host when APP_URL is an external production merchant domain
      process.env.APP_URL = 'https://app.merchant.com';
      await withTempAppServer(repo, async (baseUrl) => {
        const spoofXfh = await fetch(`${baseUrl}/api/health/live`, {
          headers: { 'X-Forwarded-Host': PREVIEW_HOST, 'X-Forwarded-Proto': 'https' },
        });
        assert.equal(spoofXfh.headers.get('x-frame-options'), 'DENY');
        assert.match(spoofXfh.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

        // Direct forged Host header evaluated via resolvePreviewIframePolicy
        const forgedHostReq: any = {
          headers: { host: PREVIEW_HOST },
          socket: { remoteAddress: '127.0.0.1' },
          app: { get: () => false },
        };
        assert.equal(resolvePreviewIframePolicy(forgedHostReq).allowPreviewIframe, false);
      });
    });

    test('Trust Proxy disabled, Trust Proxy enabled (loopback peer boundary), and wildcard trust proxy=true rejected in production', async () => {
      setAuthenticPreviewEnv();
      const repo = new MemoryRepository(false);

      // 1. TRUST_PROXY=false ignores X-Forwarded-Host completely
      process.env.TRUST_PROXY = 'false';
      await withTempAppServer(repo, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/health/live`, {
          headers: { 'X-Forwarded-Host': PREVIEW_HOST, 'X-Forwarded-Proto': 'https' },
        });
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
      });

      // 2. TRUST_PROXY=loopback trusts loopback peer (127.0.0.1) but rejects external untrusted peer IP
      process.env.TRUST_PROXY = 'loopback';
      await withTempAppServer(repo, async (baseUrl, app) => {
        const trustedPeerRes = await fetch(`${baseUrl}/api/health/live`, {
          headers: { 'X-Forwarded-Host': PREVIEW_HOST, 'X-Forwarded-Proto': 'https' },
        });
        assert.equal(trustedPeerRes.headers.get('x-frame-options'), null);

        const untrustedPeerPolicy = resolvePreviewIframePolicy({
          headers: {
            host: 'app.merchant.com',
            'x-forwarded-host': PREVIEW_HOST,
            'x-forwarded-proto': 'https',
          },
          socket: { remoteAddress: '203.0.113.42' },
          app,
        });
        assert.equal(untrustedPeerPolicy.allowPreviewIframe, false);
      });

      // 3. Misconfigured app.set('trust proxy', true) in production MUST NOT trust X-Forwarded-Host
      process.env.TRUST_PROXY = '1';
      await withTempAppServer(repo, async (_baseUrl, app) => {
        app.set('trust proxy', true);
        const wildcardProxyPolicy = resolvePreviewIframePolicy({
          headers: {
            host: 'app.merchant.com',
            'x-forwarded-host': PREVIEW_HOST,
            'x-forwarded-proto': 'https',
          },
          socket: { remoteAddress: '127.0.0.1' },
          app,
        });
        assert.equal(wildcardProxyPolicy.allowPreviewIframe, false);
      });
    });

    test('Invalid APP_URL, missing APPLET_ID/K_SERVICE, and explicit overrides cannot bypass security checks', async () => {
      const repo = new MemoryRepository(false);

      // 1. Invalid APP_URL variants even with ALLOW_AISTUDIO_PREVIEW_IFRAME=true
      for (const badAppUrl of [
        '',
        'MY_APP_URL',
        `http://${PREVIEW_HOST}`,
        'https://ais-pre-sample123.asia-southeast1.run.app.attacker.com',
        'https://app.merchant.com',
        'https://localhost:3000',
      ]) {
        setAuthenticPreviewEnv();
        process.env.APP_URL = badAppUrl;
        process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME = 'true';
        await withTempAppServer(repo, async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/health/live`, {
            headers: { 'X-Forwarded-Host': PREVIEW_HOST, 'X-Forwarded-Proto': 'https' },
          });
          assert.equal(res.headers.get('x-frame-options'), 'DENY', `Expected DENY for APP_URL="${badAppUrl}"`);
          assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        });
      }

      // 2. Missing APPLET_ID or K_SERVICE individually denies framing in production
      for (const missingVar of ['APPLET_ID', 'K_SERVICE'] as const) {
        setAuthenticPreviewEnv();
        delete process.env[missingVar];
        await withTempAppServer(repo, async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/health/live`, {
            headers: { 'X-Forwarded-Host': PREVIEW_HOST, 'X-Forwarded-Proto': 'https' },
          });
          assert.equal(res.headers.get('x-frame-options'), 'DENY', `Expected DENY when ${missingVar} is missing`);
          assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        });
      }

      // 3. Explicit override true works ONLY when APP_URL + verified host both pass; cannot bypass host mismatch
      setAuthenticPreviewEnv();
      delete process.env.APPLET_ID;
      delete process.env.K_SERVICE;
      process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME = 'true';
      await withTempAppServer(repo, async (baseUrl) => {
        const okRes = await fetch(`${baseUrl}/api/health/live`, {
          headers: { 'X-Forwarded-Host': PREVIEW_HOST, 'X-Forwarded-Proto': 'https' },
        });
        assert.equal(okRes.headers.get('x-frame-options'), null);

        const mismatchRes = await fetch(`${baseUrl}/api/health/live`, {
          headers: { 'X-Forwarded-Host': 'app.merchant.com', 'X-Forwarded-Proto': 'https' },
        });
        assert.equal(mismatchRes.headers.get('x-frame-options'), 'DENY');
      });

      // 4. Explicit override false denies even in development and authentic preview
      setAuthenticPreviewEnv();
      process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME = 'false';
      await withTempAppServer(repo, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/health/live`, {
          headers: { 'X-Forwarded-Host': PREVIEW_HOST, 'X-Forwarded-Proto': 'https' },
        });
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
      });
    });

    test('Development behavior preserves preview iframe unless explicitly disabled with ALLOW_AISTUDIO_PREVIEW_IFRAME=false', async () => {
      process.env.NODE_ENV = 'development';
      delete process.env.APP_URL;
      delete process.env.APPLET_ID;
      delete process.env.K_SERVICE;
      delete process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME;

      const repo = new MemoryRepository(false);
      await withTempAppServer(repo, async (baseUrl) => {
        const devRes = await fetch(`${baseUrl}/api/health/live`);
        assert.equal(devRes.status, 200);
        assert.equal(devRes.headers.get('x-frame-options'), null);
        assert.match(
          devRes.headers.get('content-security-policy') || '',
          /frame-ancestors 'self' https:\/\/aistudio\.google\.com/
        );
      });

      process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME = 'false';
      await withTempAppServer(repo, async (baseUrl) => {
        const blockedDevRes = await fetch(`${baseUrl}/api/health/live`);
        assert.equal(blockedDevRes.headers.get('x-frame-options'), 'DENY');
        assert.match(blockedDevRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
      });
    });

    test('Fail-closed HTTPS validation denies missing, empty, malformed, and multi-value downgraded X-Forwarded-Proto under trusted proxies', async () => {
      setAuthenticPreviewEnv();
      const repo = new MemoryRepository(false);

      // 1. Trusted proxy (TRUST_PROXY=1) without X-Forwarded-Proto MUST DENY in production
      await withTempAppServer(repo, async (baseUrl, app) => {
        const missingProtoRes = await fetch(`${baseUrl}/api/health/live`, {
          headers: { 'X-Forwarded-Host': PREVIEW_HOST },
        });
        assert.equal(missingProtoRes.status, 200);
        assert.equal(missingProtoRes.headers.get('x-frame-options'), 'DENY');
        assert.match(missingProtoRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

        // Also verify under TRUST_PROXY=loopback
        process.env.TRUST_PROXY = 'loopback';
        await withTempAppServer(repo, async (loopbackUrl) => {
          const loopbackMissingProto = await fetch(`${loopbackUrl}/api/health/live`, {
            headers: { 'X-Forwarded-Host': PREVIEW_HOST },
          });
          assert.equal(loopbackMissingProto.headers.get('x-frame-options'), 'DENY');
          assert.match(loopbackMissingProto.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        });
        process.env.TRUST_PROXY = '1';

        // 2. Empty, malformed, and non-HTTPS single values MUST DENY
        for (const badProto of ['', '   ', 'http', 'HTTP', 'ftp', 'wss', 'https://', 'https http']) {
          const res = await fetch(`${baseUrl}/api/health/live`, {
            headers: {
              'X-Forwarded-Host': PREVIEW_HOST,
              'X-Forwarded-Proto': badProto,
            },
          });
          assert.equal(res.headers.get('x-frame-options'), 'DENY', `Expected DENY for X-Forwarded-Proto="${badProto}"`);
          assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        }

        // 3. Multi-value X-Forwarded-Proto headers with any non-HTTPS or empty segment MUST DENY (no HTTPS downgrade)
        for (const multiProto of [
          'https, http',
          'http, https',
          'https, ',
          ', https',
          'https, ftp',
          'http, http',
        ]) {
          const res = await fetch(`${baseUrl}/api/health/live`, {
            headers: {
              'X-Forwarded-Host': PREVIEW_HOST,
              'X-Forwarded-Proto': multiProto,
            },
          });
          assert.equal(
            res.headers.get('x-frame-options'),
            'DENY',
            `Expected DENY for multi-value X-Forwarded-Proto="${multiProto}"`
          );
          assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
        }

        // Array-valued and CRLF-containing X-Forwarded-Proto evaluated via resolvePreviewIframePolicy
        for (const rawProto of [
          ['https', 'http'],
          ['http', 'https'],
          [],
          'https\r\nX-Injected: 1',
        ] as Array<string | string[]>) {
          const policy = resolvePreviewIframePolicy({
            headers: {
              host: '127.0.0.1:3000',
              'x-forwarded-host': PREVIEW_HOST,
              'x-forwarded-proto': rawProto,
            },
            socket: { remoteAddress: '127.0.0.1' },
            app,
          });
          assert.equal(policy.allowPreviewIframe, false);
        }

        // 4. Case-insensitive single HTTPS value still preserves valid preview framing
        const upperHttpsRes = await fetch(`${baseUrl}/api/health/live`, {
          headers: {
            'X-Forwarded-Host': PREVIEW_HOST,
            'X-Forwarded-Proto': 'HTTPS',
          },
        });
        assert.equal(upperHttpsRes.headers.get('x-frame-options'), null);
        assert.match(
          upperHttpsRes.headers.get('content-security-policy') || '',
          /frame-ancestors 'self' https:\/\/aistudio\.google\.com/
        );
      });
    });

    test('Proxy trust boundary accurately models TRUST_PROXY=false, 1 (hop-count limitation), loopback, and trust proxy=true', async () => {
      setAuthenticPreviewEnv();
      const repo = new MemoryRepository(false);

      // 1. TRUST_PROXY=false: trust proxy fn rejects all peers; X-Forwarded-Host ignored and plain HTTP Host denied
      process.env.TRUST_PROXY = 'false';
      await withTempAppServer(repo, async (_baseUrl, app) => {
        const trustProxyFn = app.get('trust proxy fn');
        assert.equal(app.get('trust proxy'), false);
        assert.equal(trustProxyFn('127.0.0.1', 0), false);
        assert.equal(trustProxyFn('203.0.113.42', 0), false);

        const xfhPolicy = resolvePreviewIframePolicy({
          headers: {
            host: '127.0.0.1:3000',
            'x-forwarded-host': PREVIEW_HOST,
            'x-forwarded-proto': 'https',
          },
          socket: { remoteAddress: '127.0.0.1', encrypted: false },
          app,
        });
        assert.equal(xfhPolicy.allowPreviewIframe, false);

        // Even if Host matches PREVIEW_HOST directly, unencrypted peer with TRUST_PROXY=false cannot confirm HTTPS
        const directUnencryptedHostPolicy = resolvePreviewIframePolicy({
          headers: {
            host: PREVIEW_HOST,
            'x-forwarded-proto': 'https',
          },
          socket: { remoteAddress: '203.0.113.42', encrypted: false },
          app,
        });
        assert.equal(directUnencryptedHostPolicy.allowPreviewIframe, false);
      });

      // 2. TRUST_PROXY=1 (production default): Express evaluates hop-count (hopIndex < 1), NOT peer IP/CIDR.
      //    This means hop 0 trusts any immediate socket peer (including non-loopback IPs) unless blocked at Cloud Run/LB ingress.
      process.env.TRUST_PROXY = '1';
      await withTempAppServer(repo, async (_baseUrl, app) => {
        const trustProxyFn = app.get('trust proxy fn');
        assert.equal(app.get('trust proxy'), 1);
        assert.equal(trustProxyFn('127.0.0.1', 0), true);
        assert.equal(trustProxyFn('203.0.113.42', 0), true);
        assert.equal(trustProxyFn('203.0.113.42', 1), false);

        // Missing socket.remoteAddress fails closed even under TRUST_PROXY=1
        const missingPeerIpPolicy = resolvePreviewIframePolicy({
          headers: {
            host: '127.0.0.1:3000',
            'x-forwarded-host': PREVIEW_HOST,
            'x-forwarded-proto': 'https',
          },
          socket: { remoteAddress: '' },
          app,
        });
        assert.equal(missingPeerIpPolicy.allowPreviewIframe, false);

        // Trusted hop 0 from immediate proxy with verified HTTPS opens preview, while missing/http proto is denied
        const hop0HttpsPolicy = resolvePreviewIframePolicy({
          headers: {
            host: '127.0.0.1:3000',
            'x-forwarded-host': PREVIEW_HOST,
            'x-forwarded-proto': 'https',
          },
          socket: { remoteAddress: '127.0.0.1' },
          app,
        });
        assert.equal(hop0HttpsPolicy.allowPreviewIframe, true);

        const hop0MissingProtoPolicy = resolvePreviewIframePolicy({
          headers: {
            host: '127.0.0.1:3000',
            'x-forwarded-host': PREVIEW_HOST,
          },
          socket: { remoteAddress: '203.0.113.42' },
          app,
        });
        assert.equal(hop0MissingProtoPolicy.allowPreviewIframe, false);
      });

      // 3. TRUST_PROXY=loopback: Express evaluates IP/CIDR — trusts loopback peers, rejects external untrusted peers
      process.env.TRUST_PROXY = 'loopback';
      await withTempAppServer(repo, async (_baseUrl, app) => {
        const trustProxyFn = app.get('trust proxy fn');
        assert.equal(app.get('trust proxy'), 'loopback');
        assert.equal(trustProxyFn('127.0.0.1', 0), true);
        assert.equal(trustProxyFn('::1', 0), true);
        assert.equal(trustProxyFn('203.0.113.42', 0), false);

        const loopbackHttpsPolicy = resolvePreviewIframePolicy({
          headers: {
            host: '127.0.0.1:3000',
            'x-forwarded-host': PREVIEW_HOST,
            'x-forwarded-proto': 'https',
          },
          socket: { remoteAddress: '127.0.0.1' },
          app,
        });
        assert.equal(loopbackHttpsPolicy.allowPreviewIframe, true);

        // Untrusted external peer cannot use X-Forwarded-Host or spoofed Host over unencrypted socket
        const untrustedExternalPolicy = resolvePreviewIframePolicy({
          headers: {
            host: PREVIEW_HOST,
            'x-forwarded-host': PREVIEW_HOST,
            'x-forwarded-proto': 'https',
          },
          socket: { remoteAddress: '203.0.113.42', encrypted: false },
          app,
        });
        assert.equal(untrustedExternalPolicy.allowPreviewIframe, false);
      });

      // 4. app.set('trust proxy', true): wildcard proxy trust rejected regardless of peer IP
      process.env.TRUST_PROXY = '1';
      await withTempAppServer(repo, async (_baseUrl, app) => {
        app.set('trust proxy', true);
        const trustProxyFn = app.get('trust proxy fn');
        assert.equal(trustProxyFn('203.0.113.42', 0), true);

        for (const peerIp of ['127.0.0.1', '203.0.113.42']) {
          const policy = resolvePreviewIframePolicy({
            headers: {
              host: PREVIEW_HOST,
              'x-forwarded-host': PREVIEW_HOST,
              'x-forwarded-proto': 'https',
            },
            socket: { remoteAddress: peerIp, encrypted: false },
            app,
          });
          assert.equal(policy.allowPreviewIframe, false);
        }
      });
    });
  });

  describe('B. Health Diagnostics Authentication & Authorization (GET /api/health/diagnostics)', () => {
    const OPS_SECRET = 'sec_ops_diagnostics_valid_secret_min_32_chars';
    const REVIEWER_SECRET = 'sec_reviewer_service_secret_min_32_chars';

    test('Enforces 401/403/200 across unauthenticated, ops tokens, expired sessions, workspace owners, revoked/unauthorized reviewers, and authorized reviewers', async () => {
      process.env.NODE_ENV = 'test';
      process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET = OPS_SECRET;
      process.env.AIXSHOP_PLATFORM_REVIEWER_SECRET = REVIEWER_SECRET;
      delete process.env.AIXSHOP_PLATFORM_REVIEWER_REVOKED_KEY_IDS;

      const repo = new MemoryRepository(false);
      await withTempAppServer(repo, async (baseUrl) => {
        // 1. Unauthenticated -> 401
        const unauthRes = await fetch(`${baseUrl}/api/health/diagnostics`);
        assert.equal(unauthRes.status, 401);
        assert.equal(unauthRes.headers.get('cache-control'), 'no-store');

        // 2. Invalid Ops Token (header & bearer) -> 401
        const badHeaderRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { 'X-AIXSHOP-Ops-Token': 'wrong-ops-token' },
        });
        assert.equal(badHeaderRes.status, 401);

        const badBearerRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { Authorization: 'Bearer wrong-ops-token' },
        });
        assert.equal(badBearerRes.status, 401);

        // 3. Valid Ops Token (X-AIXSHOP-Ops-Token & Bearer) -> 200
        const validOpsHeader = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { 'X-AIXSHOP-Ops-Token': OPS_SECRET },
        });
        assert.equal(validOpsHeader.status, 200);
        assert.equal(validOpsHeader.headers.get('cache-control'), 'no-store');
        const opsJson = await validOpsHeader.json();
        assert.equal(opsJson.probe, 'diagnostics');
        assert.equal(opsJson.database.connected, true);

        const validOpsBearer = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { Authorization: `Bearer ${OPS_SECRET}` },
        });
        assert.equal(validOpsBearer.status, 200);

        // 4. Register ordinary workspace owner -> 403
        const regRes = await fetch(`${baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'ordinary-owner@example.com',
            password: 'StrongPassword123!',
            fullName: 'Ordinary Owner',
            workspaceName: 'Ordinary Shop',
          }),
        });
        assert.equal(regRes.status, 201);
        const ownerCookie = extractCookie(regRes);
        const regBody = await regRes.json();
        const userId = regBody.user.id;

        const ownerRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { Cookie: `aixshop_session=${ownerCookie}` },
        });
        assert.equal(ownerRes.status, 403);
        const ownerJson = await ownerRes.json();
        assert.equal(ownerJson.code, 'FORBIDDEN_OPS_DIAGNOSTICS_REQUIRED');
        assert.equal(ownerJson.database, undefined);

        // 5. Expired session -> 401 (both cookie and X-AIXSHOP-Reviewer-Session)
        const expiredRawToken = crypto.randomBytes(24).toString('hex');
        await repo.createSession({
          id: 'sess_expired_diag',
          userId,
          activeWorkspaceId: regBody.workspace.id,
          sessionTokenHash: hashSessionToken(expiredRawToken),
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        });
        const expiredCookieRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { Cookie: `aixshop_session=${expiredRawToken}` },
        });
        assert.equal(expiredCookieRes.status, 401);

        const expiredReviewerHeaderRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { 'X-AIXSHOP-Reviewer-Session': expiredRawToken },
        });
        assert.equal(expiredReviewerHeaderRes.status, 401);

        // 6. Unauthorized reviewer (missing required diagnostics/read/review scope) -> 403
        await repo.setPlatformReviewerGrant({
          userId,
          platformRole: 'platform_reviewer',
          scopes: ['evidence:external_verify'],
        });
        const unauthScopeRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { Cookie: `aixshop_session=${ownerCookie}` },
        });
        assert.equal(unauthScopeRes.status, 403);
        const unauthScopeJson = await unauthScopeRes.json();
        assert.equal(unauthScopeJson.code, 'FORBIDDEN_INSUFFICIENT_REVIEWER_SCOPE');

        // 7. Revoked reviewer -> 403 (human grant AND reviewer service header)
        await repo.setPlatformReviewerGrant({
          userId,
          platformRole: 'platform_reviewer',
          scopes: ['evidence:read'],
          revokedAt: new Date().toISOString(),
        });
        const revokedCookieRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { Cookie: `aixshop_session=${ownerCookie}` },
        });
        assert.equal(revokedCookieRes.status, 403);
        assert.equal((await revokedCookieRes.json()).code, 'FORBIDDEN_REVIEWER_REVOKED');

        const revokedHeaderRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { 'X-AIXSHOP-Reviewer-Session': ownerCookie },
        });
        assert.equal(revokedHeaderRes.status, 403);
        assert.equal((await revokedHeaderRes.json()).code, 'FORBIDDEN_REVIEWER_REVOKED');

        // 8. Authorized platform reviewer -> 200 (human session grant + service reviewer token)
        await repo.setPlatformReviewerGrant({
          userId,
          platformRole: 'platform_reviewer',
          scopes: ['evidence:read'],
          revokedAt: null,
        });
        const authReviewerRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { Cookie: `aixshop_session=${ownerCookie}` },
        });
        assert.equal(authReviewerRes.status, 200);
        const authReviewerJson = await authReviewerRes.json();
        assert.equal(authReviewerJson.status, 'ok');
        assert.ok(authReviewerJson.config);

        const svcReviewerRes = await fetch(`${baseUrl}/api/health/diagnostics`, {
          headers: { 'X-AIXSHOP-Reviewer-Token': REVIEWER_SECRET },
        });
        assert.equal(svcReviewerRes.status, 200);
      });
    });
  });

  describe('C. Public Health Endpoints Non-Disclosure, Cache-Control & Liveness vs Readiness', () => {
    test('Public /api/health, /api/health/live, /api/health/ready set Cache-Control: no-store, differentiate liveness/readiness, and hide all internal details & stack traces', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_URL = 'MY_APP_URL';
      process.env.DATABASE_URL = 'postgresql://prodadmin:UltraSecretPgPass123@10.0.0.5:5432/aixshop';

      const baseRepo = new MemoryRepository(false);
      const faultRepo: any = Object.create(baseRepo);
      faultRepo.getBackendType = () => 'postgres';
      faultRepo.ping = async () => true;
      faultRepo.checkSchemaReadiness = async () => {
        const err = new Error(
          'connect ECONNREFUSED 10.0.0.5:5432 postgres://prodadmin:UltraSecretPgPass123@10.0.0.5:5432/aixshop sk_live_fake_leak'
        );
        err.stack = 'Error: stack trace\n    at checkSchemaReadiness (/app/src/server/db/postgresRepository.ts:243:11)';
        throw err;
      };

      await withTempAppServer(faultRepo, async (baseUrl) => {
        // Liveness remains 200 even when DB readiness throws and production config is incomplete
        for (const livePath of ['/api/health/live', '/api/health?probe=live']) {
          const liveRes = await fetch(`${baseUrl}${livePath}`);
          assert.equal(liveRes.status, 200);
          assert.equal(liveRes.headers.get('cache-control'), 'no-store');
          const raw = await liveRes.text();
          assert.doesNotMatch(
            raw,
            /UltraSecretPgPass123|sk_live_fake_leak|10\.0\.0\.5|stack trace|postgresRepository\.ts|APP_URL|STRIPE_|DATABASE_URL/i
          );
          const json = JSON.parse(raw);
          assert.deepEqual(
            Object.keys(json).sort(),
            ['probe', 'requestId', 'service', 'status', 'timestamp', 'version']
          );
          assert.equal(json.status, 'ok');
          assert.equal(json.probe, 'liveness');
          assert.equal(json.uptime, undefined);
          assert.equal(json.database, undefined);
          assert.equal(json.config, undefined);
          assert.equal(json.monitoring, undefined);
          assert.equal(json.authRateLimiter, undefined);
          assert.equal(json.stack, undefined);
        }

        // Readiness returns 503 with minimal payload only — zero internal error, stack trace, DB host, config, or rate limiter fields
        for (const readyPath of ['/api/health/ready', '/api/health']) {
          const readyRes = await fetch(`${baseUrl}${readyPath}`);
          assert.equal(readyRes.status, 503);
          assert.equal(readyRes.headers.get('cache-control'), 'no-store');
          const raw = await readyRes.text();
          assert.doesNotMatch(
            raw,
            /UltraSecretPgPass123|sk_live_fake_leak|10\.0\.0\.5|ECONNREFUSED|stack trace|postgresRepository\.ts|missingOrInvalid|APP_URL|STRIPE_|DATABASE_URL/i
          );
          const json = JSON.parse(raw);
          assert.deepEqual(
            Object.keys(json).sort(),
            ['probe', 'requestId', 'service', 'status', 'timestamp', 'version']
          );
          assert.equal(json.status, 'unavailable');
          assert.equal(json.probe, 'readiness');
          assert.equal(json.database, undefined);
          assert.equal(json.config, undefined);
          assert.equal(json.monitoring, undefined);
          assert.equal(json.authRateLimiter, undefined);
          assert.equal(json.error, undefined);
          assert.equal(json.reason, undefined);
          assert.equal(json.stack, undefined);
        }
      });
    });
  });
});
