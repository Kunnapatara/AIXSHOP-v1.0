import {
  CatalogProvenancePlatform,
  EvidenceDocument,
  GtinEligibilityStatus,
  Product,
  ProductSourceClassification,
} from '../../types';

export type CanonicalProductCategory =
  | 'electronics'
  | 'cosmetics_beauty'
  | 'food_beverage'
  | 'furniture_home'
  | 'sports_outdoor'
  | 'apparel_fashion'
  | 'home_fragrance'
  | 'coffee_tea'
  | 'digital_goods'
  | 'unknown';

export const CANONICAL_CATEGORY_LABELS: Record<CanonicalProductCategory, string> = {
  electronics: 'Electronics',
  cosmetics_beauty: 'Cosmetics and Beauty',
  food_beverage: 'Food and Beverage',
  furniture_home: 'Furniture and Home',
  sports_outdoor: 'Sports and Outdoor Equipment',
  apparel_fashion: 'Apparel and Fashion',
  home_fragrance: 'Home Fragrance',
  coffee_tea: 'Coffee and Tea',
  digital_goods: 'Digital Goods',
  unknown: 'Unknown / Needs Review',
};

export interface ProductDomainClassification {
  primaryCategory: CanonicalProductCategory;
  categoryLabel: string;
  categoryConfidence: 'high' | 'medium' | 'none';
  categorySignals: string[];
  needsCategoryReview: boolean;
  isGtinExempt: boolean;
  gtinEligibilityStatus: GtinEligibilityStatus;
  gtinExemptionReason?: string;
  isDrinkwareOrTableware: boolean;
  isConsumableCoffeeOrTea: boolean;
  isCandleOrHomeFragrance: boolean;
  isTextileOrApparel: boolean;
  isElectronics: boolean;
  isCosmeticsOrBeauty: boolean;
  isFoodOrBeverage: boolean;
  isFurnitureOrHome: boolean;
  isSportsOrOutdoor: boolean;
  isDigitalGoods: boolean;
}

export interface TrustedGtinExemptionProof {
  evidenceId: string;
  reference: string;
  verifiedBy: string;
  reviewedAt: string;
  integrityHash: string;
  sourceType: 'server_reviewer' | 'external_registry';
}

export interface TrustedClaimEvidenceProof {
  evidenceId: string;
  title: string;
  type: EvidenceDocument['type'];
  issuer: string;
  dateVerified: string;
  expiresAt?: string;
  verifiedBy: string;
  reviewedAt: string;
  integrityHash: string;
  sourceType: 'server_reviewer' | 'external_registry';
}

export interface TrustedShopifyGiftCardProof {
  shopDomain: string;
  shopifyProductId: string;
  shopifyGid: string;
  isGiftCard: true;
  sourceType: 'shopify_graphql_admin_api' | 'shopify_webhook';
  verifiedAt: string;
  shopifyUpdatedAt?: string | null;
}

export interface TrustedPlatformProvenanceProof {
  platform: CatalogProvenancePlatform;
  sourceClassification: ProductSourceClassification;
  externalProductId?: string | null;
  isGiftCard: boolean;
  isVirtual: boolean;
  isDownloadable: boolean;
  gtinExempt: boolean;
  gtinExemptReason?: string | null;
  verifiedAt: string;
}

export interface TrustedGtinVerificationContext {
  workspaceId?: string;
  verifiedExemptionByProductId?: ReadonlyMap<string, TrustedGtinExemptionProof>;
  verifiedClaimEvidenceByProductId?: ReadonlyMap<string, ReadonlyArray<TrustedClaimEvidenceProof>>;
  verifiedGiftCardByProductId?: ReadonlyMap<string, TrustedShopifyGiftCardProof>;
  verifiedProvenanceByProductId?: ReadonlyMap<string, TrustedPlatformProvenanceProof>;
}

