export type ProvenanceSource =
  | 'merchant_self_declared'
  | 'shopify_oauth'
  | 'public_storefront'
  | 'ai_inference'
  | 'deterministic_parser'
  | 'external_verified';

export type ExtractionMethod =
  | 'merchant_input'
  | 'shopify_graphql_sync'
  | 'json_ld_parser'
  | 'html_meta_parser'
  | 'deterministic_nlp'
  | 'gemini_ai'
  | 'mock_ai_provider'
  | 'dns_txt_verification'
  | 'well_known_https_verification';

export type FactVerificationStatus =
  | 'verified'
  | 'unverified'
  | 'self_declared'
  | 'ai_inferred'
  | 'conflicting';

export type AiProviderRuntimeStatus =
  | 'configured'
  | 'not_configured'
  | 'mock_test'
  | 'unavailable';

export interface ProvenanceRecord {
  source: ProvenanceSource;
  evidence: string;
  extractionMethod: ExtractionMethod;
  confidence: number; // 0.0 - 1.0
  verificationStatus: FactVerificationStatus;
  timestamp: string;
  isSimulated?: boolean;
}

export interface AttributedValue<T> {
  value: T;
  provenance: ProvenanceRecord;
}

export interface StoreSourceEvidenceEntry {
  sourceType: 'merchant_profile' | 'shopify_oauth' | 'public_storefront' | 'catalog_aggregate' | 'ai_inference' | 'domain_verification';
  summary: string;
  url?: string;
  observedAt: string;
  verificationStatus: FactVerificationStatus;
}

export interface StoreKnowledgeProfile {
  id: string;
  workspaceId: string;
  brandIdentity: {
    publicBrandName: AttributedValue<string>;
    legalBusinessName: AttributedValue<string>;
    primaryDomain: AttributedValue<string>;
    officialWebsite: AttributedValue<string>;
  };
  businessType: AttributedValue<string>;
  productCategories: AttributedValue<string[]>;
  businessDescription: AttributedValue<string>;
  primaryProductGroups: AttributedValue<string[]>;
  targetCustomers: AttributedValue<string[]>;
  marketsAndCountries: AttributedValue<string[]>;
  languages: AttributedValue<string[]>;
  salesChannels: AttributedValue<string[]>;
  differentiators: AttributedValue<string[]>;
  brandKeywords: AttributedValue<string[]>;
  storeContext: {
    summary: string;
    totalProducts: number;
    totalVariants: number;
    hasShopifySync: boolean;
    hasPublicStorefrontSchema: boolean;
    jsonLdOrganizationFound: boolean;
  };
  marketContext: {
    primaryCurrency: string;
    priceRangeMin: number | null;
    priceRangeMax: number | null;
    positioningSignal: string;
  };
  sourceEvidence: StoreSourceEvidenceEntry[];
  verificationStatus:
    | 'not_verified'
    | 'merchant_self_declared'
    | 'verification_pending'
    | 'verification_failed'
    | 'independently_verified';
  verificationDetails?: {
    method?: 'dns_txt' | 'https_well_known' | 'shopify_oauth' | 'manual_reviewer' | null;
    domain?: string | null;
    verifiedAt?: string | null;
  };
  aiProviderStatus: AiProviderRuntimeStatus;
  lastAnalyzedAt: string;
  limitationsNotice: string;
}

export type DomainVerificationMethod = 'dns_txt' | 'https_well_known';
export type DomainVerificationChallengeStatus = 'pending' | 'verified' | 'failed' | 'expired';

