import type {
  ProtectionJsonObject,
  ProtectionJsonValue,
  ProtectionTenantContext,
} from './types';
import type { StorefrontFetchStatus } from '../storefront/schemaTypes';

export type { StorefrontFetchStatus };

export type StorefrontVerificationType =
  | 'url_availability'
  | 'http_status'
  | 'redirect_chain'
  | 'displayed_price'
  | 'currency'
  | 'availability'
  | 'structured_data'
  | 'schema_org_product'
  | 'gtin'
  | 'sku'
  | 'full_product_page';

/**
 * Explicitly distinguishes missing data, incorrect data, unavailable pages, and verification failures.
 * Never collapses an unreachable page or missing field into a false "mismatch".
 */
export type StorefrontVerificationStatus =
  | 'verified_match'
  | 'incorrect_data'
  | 'missing_data'
  | 'page_unavailable'
  | 'verification_failed'
  | 'skipped_rate_limited';

export type StorefrontMismatchType =
  | 'none'
  | 'price_mismatch'
  | 'currency_mismatch'
  | 'availability_mismatch'
  | 'gtin_mismatch'
  | 'sku_mismatch'
  | 'schema_missing'
  | 'schema_invalid'
  | 'schema_conflict'
  | 'url_not_found'
  | 'unexpected_redirect'
  | 'missing_expected_data'
  | 'missing_storefront_data';

export interface StorefrontVerificationEvidence extends ProtectionJsonObject {
  url: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  fetchStatus: StorefrontFetchStatus | null;
  redirectChain: string[];
  rawSnippet: string | null;
  schemaBlockCount: number | null;
  notes: string | null;
}

/**
 * Durable record of a live storefront verification check against authoritative Shopify product data.
 */
export interface StorefrontVerificationRunRecord extends ProtectionTenantContext {
  id: string;
  idempotencyKey: string | null;
  productId: string;
  variantId: string | null;
  verificationType: StorefrontVerificationType;
  targetUrl: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  fetchStatus: StorefrontFetchStatus | null;
  expectedValue: ProtectionJsonValue;
  actualValue: ProtectionJsonValue;
  mismatchType: StorefrontMismatchType;
  verificationStatus: StorefrontVerificationStatus;
  evidence: StorefrontVerificationEvidence | ProtectionJsonObject;
  checkedAt: string;
  createdAt: string;
}

export interface CreateVerificationRunInput extends ProtectionTenantContext {
  id?: string;
  idempotencyKey?: string | null;
  productId: string;
  variantId?: string | null;
  verificationType: StorefrontVerificationType;
  targetUrl?: string | null;
  finalUrl?: string | null;
  httpStatus?: number | null;
  fetchStatus?: StorefrontFetchStatus | null;
  expectedValue: ProtectionJsonValue;
  actualValue: ProtectionJsonValue;
  mismatchType?: StorefrontMismatchType;
  verificationStatus: StorefrontVerificationStatus;
  evidence: StorefrontVerificationEvidence | ProtectionJsonObject;
  checkedAt?: string;
}

export interface CreateVerificationRunResult {
  verification: StorefrontVerificationRunRecord;
  duplicate: boolean;
}

export interface VerificationRunQueryOptions {
  storeId?: string;
  productId?: string;
  variantId?: string | null;
  verificationType?: StorefrontVerificationType;
  verificationStatus?: StorefrontVerificationStatus;
  mismatchType?: StorefrontMismatchType;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}