const GENERIC_PLACEHOLDER_CATEGORY_REGEX = /^(general merchandise|general|unspecified|misc|miscellaneous|other|uncategorized|default|none)$/i;

const THERMAL_FOODWARE_CATEGORY_REGEX = /\b(drinkware|tableware|dinnerware|cookware|bakeware|kitchenware)\b/i;

const THERMAL_FOODWARE_INCLUDE_REGEX = /\b(drinkware|tableware|dinnerware|cookware|bakeware|kitchenware|mug|mugs|teacup|cup|cups|tumbler|glassware|pitcher|teapot|carafe|bowl|bowls|plate|plates|dish|dishes|platter|ramekin|casserole|food container|meal prep)\b/i;

const THERMAL_FOODWARE_NON_FOOD_REGEX = /\b(planter|flower pot|plant pot|cachepot|vase|lamp|figurine|statue|ornament|soap dispenser|bath|sink|tile|decor|wall art|apparel|workwear|apron|shirt|footwear|shoe|sneaker|slipper|fragrance|perfume|cosmetic|skincare|bag|backpack|furniture|electronics)\b/i;

const COFFEE_TEA_CATEGORY_REGEX = /\b(coffee|espresso|roast|whole bean|ground coffee|matcha|loose leaf tea|herbal tea|tea & coffee|coffee & tea)\b/i;

const NON_CONSUMABLE_COFFEE_CONTEXT_REGEX = /\b(mug|cup|tumbler|table|book|candle|wax|scent|fragrance|scrub|soap|lotion|serum|oil|cream|apron|grinder|kettle|maker|brewer|filter|carafe|machine|scale)\b/i;

const CANDLE_REGEX = /\b(candle|candles|soy wax|beeswax|tealight|votive|pillar candle|wax melt)\b/i;

const HOME_FRAGRANCE_CATEGORY_REGEX = /\b(home fragrance|candles?|reed diffuser|room spray|incense|wax melts?|potpourri)\b/i;

const TEXTILE_APPAREL_REGEX = /\b(textile|apparel|clothing|workwear|apron|linen|cotton|wool|merino|flax|bedding|towel|blanket|fabric|shirt|jacket|pants|dress|garment|sweater|hoodie|jeans|trousers|skirt|sneakers|footwear|shoes|socks)\b/i;

const ELECTRONICS_CATEGORY_REGEX = /\b(electronics|consumer electronics|computers?|laptops?|smartphones?|tablets?|audio|headphones|earbuds|speakers?|cameras?|smartwatches?|wearables?|peripherals?|monitors?|keyboards?|chargers?|power banks?|appliances?)\b/i;
const ELECTRONICS_TITLE_REGEX = /\b(headphones|earbuds|bluetooth speaker|smartwatch|usb-c|charger|power bank|laptop|tablet|smartphone|mechanical keyboard|webcam|microphone|wireless router|4k monitor)\b/i;

const COSMETICS_CATEGORY_REGEX = /\b(cosmetics|beauty|skincare|skin care|haircare|hair care|makeup|personal care|serum|cleanser|moisturizer|sunscreen|lip balm|fragrance & beauty|body care)\b/i;
const COSMETICS_TITLE_REGEX = /\b(facial serum|moisturizer|cleanser|sunscreen|mascara|lipstick|concealer|eye cream|body scrub|shampoo|conditioner|retinol|hyaluronic)\b/i;

const FOOD_BEVERAGE_CATEGORY_REGEX = /\b(food|beverage|beverages|grocery|snacks?|pantry|confectionery|chocolate|bakery|condiments?|spices?|granola|olive oil|honey|protein bars?|drinks?)\b/i;
const FOOD_BEVERAGE_TITLE_REGEX = /\b(extra virgin olive oil|raw honey|dark chocolate|protein bar|granola|sparkling water|kombucha|hot sauce|maple syrup|almonds|oat milk)\b/i;

