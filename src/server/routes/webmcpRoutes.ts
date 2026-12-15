import { Router, Request, Response } from 'express';
import { DatabaseRepository } from '../db/repository';
import { createAuthMiddleware, createWorkspaceRateLimiter, requireRole } from '../middleware/auth';
import { AuthRequest } from '../types';
import { redactMonitoringText } from '../services/monitoringService';
import { WebMcpToolError } from '../../domain/webmcp/catalogTools';
import {
  getMerchantWebMcpStatus,
  resolveVerifiedStorefrontTenant,
  runPublicCheckPriceAvailability,
  runPublicCompareProducts,
  runPublicGetProductDetails,
  runPublicSearchProducts,
  updateMerchantWebMcpSettings,
  VerifiedStorefrontContext,
  WebMcpServiceOptions,
} from '../shopify/webmcpService';

export interface WebMcpRoutesOptions extends WebMcpServiceOptions {
  rateLimitMaxPerIp?: number;
  rateLimitMaxPerShop?: number;
  rateLimitWindowMs?: number;
}

function getClientIp(req: Request): string {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return String(ip).trim().slice(0, 128) || 'unknown';
}

function hasForbiddenClientTenantOverride(req: Request): boolean {
  const query = req.query || {};
  if (
    query.workspaceId !== undefined ||
    query.workspace_id !== undefined ||
    query.tenantId !== undefined ||
    query.tenant_id !== undefined
  ) {
    return true;
  }

  if (
    req.headers['x-tenant-id'] !== undefined ||
    req.headers['x-workspace-id'] !== undefined
  ) {
    return true;
  }

  return false;
}

