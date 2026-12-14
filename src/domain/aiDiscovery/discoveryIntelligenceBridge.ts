import { DiscoveryAuditResult } from './discoveryEngine';
import {
  ProductKnowledgeRecord,
  StoreKnowledgeProfile,
} from '../intelligence/types';

export interface DiscoveryDimensionIntelligenceInsight {
  dimension: string;
  name: string;
  score: number;
  maxScore: number;
  explanation: string;
  linkedStoreContext: string[];
  linkedProductBlockers: string[];
  recommendedFix: string;
}

export interface DiscoveryIntelligenceInsights {
  storeContextAlignment: {
    brandName: string;
    domain: string;
    verificationStatus: StoreKnowledgeProfile['verificationStatus'];
    businessType: string;
    jsonLdOrganizationFound: boolean;
    primaryProductGroups: string[];
    trustExplanation: string;
  };
  productSemanticReadiness: {
    totalProducts: number;
    productsWithSemanticConflicts: number;
    productsWithVariantCollisions: number;
    avgConfidenceScore: number;
    avgCategorySchemaCoverage: number;
  };
  dimensionExplanations: DiscoveryDimensionIntelligenceInsight[];
  prioritizedRemediationPlan: Array<{
    priority: 'critical' | 'high' | 'medium';
    title: string;
    reason: string;
    action: string;
  }>;
}

