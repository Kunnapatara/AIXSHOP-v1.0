export type PreflightClassification =
  | 'VALID_EXISTING_SCHEMA'
  | 'NO_EXISTING_SCHEMA'
  | 'INVALID_EXISTING_SCHEMA'
  | 'CONFLICTING_SCHEMA'
  | 'UNABLE_TO_VERIFY';

export type VerificationOutcome =
  | 'live_storefront_verified'
  | 'failed'
  | 'deactivated_confirmed'
  | 'unverified';

export interface ConsentAShopifyOAuthState {
  granted: boolean;
  connected: boolean;
  shopDomain: string | null;
  scopes: string[];
  reauthorizationRequired: boolean;
}

export interface ConsentBStructuredDataState {
  granted: boolean;
  grantedAt: string | null;
  grantedByUserId: string | null;
  policyVersion: string;
  preflightClassificationAtConsent: PreflightClassification | null;
  revokedAt: string | null;
  revokedByUserId: string | null;
  disclosedFields: string[];
}

export interface ConsentCProductFeedState {
  granted: false;
  activeInPhase1: false;
  note: string;
}

export interface ShopifyLiveVariantReference {
  id: string;
  title: string;
  sku: string | null;
  barcode: string | null;
  price: string | null;
  currencyCode: string;
  availableForSale: boolean;
  inventoryQuantity?: number | null;
}

export interface ShopifyLiveProductReference {
  id: string;
  handle: string;
  title: string;
  vendor?: string | null;
  productUrl: string;
  onlineStoreUrl?: string | null;
  currencyCode: string;
  variants: ShopifyLiveVariantReference[];
}

export type StorefrontFetchStatus =
  | 'ok'
  | 'password_protected'
  | 'bot_blocked'
  | 'non_html'
  | 'http_error'
  | 'timeout'
  | 'size_limit'
  | 'ssrf_blocked'
  | 'network_error';

export interface SchemaFieldDiff {
  field: string;
  status: 'match' | 'mismatch' | 'missing' | 'markets_currency_difference' | 'info';
  expected?: string | null;
  observed?: string | null;
  message: string;
}

export interface JsonLdBlockInspection {
  index: number;
  id: string | null;
  isAixshopBlock: boolean;
  parseError: string | null;
  rootTypes: string[];
  productEntitiesCount: number;
  productGroupEntitiesCount: number;
}

export interface StorefrontUrlInspection {
  url: string;
  productHandle: string;
  productTitle: string;
  fetchStatus: StorefrontFetchStatus;
  httpStatus?: number;
  finalUrl?: string;
  errorMessage?: string;
  totalJsonLdScripts: number;
  parseErrors: number;
  aixshopBlockCount: number;
  thirdPartyProductBlockCount: number;
  existingClassification: PreflightClassification;
  blocks: JsonLdBlockInspection[];
  diffs: SchemaFieldDiff[];
  issues: string[];
  warnings: string[];
  marketsCurrencyDifferenceDetected: boolean;
}

export interface PreflightResult {
  executedAt: string;
  classification: PreflightClassification;
  summary: string;
  recommendation: string;
  inspectedUrls: StorefrontUrlInspection[];
  representativeCount: number;
  duplicateBlocksDetected: boolean;
  conflictingSchemasDetected: boolean;
  limitationsNote: string;
}

export interface OutcomeBoundaryNotice {
  localValidation: string;
  liveStorefrontVerification: string;
  googleRichResults: string;
  searchIndexing: string;
  aiDiscovery: string;
}

export interface VerificationResult {
  executedAt: string;
  mode: 'activation' | 'removal';
  outcome: VerificationOutcome;
  summary: string;
  targetUrl: string | null;
  productHandle: string | null;
  aixshopScriptFound: boolean;
  aixshopBlockCount: number;
  thirdPartySchemaPresent: boolean;
  jsonLdValid: boolean;
  matchesShopifyAdminData: boolean;
  marketsCurrencyDifferenceDetected: boolean;
  diffs: SchemaFieldDiff[];
  issues: string[];
  warnings: string[];
  outcomeBoundaryNotice: OutcomeBoundaryNotice;
}

export interface StorefrontStructuredDataMetadata {
  schemaVersion: 1;
  consentB: ConsentBStructuredDataState;
  consentC: {
    granted: false;
    activeInPhase1: false;
  };
  lastPreflight: PreflightResult | null;
  lastVerification: VerificationResult | null;
  updatedAt: string;
}

export interface StorefrontExtensionLinks {
  themeEditorAppsUrl: string | null;
  activateAppEmbedUrl: string | null;
  extensionHandle: string;
  extensionUuidConfigured: boolean;
}

export interface StorefrontStatusResponse {
  shopConnected: boolean;
  shopDomain: string | null;
  primaryDomainHost: string | null;
  consentA: ConsentAShopifyOAuthState;
  consentB: ConsentBStructuredDataState;
  consentC: ConsentCProductFeedState;
  lastPreflight: PreflightResult | null;
  lastVerification: VerificationResult | null;
  extensionLinks: StorefrontExtensionLinks;
  limitationsNotice: string;
  deactivationNotice: string;
  reauthorizationNotice: string | null;
}

export const STOREFRONT_STRUCTURED_DATA_POLICY_VERSION = '2026-12-phase1';

export const STOREFRONT_DISCLOSED_PUBLIC_FIELDS: string[] = [
  'Product name / title',
  'Product description (sanitized plain text)',
  'Canonical product URL',
  'Featured product image URL',
  'Brand / vendor name',
  'Variant SKU & valid GTIN/barcode (when present)',
  'Live storefront offer price & currency',
  'Live variant availability (InStock / OutOfStock)',
];

export const STOREFRONT_LIMITATIONS_NOTICE =
  'A Shopify Theme App Embed adds an isolated JSON-LD script in <head> and cannot automatically suppress or overwrite structured data injected by your existing Shopify theme or third-party SEO apps. Review any detected schema conflicts before enabling.';

export const STOREFRONT_DEACTIVATION_NOTICE =
  'Revoking Consent B inside AIXSHOP prevents future AIXSHOP-assisted checks, but does NOT automatically turn off a Shopify Theme App Embed. To stop rendering AIXSHOP JSON-LD on your live storefront, disable the App Embed inside Shopify Theme Editor and click Save.';

export const DEFAULT_OUTCOME_BOUNDARY_NOTICE: OutcomeBoundaryNotice = {
  localValidation:
    'Confirms only that catalog records and liquid JSON-LD formatting rules pass AIXSHOP structural checks.',
  liveStorefrontVerification:
    'Confirms only that the live public product HTML contains #aixshop-product-schema JSON-LD matching fresh Shopify Admin product data.',
  googleRichResults:
    'NOT guaranteed. Google Rich Results eligibility depends on Google Search parsing, Merchant Center rules, and competing theme markup.',
  searchIndexing:
    'NOT guaranteed. Rendering valid JSON-LD does not guarantee immediate crawling, indexing, or ranking changes.',
  aiDiscovery:
    'NOT guaranteed. AI answer engines and shopping surfaces crawl and rank pages independently according to their own pipelines.',
};
