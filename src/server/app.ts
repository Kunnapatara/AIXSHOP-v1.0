import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'path';
import express, { Express } from 'express';
import cookieParser from 'cookie-parser';
import { DatabaseRepository } from './db/repository';
import { getDatabaseRepository } from './db/index';
import { createAuthRoutes } from './routes/authRoutes';
import { createCatalogRoutes } from './routes/catalogRoutes';
import { createStoreRoutes } from './routes/storeRoutes';
import { createBillingRoutes } from './routes/billingRoutes';
import { createAuditRoutes } from './routes/auditRoutes';
import { createShopifyRoutes } from './routes/shopifyRoutes';
import { createShopifyStorefrontRoutes } from './routes/shopifyStorefrontRoutes';
import { createDiscoveryRoutes } from './routes/discoveryRoutes';
import { createBusinessProfileRoutes } from './routes/businessProfileRoutes';
import { createFeedRoutes } from './routes/feedRoutes';
import { createVisibilityRoutes } from './routes/visibilityRoutes';
import { createIntelligenceRoutes, IntelligenceRoutesOptions } from './routes/intelligenceRoutes';
import { createWebMcpRoutes, WebMcpRoutesOptions } from './routes/webmcpRoutes';
import { createProtectionRoutes } from './routes/protectionRoutes';
import { VerifyDomainChallengeOptions } from './services/domainVerificationService';
import { csrfProtection, getAuthRateLimiterDiagnostics } from './middleware/auth';
import {
  parseTrustProxySetting,
  validateProductionAppUrl,
  validateProductionConfig,
} from './config/productionConfig';
import {
  authenticateReviewerPrincipal,
  constantTimeSecretDigestMatch,
} from './security/reviewerAuth';
import { hashSessionToken } from './security/tokens';
import { ExternalRegistryProviderAdapter } from './services/externalRegistryService';
import {
  createRequestCorrelationMiddleware,
  defaultOpsAlertService,
  getMonitoringDiagnostics,
  redactMonitoringText,
  structuredLog,
} from './services/monitoringService';
import {
  buildRobotsTxt,
  buildSitemapXml,
  buildUnavailableSitemapXml,
  resolveCanonicalOrigin,
} from './seo/seoFoundation';

