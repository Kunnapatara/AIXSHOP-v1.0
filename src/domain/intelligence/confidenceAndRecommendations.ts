import { Product, StoreProfile } from '../../types';
import { ShopifyConnectionRecord } from '../../server/shopify/types';
import { WorkspaceBusinessProfile } from '../businessProfile/types';
import { DiscoveryAuditResult } from '../aiDiscovery/discoveryEngine';
import { FeedReadinessReport } from '../feed/feedValidationEngine';
import {
  AiProviderRuntimeStatus,
  DuplicateConflictReport,
  IntelligenceRecommendation,
  ProductKnowledgeRecord,
  StoreKnowledgeProfile,
  UnifiedProductIntelligenceSnapshot,
} from './types';
import { buildStoreKnowledgeProfile } from '../businessProfile/storeUnderstandingEngine';
import { buildProductKnowledgeRecord } from './productKnowledgeEngine';
import { detectDuplicatesAndConflicts } from './duplicateConflictEngine';
import {
  AiProductAnalysisOutput,
  AiProviderAnalysisResult,
  AiStoreAnalysisOutput,
} from '../../server/ai/aiProvider';

export function generateIntelligenceRecommendations(input: {
  storeKnowledge: StoreKnowledgeProfile;
  productKnowledgeList: ProductKnowledgeRecord[];
  duplicateConflictReport: DuplicateConflictReport;
  discoveryResult?: DiscoveryAuditResult | null;
  feedReport?: FeedReadinessReport | null;
}): IntelligenceRecommendation[] {
  const recs: IntelligenceRecommendation[] = [];
  let seq = 1;

  const { storeKnowledge, productKnowledgeList, duplicateConflictReport, discoveryResult, feedReport } = input;

  // 1. Domain Verification & Store Identity gaps
  if (storeKnowledge.verificationStatus !== 'independently_verified') {
    recs.push({
      id: `irec_${seq++}`,
      priority: 'high',
      category: 'domain_verification',
      title: 'Complete DNS TXT or HTTPS .well-known Domain Verification',
      explanation: `Store domain verification status is currently "${storeKnowledge.verificationStatus}". Self-declared merchant profiles carry lower trust for AI shopping agents until external domain proof passes.`,
      suggestedAction: 'Open Brand & Business Profile and complete a DNS TXT or /.well-known/aixshop-verification.txt challenge.',
      linkedEvidence: [
        `StoreKnowledge.verificationStatus=${storeKnowledge.verificationStatus}`,
        storeKnowledge.brandIdentity.primaryDomain.value
          ? `Target domain: ${storeKnowledge.brandIdentity.primaryDomain.value}`
          : 'Primary domain not set',
      ],
      impactScope: 'store',
    });
  }

  if (!storeKnowledge.brandIdentity.legalBusinessName.value || !storeKnowledge.businessDescription.value) {
    recs.push({
      id: `irec_${seq++}`,
      priority: 'medium',
      category: 'store_identity',
      title: 'Enrich Authoritative Store Identity & Description',
      explanation: 'Missing legal business entity name or factual brand description weakens Store Knowledge context fed to Discovery and Business Hub readiness.',
      suggestedAction: 'Complete Legal Business Name and Brand Description in Business Profile or publish Organization JSON-LD on your storefront homepage.',
      linkedEvidence: [
        `jsonLdOrganizationFound=${storeKnowledge.storeContext.jsonLdOrganizationFound}`,
      ],
      impactScope: 'store',
    });
  }

  // 2. Duplicate & Conflict recommendations
  for (const cluster of duplicateConflictReport.clusters.slice(0, 8)) {
    recs.push({
      id: `irec_${seq++}`,
      priority: cluster.matchTier === 'exact_match' ? 'critical' : cluster.matchTier === 'high_similarity' ? 'high' : 'medium',
      category: 'duplicate_conflict',
      productId: cluster.productIds[0],
      productTitle: cluster.productTitles[0],
      title: `Review ${cluster.matchTier.replace(/_/g, ' ').toUpperCase()}: ${cluster.productTitles.join(' ↔ ')}`,
      explanation: cluster.reasons.join(' '),
      suggestedAction:
        cluster.matchTier === 'potential_match'
          ? 'Verify whether these records should be consolidated into a single parent product with child variants in your source catalog.'
          : 'Audit overlapping SKU/GTIN or title records and resolve ambiguity manually (AIXSHOP never auto-deletes).',
      linkedEvidence: [
        `Cluster=${cluster.clusterId}`,
        `Products=${cluster.productIds.join(', ')}`,
        ...cluster.matchedIdentifiers,
      ],
      impactScope: 'catalog',
    });
  }

  for (const conflict of duplicateConflictReport.conflicts.slice(0, 8)) {
    recs.push({
      id: `irec_${seq++}`,
      priority: conflict.severity === 'critical' ? 'critical' : conflict.severity === 'high' ? 'high' : 'medium',
      category: 'duplicate_conflict',
      productId: conflict.productId,
      productTitle: conflict.productTitle,
      title: `Resolve ${conflict.conflictType.replace(/_/g, ' ')} on "${conflict.productTitle}"`,
      explanation: conflict.description,
      suggestedAction: `Align "${conflict.field}" values across title, description, attributes, and variants.`,
      linkedEvidence: [conflict.evidence],
      impactScope: 'product',
    });
  }

  // 3. Category-aware missing attributes & variant issues
  for (const pk of productKnowledgeList) {
    if (pk.categorySchema.missingRecommendedAttributes.length >= 2) {
      recs.push({
        id: `irec_${seq++}`,
        priority: pk.categorySchema.coverageRatio < 0.5 ? 'high' : 'medium',
        category: 'product_attributes',
        productId: pk.productId,
        productTitle: pk.title,
        title: `Complete ${pk.categorySchema.schemaCategory} attributes for "${pk.title}"`,
        explanation: `Product populates ${pk.categorySchema.populatedAttributes.length}/${pk.categorySchema.expectedAttributes.length} expected category attributes (${Math.round(pk.categorySchema.coverageRatio * 100)}%).`,
        suggestedAction: `Add verified values for: ${pk.categorySchema.missingRecommendedAttributes.join(', ')}.`,
        linkedEvidence: [
          `Confidence=${pk.confidenceBreakdown.overallScore}/100`,
          `Verification=${pk.verificationStatus}`,
        ],
        impactScope: 'product',
      });
    }

    const variantIssues = pk.variantRelationships.variants.flatMap((v) => v.issues);
    if (variantIssues.length > 0 || pk.variantRelationships.hasVariantCollisions) {
      recs.push({
        id: `irec_${seq++}`,
        priority: pk.variantRelationships.hasVariantCollisions ? 'critical' : 'high',
        category: 'variant_integrity',
        productId: pk.productId,
        productTitle: pk.title,
        title: `Fix variant identifier or option issues on "${pk.title}"`,
        explanation: `${variantIssues.length} variant issue(s) detected across ${pk.variantRelationships.variantCount} variant(s): ${variantIssues.slice(0, 3).join('; ')}.`,
        suggestedAction: 'Ensure every child variant has a unique SKU, valid GTIN (or verified exemption), positive price, and distinct option values.',
        linkedEvidence: variantIssues.slice(0, 4),
        impactScope: 'product',
      });
    }
  }

  // 4. Discovery & Feed linked recommendations
  if (discoveryResult && discoveryResult.overallScore < 80 && discoveryResult.findings.length > 0) {
    recs.push({
      id: `irec_${seq++}`,
      priority: discoveryResult.overallScore < 50 ? 'high' : 'medium',
      category: 'discovery_readiness',
      title: `Improve AI Discovery Readiness (${discoveryResult.overallScore}/100)`,
      explanation: `${discoveryResult.findings.length} deterministic discovery finding(s) affect conversational AI citation eligibility.`,
      suggestedAction: discoveryResult.findings[0].recommendation,
      linkedEvidence: discoveryResult.findings.slice(0, 3).map((f) => `${f.ruleId}: ${f.title}`),
      impactScope: 'catalog',
    });
  }

  if (feedReport && feedReport.invalidProductsCount > 0) {
    const topDefectFields = Object.entries(feedReport.summaryErrors)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 3)
      .map(([field, count]) => `${field} (${count})`);
    recs.push({
      id: `irec_${seq++}`,
      priority: 'high',
      category: 'feed_readiness',
      title: `Resolve ${feedReport.invalidProductsCount} feed-rejected product(s) for ${feedReport.platform}`,
      explanation: `Local structural validation flagged ${feedReport.invalidProductsCount}/${feedReport.totalProducts} products. Top blockers: ${topDefectFields.join(', ')}.`,
      suggestedAction: 'Inspect failed SKUs in Feed Readiness and populate missing GTIN, brand, canonical HTTPS link, or variant pricing before exporting.',
      linkedEvidence: topDefectFields,
      impactScope: 'catalog',
    });
  }

  const priorityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
  return recs.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]).slice(0, 50);
}

