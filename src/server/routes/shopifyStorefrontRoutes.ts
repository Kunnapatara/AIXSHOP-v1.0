import { Router, Response } from 'express';
import { DatabaseRepository } from '../db/repository';
import { createAuthMiddleware, createWorkspaceRateLimiter, requireRole } from '../middleware/auth';
import { AuthRequest } from '../types';
import {
  getStorefrontIntegrationStatus,
  runSchemaConflictPreflight,
  StorefrontSchemaError,
  StorefrontServiceDependencies,
  updateStorefrontConsent,
  verifyStorefrontStructuredData,
} from '../shopify/storefrontSchemaService';
import { redactMonitoringText } from '../services/monitoringService';

export function createShopifyStorefrontRoutes(
  repo: DatabaseRepository,
  deps: StorefrontServiceDependencies = {}
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(repo);
  const storefrontLimiter = createWorkspaceRateLimiter(
    {
      keyPrefix: 'shopify_storefront',
      maxAttempts: 20,
      windowMs: 60_000,
      message: 'Shopify storefront inspection rate limit exceeded. Please retry shortly.',
    },
    repo
  );

  // GET /api/shopify/storefront/status — Returns workspace Consent A/B/C state, preflight, verification, and Theme Editor links
  router.get('/status', requireAuth, async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const workspaceId = req.workspace!.id;
      const status = await getStorefrontIntegrationStatus(repo, workspaceId);
      return res.json({
        success: true,
        ...status,
      });
    } catch (err: any) {
      if (err instanceof StorefrontSchemaError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      console.error('[AIXSHOP Storefront Routes] Status error:', redactMonitoringText(err?.message || err));
      return res.status(500).json({
        error: 'Failed to retrieve storefront structured data status.',
        code: 'STOREFRONT_STATUS_ERROR',
      });
    }
  });

  // POST /api/shopify/storefront/preflight — Inspects live product pages against fresh Shopify Admin data
  router.post(
    '/preflight',
    requireAuth,
    requireRole(['owner', 'admin']),
    storefrontLimiter,
    async (req: AuthRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const workspaceId = req.workspace!.id;
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const productHandle = typeof body.productHandle === 'string' ? body.productHandle : undefined;
        const maxProducts =
          typeof body.maxProducts === 'number' && Number.isFinite(body.maxProducts)
            ? body.maxProducts
            : undefined;

        const result = await runSchemaConflictPreflight(
          repo,
          workspaceId,
          { productHandle, maxProducts },
          deps
        );

        return res.json({
          success: true,
          preflight: result.preflight,
          status: result.status,
        });
      } catch (err: any) {
        if (err instanceof StorefrontSchemaError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        console.error('[AIXSHOP Storefront Routes] Preflight error:', redactMonitoringText(err?.message || err));
        return res.status(500).json({
          error: 'Failed to execute storefront schema conflict preflight.',
          code: 'STOREFRONT_PREFLIGHT_ERROR',
        });
      }
    }
  );

  // POST /api/shopify/storefront/consent — Records explicit merchant Consent B approval or revocation (Consent C stays locked inactive)
  router.post(
    '/consent',
    requireAuth,
    requireRole(['owner', 'admin']),
    storefrontLimiter,
    async (req: AuthRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const workspaceId = req.workspace!.id;
        const userId = req.user!.id;
        const body = req.body && typeof req.body === 'object' ? req.body : {};

        const status = await updateStorefrontConsent(
          repo,
          workspaceId,
          userId,
          {
            granted: body.granted,
            consentC: body.consentC,
            activateConsentC: body.activateConsentC,
          },
          deps
        );

        return res.json({
          success: true,
          status,
        });
      } catch (err: any) {
        if (err instanceof StorefrontSchemaError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        console.error('[AIXSHOP Storefront Routes] Consent update error:', redactMonitoringText(err?.message || err));
        return res.status(500).json({
          error: 'Failed to update storefront structured data consent.',
          code: 'STOREFRONT_CONSENT_ERROR',
        });
      }
    }
  );

  // POST /api/shopify/storefront/verify — Verifies active #aixshop-product-schema rendering or removal against live Shopify Admin data
  router.post(
    '/verify',
    requireAuth,
    requireRole(['owner', 'admin']),
    storefrontLimiter,
    async (req: AuthRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const workspaceId = req.workspace!.id;
        const body = req.body && typeof req.body === 'object' ? req.body : {};

        let mode: 'activation' | 'removal' = 'activation';
        if (body.mode !== undefined) {
          if (body.mode !== 'activation' && body.mode !== 'removal') {
            return res.status(400).json({
              error: 'Verification mode must be either "activation" or "removal".',
              code: 'INVALID_VERIFICATION_MODE',
            });
          }
          mode = body.mode;
        }

        const productHandle = typeof body.productHandle === 'string' ? body.productHandle : undefined;

        const result = await verifyStorefrontStructuredData(
          repo,
          workspaceId,
          { mode, productHandle },
          deps
        );

        return res.json({
          success: true,
          verification: result.verification,
          status: result.status,
        });
      } catch (err: any) {
        if (err instanceof StorefrontSchemaError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        console.error('[AIXSHOP Storefront Routes] Verify error:', redactMonitoringText(err?.message || err));
        return res.status(500).json({
          error: 'Failed to execute live storefront schema verification.',
          code: 'STOREFRONT_VERIFY_ERROR',
        });
      }
    }
  );

  return router;
}
