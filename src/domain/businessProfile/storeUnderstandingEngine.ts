import { Product, StoreProfile } from '../../types';
import { ShopifyConnectionRecord } from '../../server/shopify/types';
import { WorkspaceBusinessProfile } from './types';
import {
  AiProviderRuntimeStatus,
  AttributedValue,
  FactVerificationStatus,
  ProvenanceRecord,
  StoreKnowledgeProfile,
  StoreSourceEvidenceEntry,
} from '../intelligence/types';
import { AiProviderAnalysisResult, AiStoreAnalysisOutput } from '../../server/ai/aiProvider';

export interface ParsedStorefrontSignals {
  pageTitle?: string;
  metaDescription?: string;
  siteName?: string;
  language?: string;
  jsonLdOrganizationFound: boolean;
  organizationName?: string;
  organizationDescription?: string;
  organizationUrl?: string;
  sameAs: string[];
  aboutSnippet?: string;
}

function stripHtmlTags(input: string): string {
  return input
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaContent(html: string, attrName: string, attrValue: string): string | undefined {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`<meta[^>]+${attrName}=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${escaped}["']`, 'i');
  const m = html.match(re1) || html.match(re2);
  return m?.[1]?.trim() || undefined;
}

export function parseStorefrontHtmlSignals(html?: string | null): ParsedStorefrontSignals {
  if (!html || typeof html !== 'string') {
    return {
      jsonLdOrganizationFound: false,
      sameAs: [],
    };
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const langMatch = html.match(/<html[^>]+lang=["']([^"']+)["']/i);
  const pageTitle = titleMatch?.[1]?.replace(/\s+/g, ' ').trim();
  const metaDescription =
    extractMetaContent(html, 'name', 'description') ||
    extractMetaContent(html, 'property', 'og:description');
  const siteName = extractMetaContent(html, 'property', 'og:site_name');
  const language = langMatch?.[1]?.trim();

  let jsonLdOrganizationFound = false;
  let organizationName: string | undefined;
  let organizationDescription: string | undefined;
  let organizationUrl: string | undefined;
  const sameAs: string[] = [];

  const ldRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = ldRegex.exec(html)) !== null) {
    const rawJson = (match[1] || '').trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      const nodes: any[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.['@graph'])
        ? parsed['@graph']
        : [parsed];
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
        const isOrg = types.some((t: any) =>
          typeof t === 'string' &&
          ['organization', 'localbusiness', 'onlinestore', 'store', 'corporation'].includes(t.toLowerCase())
        );
        if (isOrg) {
          jsonLdOrganizationFound = true;
          if (!organizationName && typeof node.name === 'string') {
            organizationName = node.name.trim();
          }
          if (!organizationDescription && typeof node.description === 'string') {
            organizationDescription = node.description.trim();
          }
          if (!organizationUrl && typeof node.url === 'string') {
            organizationUrl = node.url.trim();
          }
          if (Array.isArray(node.sameAs)) {
            for (const s of node.sameAs) {
              if (typeof s === 'string' && s.trim()) sameAs.push(s.trim());
            }
          }
        }
      }
    } catch {
      // Skip malformed JSON-LD blocks cleanly
    }
  }

  const aboutSnippet = stripHtmlTags(html).slice(0, 600);

  return {
    pageTitle,
    metaDescription,
    siteName,
    language,
    jsonLdOrganizationFound,
    organizationName,
    organizationDescription,
    organizationUrl,
    sameAs: Array.from(new Set(sameAs)),
    aboutSnippet,
  };
}

function makeProvenance(
  source: ProvenanceRecord['source'],
  extractionMethod: ProvenanceRecord['extractionMethod'],
  evidence: string,
  confidence: number,
  verificationStatus: FactVerificationStatus,
  timestamp: string,
  isSimulated?: boolean
): ProvenanceRecord {
  return {
    source,
    extractionMethod,
    evidence,
    confidence: Math.max(0, Math.min(1, Number(confidence.toFixed(2)))),
    verificationStatus,
    timestamp,
    ...(isSimulated ? { isSimulated: true } : {}),
  };
}