export function buildUnifiedProductIntelligence(params: {
  workspaceId: string;
  storeProfile?: StoreProfile | null;
  businessProfile?: WorkspaceBusinessProfile | null;
  shopifyConnection?: ShopifyConnectionRecord | null;
  products: Product[];
  storefrontHtml?: string | null;
  storefrontUrl?: string | null;
  aboutUsHtml?: string | null;
  aiProviderStatus: AiProviderRuntimeStatus;
  storeAiAnalysis?: AiProviderAnalysisResult<AiStoreAnalysisOutput> | null;
  productAiAnalyses?: Map<string, AiProviderAnalysisResult<AiProductAnalysisOutput>>;
  discoveryResult?: DiscoveryAuditResult | null;
  feedReport?: FeedReadinessReport | null;
}): UnifiedProductIntelligenceSnapshot {
  const nowIso = new Date().toISOString();
  const storeKnowledge = buildStoreKnowledgeProfile({
    workspaceId: params.workspaceId,
    storeProfile: params.storeProfile,
    businessProfile: params.businessProfile,
    shopifyConnection: params.shopifyConnection,
    products: params.products,
    storefrontHtml: params.storefrontHtml,
    storefrontUrl: params.storefrontUrl,
    aboutUsHtml: params.aboutUsHtml,
    aiAnalysis: params.storeAiAnalysis,
    aiProviderStatus: params.aiProviderStatus,
  });

  const hasExternalStoreVerification = storeKnowledge.verificationStatus === 'independently_verified';
  const productKnowledgeList = params.products.map((product) =>
    buildProductKnowledgeRecord({
      product,
      allProducts: params.products,
      aiAnalysis: params.productAiAnalyses?.get(product.id) || null,
      hasExternalStoreVerification,
    })
  );

  const duplicateConflictReport = detectDuplicatesAndConflicts(params.products, productKnowledgeList);
  const recommendations = generateIntelligenceRecommendations({
    storeKnowledge,
    productKnowledgeList,
    duplicateConflictReport,
    discoveryResult: params.discoveryResult,
    feedReport: params.feedReport,
  });

  const variantsAnalyzed = productKnowledgeList.reduce(
    (sum, pk) => sum + pk.variantRelationships.variantCount,
    0
  );
  const avgConfidenceScore =
    productKnowledgeList.length > 0
      ? Math.round(
          productKnowledgeList.reduce((sum, pk) => sum + pk.confidenceBreakdown.overallScore, 0) /
            productKnowledgeList.length
        )
      : 0;

  const aiInferenceApplied = Boolean(
    params.storeAiAnalysis?.usedAi ||
      Array.from(params.productAiAnalyses?.values() || []).some((a) => a.usedAi)
  );

  return {
    id: `intel_${params.workspaceId}_${Date.now()}`,
    workspaceId: params.workspaceId,
    analyzedAt: nowIso,
    aiProviderStatus: params.aiProviderStatus,
    aiInferenceApplied,
    storeKnowledge,
    productKnowledgeList,
    duplicateConflictReport,
    recommendations,
    summaryStats: {
      productsAnalyzed: productKnowledgeList.length,
      variantsAnalyzed,
      avgConfidenceScore,
      externallyVerifiedProductsCount: productKnowledgeList.filter(
        (pk) => pk.verificationStatus === 'externally_verified'
      ).length,
      exactDuplicatesCount: duplicateConflictReport.exactMatchCount,
      highSimilarityCount: duplicateConflictReport.highSimilarityCount,
      potentialMatchesCount: duplicateConflictReport.potentialMatchCount,
      conflictsCount: duplicateConflictReport.conflictCount,
      recommendationsCount: recommendations.length,
    },
  };
}