const FURNITURE_HOME_CATEGORY_REGEX = /\b(furniture|home & garden|home & kitchen|home goods|living room|bedroom|dining room|home decor|planters?|lighting|rugs?|kitchen & dining|drinkware|tableware|cookware|bakeware|kitchenware)\b/i;
const FURNITURE_HOME_TITLE_REGEX = /\b(coffee table|dining table|bookshelf|armchair|sofa|nightstand|desk lamp|planter pot|area rug|bed frame|ceramic mug|stoneware mug|pour-over carafe)\b/i;

const SPORTS_OUTDOOR_CATEGORY_REGEX = /\b(sports|outdoors?|sporting goods|fitness|athletic gear|camping|hiking|cycling|yoga|running|kayaking|skiing|golf|tennis)\b/i;
const SPORTS_OUTDOOR_TITLE_REGEX = /\b(yoga mat|camping tent|sleeping bag|trekking poles|bike helmet|dumbbell|kettlebell|resistance bands|hiking backpack|climbing harness)\b/i;

const APPAREL_FASHION_CATEGORY_REGEX = /\b(apparel|fashion|clothing|footwear|shoes|accessories|workwear|textiles|outerwear|activewear|bags & luggage)\b/i;

const DIGITAL_GOODS_CATEGORY_REGEX = /\b(digital goods?|digital downloads?|downloadable|gift cards?|e-?gift cards?|ebooks?|e-books?|software|digital license|printable|online course)\b/i;
const DIGITAL_GOODS_TITLE_REGEX = /\b(digital download|e-gift card|gift card|pdf guide|ebook|software license|downloadable template)\b/i;

function normalizedAttrBool(value?: string): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === 'true' || v === 'yes' || v === '1';
}

/**
 * Resolves GTIN exemption ONLY from server-owned TrustedGtinVerificationContext.
 * Raw client-editable product attributes (e.g. shopifyIsGiftCard, gtinExemptionVerified,
 * gtinExemptionEvidenceRef) and raw unbacked evidenceDocuments[].status === 'verified'
 * are NEVER trusted without server-owned proof.
 */