function wrapValue<T>(value: T, provenance: ProvenanceRecord): AttributedValue<T> {
  return { value, provenance };
}

export interface BuildStoreKnowledgeInput {
  workspaceId: string;
  storeProfile?: StoreProfile | null;
  businessProfile?: WorkspaceBusinessProfile | null;
  shopifyConnection?: ShopifyConnectionRecord | null;
  products: Product[];
  storefrontHtml?: string | null;
  storefrontUrl?: string | null;
  aboutUsHtml?: string | null;
  aiAnalysis?: AiProviderAnalysisResult<AiStoreAnalysisOutput> | null;
  aiProviderStatus: AiProviderRuntimeStatus;
}

export function buildStoreKnowledgeProfile(input: BuildStoreKnowledgeInput): StoreKnowledgeProfile {
  const nowIso = new Date().toISOString();
  const { storeProfile, businessProfile, shopifyConnection, products } = input;

  const homepageSignals = parseStorefrontHtmlSignals(input.storefrontHtml);
  const aboutSignals = parseStorefrontHtmlSignals(input.aboutUsHtml);

  const isExternallyVerified = businessProfile?.verificationStatus === 'independently_verified';
  const hasShopifyOAuth = Boolean(shopifyConnection?.status === 'connected' || storeProfile?.shopifyConnected);

  const categories = Array.from(
    new Set(products.map((p) => (p.category || '').trim()).filter((c) => c && c.toLowerCase() !== 'uncategorized'))
  );
  const brands = Array.from(
    new Set(products.map((p) => (p.brand || '').trim()).filter((b) => b && !['unknown', 'unspecified'].includes(b.toLowerCase())))
  );
  const currencies = Array.from(
    new Set(
      products
        .flatMap((p) => (p.offers || []).map((o) => o.currency))
        .concat(storeProfile?.currency ? [storeProfile.currency] : [])
        .filter(Boolean)
    )
  );
  const allPrices = products
    .flatMap((p) => (p.variants || []).map((v) => v.price).filter((pr): pr is number => typeof pr === 'number' && pr > 0));
  const priceRangeMin = allPrices.length > 0 ? Math.min(...allPrices) : null;
  const priceRangeMax = allPrices.length > 0 ? Math.max(...allPrices) : null;

  const totalVariants = products.reduce((sum, p) => sum + (p.variants?.length || 0), 0);

  // Brand Identity resolution with strict provenance separation
  const resolvedBrandName =
    businessProfile?.publicBrandName?.trim() ||
    homepageSignals.organizationName ||
    homepageSignals.siteName ||
    storeProfile?.name?.trim() ||
    brands[0] ||
    '';

  const brandSource = businessProfile?.publicBrandName?.trim()
    ? 'merchant_self_declared'
    : homepageSignals.organizationName || homepageSignals.siteName
    ? 'public_storefront'
    : hasShopifyOAuth
    ? 'shopify_oauth'
    : 'deterministic_parser';

  const resolvedDomain =
    (isExternallyVerified ? businessProfile?.primaryDomain?.trim() : '') ||
    shopifyConnection?.shopDomain ||
    businessProfile?.primaryDomain?.trim() ||
    storeProfile?.domain?.trim() ||
    '';

  const domainVerification: FactVerificationStatus = isExternallyVerified
    ? 'verified'
    : hasShopifyOAuth && resolvedDomain === shopifyConnection?.shopDomain
    ? 'verified'
    : businessProfile?.primaryDomain?.trim()
    ? 'self_declared'
    : 'unverified';

  const domainProvenance = isExternallyVerified
    ? makeProvenance(
        'external_verified',
        businessProfile?.verificationSource?.includes('well_known')
          ? 'well_known_https_verification'
          : 'dns_txt_verification',
        `Verified via ${businessProfile?.verificationSource || 'external domain challenge'}`,
        1.0,
        'verified',
        businessProfile?.lastVerifiedAt || nowIso
      )
    : hasShopifyOAuth && shopifyConnection?.shopDomain
    ? makeProvenance(
        'shopify_oauth',
        'shopify_graphql_sync',
        `Verified via active Shopify OAuth connection (${shopifyConnection.shopDomain})`,
        0.95,
        'verified',
        shopifyConnection.lastVerifiedAt || nowIso
      )
    : makeProvenance(
        businessProfile?.primaryDomain ? 'merchant_self_declared' : 'deterministic_parser',
        'merchant_input',
        businessProfile?.primaryDomain
          ? `Merchant self-declared domain "${businessProfile.primaryDomain}" (not yet externally verified)`
          : 'No verified domain configured',
        businessProfile?.primaryDomain ? 0.55 : 0.1,
        domainVerification,
        nowIso
      );

  const aiData = input.aiAnalysis?.usedAi ? input.aiAnalysis.data : undefined;
  const aiSimulated = Boolean(input.aiAnalysis?.isSimulated);
  const aiMethod: ProvenanceRecord['extractionMethod'] = aiSimulated ? 'mock_ai_provider' : 'gemini_ai';

  // Business description combines factual merchant/storefront first, AI only if unavailable or tagged separately
  const factualDescription =
    businessProfile?.brandDescription?.trim() ||
    homepageSignals.organizationDescription ||
    aboutSignals.metaDescription ||
    homepageSignals.metaDescription ||
    '';

  const descriptionAttr = factualDescription
    ? wrapValue(
        factualDescription,
        makeProvenance(
          businessProfile?.brandDescription?.trim() ? 'merchant_self_declared' : 'public_storefront',
          businessProfile?.brandDescription?.trim() ? 'merchant_input' : homepageSignals.organizationDescription ? 'json_ld_parser' : 'html_meta_parser',
          businessProfile?.brandDescription?.trim()
            ? 'Provided in merchant Business Profile'
            : 'Extracted from public storefront meta/JSON-LD',
          businessProfile?.brandDescription?.trim() ? 0.8 : 0.72,
          businessProfile?.brandDescription?.trim() ? 'self_declared' : 'unverified',
          nowIso
        )
      )
    : aiData?.positioningSummary
    ? wrapValue(
        aiData.positioningSummary,
        makeProvenance(
          'ai_inference',
          aiMethod,
          `Inferred by ${input.aiAnalysis?.providerName || 'AI provider'} from catalog & store context`,
          aiData.confidence,
          'ai_inferred',
          nowIso,
          aiSimulated
        )
      )
    : wrapValue(
        categories.length > 0
          ? `Catalog includes ${products.length} product(s) across ${categories.join(', ')}.`
          : 'No factual store description provided yet.',
        makeProvenance(
          'deterministic_parser',
          'deterministic_nlp',
          'Derived deterministically from active workspace catalog metadata',
          categories.length > 0 ? 0.5 : 0.1,
          'unverified',
          nowIso
        )
      );

  // Business Type
  const deterministicBusinessType = hasShopifyOAuth
    ? 'Shopify Direct-to-Consumer Merchant'
    : products.some((p) => (p.offers || []).some((o) => o.channel === 'B2B Wholesale'))
    ? 'Multi-Channel / Hybrid B2B & DTC Retailer'
    : products.length > 0
    ? 'E-Commerce Online Storefront'
    : 'Unconfigured Merchant Workspace';

  const businessTypeAttr = aiData?.businessType
    ? wrapValue(
        aiData.businessType,
        makeProvenance(
          'ai_inference',
          aiMethod,
          `AI classification based on ${categories.length} category signals and store identity`,
          aiData.confidence,
          'ai_inferred',
          nowIso,
          aiSimulated
        )
      )
    : wrapValue(
        deterministicBusinessType,
        makeProvenance(
          hasShopifyOAuth ? 'shopify_oauth' : 'deterministic_parser',
          hasShopifyOAuth ? 'shopify_graphql_sync' : 'deterministic_nlp',
          hasShopifyOAuth
            ? `Active Shopify store (${shopifyConnection?.shopDomain})`
            : `Inferred from ${products.length} catalog products & offer channels`,
          hasShopifyOAuth ? 0.9 : 0.65,
          hasShopifyOAuth ? 'verified' : 'unverified',
          nowIso
        )
      );

  // Sales Channels (observed from offers + connectors)
  const observedChannels = Array.from(
    new Set<string>([
      ...products.flatMap((p) => (p.offers || []).map((o) => o.channel)),
      ...(hasShopifyOAuth ? ['Shopify Online Store'] : []),
      ...(storeProfile?.connectors?.filter((c) => c.status === 'connected').map((c) => c.name) || []),
    ])
  );
  const salesChannels =
    observedChannels.length > 0 ? observedChannels : aiData?.salesChannels || [];

  // Markets & Languages
  const markets = Array.from(
    new Set(
      [
        ...(currencies.includes('USD') ? ['United States / USD'] : []),
        ...(currencies.includes('THB') ? ['Thailand / THB'] : []),
        ...(currencies.includes('EUR') ? ['Europe / EUR'] : []),
        ...(currencies.includes('GBP') ? ['United Kingdom / GBP'] : []),
        ...(aiData?.marketsAndCountries || []),
      ].filter(Boolean)
    )
  );
  const languages = Array.from(
    new Set(
      [
        ...(homepageSignals.language ? [homepageSignals.language] : []),
        ...(aiData?.languages || []),
      ].filter(Boolean)
    )
  );
  if (languages.length === 0 && products.length > 0) {
    languages.push('en (catalog text observed)');
  }

  // Differentiators & Keywords
  const deterministicKeywords = Array.from(
    new Set([resolvedBrandName, ...categories, ...brands].map((s) => s.trim()).filter(Boolean))
  ).slice(0, 12);

  const differentiators =
    aiData?.differentiators && aiData.differentiators.length > 0
      ? wrapValue(
          aiData.differentiators,
          makeProvenance('ai_inference', aiMethod, 'Extracted store differentiators from brand/catalog context', aiData.confidence, 'ai_inferred', nowIso, aiSimulated)
        )
      : wrapValue(
          [
            ...(products.some((p) => (p.evidenceDocuments || []).some((e) => e.status === 'verified'))
              ? ['Catalog includes externally verified product documentation']
              : []),
            ...(homepageSignals.jsonLdOrganizationFound ? ['Storefront publishes Schema.org Organization markup'] : []),
            ...(businessProfile?.returnPolicyUrl ? ['Public shipping/return policy URLs declared'] : []),
          ],
          makeProvenance(
            'deterministic_parser',
            'deterministic_nlp',
            'Observed from catalog evidence, storefront markup, and declared policies',
            0.7,
            'unverified',
            nowIso
          )
        );

  const sourceEvidence: StoreSourceEvidenceEntry[] = [];
  if (businessProfile && (businessProfile.legalBusinessName || businessProfile.publicBrandName || businessProfile.primaryDomain)) {
    sourceEvidence.push({
      sourceType: isExternallyVerified ? 'domain_verification' : 'merchant_profile',
      summary: `Business Profile (${businessProfile.publicBrandName || businessProfile.legalBusinessName || 'Unnamed'})`,
      url: businessProfile.officialWebsite || undefined,
      observedAt: businessProfile.updatedAt || nowIso,
      verificationStatus: isExternallyVerified ? 'verified' : 'self_declared',
    });
  }
  if (hasShopifyOAuth && shopifyConnection) {
    sourceEvidence.push({
      sourceType: 'shopify_oauth',
      summary: `Connected Shopify store ${shopifyConnection.shopDomain} (${shopifyConnection.grantedScopes.length} scopes)`,
      url: `https://${shopifyConnection.shopDomain}`,
      observedAt: shopifyConnection.lastVerifiedAt || shopifyConnection.installedAt,
      verificationStatus: 'verified',
    });
  }
  if (input.storefrontHtml) {
    sourceEvidence.push({
      sourceType: 'public_storefront',
      summary: homepageSignals.jsonLdOrganizationFound
        ? `Public storefront HTML + Organization JSON-LD parsed (${homepageSignals.organizationName || homepageSignals.pageTitle || 'page'})`
        : `Public storefront HTML meta parsed (${homepageSignals.pageTitle || 'page'})`,
      url: input.storefrontUrl || undefined,
      observedAt: nowIso,
      verificationStatus: 'unverified',
    });
  }
  if (products.length > 0) {
    sourceEvidence.push({
      sourceType: 'catalog_aggregate',
      summary: `Catalog aggregate from ${products.length} product(s) and ${totalVariants} variant(s)`,
      observedAt: nowIso,
      verificationStatus: 'unverified',
    });
  }
  if (aiData) {
    sourceEvidence.push({
      sourceType: 'ai_inference',
      summary: `${aiSimulated ? 'Mock AI Provider' : 'Gemini AI'} store context inference (${input.aiAnalysis?.model || 'model'})`,
      observedAt: input.aiAnalysis?.analyzedAt || nowIso,
      verificationStatus: 'ai_inferred',
    });
  }

  return {
    id: `skp_${input.workspaceId}`,
    workspaceId: input.workspaceId,
    brandIdentity: {
      publicBrandName: wrapValue(
        resolvedBrandName,
        makeProvenance(
          brandSource,
          brandSource === 'merchant_self_declared' ? 'merchant_input' : brandSource === 'public_storefront' ? 'html_meta_parser' : 'shopify_graphql_sync',
          resolvedBrandName ? `Resolved from ${brandSource}` : 'Public brand name missing',
          resolvedBrandName ? (isExternallyVerified ? 0.95 : 0.75) : 0.1,
          isExternallyVerified ? 'verified' : brandSource === 'merchant_self_declared' ? 'self_declared' : 'unverified',
          nowIso
        )
      ),
      legalBusinessName: wrapValue(
        businessProfile?.legalBusinessName?.trim() || '',
        makeProvenance(
          'merchant_self_declared',
          'merchant_input',
          businessProfile?.legalBusinessName?.trim()
            ? 'Legal business name entered in Business Profile'
            : 'Legal business name not declared',
          businessProfile?.legalBusinessName?.trim() ? 0.75 : 0.05,
          isExternallyVerified ? 'verified' : businessProfile?.legalBusinessName?.trim() ? 'self_declared' : 'unverified',
          nowIso
        )
      ),
      primaryDomain: wrapValue(resolvedDomain, domainProvenance),
      officialWebsite: wrapValue(
        businessProfile?.officialWebsite?.trim() || storeProfile?.websiteUrl?.trim() || (resolvedDomain ? `https://${resolvedDomain}` : ''),
        domainProvenance
      ),
    },
    businessType: businessTypeAttr,
    productCategories: wrapValue(
      categories,
      makeProvenance(
        'deterministic_parser',
        'deterministic_nlp',
        `Observed ${categories.length} distinct category values across ${products.length} products`,
        categories.length > 0 ? 0.9 : 0.2,
        'unverified',
        nowIso
      )
    ),
    businessDescription: descriptionAttr,
    primaryProductGroups: wrapValue(
      aiData?.primaryProductGroups?.length ? aiData.primaryProductGroups : categories.slice(0, 6),
      makeProvenance(
        aiData?.primaryProductGroups?.length ? 'ai_inference' : 'deterministic_parser',
        aiData?.primaryProductGroups?.length ? aiMethod : 'deterministic_nlp',
        aiData?.primaryProductGroups?.length ? 'AI-grouped primary product lines' : 'Top catalog product categories',
        aiData?.primaryProductGroups?.length ? aiData.confidence : 0.8,
        aiData?.primaryProductGroups?.length ? 'ai_inferred' : 'unverified',
        nowIso,
        aiData?.primaryProductGroups?.length ? aiSimulated : false
      )
    ),
    targetCustomers: wrapValue(
      aiData?.targetCustomers || [],
      makeProvenance(
        aiData?.targetCustomers?.length ? 'ai_inference' : 'deterministic_parser',
        aiData?.targetCustomers?.length ? aiMethod : 'deterministic_nlp',
        aiData?.targetCustomers?.length
          ? 'Inferred customer segments from store & catalog data'
          : 'No verified target customer segments provided (requires merchant input or AI analysis)',
        aiData?.targetCustomers?.length ? aiData.confidence : 0.2,
        aiData?.targetCustomers?.length ? 'ai_inferred' : 'unverified',
        nowIso,
        aiData?.targetCustomers?.length ? aiSimulated : false
      )
    ),
    marketsAndCountries: wrapValue(
      markets,
      makeProvenance(
        'deterministic_parser',
        'deterministic_nlp',
        currencies.length > 0 ? `Derived from catalog currency (${currencies.join(', ')})` : 'No explicit market/currency signal',
        markets.length > 0 ? 0.7 : 0.2,
        'unverified',
        nowIso
      )
    ),
    languages: wrapValue(
      languages,
      makeProvenance(
        homepageSignals.language ? 'public_storefront' : 'deterministic_parser',
        homepageSignals.language ? 'html_meta_parser' : 'deterministic_nlp',
        homepageSignals.language ? `HTML lang="${homepageSignals.language}"` : 'Observed from catalog text',
        homepageSignals.language ? 0.9 : 0.55,
        'unverified',
        nowIso
      )
    ),
    salesChannels: wrapValue(
      salesChannels,
      makeProvenance(
        'deterministic_parser',
        'deterministic_nlp',
        `Detected ${salesChannels.length} channel(s) from offers and active store connectors`,
        salesChannels.length > 0 ? 0.85 : 0.2,
        hasShopifyOAuth ? 'verified' : 'unverified',
        nowIso
      )
    ),
    differentiators,
    brandKeywords: wrapValue(
      aiData?.brandKeywords?.length ? aiData.brandKeywords : deterministicKeywords,
      makeProvenance(
        aiData?.brandKeywords?.length ? 'ai_inference' : 'deterministic_parser',
        aiData?.brandKeywords?.length ? aiMethod : 'deterministic_nlp',
        'Keywords derived from brand identity, categories, and catalog titles',
        aiData?.brandKeywords?.length ? aiData.confidence : 0.75,
        aiData?.brandKeywords?.length ? 'ai_inferred' : 'unverified',
        nowIso,
        aiData?.brandKeywords?.length ? aiSimulated : false
      )
    ),
    storeContext: {
      summary:
        products.length > 0
          ? `${resolvedBrandName || 'Merchant store'} operates with ${products.length} product(s) and ${totalVariants} variant(s) across ${categories.length || 1} category group(s).`
          : `${resolvedBrandName || 'Merchant workspace'} currently has no synced catalog products.`,
      totalProducts: products.length,
      totalVariants,
      hasShopifySync: hasShopifyOAuth,
      hasPublicStorefrontSchema: Boolean(input.storefrontHtml),
      jsonLdOrganizationFound: homepageSignals.jsonLdOrganizationFound || aboutSignals.jsonLdOrganizationFound,
    },
    marketContext: {
      primaryCurrency: currencies[0] || storeProfile?.currency || 'USD',
      priceRangeMin,
      priceRangeMax,
      positioningSignal:
        priceRangeMin !== null && priceRangeMax !== null
          ? `${currencies[0] || 'USD'} ${priceRangeMin.toFixed(2)} – ${priceRangeMax.toFixed(2)}`
          : 'Pricing unavailable',
    },
    sourceEvidence,
    verificationStatus: businessProfile?.verificationStatus || 'not_verified',
    verificationDetails: {
      method: businessProfile?.verificationSource?.includes('well_known')
        ? 'https_well_known'
        : businessProfile?.verificationSource?.includes('dns_txt')
        ? 'dns_txt'
        : hasShopifyOAuth
        ? 'shopify_oauth'
        : null,
      domain: resolvedDomain || null,
      verifiedAt: businessProfile?.lastVerifiedAt || null,
    },
    aiProviderStatus: input.aiProviderStatus,
    lastAnalyzedAt: nowIso,
    limitationsNotice: isExternallyVerified
      ? 'Domain ownership is independently verified; merchant-declared legal details and AI-inferred fields remain clearly tagged by provenance.'
      : 'Merchant self-declared and AI-inferred fields are NOT externally verified until DNS TXT or HTTPS .well-known domain proof passes.',
  };
}
