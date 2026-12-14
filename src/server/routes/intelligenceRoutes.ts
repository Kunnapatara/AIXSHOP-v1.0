import { Router, Response } from 'express';
import { DatabaseRepository } from '../db/repository';
import { createAuthMiddleware, createWorkspaceRateLimiter, requireRole } from '../middleware/auth';
import { AuthRequest } from '../types';
import {
  CommerceAiProvider,
  createServerCommerceAiProvider,
  AiProductAnalysisOutput,
  AiProviderAnalysisResult,
  AiStoreAnalysisOutput,
} from '../ai/aiProvider';
import { buildStoreKnowledgeProfile } from '../../domain/businessProfile/storeUnderstandingEngine';
import { buildUnifiedProductIntelligence } from '../../domain/intelligence/confidenceAndRecommendations';
import { evaluateDiscoveryReadiness } from '../../domain/aiDiscovery/discoveryEngine';
import { evaluateFeedReadiness } from '../../domain/feed/feedValidationEngine';
import { resolveReportEntitlement } from '../services/entitlementService';
import { CustomDnsLookupFn, fetchPublicStorefrontHtml } from '../shopify/storefrontFetch';
import { normalizeVerificationDomain } from '../services/domainVerificationService';

export interface IntelligenceRoutesOptions {
  aiProvider?: CommerceAiProvider;
  customFetch?: typeof fetch;
  customDnsLookup?: CustomDnsLookupFn;
}

function resolveCandidateStorefrontUrl(
  businessWebsite?: string | null,
  businessDomain?: string | null,
  storeWebsite?: string | null,
  storeDomain?: string | null,
  shopifyDomain?: string | null
): { url: string | null; allowedHosts: Set<string> } {
  const candidates = [businessWebsite, storeWebsite, businessDomain, storeDomain, shopifyDomain]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  for (const raw of candidates) {
    const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    try {
      const parsed = new URL(withProto);
      const check = normalizeVerificationDomain(parsed.hostname);
      if (check.valid && check.domain) {
        return {
          url: `https://${check.domain}${parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '/'}`,
          allowedHosts: new Set([check.domain, `www.${check.domain}`]),
        };
      }
    } catch {
      // ignore invalid candidate
    }
  }
  return { url: null, allowedHosts: new Set() };
}