function applyVerifiedPublicCorsHeaders(res: Response, verifiedOrigin: string): void {
  res.setHeader('Access-Control-Allow-Origin', verifiedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
  res.setHeader('Access-Control-Max-Age', '300');
}

export function createWebMcpRoutes(
  repo: DatabaseRepository,
  options: WebMcpRoutesOptions = {}
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(repo);
  const merchantLimiter = createWorkspaceRateLimiter(
    {
      keyPrefix: 'webmcp_merchant',
      maxAttempts: 30,
      windowMs: 60_000,
      message: 'WebMCP settings rate limit exceeded. Please retry shortly.',
    },
    repo
  );

  const windowMs = options.rateLimitWindowMs ?? 60_000;
  const maxPerIp = options.rateLimitMaxPerIp ?? 60;
  const maxPerShop = options.rateLimitMaxPerShop ?? 180;

  async function enforcePublicRateLimit(
    req: Request,
    res: Response,
    shopDomain: string
  ): Promise<boolean> {
    const ip = getClientIp(req);
    try {
      const [ipDecision, shopDecision] = await Promise.all([
        repo.consumeRateLimit(`webmcp_pub_ip:${ip}`, maxPerIp, windowMs),
        repo.consumeRateLimit(`webmcp_pub_shop:${shopDomain}`, maxPerShop, windowMs),
      ]);

      const blockedDecision = !ipDecision.allowed ? ipDecision : !shopDecision.allowed ? shopDecision : null;
      if (blockedDecision) {
        const retryAfterSec = Math.max(1, Math.ceil((blockedDecision.resetAt - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        res.status(429).json({
          error: 'WebMCP public storefront rate limit exceeded. Please retry shortly.',
          code: 'WEBMCP_RATE_LIMIT_EXCEEDED',
          retryAfterSeconds: retryAfterSec,
        });
        return false;
      }
      return true;
    } catch {
      res.status(503).json({
        error: 'Rate limiting service temporarily unavailable.',
        code: 'WEBMCP_RATE_LIMIT_UNAVAILABLE',
      });
      return false;
    }
  }

  async function resolveAndAuthorizePublicRequest(
    req: Request,
    res: Response
  ): Promise<VerifiedStorefrontContext | null> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');

    if (hasForbiddenClientTenantOverride(req)) {
      res.status(400).json({
        error: 'Client-supplied tenant or workspace identifiers are not permitted on public storefront endpoints.',
        code: 'CLIENT_TENANT_OVERRIDE_FORBIDDEN',
      });
      return null;
    }

    const rawShop = typeof req.query.shop === 'string' ? req.query.shop : '';
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';

    try {
      const ctx = await resolveVerifiedStorefrontTenant(repo, rawShop, rawOrigin, options);
      applyVerifiedPublicCorsHeaders(res, ctx.verifiedOrigin);
      const withinLimit = await enforcePublicRateLimit(req, res, ctx.shopDomain);
      if (!withinLimit) {
        return null;
      }

      return ctx;
    } catch (err: any) {
      if (err instanceof WebMcpToolError) {
        res.status(err.statusCode).json({
          error: err.message,
          code: err.code,
        });
        return null;
      }
      console.error('[AIXSHOP WebMCP Public Error]:', redactMonitoringText(err?.message || err));
      res.status(500).json({
        error: 'Failed to process WebMCP storefront request.',
        code: 'WEBMCP_PUBLIC_ERROR',
      });
      return null;
    }
  }

  // CORS Preflight for verified storefront origins only
  router.options('/public/*', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');

    const rawShop = typeof req.query.shop === 'string' ? req.query.shop : '';
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    try {
      const ctx = await resolveVerifiedStorefrontTenant(repo, rawShop, rawOrigin, options);
      applyVerifiedPublicCorsHeaders(res, ctx.verifiedOrigin);
      return res.status(204).end();
    } catch (err: any) {
      if (err instanceof WebMcpToolError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      return res.status(403).json({ error: 'CORS origin not authorized.', code: 'ORIGIN_NOT_AUTHORIZED' });
    }
  });

  // Strict Read-only Tool 1: search_products
  router.get('/public/products/search', async (req: Request, res: Response) => {
    const ctx = await resolveAndAuthorizePublicRequest(req, res);
    if (!ctx) return;

    try {
      const rawLimit =
        typeof req.query.limit === 'string' && req.query.limit.trim() !== ''
          ? Number(req.query.limit)
          : undefined;
      const result = await runPublicSearchProducts(repo, ctx, {
        query: req.query.query,
        category: req.query.category,
        brand: req.query.brand,
        limit: rawLimit,
      });
      return res.json(result);
    } catch (err: any) {
      if (err instanceof WebMcpToolError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      console.error('[AIXSHOP WebMCP search_products]:', redactMonitoringText(err?.message || err));
      return res.status(500).json({ error: 'Search unavailable.', code: 'WEBMCP_SEARCH_ERROR' });
    }
  });

  // Strict Read-only Tool 4: compare_products (mounted before :productRef wildcard)
  router.get('/public/products/compare', async (req: Request, res: Response) => {
    const ctx = await resolveAndAuthorizePublicRequest(req, res);
    if (!ctx) return;

    try {
      const rawProductIds = req.query.product_ids ?? req.query.productIds;
      const result = await runPublicCompareProducts(repo, ctx, rawProductIds);
      return res.json(result);
    } catch (err: any) {
      if (err instanceof WebMcpToolError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      console.error('[AIXSHOP WebMCP compare_products]:', redactMonitoringText(err?.message || err));
      return res.status(500).json({ error: 'Product comparison unavailable.', code: 'WEBMCP_COMPARE_ERROR' });
    }
  });

  // Strict Read-only Tool 3: check_price_availability
  router.get('/public/products/:productRef/availability', async (req: Request, res: Response) => {
    const ctx = await resolveAndAuthorizePublicRequest(req, res);
    if (!ctx) return;

    try {
      const variantRef = req.query.variant_id ?? req.query.variantId;
      const result = await runPublicCheckPriceAvailability(
        repo,
        ctx,
        req.params.productRef,
        variantRef
      );
      return res.json(result);
    } catch (err: any) {
      if (err instanceof WebMcpToolError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      console.error('[AIXSHOP WebMCP check_price_availability]:', redactMonitoringText(err?.message || err));
      return res.status(500).json({ error: 'Availability check unavailable.', code: 'WEBMCP_AVAILABILITY_ERROR' });
    }
  });

  // Strict Read-only Tool 2: get_product_details
  router.get('/public/products/:productRef', async (req: Request, res: Response) => {
    const ctx = await resolveAndAuthorizePublicRequest(req, res);
    if (!ctx) return;

    try {
      const result = await runPublicGetProductDetails(repo, ctx, req.params.productRef);
      return res.json(result);
    } catch (err: any) {
      if (err instanceof WebMcpToolError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      console.error('[AIXSHOP WebMCP get_product_details]:', redactMonitoringText(err?.message || err));
      return res.status(500).json({ error: 'Product details unavailable.', code: 'WEBMCP_DETAILS_ERROR' });
    }
  });

  // Reject any non-GET / non-OPTIONS mutation attempts on /public/*
  router.all('/public/*', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Allow', 'GET, OPTIONS');
    return res.status(405).json({
      error: 'WebMCP Phase 1 public storefront endpoints strictly support read-only GET requests.',
      code: 'READ_ONLY_METHOD_REQUIRED',
    });
  });

  // Authenticated Merchant Endpoints
  router.get('/status', requireAuth, async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const status = await getMerchantWebMcpStatus(repo, req.workspace!.id);
      return res.json({
        success: true,
        ...status,
      });
    } catch (err: any) {
      if (err instanceof WebMcpToolError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      console.error('[AIXSHOP WebMCP merchant status]:', redactMonitoringText(err?.message || err));
      return res.status(500).json({ error: 'Failed to retrieve WebMCP status.', code: 'WEBMCP_STATUS_ERROR' });
    }
  });

  router.put(
    '/settings',
    requireAuth,
    requireRole(['owner', 'admin']),
    merchantLimiter,
    async (req: AuthRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const status = await updateMerchantWebMcpSettings(
          repo,
          req.workspace!.id,
          req.user!.id,
          {
            enabled: body.enabled,
            allowSkuDisclosure: body.allowSkuDisclosure,
          }
        );
        return res.json({
          success: true,
          ...status,
        });
      } catch (err: any) {
        if (err instanceof WebMcpToolError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        console.error('[AIXSHOP WebMCP merchant settings]:', redactMonitoringText(err?.message || err));
        return res.status(500).json({ error: 'Failed to update WebMCP settings.', code: 'WEBMCP_SETTINGS_ERROR' });
      }
    }
  );

  return router;
}