const AI_STUDIO_PREVIEW_HOSTNAME_RE = /^ais-(dev|pre)-[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/i;

function decodeUriPathIteratively(rawPath: string, maxPasses = 3): string {
  let current = rawPath;
  for (let i = 0; i < maxPasses; i++) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

function extractStrictHostname(rawHostHeader: string | string[] | undefined): string | null {
  if (typeof rawHostHeader !== 'string') return null;
  const trimmed = rawHostHeader.trim();
  if (!trimmed || trimmed.includes(',') || /[\s\\/@?#]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    const expectedHost = parsed.port ? `${hostname}:${parsed.port}` : hostname;
    if (expectedHost !== trimmed.toLowerCase()) {
      return null;
    }
    return hostname;
  } catch {
    return null;
  }
}

function isImmediateProxyPeerTrusted(
  req: Pick<express.Request, 'headers' | 'app'> & { socket?: { remoteAddress?: string } }
): boolean {
  const trustProxy = req.app?.get?.('trust proxy');
  if (
    trustProxy === undefined ||
    trustProxy === null ||
    trustProxy === false ||
    trustProxy === 0 ||
    trustProxy === '0' ||
    trustProxy === 'false' ||
    trustProxy === true
  ) {
    return false;
  }

  const trustProxyFn = req.app?.get?.('trust proxy fn');
  const peerIp = String(req.socket?.remoteAddress || '').trim();
  if (typeof trustProxyFn === 'function') {
    if (!peerIp) return false;
    return Boolean(trustProxyFn(peerIp, 0));
  }

  return false;
}

function isVerifiedHttpsForwardedProto(rawProto: string | string[] | undefined): boolean {
  if (rawProto === undefined) {
    return false;
  }

  const values = Array.isArray(rawProto) ? rawProto : [rawProto];
  if (values.length === 0) {
    return false;
  }

  const segments: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      return false;
    }
    for (const part of value.split(',')) {
      segments.push(part.trim().toLowerCase());
    }
  }

  return segments.length > 0 && segments.every((segment) => segment === 'https');
}

export function resolvePreviewIframePolicy(
  req: Pick<express.Request, 'headers' | 'app'> & { socket?: { remoteAddress?: string; encrypted?: boolean } }
): {
  isProdEnv: boolean;
  allowPreviewIframe: boolean;
} {
  const isProdEnv = process.env.NODE_ENV === 'production';
  const explicitOverride = process.env.ALLOW_AISTUDIO_PREVIEW_IFRAME?.trim().toLowerCase();

  if (explicitOverride === 'false') {
    return { isProdEnv, allowPreviewIframe: false };
  }

  if (!isProdEnv) {
    return { isProdEnv, allowPreviewIframe: true };
  }

  // Production defaults strictly to framing disabled unless an authentic AI Studio preview runtime
  // matches a valid HTTPS ais-(dev|pre)-*.run.app APP_URL and verified request host.
  const appUrlCheck = validateProductionAppUrl(process.env.APP_URL, { allowHttpLocal: false });
  if (!appUrlCheck.valid || !appUrlCheck.normalizedUrl) {
    return { isProdEnv, allowPreviewIframe: false };
  }

  let configuredHostname = '';
  try {
    configuredHostname = new URL(appUrlCheck.normalizedUrl).hostname.toLowerCase();
  } catch {
    return { isProdEnv, allowPreviewIframe: false };
  }

  if (!AI_STUDIO_PREVIEW_HOSTNAME_RE.test(configuredHostname)) {
    return { isProdEnv, allowPreviewIframe: false };
  }

  const isProxyTrusted = isImmediateProxyPeerTrusted(req);
  if (isProxyTrusted) {
    if (!isVerifiedHttpsForwardedProto(req.headers['x-forwarded-proto'])) {
      return { isProdEnv, allowPreviewIframe: false };
    }
  } else if (!req.socket?.encrypted) {
    return { isProdEnv, allowPreviewIframe: false };
  }

  const requestHostname =
    isProxyTrusted && req.headers['x-forwarded-host'] !== undefined
      ? extractStrictHostname(req.headers['x-forwarded-host'])
      : extractStrictHostname(req.headers.host);

  if (!requestHostname || requestHostname !== configuredHostname) {
    return { isProdEnv, allowPreviewIframe: false };
  }

  const hasAiStudioRuntimeContext =
    Boolean(process.env.APPLET_ID?.trim()) && Boolean(process.env.K_SERVICE?.trim());

  if (explicitOverride === 'true' || hasAiStudioRuntimeContext) {
    return { isProdEnv, allowPreviewIframe: true };
  }

  return { isProdEnv, allowPreviewIframe: false };
}

/**
 * Blocks public HTTP access to unreferenced internal AI Studio prompt/attachment artifacts
 * under /assets/aistudio/* before dev Vite middleware or production static/SPA handlers run.
 * Does not mutate or delete any files on disk.
 */
export function blockInternalPromptArtifactsMiddleware(req: any, res: any, next: any) {
  const rawPath = String(req.path || req.originalUrl?.split('?')[0] || '');
  const decodedPath = decodeUriPathIteratively(rawPath, 3);
  const normalized = path.posix.normalize(decodedPath.replace(/\\/g, '/'));
  if (
    /^\/+assets\/aistudio(\/|$)/i.test(normalized) ||
    /\/Paste_November_/i.test(normalized) ||
    /\/Allbirds_Shopify_products_/i.test(normalized) ||
    /\/image_cf1e2776\.png$/i.test(normalized)
  ) {
    return res.status(404).json({
      error: 'Not found',
      code: 'RESOURCE_NOT_FOUND',
    });
  }
  return next();
}

export interface CreateAppOptions {
  externalRegistryProvider?: ExternalRegistryProviderAdapter;
  intelligenceOptions?: IntelligenceRoutesOptions;
  domainVerificationOptions?: VerifyDomainChallengeOptions;
  webmcpOptions?: WebMcpRoutesOptions;
}

export function createApp(
  customRepo?: DatabaseRepository,
  options: CreateAppOptions = {}
): Express {
  const app = express();
  const repo = customRepo || getDatabaseRepository();

  const proxyConfig = parseTrustProxySetting();
  app.set('trust proxy', proxyConfig.value);

  app.use(createRequestCorrelationMiddleware());

  app.use((req, res, next) => {
    const { isProdEnv, allowPreviewIframe } = resolvePreviewIframePolicy(req);

    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!allowPreviewIframe) {
      res.setHeader('X-Frame-Options', 'DENY');
    }
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    if (isProdEnv) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    const scriptSrc = isProdEnv
      ? "script-src 'self'"
      : "script-src 'self' 'unsafe-inline' 'unsafe-eval'";
    const connectSrc = isProdEnv
      ? "connect-src 'self' https://checkout.stripe.com https://billing.stripe.com"
      : "connect-src 'self' ws: wss: https://checkout.stripe.com https://billing.stripe.com";
    const frameAncestors = allowPreviewIframe
      ? "frame-ancestors 'self' https://aistudio.google.com https://*.aistudio.google.com"
      : "frame-ancestors 'none'";
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        scriptSrc,
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data: blob: https:",
        connectSrc,
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self' https://checkout.stripe.com https://billing.stripe.com",
        frameAncestors,
      ].join('; ')
    );
    next();
  });

  app.use(blockInternalPromptArtifactsMiddleware);

  // SEO & Brand Assets (served directly in both API/test apps and full server mode)
  app.get('/robots.txt', (req, res) => {
    const localPort = typeof req.socket?.localPort === 'number' ? req.socket.localPort : undefined;
    const canonical = resolveCanonicalOrigin({ localPort });
    if (!canonical.available) {
      res.setHeader('Cache-Control', 'no-store');
    }
    const body = buildRobotsTxt({
      origin: canonical.available ? canonical.origin : null,
      additionalDisallowPaths: ['/assets/aistudio/'],
    });
    res.status(200).type('text/plain; charset=utf-8').send(body);
  });

  app.get('/sitemap.xml', (req, res) => {
    const localPort = typeof req.socket?.localPort === 'number' ? req.socket.localPort : undefined;
    const canonical = resolveCanonicalOrigin({ localPort });
    if (!canonical.available || !canonical.origin) {
      return res
        .status(503)
        .set('Cache-Control', 'no-store')
        .type('application/xml; charset=utf-8')
        .send(buildUnavailableSitemapXml());
    }
    return res
      .status(200)
      .type('application/xml; charset=utf-8')
      .send(buildSitemapXml(canonical.origin));
  });

  app.get('/og-card.png', (_req, res) => {
    const publicOgPath = path.resolve(process.cwd(), 'public', 'og-card.png');
    if (fs.existsSync(publicOgPath)) {
      return res.status(200).type('image/png').sendFile(publicOgPath);
    }
    const distOgPath = path.resolve(process.cwd(), 'dist', 'og-card.png');
    if (fs.existsSync(distOgPath)) {
      return res.status(200).type('image/png').sendFile(distOgPath);
    }
    return res.status(404).json({ error: 'Resource not found', code: 'RESOURCE_NOT_FOUND' });
  });

  app.get('/favicon.svg', (_req, res) => {
    const faviconPath = path.resolve(process.cwd(), 'public', 'favicon.svg');
    if (fs.existsSync(faviconPath)) {
      return res.status(200).type('image/svg+xml; charset=utf-8').sendFile(faviconPath);
    }
    return res
      .status(200)
      .type('image/svg+xml; charset=utf-8')
      .send(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#EA580C"/></svg>'
      );
  });

  // Narrowly scoped raw-body capture for billing and Shopify webhook routes
  // Scoped JSON body size limits: 256kb default, 5mb for /api/catalog, 2mb for /api/visibility/upload
  const RAW_WEBHOOK_PATHS = new Set([
    '/api/billing/webhook',
    '/api/shopify/webhooks',
    '/api/shopify/webhooks/customers/data_request',
    '/api/shopify/webhooks/customers/redact',
    '/api/shopify/webhooks/shop/redact',
  ]);

  app.use((req, res, next) => {
    const reqPath = req.path || req.originalUrl?.split('?')[0] || '';
    const isWebhook = RAW_WEBHOOK_PATHS.has(reqPath);

    if (isWebhook) {
      return express.raw({ type: '*/*', limit: '5mb' })(req, res, (err) => {
        if (err) return next(err);
        (req as any).rawBody = req.body;
        next();
      });
    }

    const jsonLimit =
      reqPath.startsWith('/api/catalog')
        ? '5mb'
        : reqPath.startsWith('/api/visibility/upload')
        ? '2mb'
        : '256kb';

    return express.json({ limit: jsonLimit })(req, res, next);
  });
  app.use(cookieParser());
  app.use(csrfProtection);

  const DB_TIMEOUT_MS = 3000;

  function withTimeout<T>(promise: Promise<T>, timeoutMs: number, errorMessage: string): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(errorMessage)), timeoutMs);
    });

    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    });
  }

  async function checkReadiness(r: DatabaseRepository): Promise<{
    connected: boolean;
    schemaReady: boolean;
    reason?: string;
  }> {
    try {
      // Live connectivity check with timeout and timer cleanup
      const isConnected = await withTimeout(
        r.ping(),
        DB_TIMEOUT_MS,
        'Database connectivity check timed out'
      );

      if (!isConnected) {
        return { connected: false, schemaReady: false, reason: 'Database connection unreachable' };
      }

      // Live schema readiness check with timeout and timer cleanup
      const schemaResult = await withTimeout(
        r.checkSchemaReadiness(),
        DB_TIMEOUT_MS,
        'Schema readiness check timed out'
      );

      if (!schemaResult.isReady) {
        return {
          connected: true,
          schemaReady: false,
          reason: redactMonitoringText(
            schemaResult.error || 'Database schema incomplete or migrations pending'
          ),
        };
      }

      return { connected: true, schemaReady: true };
    } catch (err: any) {
      return {
        connected: false,
        schemaReady: false,
        reason: redactMonitoringText(err?.message || 'Database check failed'),
      };
    }
  }

  type HealthDiagnosticsAuthResult =
    | { authorized: true; principalId: string; authMethod: string }
    | { authorized: false; status: 401 | 403; code: string; error: string };

  async function authorizeHealthDiagnosticsRequest(
    r: DatabaseRepository,
    req: express.Request
  ): Promise<HealthDiagnosticsAuthResult> {
    const opsSecret = process.env.AIXSHOP_OPS_DIAGNOSTICS_SECRET?.trim() || '';
    const opsDigest = opsSecret.length >= 32 ? crypto.createHash('sha256').update(opsSecret, 'utf8').digest() : null;

    const providedOpsToken = String(req.headers['x-aixshop-ops-token'] || '').trim();
    if (providedOpsToken) {
      if (opsDigest && constantTimeSecretDigestMatch(opsDigest, providedOpsToken)) {
        return {
          authorized: true,
          principalId: 'ops:diagnostics-secret',
          authMethod: 'ops_token',
        };
      }
      return {
        authorized: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: invalid or unconfigured ops diagnostics token.',
      };
    }

    const hasReviewerHeaders = Boolean(
      String(req.headers['x-aixshop-reviewer-token'] || '').trim() ||
        String(req.headers['x-aixshop-reviewer-session'] || '').trim()
    );
    if (hasReviewerHeaders) {
      let reviewerRes = await authenticateReviewerPrincipal(r, req, {
        requiredScope: 'evidence:read',
      });
      if (!reviewerRes.authorized && reviewerRes.errorCode === 'FORBIDDEN_INSUFFICIENT_REVIEWER_SCOPE') {
        reviewerRes = await authenticateReviewerPrincipal(r, req, {
          requiredScope: 'evidence:review',
        });
      }
      if (reviewerRes.authorized && reviewerRes.principal) {
        return {
          authorized: true,
          principalId: reviewerRes.principal.reviewerId,
          authMethod: reviewerRes.principal.authMethod,
        };
      }
      if (
        reviewerRes.errorCode === 'FORBIDDEN_REVIEWER_REVOKED' ||
        reviewerRes.errorCode === 'FORBIDDEN_REVIEWER_EXPIRED' ||
        reviewerRes.errorCode === 'FORBIDDEN_INSUFFICIENT_REVIEWER_SCOPE'
      ) {
        return {
          authorized: false,
          status: 403,
          code: reviewerRes.errorCode,
          error: reviewerRes.errorMessage || 'Forbidden: insufficient diagnostics authorization.',
        };
      }
      return {
        authorized: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: invalid reviewer credential for diagnostics.',
      };
    }

    const authHeader = req.headers.authorization;
    const bearerToken =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7).trim()
        : '';

    if (bearerToken && opsDigest && constantTimeSecretDigestMatch(opsDigest, bearerToken)) {
      return {
        authorized: true,
        principalId: 'ops:diagnostics-secret',
        authMethod: 'ops_bearer_token',
      };
    }

    const sessionToken =
      (typeof (req as any).cookies?.aixshop_session === 'string' && (req as any).cookies.aixshop_session.trim()) ||
      bearerToken;

    if (!sessionToken) {
      return {
        authorized: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Authentication required to access operational health diagnostics.',
      };
    }

    const session = await r.getSessionByTokenHash(hashSessionToken(sessionToken));
    const expiresAtMs = session ? new Date(session.expiresAt).getTime() : NaN;
    if (!session || Number.isNaN(expiresAtMs) || expiresAtMs <= Date.now()) {
      return {
        authorized: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Authentication required: invalid or expired session.',
      };
    }

    const user = await r.getUserById(session.userId);
    if (!user) {
      return {
        authorized: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Authentication required: account not found.',
      };
    }

    const grant = await r.getPlatformReviewerGrant(user.id);
    const envAllowList = (process.env.AIXSHOP_PLATFORM_REVIEWER_USER_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const isEnvGranted = envAllowList.includes(user.id);
    const isDbGranted = grant?.platformRole === 'platform_reviewer';

    if (!isDbGranted && !isEnvGranted) {
      return {
        authorized: false,
        status: 403,
        code: 'FORBIDDEN_OPS_DIAGNOSTICS_REQUIRED',
        error: 'Forbidden: platform operator authorization is required for operational health diagnostics.',
      };
    }

    if (grant?.revokedAt) {
      return {
        authorized: false,
        status: 403,
        code: 'FORBIDDEN_REVIEWER_REVOKED',
        error: 'Forbidden: operator authorization has been revoked.',
      };
    }

    const scopes =
      grant?.scopes && grant.scopes.length > 0
        ? grant.scopes
        : isEnvGranted
        ? ['evidence:review', 'evidence:external_verify']
        : [];

    const hasDiagScope =
      scopes.includes('*') ||
      scopes.includes('ops:diagnostics') ||
      scopes.includes('evidence:read') ||
      scopes.includes('evidence:review');

    if (!hasDiagScope) {
      return {
        authorized: false,
        status: 403,
        code: 'FORBIDDEN_INSUFFICIENT_REVIEWER_SCOPE',
        error: 'Forbidden: operator account lacks required diagnostics scope.',
      };
    }

    return {
      authorized: true,
      principalId: `user:${user.id}`,
      authMethod: 'operator_session',
    };
  }

  // 1. Dedicated Liveness probe (public minimal response only)
  app.get('/api/health/live', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      status: 'ok',
      probe: 'liveness',
      service: 'AIXSHOP Commerce Intel API',
      version: '1.0.0',
      requestId: (req as any).requestId,
      timestamp: new Date().toISOString(),
    });
  });

  // 2. Dedicated Readiness probe (public minimal response only; preserves 200/503 + internal ops alerting)
  app.get('/api/health/ready', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const readiness = await checkReadiness(repo);
    const configValidation = validateProductionConfig();
    const isProd = process.env.NODE_ENV === 'production';
    const configReady = isProd ? configValidation.valid : true;
    const isReady = readiness.connected && readiness.schemaReady && configReady;

    if (!isReady) {
      void defaultOpsAlertService.sendAlert({
        severity: 'critical',
        alertKey: 'health_readiness_degraded',
        title: 'AIXSHOP Readiness Probe Degraded (HTTP 503)',
        summary: readiness.reason || 'Database or production config readiness check failed',
        requestId: (req as any).requestId,
        details: {
          connected: readiness.connected,
          schemaReady: readiness.schemaReady,
          configReady,
        },
      });
    }

    res.status(isReady ? 200 : 503).json({
      status: isReady ? 'ok' : 'unavailable',
      probe: 'readiness',
      service: 'AIXSHOP Commerce Intel API',
      version: '1.0.0',
      requestId: (req as any).requestId,
      timestamp: new Date().toISOString(),
    });
  });

  // 3. Authenticated & Authorized Internal/Operator Health Diagnostics endpoint
  app.get('/api/health/diagnostics', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const authResult = await authorizeHealthDiagnosticsRequest(repo, req);
    if (!authResult.authorized) {
      return res.status(authResult.status).json({
        error: authResult.error,
        code: authResult.code,
        requestId: (req as any).requestId,
      });
    }

    const readiness = await checkReadiness(repo);
    const configValidation = validateProductionConfig();
    const isProd = process.env.NODE_ENV === 'production';
    const configReady = isProd ? configValidation.valid : true;
    const isReady = readiness.connected && readiness.schemaReady && configReady;

    return res.status(200).json({
      status: isReady ? 'ok' : 'unavailable',
      probe: 'diagnostics',
      ready: isReady,
      service: 'AIXSHOP Commerce Intel API',
      version: '1.0.0',
      uptime: process.uptime(),
      requestId: (req as any).requestId,
      database: {
        backend: repo.getBackendType(),
        connected: readiness.connected,
        schemaReady: readiness.schemaReady,
        ...(readiness.reason ? { reason: readiness.reason } : {}),
      },
      config: {
        valid: configValidation.valid,
        environment: configValidation.environment,
        ...(configValidation.missingOrInvalid.length > 0
          ? { missingOrInvalid: configValidation.missingOrInvalid }
          : {}),
      },
      authRateLimiter: getAuthRateLimiterDiagnostics(),
      monitoring: getMonitoringDiagnostics(),
      timestamp: new Date().toISOString(),
    });
  });

  // 4. Main Health check endpoint (public minimal response only)
  app.get('/api/health', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.query.probe === 'live' || req.query.probe === 'liveness') {
      return res.status(200).json({
        status: 'ok',
        probe: 'liveness',
        service: 'AIXSHOP Commerce Intel API',
        version: '1.0.0',
        requestId: (req as any).requestId,
        timestamp: new Date().toISOString(),
      });
    }

    const readiness = await checkReadiness(repo);
    const configValidation = validateProductionConfig();
    const isProd = process.env.NODE_ENV === 'production';
    const configReady = isProd ? configValidation.valid : true;
    const isReady = readiness.connected && readiness.schemaReady && configReady;

    return res.status(isReady ? 200 : 503).json({
      status: isReady ? 'ok' : 'unavailable',
      probe: 'readiness',
      service: 'AIXSHOP Commerce Intel API',
      version: '1.0.0',
      requestId: (req as any).requestId,
      timestamp: new Date().toISOString(),
    });
  });

  // Mount API routers
  app.use('/api/auth', createAuthRoutes(repo));
  app.use(
    '/api/catalog',
    createCatalogRoutes(repo, {
      externalRegistryProvider: options.externalRegistryProvider,
    })
  );
  app.use('/api/store', createStoreRoutes(repo));
  app.use('/api/billing', createBillingRoutes(repo));
  app.use('/api/audit', createAuditRoutes(repo));
  app.use('/api/shopify/storefront', createShopifyStorefrontRoutes(repo));
  app.use('/api/shopify', createShopifyRoutes(repo));
  app.use('/api/discovery', createDiscoveryRoutes(repo));
  app.use('/api/business-profile', createBusinessProfileRoutes(repo, options.domainVerificationOptions));
  app.use('/api/feed', createFeedRoutes(repo));
  app.use('/api/visibility', createVisibilityRoutes(repo));
  app.use('/api/intelligence', createIntelligenceRoutes(repo, options.intelligenceOptions));
  app.use('/api/webmcp', createWebMcpRoutes(repo, options.webmcpOptions));
  app.use('/api/protection', createProtectionRoutes(repo));

  // Explicit API 404 catch-all (prevents unknown /api/* paths from falling through to SPA index.html)
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: 'API endpoint not found',
      code: 'API_ROUTE_NOT_FOUND',
      path: String(req.originalUrl || req.path || '/api').split('?')[0],
      requestId: (req as any).requestId,
    });
  });

  // Global error handler
  app.use((err: any, req: any, res: any, next: any) => {
    const safeErrorMsg = redactMonitoringText(err?.message || err);
    const statusCode =
      typeof err.statusCode === 'number'
        ? err.statusCode
        : typeof err.status === 'number'
        ? err.status
        : 500;
    const requestId = req?.requestId;
    const reqPath = String(req?.originalUrl || req?.path || '/').split('?')[0];

    if (process.env.NODE_ENV !== 'test') {
      structuredLog('error', 'api_unhandled_error', {
        requestId,
        method: req?.method,
        path: reqPath,
        statusCode,
        error: safeErrorMsg,
      });
    } else {
      console.error('[AIXSHOP API Error]:', safeErrorMsg);
    }

    if (statusCode >= 500) {
      void defaultOpsAlertService.sendAlert({
        severity: 'error',
        alertKey: `api_5xx:${req?.method || 'UNKNOWN'}:${reqPath}`,
        title: `Unhandled API ${statusCode} on ${req?.method || 'UNKNOWN'} ${reqPath}`,
        summary: safeErrorMsg,
        requestId,
        workspaceId: req?.workspace?.id,
        details: { statusCode, path: reqPath, method: req?.method },
      });
    }

    if (res.headersSent) {
      return next(err);
    }
    if (err?.type === 'entity.too.large' || err?.statusCode === 413 || err?.status === 413) {
      return res.status(413).json({
        error: 'Request payload exceeds the maximum allowed size limit for this endpoint.',
        code: 'PAYLOAD_TOO_LARGE',
        requestId,
      });
    }
    res.status(statusCode).json({
      error: err.expose ? err.message : 'An unexpected server error occurred',
      code: err.code || 'INTERNAL_SERVER_ERROR',
      requestId,
    });
  });

  return app;
}
