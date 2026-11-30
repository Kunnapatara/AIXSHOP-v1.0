import { EvidenceDocument, Product } from '../../types';
import { isValidGtin } from '../validation/gtin';
import { normalizeDescriptionText } from '../validation/description';
import type { TrustedGtinVerificationContext } from '../audit/categoryApplicability';

function hasServerVerifiedCompletenessProof(
  productId: string,
  doc: EvidenceDocument,
  trustedContext?: TrustedGtinVerificationContext
): boolean {
  if (!doc || doc.status !== 'verified') return false;
  const rawExpires = (doc as EvidenceDocument & { expiresAt?: unknown }).expiresAt;
  if (typeof rawExpires === 'string' && rawExpires.trim() !== '') {
    const parsed = Date.parse(rawExpires.trim());
    if (Number.isNaN(parsed) || parsed <= Date.now()) return false;
  }

  if (trustedContext) {
    const claimMatches = (trustedContext.verifiedClaimEvidenceByProductId?.get(productId) || []).some(
      (proof) => proof.evidenceId === doc.id && proof.integrityHash === doc.integrityHash
    );
    const exemptionProof = trustedContext.verifiedExemptionByProductId?.get(productId);
    const exemptionMatches = Boolean(
      exemptionProof && exemptionProof.evidenceId === doc.id && exemptionProof.integrityHash === doc.integrityHash
    );
    return claimMatches || exemptionMatches;
  }

  const hasValidSource =
    doc.verificationSource === 'server_reviewer' ||
    (doc.verificationSource === 'external_registry' &&
      doc.externalVerificationStatus === 'external_registry_verified' &&
      Boolean(doc.externalProviderName?.trim()) &&
      Boolean(doc.externalProviderRef?.trim()) &&
      Boolean(doc.externalResponseAt?.trim()));

  return (
    hasValidSource &&
    doc.decision === 'approved' &&
    Boolean(doc.verifiedBy?.trim()) &&
    Boolean(doc.reviewedAt?.trim()) &&
    Boolean(doc.integrityHash?.trim())
  );
}

/**
 * Calculates a deterministic catalog completeness score (0-100) based on actual product fields.
 * 
 * Rules:
 * 1. Core entity properties (up to 40 pts)
 * 2. Structured attributes (up to 30 pts)
 * 3. Variant integrity and valid GTIN (GTIN-8/12/13/14) barcodes (up to 20 pts)
 * 4. Server-verified evidence documents (up to 10 pts)
 */
export function calculateProductCompleteness(
  product: Product,
  trustedContext?: TrustedGtinVerificationContext
): number {
  if (!product) return 0;
  let score = 0;

  // 1. Core entity properties (up to 40 pts)
  if (product.title && product.title.trim().length >= 3 && product.title.trim() !== 'Untitled Product') score += 10;
  if (product.brand && product.brand.trim().length > 0 && product.brand.trim() !== 'Unknown Brand' && product.brand.trim() !== 'Unspecified') score += 8;
  if (product.category && product.category.trim().length > 0 && product.category.trim() !== 'General Merchandise' && product.category.trim() !== 'Unspecified') score += 8;
  if (normalizeDescriptionText(product.description).length >= 10) score += 8;
  if (product.image && product.image.trim().length > 0) score += 6;

  // 2. Structured attributes (up to 30 pts)
  const attributes = product.attributes || {};
  const filledAttrs = Object.entries(attributes).filter(([, v]) => {
    if (!v || typeof v !== 'string') return false;
    const trimmed = v.trim();
    return trimmed !== '' && trimmed !== 'Unspecified' && trimmed !== '(none)';
  });
  score += Math.min(30, filledAttrs.length * 6);

  // 3. Variant integrity (up to 20 pts)
  if (product.variants && product.variants.length > 0) {
    const validVariants = product.variants.filter(
      v => v.barcode && isValidGtin(v.barcode)
    ).length;
    const ratio = validVariants / product.variants.length;
    score += Math.round(ratio * 20);
  }

  // 4. Evidence documents (up to 10 pts; strictly requires server-verified provenance)
  if (product.evidenceDocuments && product.evidenceDocuments.length > 0) {
    const verifiedDocs = product.evidenceDocuments.filter((d) =>
      hasServerVerifiedCompletenessProof(product.id, d, trustedContext)
    ).length;
    score += Math.min(10, verifiedDocs * 5);
  }

  return Math.max(0, Math.min(100, score));
}

/**
 * Calculates the average completeness score across all canonical products in the catalog.
 */
export function calculateStoreCompletenessAvg(
  products: Product[],
  trustedContext?: TrustedGtinVerificationContext
): number {
  if (!products || products.length === 0) return 0;
  const total = products.reduce((acc, p) => acc + calculateProductCompleteness(p, trustedContext), 0);
  return Math.round(total / products.length);
}