export function createIntelligenceRoutes(
  repo: DatabaseRepository,
  options: IntelligenceRoutesOptions = {}
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(repo);
  const intelligenceLimiter = createWorkspaceRateLimiter(
    {
      keyPrefix: 'product_intelligence',
      maxAttempts: 20,
      windowMs: 60_000,
      message: 'Product intelligence analysis rate limit exceeded. Please retry shortly.',
    },
    repo
  );

  const getAiProvider = () => options.aiProvider || createServerCommerceAiProvider();

  // GET /api/intelligence/store-knowledge — Get persisted or baseline Store Knowledge Profile
  router.get('/store-knowledge', requireAuth, async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const workspaceId = req.workspace!.id;
      const aiProvider = getAiProvider();
      const [existing, catalog, store, businessProfile, shopifyConn] = await Promise.all([
        repo.getStoreKnowledgeProfile(workspaceId),
        repo.loadWorkspaceCatalog(workspaceId),
        repo.getStoreByWorkspace(workspaceId),
        repo.getWorkspaceBusinessProfile(workspaceId),
        repo.getShopifyConnection(workspaceId),
      ]);

      if (existing) {
        return res.json({
          success: true,
          storeKnowledge: existing,
          aiProviderStatus: aiProvider.getStatus(),
        });
      }

      const baseline = buildStoreKnowledgeProfile({
        workspaceId,
        storeProfile: store || catalog?.storeProfile || null,
        businessProfile,
        shopifyConnection: shopifyConn,
        products: catalog?.products || [],
        aiProviderStatus: aiProvider.getStatus(),
      });

      return res.json({
        success: true,
        storeKnowledge: baseline,
        aiProviderStatus: aiProvider.getStatus(),
      });
    } catch (err: any) {
      console.error('[Intelligence API] Error retrieving store knowledge:', err);
      return res.status(500).json({ error: 'Failed to load store knowledge profile' });
    }
  });

  // POST /api/intelligence/store-knowledge/analyze — Analyze & persist Store Knowledge Profile
  router.post(
    '/store-knowledge/analyze',
    requireAuth,
    requireRole(['owner', 'admin']),
    intelligenceLimiter,
    async (req: AuthRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const workspaceId = req.workspace!.id;
        const body = req.body || {};
        const fetchStorefront = body.fetchStorefront === true;
        const useAi = body.useAi !== false;
        const aiProvider = getAiProvider();
        const aiProviderStatus = aiProvider.getStatus();

        const [catalog, store, businessProfile, shopifyConn] = await Promise.all([
          repo.loadWorkspaceCatalog(workspaceId),
          repo.getStoreByWorkspace(workspaceId),
          repo.getWorkspaceBusinessProfile(workspaceId),
          repo.getShopifyConnection(workspaceId),
        ]);

        const products = catalog?.products || [];
        const target = resolveCandidateStorefrontUrl(
          businessProfile?.officialWebsite,
          businessProfile?.primaryDomain,
          store?.websiteUrl,
          store?.domain,
          shopifyConn?.status === 'connected' ? shopifyConn.shopDomain : null
        );

        let storefrontHtml: string | null = null;
        let storefrontUrl: string | null = target.url;
        let storefrontFetchNote: string | null = null;

        if (fetchStorefront && target.url) {
          const fetchResult = await fetchPublicStorefrontHtml(target.url, {
            allowedHosts: target.allowedHosts,
            customFetch: options.customFetch,
            customDnsLookup: options.customDnsLookup,
            maxRedirects: 2,
            timeoutMs: 7000,
            maxBytes: 512 * 1024,
          });
          if (fetchResult.ok && fetchResult.html) {
            storefrontHtml = fetchResult.html;
            storefrontUrl = fetchResult.finalUrl;
          } else {
            storefrontFetchNote = fetchResult.errorMessage || fetchResult.fetchStatus;
          }
        }

        let storeAiAnalysis: AiProviderAnalysisResult<AiStoreAnalysisOutput> | null = null;
        if (useAi && (aiProviderStatus === 'configured' || aiProviderStatus === 'mock_test')) {
          const sampleCategories = Array.from(
            new Set(products.map((p) => (p.category || '').trim()).filter(Boolean))
          ).slice(0, 12);
          const sampleProductTitles = products.slice(0, 15).map((p) => p.title);
          storeAiAnalysis = await aiProvider.analyzeStoreContext({
            storeName: businessProfile?.publicBrandName || store?.name || 'Merchant Store',
            domain: businessProfile?.primaryDomain || store?.domain || undefined,
            brandDescription: businessProfile?.brandDescription || undefined,
            storefrontSnippet: storefrontHtml ? storefrontHtml.slice(0, 3000) : undefined,
            sampleCategories,
            sampleProductTitles,
          });
        }

        const profile = buildStoreKnowledgeProfile({
          workspaceId,
          storeProfile: store || catalog?.storeProfile || null,
          businessProfile,
          shopifyConnection: shopifyConn,
          products,
          storefrontHtml,
          storefrontUrl,
          aiAnalysis: storeAiAnalysis,
          aiProviderStatus,
        });

        const saved = await repo.saveStoreKnowledgeProfile(profile);

        return res.json({
          success: true,
          storeKnowledge: saved,
          aiProviderStatus,
          aiInferenceApplied: Boolean(storeAiAnalysis?.usedAi),
          storefrontFetchApplied: Boolean(storefrontHtml),
          storefrontFetchNote,
        });
      } catch (err: any) {
        console.error('[Intelligence API] Error analyzing store knowledge:', err);
        return res.status(500).json({ error: 'Failed to analyze store knowledge profile' });
      }
    }
  );

  // GET /api/intelligence/summary — Full Unified Product Intelligence Snapshot (paid plans)
  router.get('/summary', requireAuth, async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const workspaceId = req.workspace!.id;
      const [catalog, store, businessProfile, shopifyConn, subscription, cachedSnapshot] = await Promise.all([
        repo.loadWorkspaceCatalog(workspaceId),
        repo.getStoreByWorkspace(workspaceId),
        repo.getWorkspaceBusinessProfile(workspaceId),
        repo.getShopifyConnection(workspaceId),
        repo.getSubscriptionByWorkspace(workspaceId),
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

      const aiProvider = getAiProvider();
      if (cachedSnapshot) {
        return res.json({
          success: true,
          intelligence: cachedSnapshot,
          aiProviderStatus: aiProvider.getStatus(),
          reportEntitlement,
        });
      }

      const products = catalog?.products || [];
      const storeDomain =
        (shopifyConn?.status === 'connected' ? shopifyConn.shopDomain : '') ||
        businessProfile?.primaryDomain ||
        store?.domain ||
        '';
      const discoveryResult = products.length > 0 ? evaluateDiscoveryReadiness(products, storeDomain) : null;
      const feedReport =
        products.length > 0
          ? evaluateFeedReadiness(products, 'google_merchant_center', store?.currency || 'USD')
          : null;

      const snapshot = buildUnifiedProductIntelligence({
        workspaceId,
        storeProfile: store || catalog?.storeProfile || null,
        businessProfile,
        shopifyConnection: shopifyConn,
        products,
        aiProviderStatus: aiProvider.getStatus(),
        discoveryResult,
        feedReport,
      });

      await Promise.all([
        repo.saveStoreKnowledgeProfile(snapshot.storeKnowledge),
        repo.saveProductIntelligenceSnapshot(snapshot),
      ]);

      return res.json({
        success: true,
        intelligence: snapshot,
        aiProviderStatus: aiProvider.getStatus(),
        reportEntitlement,
      });
    } catch (err: any) {
      console.error('[Intelligence API] Error loading intelligence summary:', err);
      return res.status(500).json({ error: 'Failed to retrieve product intelligence summary' });
    }
  });

  // POST /api/intelligence/analyze — Run full Unified Product Intelligence & persist (paid plans)
  router.post(
    '/analyze',
    requireAuth,
    requireRole(['owner', 'admin']),
    intelligenceLimiter,
    async (req: AuthRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const workspaceId = req.workspace!.id;
        const body = req.body || {};
        const fetchStorefront = body.fetchStorefront === true;
        const useAi = body.useAi !== false;

        const [catalog, store, businessProfile, shopifyConn, subscription] = await Promise.all([
          repo.loadWorkspaceCatalog(workspaceId),
          repo.getStoreByWorkspace(workspaceId),
          repo.getWorkspaceBusinessProfile(workspaceId),
          repo.getShopifyConnection(workspaceId),
          repo.getSubscriptionByWorkspace(workspaceId),
        ]);

        const reportEntitlement = resolveReportEntitlement(store || catalog?.storeProfile, subscription);
        if (!reportEntitlement.hasFullReportAccess) {
          return res.status(403).json({
            error: reportEntitlement.reasonMessage,
            code: 'REPORT_PAYMENT_REQUIRED',
            reportEntitlement,
          });
        }

        const aiProvider = getAiProvider();
        const aiProviderStatus = aiProvider.getStatus();
        const products = catalog?.products || [];

        const target = resolveCandidateStorefrontUrl(
          businessProfile?.officialWebsite,
          businessProfile?.primaryDomain,
          store?.websiteUrl,
          store?.domain,
          shopifyConn?.status === 'connected' ? shopifyConn.shopDomain : null
        );

        let storefrontHtml: string | null = null;
        let storefrontUrl: string | null = target.url;
        if (fetchStorefront && target.url) {
          const fetchResult = await fetchPublicStorefrontHtml(target.url, {
            allowedHosts: target.allowedHosts,
            customFetch: options.customFetch,
            customDnsLookup: options.customDnsLookup,
            maxRedirects: 2,
            timeoutMs: 7000,
            maxBytes: 512 * 1024,
          });
          if (fetchResult.ok && fetchResult.html) {
            storefrontHtml = fetchResult.html;
            storefrontUrl = fetchResult.finalUrl;
          }
        }

        let storeAiAnalysis: AiProviderAnalysisResult<AiStoreAnalysisOutput> | null = null;
        const productAiAnalyses = new Map<string, AiProviderAnalysisResult<AiProductAnalysisOutput>>();

        if (useAi && (aiProviderStatus === 'configured' || aiProviderStatus === 'mock_test')) {
          const sampleCategories = Array.from(
            new Set(products.map((p) => (p.category || '').trim()).filter(Boolean))
          ).slice(0, 12);
          storeAiAnalysis = await aiProvider.analyzeStoreContext({
            storeName: businessProfile?.publicBrandName || store?.name || 'Merchant Store',
            domain: businessProfile?.primaryDomain || store?.domain || undefined,
            brandDescription: businessProfile?.brandDescription || undefined,
            storefrontSnippet: storefrontHtml ? storefrontHtml.slice(0, 3000) : undefined,
            sampleCategories,
            sampleProductTitles: products.slice(0, 15).map((p) => p.title),
          });

          const targetProducts = products.slice(0, 10);
          for (const p of targetProducts) {
            const existingAttrs: Record<string, string> = {};
            for (const [attrName, attrVal] of Object.entries(p.attributes || {})) {
              if (attrName && typeof attrVal === 'string' && attrVal) {
                existingAttrs[attrName] = attrVal;
              }
            }
            const resProd = await aiProvider.analyzeProductSemantics({
              productId: p.id,
              title: p.title,
              brand: p.brand,
              category: p.category,
              description: p.description,
              existingAttributes: existingAttrs,
              variantTitles: (p.variants || []).map((v) => v.title || v.sku).filter(Boolean),
            });
            productAiAnalyses.set(p.id, resProd);
          }
        }

        const storeDomain =
          (shopifyConn?.status === 'connected' ? shopifyConn.shopDomain : '') ||
          businessProfile?.primaryDomain ||
          store?.domain ||
          '';
        const discoveryResult = products.length > 0 ? evaluateDiscoveryReadiness(products, storeDomain) : null;
        const feedReport =
          products.length > 0
            ? evaluateFeedReadiness(products, 'google_merchant_center', store?.currency || 'USD')
            : null;

        const snapshot = buildUnifiedProductIntelligence({
          workspaceId,
          storeProfile: store || catalog?.storeProfile || null,
          businessProfile,
          shopifyConnection: shopifyConn,
          products,
          storefrontHtml,
          storefrontUrl,
          aiProviderStatus,
          storeAiAnalysis,
          productAiAnalyses,
          discoveryResult,
          feedReport,
        });

        await Promise.all([
          repo.saveStoreKnowledgeProfile(snapshot.storeKnowledge),
          repo.saveProductIntelligenceSnapshot(snapshot),
        ]);

        return res.json({
          success: true,
          intelligence: snapshot,
          aiProviderStatus,
          reportEntitlement,
        });
      } catch (err: any) {
        console.error('[Intelligence API] Error executing analysis:', err);
        return res.status(500).json({ error: 'Failed to execute product intelligence analysis' });
      }
    }
  );

  // GET /api/intelligence/products/:productId — Product-level knowledge, semantic checks, provenance & recommendations
  router.get('/products/:productId', requireAuth, async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const workspaceId = req.workspace!.id;
      const productId = String(req.params.productId || '').trim();
      const [catalog, store, businessProfile, shopifyConn, subscription, cachedSnapshot] = await Promise.all([
        repo.loadWorkspaceCatalog(workspaceId),
        repo.getStoreByWorkspace(workspaceId),
        repo.getWorkspaceBusinessProfile(workspaceId),
        repo.getShopifyConnection(workspaceId),
        repo.getSubscriptionByWorkspace(workspaceId),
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

      const products = catalog?.products || [];
      if (!products.some((p) => p.id === productId)) {
        return res.status(404).json({ error: 'Product not found in active workspace catalog' });
      }

      const aiProvider = getAiProvider();
      let snapshot = cachedSnapshot;
      if (!snapshot || !snapshot.productKnowledgeList.some((pk) => pk.productId === productId)) {
        snapshot = buildUnifiedProductIntelligence({
          workspaceId,
          storeProfile: store || catalog?.storeProfile || null,
          businessProfile,
          shopifyConnection: shopifyConn,
          products,
          aiProviderStatus: aiProvider.getStatus(),
        });
        await repo.saveProductIntelligenceSnapshot(snapshot);
      }

      const productKnowledge = snapshot.productKnowledgeList.find((pk) => pk.productId === productId)!;
      const relatedConflicts = snapshot.duplicateConflictReport.conflicts.filter(
        (c) => c.productId === productId || c.relatedProductId === productId
      );
      const relatedDuplicateClusters = snapshot.duplicateConflictReport.clusters.filter((cl) =>
        cl.productIds.includes(productId)
      );
      const relatedRecommendations = snapshot.recommendations.filter(
        (r) => r.productId === productId || r.impactScope !== 'product'
      );

      return res.json({
        success: true,
        productKnowledge,
        relatedConflicts,
        relatedDuplicateClusters,
        recommendations: relatedRecommendations,
        aiProviderStatus: aiProvider.getStatus(),
      });
    } catch (err: any) {
      console.error('[Intelligence API] Error retrieving product knowledge:', err);
      return res.status(500).json({ error: 'Failed to retrieve product knowledge' });
    }
  });

  // GET /api/intelligence/duplicates — Duplicate & Conflict Report (manual review only, never auto-merged)
  router.get('/duplicates', requireAuth, async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const workspaceId = req.workspace!.id;
      const [catalog, store, businessProfile, shopifyConn, subscription, cachedSnapshot] = await Promise.all([
        repo.loadWorkspaceCatalog(workspaceId),
        repo.getStoreByWorkspace(workspaceId),
        repo.getWorkspaceBusinessProfile(workspaceId),
        repo.getShopifyConnection(workspaceId),
        repo.getSubscriptionByWorkspace(workspaceId),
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

      const aiProvider = getAiProvider();
      let snapshot = cachedSnapshot;
      if (!snapshot) {
        snapshot = buildUnifiedProductIntelligence({
          workspaceId,
          storeProfile: store || catalog?.storeProfile || null,
          businessProfile,
          shopifyConnection: shopifyConn,
          products: catalog?.products || [],
          aiProviderStatus: aiProvider.getStatus(),
        });
        await repo.saveProductIntelligenceSnapshot(snapshot);
      }

      return res.json({
        success: true,
        duplicateConflictReport: snapshot.duplicateConflictReport,
        aiProviderStatus: aiProvider.getStatus(),
      });
    } catch (err: any) {
      console.error('[Intelligence API] Error retrieving duplicate/conflict report:', err);
      return res.status(500).json({ error: 'Failed to retrieve duplicate and conflict report' });
    }
  });

  return router;
}
