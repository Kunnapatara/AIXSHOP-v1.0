export const WEBMCP_TOOL_NAMES = [
  'search_products',
  'get_product_details',
  'check_price_availability',
  'compare_products',
] as const;

export type WebMcpToolName = (typeof WEBMCP_TOOL_NAMES)[number];

export const WEBMCP_LIMITS = {
  DEFAULT_SEARCH_LIMIT: 10,
  MAX_SEARCH_LIMIT: 20,
  MAX_QUERY_LENGTH: 120,
  MAX_FILTER_LENGTH: 80,
  MAX_PRODUCT_REF_LENGTH: 128,
  MIN_COMPARE_PRODUCTS: 2,
  MAX_COMPARE_PRODUCTS: 4,
  MAX_VARIANTS_RETURNED: 50,
  MAX_IMAGES_RETURNED: 12,
  MAX_DESCRIPTION_LENGTH: 1500,
  PRICE_FRESHNESS_MAX_AGE_MS: 24 * 60 * 60 * 1000,
} as const;

export type PublicAvailabilityStatus =
  | 'in_stock'
  | 'out_of_stock'
  | 'preorder'
  | 'backorder'
  | 'NOT_VERIFIED';

export interface PublicProductSummary {
  product_id: string;
  handle: string | null;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  price: number | null;
  currency: string | null;
  availability: PublicAvailabilityStatus;
  product_url: string | null;
  image_url: string | null;
}

export interface PublicProductVariantDetail {
  variant_id: string;
  title: string;
  price: number | null;
  currency: string | null;
  availability: PublicAvailabilityStatus;
  options: Record<string, string>;
  sku?: string | null;
}

export interface PublicProductDetail extends PublicProductSummary {
  sku_disclosed: boolean;
  sku?: string | null;
  variants: PublicProductVariantDetail[];
  image_urls: string[];
}

export interface SearchProductsResponse {
  tool: 'search_products';
  query: string;
  filters: {
    category: string | null;
    brand: string | null;
  };
  limit_applied: number;
  total_matched: number;
  products: PublicProductSummary[];
}

export interface GetProductDetailsResponse {
  tool: 'get_product_details';
  product: PublicProductDetail;
}

export type DataFreshnessStatus = 'FRESH' | 'STALE' | 'UNVERIFIED';

export interface CheckPriceAvailabilityFreshness {
  authoritative_shopify_source: boolean;
  product_metadata: DataFreshnessStatus;
  price: DataFreshnessStatus;
  availability: DataFreshnessStatus;
  timestamps: {
    product_updated_at: string | null;
    price_last_sync: string | null;
    availability_last_sync: string | null;
  };
}

export interface CheckPriceAvailabilityResponse {
  tool: 'check_price_availability';
  product_id: string;
  variant_id: string | null;
  product_name: string;
  variant_title: string | null;
  verification_status: 'VERIFIED' | 'NOT_VERIFIED';
  price: number | null;
  currency: string | null;
  availability: PublicAvailabilityStatus;
  last_updated_at: string | null;
  data_source: 'aixshop_shopify_admin_sync' | 'aixshop_shopify_webhook' | 'unverified';
  reliability_note: string;
  freshness?: CheckPriceAvailabilityFreshness;
}

export interface PublicComparedProduct {
  product_id: string;
  handle: string | null;
  name: string;
  brand: string | null;
  category: string | null;
  price: number | null;
  currency: string | null;
  availability: PublicAvailabilityStatus;
  product_url: string | null;
  image_url: string | null;
  specifications: Record<string, string | null>;
}

export interface CompareProductsResponse {
  tool: 'compare_products';
  products_compared: number;
  max_products_allowed: number;
  products: PublicComparedProduct[];
  comparable_spec_keys: string[];
  comparison_limitations: string[];
}

export interface WebMcpMerchantSettings {
  enabled: boolean;
  allowSkuDisclosure: boolean;
  updatedAt: string | null;
  updatedByUserId: string | null;
}

export interface WebMcpStatusResponse {
  shopConnected: boolean;
  shopDomain: string | null;
  verifiedOrigins: string[];
  settings: WebMcpMerchantSettings;
  extensionHandle: string;
  themeEditorAppsUrl: string | null;
  activateAppEmbedUrl: string | null;
  tools: WebMcpToolName[];
}
