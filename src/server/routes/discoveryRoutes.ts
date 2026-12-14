import { Router, Response } from 'express';
import { DatabaseRepository } from '../db/repository';
import { createAuthMiddleware, createWorkspaceRateLimiter } from '../middleware/auth';
import { AuthRequest } from '../types';
import { evaluateDiscoveryReadiness, buildBusinessHubChecklist } from '../../domain/aiDiscovery/discoveryEngine';
import { buildDiscoveryIntelligenceInsights } from '../../domain/aiDiscovery/discoveryIntelligenceBridge';
import { buildStoreKnowledgeProfile } from '../../domain/businessProfile/storeUnderstandingEngine';
import { buildProductKnowledgeRecord } from '../../domain/intelligence/productKnowledgeEngine';
import { resolveReportEntitlement } from '../services/entitlementService';

export function createDiscoveryRoutes(repo: DatabaseRepository): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(repo);
  const discoveryLimiter = createWorkspaceRateLimiter(
    {
      keyPrefix: 'discovery_audit',
      maxAttempts: 20,
      windowMs: 60_000,
      message: 'AI Discovery audit rate limit exceeded. Please retry shortly.',
    },
    repo
  );

  // GET /api/discovery/audit — Deterministic 8-dimension AI Discovery Evaluation (paid plans only)
  router.get('/audit', requireAuth, discoveryLimiter, async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const workspaceId = req.workspace!.id;
      const [catalog, store, shopifyConn, profile, subscription, savedStoreKnowledge, savedIntelSnapshot] =
        await Promise.all([
          repo.loadWorkspaceCatalog(workspaceId),
          repo.getStoreByWorkspace(workspaceId),
          repo.getShopifyConnection(workspaceId),
          repo.getWorkspaceBusinessProfile(workspaceId),
          repo.getSubscriptionByWorkspace(workspaceId),
          repo.getStoreKnowledgeProfile(workspaceId),
          repo.getProductIntelligenceSnapshot(workspaceId),
        ]);

      const reportEntitlement = resolveReportEntitlement(store || catalog?.storeProfile, subscription);
      if (!reportEntitlement.hasFullReportAccess) {
        return res.status(403).json({
          error: reportEntitlement.reasonMessage,
          code: 'REPORT_PAYMENT_REQUIRED',
          reportEntitlement,
        });
      }

      const storeDomain =
        (shopifyConn?.status === 'connected' ? shopifyConn.shopDomain : '') ||
        store?.domain ||
        store?.websiteUrl ||
        '';
      const products = catalog?.products || [];

      const readinessResult = evaluateDiscoveryReadiness(products, storeDomain);
      const checklist = buildBusinessHubChecklist(profile, products.length, readinessResult.overallScore);

      const storeKnowledge =
        savedStoreKnowledge ||
        buildStoreKnowledgeProfile({
          workspaceId,
          storeProfile: store || catalog?.storeProfile || null,
          businessProfile: profile,
          shopifyConnection: shopifyConn,
          products,
          aiProviderStatus: 'not_configured',
        });

      const hasExternalStoreVerification = storeKnowledge.verificationStatus === 'independently_verified';
      const productKnowledgeList =
        savedIntelSnapshot && savedIntelSnapshot.productKnowledgeList.length === products.length
          ? savedIntelSnapshot.productKnowledgeList
          : products.map((product) =>
              buildProductKnowledgeRecord({
                product,
                allProducts: products,
                hasExternalStoreVerification,
              })
            );

      const intelligenceInsights = buildDiscoveryIntelligenceInsights({
        readiness: readinessResult,
        storeKnowledge,
        productKnowledgeList,
      });

      return res.json({
        success: true,
        readiness: readinessResult,
        findingsCount: readinessResult.findings.length,
        hubChecklist: checklist,
        productCount: products.length,
        storeDomain,
        intelligenceInsights,
        storeKnowledgeSummary: {
          brandName: storeKnowledge.brandIdentity.publicBrandName.value,
          businessType: storeKnowledge.businessType.value,
          verificationStatus: storeKnowledge.verificationStatus,
          aiProviderStatus: storeKnowledge.aiProviderStatus,
          primaryProductGroups: storeKnowledge.primaryProductGroups.value,
        },
        reportEntitlement,
        isLocked: false,
      });
    } catch (err: any) {
      console.error('[AI Discovery API] Error generating audit:', err);
      return res.status(500).json({ error: 'Failed to generate AI Discovery audit' });
    }
  });

  return router;
}