function hasAuthoritativeVerifiedGtinExemption(
  product: Product,
  trustedContext?: TrustedGtinVerificationContext
): { verified: boolean; reason?: string } {
  if (!trustedContext) {
    return { verified: false };
  }

  // 1. Authoritative server-owned Shopify provenance bound to workspace, shop domain, and Shopify IDs
  const giftCardProof = trustedContext.verifiedGiftCardByProductId?.get(product.id);
  if (
    giftCardProof &&
    giftCardProof.isGiftCard === true &&
    Boolean(giftCardProof.shopDomain?.trim()) &&
    Boolean(giftCardProof.shopifyProductId?.trim()) &&
    Boolean(giftCardProof.shopifyGid?.trim()) &&
    Boolean(giftCardProof.verifiedAt?.trim())
  ) {
    const attrProdId = (product.attributes?.sourceProductId || '').trim();
    const attrGid = (product.attributes?.shopifyGid || '').trim();
    const idsCompatible =
      (!attrProdId || attrProdId === giftCardProof.shopifyProductId) &&
      (!attrGid || attrGid === giftCardProof.shopifyGid);

    if (idsCompatible) {
      return {
        verified: true,
        reason: `Shopify Admin provenance (${giftCardProof.sourceType}, shop ${giftCardProof.shopDomain}) verifies product as Gift Card (verifiedAt=${giftCardProof.verifiedAt}).`,
      };
    }
  }

  // 2. Authoritative server-owned platform-neutral provenance (e.g. verified virtual + downloadable digital good)
  const platformProof = trustedContext.verifiedProvenanceByProductId?.get(product.id);
  if (
    platformProof &&
    platformProof.gtinExempt === true &&
    Boolean(platformProof.verifiedAt?.trim())
  ) {
    const attrExternalId = (product.attributes?.sourceProductId || '').trim();
    const externalIdCompatible =
      !platformProof.externalProductId ||
      !attrExternalId ||
      attrExternalId === platformProof.externalProductId;

    const qualifiesAsAuthoritativeDigitalOrGiftCard =
      platformProof.isGiftCard === true ||
      (platformProof.isVirtual === true && platformProof.isDownloadable === true);

    if (externalIdCompatible && qualifiesAsAuthoritativeDigitalOrGiftCard) {
      return {
        verified: true,
        reason:
          platformProof.gtinExemptReason?.trim() ||
          `Server provenance (${platformProof.platform}, ${platformProof.sourceClassification}) confirms GTIN-exempt digital/virtual item (verifiedAt=${platformProof.verifiedAt}).`,
      };
    }
  }

  // 3. Authoritative server-reviewed GTIN exemption evidence belonging to this workspace & non-deleted product
  const exemptionProof = trustedContext.verifiedExemptionByProductId?.get(product.id);
  if (
    exemptionProof &&
    Boolean(exemptionProof.evidenceId?.trim()) &&
    Boolean(exemptionProof.verifiedBy?.trim()) &&
    Boolean(exemptionProof.reviewedAt?.trim()) &&
    Boolean(exemptionProof.integrityHash?.trim()) &&
    (exemptionProof.sourceType === 'server_reviewer' || exemptionProof.sourceType === 'external_registry')
  ) {
    const matchingDoc = (product.evidenceDocuments || []).find((doc) => {
      if (
        !doc ||
        doc.id !== exemptionProof.evidenceId ||
        doc.status !== 'verified' ||
        doc.decision !== 'approved' ||
        doc.evidencePurpose !== 'gtin_exemption' ||
        doc.integrityHash !== exemptionProof.integrityHash
      ) {
        return false;
      }
      if (doc.verificationSource === 'external_registry') {
        return (
          doc.externalVerificationStatus === 'external_registry_verified' &&
          Boolean(doc.externalProviderName?.trim()) &&
          Boolean(doc.externalProviderRef?.trim())
        );
      }
      return doc.verificationSource === 'server_reviewer';
    });

    if (matchingDoc) {
      return {
        verified: true,
        reason: `Server-verified GTIN exemption evidence "${matchingDoc.title}" (reviewer=${exemptionProof.verifiedBy}, ref=${exemptionProof.reference}).`,
      };
    }
  }

  return { verified: false };
}