export interface DomainVerificationChallengeRecord {
  id: string;
  workspaceId: string;
  domain: string;
  method: DomainVerificationMethod;
  token: string;
  txtRecordHost: string;
  txtRecordValue: string;
  wellKnownUrl: string;
  status: DomainVerificationChallengeStatus;
  failureReason?: string | null;
  evidence?: Record<string, any> | null;
  expiresAt: string;
  verifiedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProductSemanticUnderstanding {
  primaryFunction: string;
  keyFeatures: string[];
  targetUseCases: string[];
  distinguishingSummary: string;
  similarTitlePeers: Array<{
    productId: string;
    title: string;
    distinguishingDifference: string;
  }>;
  consistencyChecks: Array<{
    checkId: string;
    status: 'consistent' | 'warning' | 'conflict';
    fieldsCompared: string[];
    message: string;
  }>;
  productVsVariantConflicts: Array<{
    variantId: string;
    variantSku: string;
    field: string;
    productValue: string;
    variantValue: string;
    severity: 'high' | 'medium';
    message: string;
  }>;
}

export interface VariantIntelligenceEntry {
  variantId: string;
  parentProductId: string;
  sku: string;
  title: string;
  barcode: string;
  gtinValid: boolean;
  price: number | null;
  inventoryCount?: number | null;
  availability: 'in_stock' | 'out_of_stock' | 'unknown';
  optionPairs: Record<string, string>;
  variantSpecificSpecs: Record<string, string>;
  issues: string[];
  provenance: ProvenanceRecord;
}

export interface ConfidenceScoreBreakdown {
  overallScore: number; // 0 - 100
  sourceTrustScore: number; // 0 - 100
  consistencyScore: number; // 0 - 100
  evidenceDepthScore: number; // 0 - 100
  analysisClarityScore: number; // 0 - 100
  verificationStatus: 'externally_verified' | 'merchant_declared_only' | 'unverified' | 'conflicting';
  explanation: string;
}

export interface CategorySchemaAssessment {
  schemaCategory: string;
  expectedAttributes: string[];
  populatedAttributes: string[];
  missingRecommendedAttributes: string[];
  coverageRatio: number;
}

export interface ProductKnowledgeRecord {
  productId: string;
  title: string;
  brand: string;
  category: string;
  productType: string;
  skuSummary: string;
  structuredAttributes: Record<string, AttributedValue<string | string[] | number | boolean | null>>;
  categorySchema: CategorySchemaAssessment;
  semanticUnderstanding: ProductSemanticUnderstanding;
  variantRelationships: {
    parentProductId: string;
    variantCount: number;
    optionAxes: string[];
    variants: VariantIntelligenceEntry[];
    hasVariantCollisions: boolean;
  };
  confidenceBreakdown: ConfidenceScoreBreakdown;
  verificationStatus: 'externally_verified' | 'merchant_declared_only' | 'unverified' | 'conflicting';
  analyzedAt: string;
}

export type DuplicateMatchTier = 'exact_match' | 'high_similarity' | 'potential_match';
export type ConflictIssueType =
  | 'conflicting_attributes'
  | 'potential_variant_mismatch'
  | 'brand_inconsistency'
  | 'product_identity_conflict';

export interface DuplicateCluster {
  clusterId: string;
  matchTier: DuplicateMatchTier;
  similarityScore: number; // 0 - 1
  productIds: string[];
  productTitles: string[];
  matchedIdentifiers: string[];
  reasons: string[];
  requiresManualReview: true;
  autoMerged: false;
}

export interface CatalogConflictIssue {
  id: string;
  conflictType: ConflictIssueType;
  severity: 'critical' | 'high' | 'medium' | 'low';
  productId: string;
  productTitle: string;
  relatedProductId?: string;
  relatedProductTitle?: string;
  field: string;
  values: string[];
  description: string;
  evidence: string;
}

export interface DuplicateConflictReport {
  totalProductsScanned: number;
  exactMatchCount: number;
  highSimilarityCount: number;
  potentialMatchCount: number;
  conflictCount: number;
  clusters: DuplicateCluster[];
  conflicts: CatalogConflictIssue[];
  policyNotice: string;
}

export interface IntelligenceRecommendation {
  id: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  category:
    | 'store_identity'
    | 'domain_verification'
    | 'product_attributes'
    | 'variant_integrity'
    | 'duplicate_conflict'
    | 'discovery_readiness'
    | 'feed_readiness';
  productId?: string;
  productTitle?: string;
  title: string;
  explanation: string;
  suggestedAction: string;
  linkedEvidence: string[];
  impactScope: 'store' | 'catalog' | 'product';
}

export interface UnifiedProductIntelligenceSnapshot {
  id: string;
  workspaceId: string;
  analyzedAt: string;
  aiProviderStatus: AiProviderRuntimeStatus;
  aiInferenceApplied: boolean;
  storeKnowledge: StoreKnowledgeProfile;
  productKnowledgeList: ProductKnowledgeRecord[];
  duplicateConflictReport: DuplicateConflictReport;
  recommendations: IntelligenceRecommendation[];
  summaryStats: {
    productsAnalyzed: number;
    variantsAnalyzed: number;
    avgConfidenceScore: number;
    externallyVerifiedProductsCount: number;
    exactDuplicatesCount: number;
    highSimilarityCount: number;
    potentialMatchesCount: number;
    conflictsCount: number;
    recommendationsCount: number;
  };
}

export interface FeedPlatformStatusRecord {
  id: string;
  workspaceId: string;
  platform: 'google_merchant_center' | 'meta_commerce' | 'schema_org';
  lifecycleStatus: 'generated' | 'locally_validated' | 'submitted' | 'accepted' | 'rejected' | 'not_connected';
  lastValidatedAt?: string | null;
  lastExportedAt?: string | null;
  lastSubmittedAt?: string | null;
  summary: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