export function buildDiscoveryIntelligenceInsights(params: {
  readiness: DiscoveryAuditResult;
  storeKnowledge: StoreKnowledgeProfile;
  productKnowledgeList: ProductKnowledgeRecord[];
}): DiscoveryIntelligenceInsights {
  const { readiness, storeKnowledge, productKnowledgeList } = params;

  const productsWithSemanticConflicts = productKnowledgeList.filter(
    (pk) =>
      pk.semanticUnderstanding.consistencyChecks.some((c) => c.status === 'conflict') ||
      pk.semanticUnderstanding.productVsVariantConflicts.length > 0
  ).length;
  const productsWithVariantCollisions = productKnowledgeList.filter(
    (pk) => pk.variantRelationships.hasVariantCollisions
  ).length;
  const avgConfidenceScore =
    productKnowledgeList.length > 0
      ? Math.round(
          productKnowledgeList.reduce((s, pk) => s + pk.confidenceBreakdown.overallScore, 0) /
            productKnowledgeList.length
        )
      : 0;
  const avgCategorySchemaCoverage =
    productKnowledgeList.length > 0
      ? Math.round(
          (productKnowledgeList.reduce((s, pk) => s + pk.categorySchema.coverageRatio, 0) /
            productKnowledgeList.length) *
            100
        )
      : 0;

  const findingsByDim = new Map<string, typeof readiness.findings>();
  for (const f of readiness.findings) {
    const arr = findingsByDim.get(f.dimension) || [];
    arr.push(f);
    findingsByDim.set(f.dimension, arr);
  }

  const dimensionExplanations: DiscoveryDimensionIntelligenceInsight[] = Object.values(
    readiness.dimensions
  ).map((dim) => {
    const dimFindings = findingsByDim.get(dim.dimension) || [];
    const ratio = dim.maxScore > 0 ? dim.score / dim.maxScore : 0;
    const linkedStoreContext: string[] = [];
    const linkedProductBlockers = dimFindings
      .slice(0, 4)
      .map((f) => `${f.productTitle}: ${f.title}`);

    if (dim.dimension === 'url_canonical') {
      linkedStoreContext.push(
        `Store domain "${storeKnowledge.brandIdentity.primaryDomain.value || 'unset'}" (${storeKnowledge.verificationStatus})`
      );
    } else if (dim.dimension === 'store_identity' || dim.dimension === 'brand_authority') {
      linkedStoreContext.push(
        `Brand "${storeKnowledge.brandIdentity.publicBrandName.value || 'unset'}"`,
        `Organization JSON-LD: ${storeKnowledge.storeContext.jsonLdOrganizationFound ? 'detected' : 'not detected'}`
      );
    } else if (dim.dimension === 'structured_attributes') {
      linkedStoreContext.push(`Average category schema attribute coverage: ${avgCategorySchemaCoverage}%`);
    } else if (dim.dimension === 'variants_integrity') {
      linkedStoreContext.push(`Products with variant collisions: ${productsWithVariantCollisions}`);
    }

    const explanation =
      ratio >= 0.9
        ? `${dim.name} is performing strongly (${dim.score}/${dim.maxScore}) with ${dim.passedCount} passed check(s).`
        : dimFindings.length > 0
        ? `${dim.name} scored ${dim.score}/${dim.maxScore} because ${dim.failedCount} check(s) failed — primary blocker: ${dimFindings[0].evidence}`
        : `${dim.name} scored ${dim.score}/${dim.maxScore} (${dim.notAssessedCount} product(s) unassessed).`;

    const recommendedFix =
      dimFindings[0]?.recommendation ||
      (storeKnowledge.verificationStatus !== 'independently_verified' && dim.dimension === 'url_canonical'
        ? 'Complete DNS TXT or HTTPS .well-known domain verification and ensure HTTPS canonical offer URLs match your verified domain.'
        : `Maintain complete, non-conflicting structured attributes for ${dim.name}.`);

    return {
      dimension: dim.dimension,
      name: dim.name,
      score: dim.score,
      maxScore: dim.maxScore,
      explanation,
      linkedStoreContext,
      linkedProductBlockers,
      recommendedFix,
    };
  });

  const prioritizedRemediationPlan: DiscoveryIntelligenceInsights['prioritizedRemediationPlan'] = [];
  if (storeKnowledge.verificationStatus !== 'independently_verified') {
    prioritizedRemediationPlan.push({
      priority: 'high',
      title: 'Verify Store Domain Ownership',
      reason: `Domain "${storeKnowledge.brandIdentity.primaryDomain.value || 'not configured'}" is "${storeKnowledge.verificationStatus}", limiting merchant authority confidence for AI crawlers.`,
      action: 'Verify domain ownership via DNS TXT or /.well-known/aixshop-verification.txt in Business Profile.',
    });
  }
  if (productsWithSemanticConflicts > 0 || productsWithVariantCollisions > 0) {
    prioritizedRemediationPlan.push({
      priority: 'critical',
      title: 'Resolve Product Semantic & Variant Conflicts',
      reason: `${productsWithSemanticConflicts} product(s) have title/description/attribute contradictions and ${productsWithVariantCollisions} have SKU/option collisions.`,
      action: 'Review Product Intelligence conflicts on affected products before syncing feeds or AI hubs.',
    });
  }
  for (const dim of dimensionExplanations
    .filter((d) => d.maxScore > 0 && d.score < d.maxScore)
    .sort((a, b) => a.score / a.maxScore - b.score / b.maxScore)
    .slice(0, 3)) {
    prioritizedRemediationPlan.push({
      priority: dim.score / dim.maxScore < 0.5 ? 'critical' : 'high',
      title: `Strengthen ${dim.name} (${dim.score}/${dim.maxScore})`,
      reason: dim.explanation,
      action: dim.recommendedFix,
    });
  }

  return {
    storeContextAlignment: {
      brandName: storeKnowledge.brandIdentity.publicBrandName.value,
      domain: storeKnowledge.brandIdentity.primaryDomain.value,
      verificationStatus: storeKnowledge.verificationStatus,
      businessType: storeKnowledge.businessType.value,
      jsonLdOrganizationFound: storeKnowledge.storeContext.jsonLdOrganizationFound,
      primaryProductGroups: storeKnowledge.primaryProductGroups.value,
      trustExplanation:
        storeKnowledge.verificationStatus === 'independently_verified'
          ? 'Domain ownership is independently verified; Store Knowledge signals align with canonical offer URL checks.'
          : 'Store identity is self-declared or unverified; complete DNS/well-known domain verification for independent proof.',
    },
    productSemanticReadiness: {
      totalProducts: productKnowledgeList.length,
      productsWithSemanticConflicts,
      productsWithVariantCollisions,
      avgConfidenceScore,
      avgCategorySchemaCoverage,
    },
    dimensionExplanations,
    prioritizedRemediationPlan,
  };
}