function classifyCanonicalCategory(params: {
  category: string;
  title: string;
  isDrinkwareOrTableware: boolean;
  isConsumableCoffeeOrTea: boolean;
  isCandleOrHomeFragrance: boolean;
  isTextileOrApparel: boolean;
  isVerifiedGiftCard: boolean;
}): {
  primaryCategory: CanonicalProductCategory;
  categoryConfidence: 'high' | 'medium' | 'none';
  categorySignals: string[];
  needsCategoryReview: boolean;
  isElectronics: boolean;
  isCosmeticsOrBeauty: boolean;
  isFoodOrBeverage: boolean;
  isFurnitureOrHome: boolean;
  isSportsOrOutdoor: boolean;
  isDigitalGoods: boolean;
} {
  const categoryLower = params.category.toLowerCase().trim();
  const titleLower = params.title.toLowerCase().trim();
  const isGenericCategory = !categoryLower || GENERIC_PLACEHOLDER_CATEGORY_REGEX.test(categoryLower);

  const signals: string[] = [];

  // Strong explicit category-level matches take strict priority over title words (eliminating cross-category false positives)
  const catDigital = DIGITAL_GOODS_CATEGORY_REGEX.test(categoryLower) || params.isVerifiedGiftCard;
  const catElectronics = ELECTRONICS_CATEGORY_REGEX.test(categoryLower);
  const catCosmetics = COSMETICS_CATEGORY_REGEX.test(categoryLower);
  const catFragrance = HOME_FRAGRANCE_CATEGORY_REGEX.test(categoryLower);
  const catCoffeeTea = COFFEE_TEA_CATEGORY_REGEX.test(categoryLower) && !catElectronics && !catCosmetics && !catDigital;
  const catFood = FOOD_BEVERAGE_CATEGORY_REGEX.test(categoryLower) && !catCoffeeTea && !catCosmetics;
  const catSports = SPORTS_OUTDOOR_CATEGORY_REGEX.test(categoryLower);
  const catApparel = APPAREL_FASHION_CATEGORY_REGEX.test(categoryLower);
  const catFurnitureHome = FURNITURE_HOME_CATEGORY_REGEX.test(categoryLower) || params.isDrinkwareOrTableware;

  if (!isGenericCategory) {
    if (catDigital) signals.push('digital_goods:category');
    if (catElectronics) signals.push('electronics:category');
    if (catCosmetics) signals.push('cosmetics_beauty:category');
    if (catFragrance) signals.push('home_fragrance:category');
    if (catCoffeeTea) signals.push('coffee_tea:category');
    if (catFood) signals.push('food_beverage:category');
    if (catSports) signals.push('sports_outdoor:category');
    if (catApparel) signals.push('apparel_fashion:category');
    if (catFurnitureHome) signals.push('furniture_home:category');

    // Ordered specificity resolution when product.category is explicit
    if (catDigital) {
      return {
        primaryCategory: 'digital_goods',
        categoryConfidence: 'high',
        categorySignals: signals,
        needsCategoryReview: false,
        isElectronics: false,
        isCosmeticsOrBeauty: false,
        isFoodOrBeverage: false,
        isFurnitureOrHome: false,
        isSportsOrOutdoor: false,
        isDigitalGoods: true,
      };
    }
    if (catElectronics) {
      return {
        primaryCategory: 'electronics',
        categoryConfidence: 'high',
        categorySignals: signals,
        needsCategoryReview: false,
        isElectronics: true,
        isCosmeticsOrBeauty: false,
        isFoodOrBeverage: false,
        isFurnitureOrHome: false,
        isSportsOrOutdoor: false,
        isDigitalGoods: false,
      };
    }
    if (catCosmetics) {
      return {
        primaryCategory: 'cosmetics_beauty',
        categoryConfidence: 'high',
        categorySignals: signals,
        needsCategoryReview: false,
        isElectronics: false,
        isCosmeticsOrBeauty: true,
        isFoodOrBeverage: false,
        isFurnitureOrHome: false,
        isSportsOrOutdoor: false,
        isDigitalGoods: false,
      };
    }
    if (catFragrance) {
      return {
        primaryCategory: 'home_fragrance',
        categoryConfidence: 'high',
        categorySignals: signals,
        needsCategoryReview: false,
        isElectronics: false,
        isCosmeticsOrBeauty: false,
        isFoodOrBeverage: false,
        isFurnitureOrHome: false,
        isSportsOrOutdoor: false,
        isDigitalGoods: false,
      };
    }
    if (catCoffeeTea) {
      return {
        primaryCategory: 'coffee_tea',
        categoryConfidence: 'high',
        categorySignals: signals,
        needsCategoryReview: false,
        isElectronics: false,
        isCosmeticsOrBeauty: false,
        isFoodOrBeverage: false,
        isFurnitureOrHome: false,
        isSportsOrOutdoor: false,
        isDigitalGoods: false,
      };
    }
    if (catFood) {
      return {
        primaryCategory: 'food_beverage',
        categoryConfidence: 'high',
        categorySignals: signals,
        needsCategoryReview: false,
        isElectronics: false,
        isCosmeticsOrBeauty: false,
        isFoodOrBeverage: true,
        isFurnitureOrHome: false,
        isSportsOrOutdoor: false,
        isDigitalGoods: false,
      };
    }
    if (catSports) {
      return {
        primaryCategory: 'sports_outdoor',
        categoryConfidence: 'high',
        categorySignals: signals,
        needsCategoryReview: false,
        isElectronics: false,
        isCosmeticsOrBeauty: false,
        isFoodOrBeverage: false,
        isFurnitureOrHome: false,
        isSportsOrOutdoor: true,
        isDigitalGoods: false,
      };
    }
    if (catApparel) {
      return {
        primaryCategory: 'apparel_fashion',
        categoryConfidence: 'high',
        categorySignals: signals,
        needsCategoryReview: false,
        isElectronics: false,
        isCosmeticsOrBeauty: false,
        isFoodOrBeverage: false,
        isFurnitureOrHome: false,
        isSportsOrOutdoor: false,
        isDigitalGoods: false,
      };
    }
    if (catFurnitureHome) {
      return {
        primaryCategory: 'furniture_home',
        categoryConfidence: 'high',
        categorySignals: signals,
        needsCategoryReview: false,
        isElectronics: false,
        isCosmeticsOrBeauty: false,
        isFoodOrBeverage: false,
        isFurnitureOrHome: true,
        isSportsOrOutdoor: false,
        isDigitalGoods: false,
      };
    }

    // Explicit non-generic category that didn't match one of the 9 known domains: preserve truthfully as unknown
    return {
      primaryCategory: 'unknown',
      categoryConfidence: 'none',
      categorySignals: [`unmapped_category:${categoryLower}`],
      needsCategoryReview: true,
      isElectronics: false,
      isCosmeticsOrBeauty: false,
      isFoodOrBeverage: false,
      isFurnitureOrHome: false,
      isSportsOrOutdoor: false,
      isDigitalGoods: false,
    };
  }

  // Fallback for missing/generic category: require clear unambiguous title signal (multiple conflicting matches -> unknown)
  const titleMatches: Array<{ cat: CanonicalProductCategory; signal: string }> = [];
  if (DIGITAL_GOODS_TITLE_REGEX.test(titleLower) || params.isVerifiedGiftCard) {
    titleMatches.push({ cat: 'digital_goods', signal: 'digital_goods:title' });
  }
  if (ELECTRONICS_TITLE_REGEX.test(titleLower)) {
    titleMatches.push({ cat: 'electronics', signal: 'electronics:title' });
  }
  if (COSMETICS_TITLE_REGEX.test(titleLower)) {
    titleMatches.push({ cat: 'cosmetics_beauty', signal: 'cosmetics_beauty:title' });
  }
  if (params.isCandleOrHomeFragrance) {
    titleMatches.push({ cat: 'home_fragrance', signal: 'home_fragrance:title' });
  }
  if (params.isConsumableCoffeeOrTea) {
    titleMatches.push({ cat: 'coffee_tea', signal: 'coffee_tea:title' });
  }
  if (FOOD_BEVERAGE_TITLE_REGEX.test(titleLower)) {
    titleMatches.push({ cat: 'food_beverage', signal: 'food_beverage:title' });
  }
  if (SPORTS_OUTDOOR_TITLE_REGEX.test(titleLower)) {
    titleMatches.push({ cat: 'sports_outdoor', signal: 'sports_outdoor:title' });
  }
  if (FURNITURE_HOME_TITLE_REGEX.test(titleLower) || params.isDrinkwareOrTableware) {
    titleMatches.push({ cat: 'furniture_home', signal: 'furniture_home:title' });
  }
  if (params.isTextileOrApparel && titleMatches.length === 0) {
    titleMatches.push({ cat: 'apparel_fashion', signal: 'apparel_fashion:title' });
  }

  const distinctCats = Array.from(new Set(titleMatches.map((m) => m.cat)));
  if (distinctCats.length === 1) {
    const resolved = distinctCats[0];
    return {
      primaryCategory: resolved,
      categoryConfidence: 'medium',
      categorySignals: titleMatches.map((m) => m.signal),
      needsCategoryReview: false,
      isElectronics: resolved === 'electronics',
      isCosmeticsOrBeauty: resolved === 'cosmetics_beauty',
      isFoodOrBeverage: resolved === 'food_beverage',
      isFurnitureOrHome: resolved === 'furniture_home',
      isSportsOrOutdoor: resolved === 'sports_outdoor',
      isDigitalGoods: resolved === 'digital_goods',
    };
  }

  return {
    primaryCategory: 'unknown',
    categoryConfidence: 'none',
    categorySignals: titleMatches.length > 1 ? ['ambiguous_title_signals'] : [],
    needsCategoryReview: true,
    isElectronics: false,
    isCosmeticsOrBeauty: false,
    isFoodOrBeverage: false,
    isFurnitureOrHome: false,
    isSportsOrOutdoor: false,
    isDigitalGoods: false,
  };
}

/**
 * Classifies a product into explicit domain & category applicability buckets
 * so category-specific audit rules never trigger false positives on unrelated goods.
 *
 * GTIN exemption uses strict server-owned evidence-based eligibility:
 * - Keyword matches in title/category (e.g. "Handmade", "Vintage", "Digital") are NEVER treated as proof of exemption.
 * - Missing barcodes are NEVER treated as proof of exemption.
 * - Client-supplied flags (shopifyIsGiftCard, gtinExemptionVerified, status: 'verified') are NEVER trusted without TrustedGtinVerificationContext.
 * - Only server-verified exemption proof or server-owned Shopify/platform provenance grants `verified_exempt`.
 * - Explicit merchant identifier-absence declarations (`identifierExists=no/false` / `gtinExemption=true`) classify distinctly as `declared_identifier_absence`.
 * - Missing or unverified evidence defaults to `insufficient_evidence` (NEEDS_REVIEW).
 */
export function classifyProductDomain(
  product: Product,
  trustedContext?: TrustedGtinVerificationContext
): ProductDomainClassification {
  const title = (product.title || '').trim();
  const category = (product.category || '').trim();
  const description = (product.description || '').trim();
  const attrs = product.attributes || {};
  const variants = product.variants || [];

  // 1. Evidence-based GTIN eligibility assessment
  let isGtinExempt = false;
  let gtinEligibilityStatus: GtinEligibilityStatus = 'insufficient_evidence';
  let gtinExemptionReason: string | undefined;

  const hasAnySuppliedBarcode = variants.some((v) => Boolean((v.barcode || '').trim()));
  const verifiedExemption = hasAuthoritativeVerifiedGtinExemption(product, trustedContext);
  const identifierExists = (attrs.identifierExists || attrs.identifier_exists || '').trim().toLowerCase();
  const hasExplicitAbsenceDeclaration =
    identifierExists === 'no' ||
    identifierExists === 'false' ||
    normalizedAttrBool(attrs.gtinExemption);

  if (verifiedExemption.verified) {
    isGtinExempt = true;
    gtinEligibilityStatus = 'verified_exempt';
    gtinExemptionReason = verifiedExemption.reason;
  } else if (hasExplicitAbsenceDeclaration) {
    isGtinExempt = false;
    gtinEligibilityStatus = 'declared_identifier_absence';
    gtinExemptionReason =
      'Merchant explicitly declared identifier absence / exemption without verified supporting documentation.';
  } else if (hasAnySuppliedBarcode) {
    isGtinExempt = false;
    gtinEligibilityStatus = 'gtin_present';
  } else {
    isGtinExempt = false;
    gtinEligibilityStatus = 'insufficient_evidence';
    gtinExemptionReason =
      'NEEDS_REVIEW: Insufficient evidence for GTIN exemption; listing title keywords, missing barcodes, or unverified client fields do not establish exemption.';
  }

  // 2. Drinkware / Tableware / Cookware applicability
  // Material "ceramic" alone must NOT trigger microwave/dishwasher safety (e.g. planters, vases, lamps, decor)
  const categoryLower = category.toLowerCase();
  const titleLower = title.toLowerCase();
  const explicitFoodwareCategory = THERMAL_FOODWARE_CATEGORY_REGEX.test(categoryLower);
  const hasFoodwareSignal = THERMAL_FOODWARE_INCLUDE_REGEX.test(`${categoryLower} ${titleLower}`);
  const hasNonFoodExclusion = THERMAL_FOODWARE_NON_FOOD_REGEX.test(`${categoryLower} ${titleLower}`);

  const isDrinkwareOrTableware =
    explicitFoodwareCategory ||
    (hasFoodwareSignal && !hasNonFoodExclusion && !COFFEE_TEA_CATEGORY_REGEX.test(categoryLower));

  // 3. Consumable Coffee / Tea beans & leaves (excludes coffee mugs, coffee tables, coffee scrubs)
  const explicitCoffeeCategory = COFFEE_TEA_CATEGORY_REGEX.test(categoryLower);
  const looksLikeCoffeeConsumableTitle = COFFEE_TEA_CATEGORY_REGEX.test(titleLower);
  const titleOrCatIsNonConsumableCoffeeItem =
    NON_CONSUMABLE_COFFEE_CONTEXT_REGEX.test(titleLower) && !explicitCoffeeCategory && categoryLower !== '';
  const hasExplicitBrewAttr = attrs.recommendedBrewMethods !== undefined;

  const isConsumableCoffeeOrTea =
    (explicitCoffeeCategory && !COSMETICS_CATEGORY_REGEX.test(categoryLower) && !ELECTRONICS_CATEGORY_REGEX.test(categoryLower)) ||
    (looksLikeCoffeeConsumableTitle && !titleOrCatIsNonConsumableCoffeeItem && !COSMETICS_CATEGORY_REGEX.test(categoryLower) && !ELECTRONICS_CATEGORY_REGEX.test(categoryLower)) ||
    hasExplicitBrewAttr;

  // 4. Candle / Home Fragrance
  const isCandleOrHomeFragrance =
    HOME_FRAGRANCE_CATEGORY_REGEX.test(categoryLower) ||
    CANDLE_REGEX.test(`${categoryLower} ${titleLower}`);

  // 5. Textile / Apparel
  const isTextileOrApparel = TEXTILE_APPAREL_REGEX.test(`${categoryLower} ${titleLower} ${description.toLowerCase()}`);

  const isVerifiedGiftCard = Boolean(
    trustedContext?.verifiedGiftCardByProductId?.get(product.id)?.isGiftCard ||
    trustedContext?.verifiedProvenanceByProductId?.get(product.id)?.isGiftCard
  );

  // 6. General 9-Category Classification (never mutates product.category)
  const canonical = classifyCanonicalCategory({
    category,
    title,
    isDrinkwareOrTableware,
    isConsumableCoffeeOrTea,
    isCandleOrHomeFragrance,
    isTextileOrApparel,
    isVerifiedGiftCard,
  });

  return {
    primaryCategory: canonical.primaryCategory,
    categoryLabel: CANONICAL_CATEGORY_LABELS[canonical.primaryCategory],
    categoryConfidence: canonical.categoryConfidence,
    categorySignals: canonical.categorySignals,
    needsCategoryReview: canonical.needsCategoryReview,
    isGtinExempt,
    gtinEligibilityStatus,
    gtinExemptionReason,
    isDrinkwareOrTableware,
    isConsumableCoffeeOrTea,
    isCandleOrHomeFragrance,
    isTextileOrApparel,
    isElectronics: canonical.isElectronics,
    isCosmeticsOrBeauty: canonical.isCosmeticsOrBeauty,
    isFoodOrBeverage: canonical.isFoodOrBeverage,
    isFurnitureOrHome: canonical.isFurnitureOrHome,
    isSportsOrOutdoor: canonical.isSportsOrOutdoor,
    isDigitalGoods: canonical.isDigitalGoods,
  };
}
