import {
  DEFAULT_OUTCOME_BOUNDARY_NOTICE,
  JsonLdBlockInspection,
  PreflightClassification,
  SchemaFieldDiff,
  ShopifyLiveProductReference,
  ShopifyLiveVariantReference,
  StorefrontUrlInspection,
  VerificationOutcome,
  VerificationResult,
} from './schemaTypes';

export const AIXSHOP_SCHEMA_SCRIPT_ID = 'aixshop-product-schema';

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

export interface ExtractedJsonLdScript {
  index: number;
  id: string | null;
  isAixshopBlock: boolean;
  rawContent: string;
  parsed: unknown | null;
  parseError: string | null;
}

interface ExtractedOfferSignature {
  price: string | null;
  priceCurrency: string | null;
  availability: string | null;
  url: string | null;
  sku: string | null;
  gtin: string | null;
}

interface ExtractedProductEntity {
  blockIndex: number;
  idAttr: string | null;
  isAixshopBlock: boolean;
  entityType: 'Product' | 'ProductGroup';
  context: string | null;
  name: string | null;
  productGroupId: string | null;
  sku: string | null;
  gtins: string[];
  url: string | null;
  offers: ExtractedOfferSignature[];
  hasVariantCount: number;
  variantSignatures: Array<{
    sku: string | null;
    gtins: string[];
    name: string | null;
    offers: ExtractedOfferSignature[];
  }>;
  rawNode: Record<string, any>;
}

function getAttributeValue(attrsText: string, attrName: string): string | null {
  if (!attrsText) return null;
  const regex = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = attrsText.match(regex);
  if (!match) return null;
  const val = match[1] ?? match[2] ?? match[3] ?? '';
  return val.trim() || null;
}

export function extractJsonLdScripts(html: string): ExtractedJsonLdScript[] {
  if (!html || typeof html !== 'string') return [];

  const results: ExtractedJsonLdScript[] = [];
  const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  let scriptIndex = 0;

  while ((match = scriptRegex.exec(html)) !== null) {
    const attrsText = match[1] || '';
    const typeVal = getAttributeValue(attrsText, 'type');
    if (!typeVal || !/^application\/ld\+json(?:\s*;.*)?$/i.test(typeVal)) {
      continue;
    }

    const idVal = getAttributeValue(attrsText, 'id');
    const rawContent = (match[2] || '').trim();
    const isAixshopBlock = idVal === AIXSHOP_SCHEMA_SCRIPT_ID;

    if (!rawContent) {
      results.push({
        index: scriptIndex++,
        id: idVal,
        isAixshopBlock,
        rawContent,
        parsed: null,
        parseError: 'Empty application/ld+json script block',
      });
      continue;
    }

    try {
      const parsed = JSON.parse(rawContent);
      results.push({
        index: scriptIndex++,
        id: idVal,
        isAixshopBlock,
        rawContent,
        parsed,
        parseError: null,
      });
    } catch (err: any) {
      results.push({
        index: scriptIndex++,
        id: idVal,
        isAixshopBlock,
        rawContent,
        parsed: null,
        parseError: err?.message || 'Malformed JSON inside application/ld+json script tag',
      });
    }
  }

  return results;
}

function normalizeTypes(rawType: unknown): string[] {
  if (typeof rawType === 'string') {
    return rawType
      .split(/\s+/)
      .map(s => s.replace(/^https?:\/\/schema\.org\//i, '').trim())
      .filter(Boolean);
  }
  if (Array.isArray(rawType)) {
    return rawType.flatMap(t => normalizeTypes(t));
  }
  return [];
}

function collectNodes(node: unknown, out: Array<Record<string, any>>, visited = new Set<unknown>()): void {
  if (!node || typeof node !== 'object' || visited.has(node)) {
    return;
  }
  visited.add(node);

  if (Array.isArray(node)) {
    for (const item of node) {
      collectNodes(item, out, visited);
    }
    return;
  }

  const record = node as Record<string, any>;
  out.push(record);

  if (Array.isArray(record['@graph'])) {
    collectNodes(record['@graph'], out, visited);
  }
  if (record.mainEntity && typeof record.mainEntity === 'object') {
    collectNodes(record.mainEntity, out, visited);
  }
}

function asArray<T>(val: T | T[] | null | undefined): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function extractGtinsFromNode(node: Record<string, any>): string[] {
  const keys = ['gtin', 'gtin8', 'gtin12', 'gtin13', 'gtin14', 'isbn'];
  const out: string[] = [];
  for (const key of keys) {
    const val = node[key];
    if (typeof val === 'string' && val.trim()) {
      out.push(val.trim());
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out.push(String(val));
    }
  }
  return out;
}

export function normalizeDigits(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw.replace(/\D/g, '');
}

export function normalizePriceMinorUnits(rawPrice: unknown, currencyCode?: string | null): number | null {
  if (rawPrice === null || rawPrice === undefined) return null;
  let cleaned = String(rawPrice).trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/[^0-9.,-]/g, '');
  if (!cleaned) return null;

  // Normalize comma decimal or thousand separators conservatively:
  // If there is only a single comma and <=2 digits after comma (or 3 in European style without dots), treat safely
  if (cleaned.includes(',') && !cleaned.includes('.')) {
    const parts = cleaned.split(',');
    if (parts.length === 2 && parts[1].length <= 2) {
      cleaned = `${parts[0]}.${parts[1]}`;
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else {
    cleaned = cleaned.replace(/,/g, '');
  }

  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;

  const upperCurr = (currencyCode || 'USD').toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(upperCurr)) {
    return Math.round(num);
  }
  return Math.round(num * 100);
}

export function formatExpectedPrice(rawPrice: string | number | null | undefined, currencyCode: string): string | null {
  if (rawPrice === null || rawPrice === undefined) return null;
  const minor = normalizePriceMinorUnits(rawPrice, currencyCode);
  if (minor === null) return null;
  if (ZERO_DECIMAL_CURRENCIES.has(currencyCode.toUpperCase())) {
    return String(minor);
  }
  return (minor / 100).toFixed(2);
}

export function normalizeAvailability(raw: unknown): 'InStock' | 'OutOfStock' | 'PreOrder' | 'Discontinued' | string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/^https?:\/\/schema\.org\//i, '');
  const lower = stripped.toLowerCase();
  if (lower === 'instock' || lower === 'in_stock' || lower === 'available') return 'InStock';
  if (lower === 'outofstock' || lower === 'out_of_stock' || lower === 'soldout') return 'OutOfStock';
  if (lower === 'preorder' || lower === 'pre_order') return 'PreOrder';
  if (lower === 'discontinued') return 'Discontinued';
  return stripped;
}

function normalizeUrlPath(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim(), 'https://placeholder.local');
    return parsed.pathname.replace(/\/+$/, '').toLowerCase() || '/';
  } catch {
    return null;
  }
}

function normalizeTextForMatch(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function extractOfferSignatures(rawOffers: unknown, fallbackSku: string | null, fallbackGtins: string[]): ExtractedOfferSignature[] {
  const result: ExtractedOfferSignature[] = [];
  for (const offer of asArray(rawOffers)) {
    if (!offer || typeof offer !== 'object') continue;
    const o = offer as Record<string, any>;
    const offerTypes = normalizeTypes(o['@type']);
    if (offerTypes.includes('AggregateOffer')) {
      if (o.offers) {
        result.push(...extractOfferSignatures(o.offers, fallbackSku, fallbackGtins));
      } else {
        result.push({
          price: o.lowPrice !== undefined ? String(o.lowPrice) : null,
          priceCurrency: typeof o.priceCurrency === 'string' ? o.priceCurrency.trim().toUpperCase() : null,
          availability: normalizeAvailability(o.availability),
          url: typeof o.url === 'string' ? o.url.trim() : null,
          sku: typeof o.sku === 'string' ? o.sku.trim() : fallbackSku,
          gtin: extractGtinsFromNode(o)[0] ?? fallbackGtins[0] ?? null,
        });
      }
      continue;
    }

    const rawPrice =
      o.price !== undefined && o.price !== null
        ? String(o.price)
        : o.priceSpecification && typeof o.priceSpecification === 'object' && o.priceSpecification.price !== undefined
        ? String(o.priceSpecification.price)
        : null;
    const rawCurr =
      typeof o.priceCurrency === 'string'
        ? o.priceCurrency.trim().toUpperCase()
        : typeof o.priceSpecification?.priceCurrency === 'string'
        ? o.priceSpecification.priceCurrency.trim().toUpperCase()
        : null;

    result.push({
      price: rawPrice,
      priceCurrency: rawCurr,
      availability: normalizeAvailability(o.availability),
      url: typeof o.url === 'string' ? o.url.trim() : null,
      sku: typeof o.sku === 'string' ? o.sku.trim() : fallbackSku,
      gtin: extractGtinsFromNode(o)[0] ?? fallbackGtins[0] ?? null,
    });
  }
  return result;
}

function extractEntitiesFromParsedScript(script: ExtractedJsonLdScript): {
  rootTypes: string[];
  entities: ExtractedProductEntity[];
} {
  if (!script.parsed) {
    return { rootTypes: [], entities: [] };
  }

  const rootObjects = Array.isArray(script.parsed) ? script.parsed : [script.parsed];
  const rootTypes = rootObjects.flatMap(obj =>
    obj && typeof obj === 'object' ? normalizeTypes((obj as Record<string, any>)['@type']) : []
  );

  const allNodes: Array<Record<string, any>> = [];
  collectNodes(script.parsed, allNodes);

  // Build top-level product entities; ignore nested `hasVariant` Product nodes that belong to a ProductGroup
  const nestedVariantObjects = new Set<unknown>();
  for (const node of allNodes) {
    const types = normalizeTypes(node['@type']);
    if (types.includes('ProductGroup')) {
      for (const hv of asArray(node.hasVariant)) {
        if (hv && typeof hv === 'object') {
          nestedVariantObjects.add(hv);
        }
      }
    }
  }

  const entities: ExtractedProductEntity[] = [];
  for (const node of allNodes) {
    if (nestedVariantObjects.has(node)) continue;
    const types = normalizeTypes(node['@type']);
    const isGroup = types.includes('ProductGroup');
    const isProduct = types.includes('Product');
    if (!isGroup && !isProduct) continue;

    const context = typeof (script.parsed as any)?.['@context'] === 'string'
      ? (script.parsed as any)['@context']
      : typeof node['@context'] === 'string'
      ? node['@context']
      : null;

    const sku = typeof node.sku === 'string' && node.sku.trim() ? node.sku.trim() : null;
    const gtins = extractGtinsFromNode(node);

    const hasVariants = asArray(node.hasVariant).filter(
      (v): v is Record<string, any> => Boolean(v && typeof v === 'object')
    );

    const variantSignatures = hasVariants.map(v => {
      const vSku = typeof v.sku === 'string' && v.sku.trim() ? v.sku.trim() : null;
      const vGtins = extractGtinsFromNode(v);
      return {
        sku: vSku,
        gtins: vGtins,
        name: typeof v.name === 'string' ? v.name.trim() : null,
        offers: extractOfferSignatures(v.offers, vSku, vGtins),
      };
    });

    const directOffers = extractOfferSignatures(node.offers, sku, gtins);
    const allOffers = directOffers.length > 0 ? directOffers : variantSignatures.flatMap(v => v.offers);

    entities.push({
      blockIndex: script.index,
      idAttr: script.id,
      isAixshopBlock: script.isAixshopBlock,
      entityType: isGroup ? 'ProductGroup' : 'Product',
      context,
      name: typeof node.name === 'string' ? node.name.trim() : null,
      productGroupId: typeof node.productGroupID === 'string' ? node.productGroupID.trim() : null,
      sku,
      gtins,
      url: typeof node.url === 'string' ? node.url.trim() : null,
      offers: allOffers,
      hasVariantCount: variantSignatures.length,
      variantSignatures,
      rawNode: node,
    });
  }

  return { rootTypes, entities };
}

function validateEntityStructure(entity: ExtractedProductEntity): string[] {
  const problems: string[] = [];
  if (entity.context && !/schema\.org/i.test(entity.context)) {
    problems.push(`Unexpected @context "${entity.context}" on ${entity.entityType}`);
  }
  if (!entity.name) {
    problems.push(`${entity.entityType} schema is missing required "name" property`);
  }
  if (entity.entityType === 'ProductGroup' && entity.hasVariantCount === 0 && entity.offers.length === 0) {
    problems.push('ProductGroup schema has neither "hasVariant" entries nor "offers"');
  }
  if (entity.entityType === 'Product' && entity.offers.length === 0) {
    problems.push('Product schema is missing "offers"');
  }
  for (const offer of entity.offers) {
    if (offer.price === null || normalizePriceMinorUnits(offer.price, offer.priceCurrency) === null) {
      problems.push('Offer is missing a valid numeric "price"');
      break;
    }
    if (!offer.priceCurrency) {
      problems.push('Offer is missing "priceCurrency"');
      break;
    }
  }
  return problems;
}

function compareEntityWithShopifyProduct(
  entity: ExtractedProductEntity,
  reference: ShopifyLiveProductReference
): {
  diffs: SchemaFieldDiff[];
  issues: string[];
  warnings: string[];
  marketsCurrencyDifferenceDetected: boolean;
} {
  const diffs: SchemaFieldDiff[] = [];
  const issues: string[] = [];
  const warnings: string[] = [];
  let marketsCurrencyDifferenceDetected = false;

  // 1. Product Name / Identity check
  const expectedTitle = normalizeTextForMatch(reference.title);
  const observedTitle = normalizeTextForMatch(entity.name);
  if (!observedTitle) {
    diffs.push({
      field: 'name',
      status: 'missing',
      expected: reference.title,
      observed: null,
      message: 'Product name is missing in storefront JSON-LD.',
    });
    issues.push('Storefront JSON-LD is missing product name.');
  } else if (observedTitle !== expectedTitle) {
    diffs.push({
      field: 'name',
      status: 'mismatch',
      expected: reference.title,
      observed: entity.name,
      message: `Product title differs from Shopify Admin ("${entity.name}" vs "${reference.title}").`,
    });
    issues.push(`Product title mismatch: storefront "${entity.name}" vs Shopify "${reference.title}".`);
  } else {
    diffs.push({
      field: 'name',
      status: 'match',
      expected: reference.title,
      observed: entity.name,
      message: 'Product name matches Shopify Admin.',
    });
  }

  // 2. Canonical / Product Path check
  if (entity.url) {
    const expectedPath = `/products/${reference.handle.toLowerCase()}`;
    const observedPath = normalizeUrlPath(entity.url);
    if (observedPath && !observedPath.endsWith(expectedPath) && !observedPath.includes(expectedPath)) {
      diffs.push({
        field: 'url',
        status: 'mismatch',
        expected: expectedPath,
        observed: entity.url,
        message: `Schema URL path (${observedPath}) does not point to product handle "${reference.handle}".`,
      });
      issues.push(`Schema product URL (${entity.url}) does not match handle "${reference.handle}".`);
    } else {
      diffs.push({
        field: 'url',
        status: 'match',
        expected: expectedPath,
        observed: entity.url,
        message: 'Product URL references the expected product handle.',
      });
    }
  }

  // 3. Variant matching, Price, Currency, Availability, SKU & Barcode checks
  const refVariants = reference.variants || [];
  if (entity.entityType === 'ProductGroup' && refVariants.length > 1) {
    if (entity.hasVariantCount !== refVariants.length) {
      diffs.push({
        field: 'hasVariant',
        status: 'mismatch',
        expected: String(refVariants.length),
        observed: String(entity.hasVariantCount),
        message: `Variant count differs: storefront has ${entity.hasVariantCount} hasVariant items vs ${refVariants.length} in Shopify Admin.`,
      });
      issues.push(
        `ProductGroup hasVariant count mismatch (${entity.hasVariantCount} rendered vs ${refVariants.length} in Shopify Admin).`
      );
    } else {
      diffs.push({
        field: 'hasVariant',
        status: 'match',
        expected: String(refVariants.length),
        observed: String(entity.hasVariantCount),
        message: `All ${refVariants.length} Shopify variants are represented in ProductGroup.`,
      });
    }
  }

  const offersToCheck = entity.offers;
  if (offersToCheck.length === 0) {
    diffs.push({
      field: 'offers',
      status: 'missing',
      expected: `${refVariants.length} offer(s)`,
      observed: '0 offers',
      message: 'No Offer objects found in storefront JSON-LD.',
    });
    issues.push('Storefront JSON-LD contains zero Offer entries.');
    return { diffs, issues, warnings, marketsCurrencyDifferenceDetected };
  }

  // Map variants by SKU or URL query `?variant=<numeric_id>` or fallback index order
  const variantByNumericId = new Map<string, ShopifyLiveVariantReference>();
  const variantBySku = new Map<string, ShopifyLiveVariantReference>();
  for (const rv of refVariants) {
    const numId = rv.id.split('/').pop();
    if (numId) variantByNumericId.set(numId, rv);
    if (rv.sku) variantBySku.set(rv.sku.trim().toLowerCase(), rv);
  }

  let matchedPriceCount = 0;
  let mismatchedPriceCount = 0;
  let availabilityMismatchCount = 0;
  let skuMismatchCount = 0;
  let barcodeMismatchCount = 0;

  offersToCheck.forEach((offer, idx) => {
    let targetVariant: ShopifyLiveVariantReference | undefined;

    if (offer.url) {
      const vMatch = offer.url.match(/[?&]variant=(\d+)/);
      if (vMatch?.[1] && variantByNumericId.has(vMatch[1])) {
        targetVariant = variantByNumericId.get(vMatch[1]);
      }
    }
    if (!targetVariant && offer.sku) {
      targetVariant = variantBySku.get(offer.sku.trim().toLowerCase());
    }
    if (!targetVariant) {
      targetVariant = refVariants[idx] || refVariants[0];
    }
    if (!targetVariant) return;

    const shopCurrency = (targetVariant.currencyCode || reference.currencyCode || 'USD').toUpperCase();
    const storefrontCurrency = offer.priceCurrency?.toUpperCase() || null;

    if (storefrontCurrency && storefrontCurrency !== shopCurrency) {
      marketsCurrencyDifferenceDetected = true;
      diffs.push({
        field: `offer[${idx}].priceCurrency`,
        status: 'markets_currency_difference',
        expected: shopCurrency,
        observed: storefrontCurrency,
        message: `Storefront currency (${storefrontCurrency}) differs from Shopify default shop currency (${shopCurrency}); likely Shopify Markets localized pricing.`,
      });
      warnings.push(
        `Storefront displayed ${storefrontCurrency} while Shopify Admin shop default currency is ${shopCurrency} (Shopify Markets currency difference detected).`
      );
    } else if (storefrontCurrency === shopCurrency && targetVariant.price !== null) {
      const expectedMinor = normalizePriceMinorUnits(targetVariant.price, shopCurrency);
      const observedMinor = normalizePriceMinorUnits(offer.price, storefrontCurrency);
      if (expectedMinor !== null && observedMinor !== null) {
        if (expectedMinor !== observedMinor) {
          mismatchedPriceCount++;
          diffs.push({
            field: `offer[${idx}].price`,
            status: 'mismatch',
            expected: formatExpectedPrice(targetVariant.price, shopCurrency),
            observed: offer.price,
            message: `Price mismatch for ${targetVariant.title || `variant ${idx + 1}`}: storefront ${offer.price} vs Shopify Admin ${formatExpectedPrice(targetVariant.price, shopCurrency)} ${shopCurrency}.`,
          });
        } else {
          matchedPriceCount++;
        }
      }
    }

    const expectedAvail = targetVariant.availableForSale ? 'InStock' : 'OutOfStock';
    if (offer.availability && offer.availability !== expectedAvail) {
      availabilityMismatchCount++;
      diffs.push({
        field: `offer[${idx}].availability`,
        status: 'mismatch',
        expected: expectedAvail,
        observed: offer.availability,
        message: `Availability mismatch for ${targetVariant.title || `variant ${idx + 1}`}: storefront "${offer.availability}" vs Shopify "${expectedAvail}".`,
      });
    }

    if (offer.sku && targetVariant.sku && offer.sku.trim().toLowerCase() !== targetVariant.sku.trim().toLowerCase()) {
      skuMismatchCount++;
      diffs.push({
        field: `offer[${idx}].sku`,
        status: 'mismatch',
        expected: targetVariant.sku,
        observed: offer.sku,
        message: `SKU mismatch: storefront "${offer.sku}" vs Shopify "${targetVariant.sku}".`,
      });
    }

    const expectedBarcodeDigits = normalizeDigits(targetVariant.barcode);
    const observedGtinDigits = normalizeDigits(offer.gtin);
    if (expectedBarcodeDigits && observedGtinDigits && expectedBarcodeDigits !== observedGtinDigits) {
      barcodeMismatchCount++;
      diffs.push({
        field: `offer[${idx}].gtin`,
        status: 'mismatch',
        expected: expectedBarcodeDigits,
        observed: observedGtinDigits,
        message: `GTIN/barcode mismatch: storefront "${observedGtinDigits}" vs Shopify "${expectedBarcodeDigits}".`,
      });
    }
  });

  if (matchedPriceCount > 0 && mismatchedPriceCount === 0 && !marketsCurrencyDifferenceDetected) {
    diffs.push({
      field: 'price',
      status: 'match',
      expected: formatExpectedPrice(refVariants[0]?.price, reference.currencyCode),
      observed: offersToCheck[0]?.price ?? null,
      message: `Verified ${matchedPriceCount} variant offer price(s) against live Shopify Admin data.`,
    });
  }

  if (mismatchedPriceCount > 0) {
    issues.push(`${mismatchedPriceCount} variant price(s) differ between storefront JSON-LD and live Shopify Admin data.`);
  }
  if (availabilityMismatchCount > 0) {
    issues.push(`${availabilityMismatchCount} variant availability value(s) differ between storefront JSON-LD and live Shopify Admin data.`);
  }
  if (skuMismatchCount > 0) {
    issues.push(`${skuMismatchCount} SKU value(s) differ between storefront JSON-LD and Shopify Admin data.`);
  }
  if (barcodeMismatchCount > 0) {
    issues.push(`${barcodeMismatchCount} GTIN/barcode value(s) differ between storefront JSON-LD and Shopify Admin data.`);
  }

  return {
    diffs,
    issues,
    warnings,
    marketsCurrencyDifferenceDetected,
  };
}

export function inspectHtmlForPreflight(
  html: string,
  reference: ShopifyLiveProductReference
): {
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
} {
  const scripts = extractJsonLdScripts(html);
  const blocks: JsonLdBlockInspection[] = [];
  const thirdPartyEntities: ExtractedProductEntity[] = [];
  let parseErrors = 0;
  let aixshopBlockCount = 0;

  for (const script of scripts) {
    if (script.isAixshopBlock) {
      aixshopBlockCount++;
    }
    if (script.parseError) {
      parseErrors++;
      blocks.push({
        index: script.index,
        id: script.id,
        isAixshopBlock: script.isAixshopBlock,
        parseError: script.parseError,
        rootTypes: [],
        productEntitiesCount: 0,
        productGroupEntitiesCount: 0,
      });
      continue;
    }

    const { rootTypes, entities } = extractEntitiesFromParsedScript(script);
    blocks.push({
      index: script.index,
      id: script.id,
      isAixshopBlock: script.isAixshopBlock,
      parseError: null,
      rootTypes,
      productEntitiesCount: entities.filter(e => e.entityType === 'Product').length,
      productGroupEntitiesCount: entities.filter(e => e.entityType === 'ProductGroup').length,
    });

    if (!script.isAixshopBlock) {
      thirdPartyEntities.push(...entities);
    }
  }

  const allDiffs: SchemaFieldDiff[] = [];
  const issues: string[] = [];
  const warnings: string[] = [];
  let marketsCurrencyDifferenceDetected = false;

  if (parseErrors > 0) {
    issues.push(`${parseErrors} existing application/ld+json script block(s) failed JSON parsing.`);
  }

  // Case 1: Existing invalid JSON-LD parse error and no valid product schema
  if (thirdPartyEntities.length === 0) {
    if (parseErrors > 0) {
      return {
        totalJsonLdScripts: scripts.length,
        parseErrors,
        aixshopBlockCount,
        thirdPartyProductBlockCount: 0,
        existingClassification: 'INVALID_EXISTING_SCHEMA',
        blocks,
        diffs: allDiffs,
        issues,
        warnings,
        marketsCurrencyDifferenceDetected: false,
      };
    }

    return {
      totalJsonLdScripts: scripts.length,
      parseErrors: 0,
      aixshopBlockCount,
      thirdPartyProductBlockCount: 0,
      existingClassification: 'NO_EXISTING_SCHEMA',
      blocks,
      diffs: allDiffs,
      issues: [],
      warnings: aixshopBlockCount > 0 ? ['AIXSHOP schema script block already detected on page.'] : [],
      marketsCurrencyDifferenceDetected: false,
    };
  }

  // Validate structural integrity of existing third-party Product/ProductGroup entities
  let anyStructurallyInvalid = false;
  let anyComparisonMismatch = false;

  for (const entity of thirdPartyEntities) {
    const structProblems = validateEntityStructure(entity);
    if (structProblems.length > 0) {
      anyStructurallyInvalid = true;
      issues.push(...structProblems);
    }

    const cmp = compareEntityWithShopifyProduct(entity, reference);
    allDiffs.push(...cmp.diffs);
    if (cmp.issues.length > 0) {
      anyComparisonMismatch = true;
      issues.push(...cmp.issues);
    }
    warnings.push(...cmp.warnings);
    if (cmp.marketsCurrencyDifferenceDetected) {
      marketsCurrencyDifferenceDetected = true;
    }
  }

  // Multiple existing Product / ProductGroup entities from theme/apps create conflicting duplicate blocks
  const duplicateThirdPartyProducts = thirdPartyEntities.length > 1;
  if (duplicateThirdPartyProducts) {
    issues.push(
      `Multiple existing third-party Product/ProductGroup JSON-LD blocks (${thirdPartyEntities.length}) detected on the same product page.`
    );
  }

  let existingClassification: PreflightClassification = 'VALID_EXISTING_SCHEMA';
  if (duplicateThirdPartyProducts || anyComparisonMismatch) {
    existingClassification = 'CONFLICTING_SCHEMA';
  } else if (anyStructurallyInvalid || parseErrors > 0) {
    existingClassification = 'INVALID_EXISTING_SCHEMA';
  }

  return {
    totalJsonLdScripts: scripts.length,
    parseErrors,
    aixshopBlockCount,
    thirdPartyProductBlockCount: thirdPartyEntities.length,
    existingClassification,
    blocks,
    diffs: allDiffs,
    issues: Array.from(new Set(issues)),
    warnings: Array.from(new Set(warnings)),
    marketsCurrencyDifferenceDetected,
  };
}

export function aggregatePreflightClassification(
  inspections: StorefrontUrlInspection[]
): {
  classification: PreflightClassification;
  duplicateBlocksDetected: boolean;
  conflictingSchemasDetected: boolean;
} {
  if (inspections.length === 0) {
    return {
      classification: 'UNABLE_TO_VERIFY',
      duplicateBlocksDetected: false,
      conflictingSchemasDetected: false,
    };
  }

  const reachable = inspections.filter(i => i.fetchStatus === 'ok');
  if (reachable.length === 0) {
    return {
      classification: 'UNABLE_TO_VERIFY',
      duplicateBlocksDetected: false,
      conflictingSchemasDetected: false,
    };
  }

  const duplicateBlocksDetected = reachable.some(i => i.thirdPartyProductBlockCount > 1);
  const conflictingSchemasDetected = reachable.some(
    i => i.existingClassification === 'CONFLICTING_SCHEMA'
  );

  if (conflictingSchemasDetected) {
    return {
      classification: 'CONFLICTING_SCHEMA',
      duplicateBlocksDetected,
      conflictingSchemasDetected: true,
    };
  }

  if (reachable.some(i => i.existingClassification === 'INVALID_EXISTING_SCHEMA')) {
    return {
      classification: 'INVALID_EXISTING_SCHEMA',
      duplicateBlocksDetected,
      conflictingSchemasDetected: false,
    };
  }

  if (reachable.every(i => i.existingClassification === 'VALID_EXISTING_SCHEMA')) {
    return {
      classification: 'VALID_EXISTING_SCHEMA',
      duplicateBlocksDetected,
      conflictingSchemasDetected: false,
    };
  }

  if (reachable.every(i => i.existingClassification === 'NO_EXISTING_SCHEMA')) {
    return {
      classification: 'NO_EXISTING_SCHEMA',
      duplicateBlocksDetected,
      conflictingSchemasDetected: false,
    };
  }

  // Mix of valid existing schema on some products and missing on others -> conflicting/inconsistent theme coverage
  return {
    classification: 'CONFLICTING_SCHEMA',
    duplicateBlocksDetected,
    conflictingSchemasDetected: true,
  };
}

export function verifyHtmlAgainstShopifyProduct(params: {
  html: string;
  targetUrl: string;
  reference: ShopifyLiveProductReference;
  mode: 'activation' | 'removal';
  executedAt?: string;
}): VerificationResult {
  const executedAt = params.executedAt || new Date().toISOString();
  const scripts = extractJsonLdScripts(params.html);
  const aixshopScripts = scripts.filter(s => s.isAixshopBlock);

  // Detect whether any third-party Product/ProductGroup exists alongside AIXSHOP
  let thirdPartySchemaPresent = false;
  for (const script of scripts) {
    if (script.isAixshopBlock || script.parseError) continue;
    const { entities } = extractEntitiesFromParsedScript(script);
    if (entities.length > 0) {
      thirdPartySchemaPresent = true;
      break;
    }
  }

  if (params.mode === 'removal') {
    if (aixshopScripts.length === 0) {
      return {
        executedAt,
        mode: 'removal',
        outcome: 'deactivated_confirmed',
        summary: `Removal confirmed: #${AIXSHOP_SCHEMA_SCRIPT_ID} is no longer rendered on ${params.targetUrl}.`,
        targetUrl: params.targetUrl,
        productHandle: params.reference.handle,
        aixshopScriptFound: false,
        aixshopBlockCount: 0,
        thirdPartySchemaPresent,
        jsonLdValid: false,
        matchesShopifyAdminData: false,
        marketsCurrencyDifferenceDetected: false,
        diffs: [],
        issues: [],
        warnings: [],
        outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
      };
    }

    return {
      executedAt,
      mode: 'removal',
      outcome: 'failed',
      summary: `Removal not confirmed: #${AIXSHOP_SCHEMA_SCRIPT_ID} is still present on ${params.targetUrl}. Disable the AIXSHOP App Embed in Shopify Theme Editor and click Save.`,
      targetUrl: params.targetUrl,
      productHandle: params.reference.handle,
      aixshopScriptFound: true,
      aixshopBlockCount: aixshopScripts.length,
      thirdPartySchemaPresent,
      jsonLdValid: aixshopScripts.every(s => s.parseError === null),
      matchesShopifyAdminData: false,
      marketsCurrencyDifferenceDetected: false,
      diffs: [],
      issues: [
        `#${AIXSHOP_SCHEMA_SCRIPT_ID} (${aixshopScripts.length} block${aixshopScripts.length === 1 ? '' : 's'}) is still active in storefront HTML.`,
      ],
      warnings: [],
      outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
    };
  }

  // Activation verification mode
  if (aixshopScripts.length === 0) {
    return {
      executedAt,
      mode: 'activation',
      outcome: 'failed',
      summary: `AIXSHOP structured data script (#${AIXSHOP_SCHEMA_SCRIPT_ID}) was not found on ${params.targetUrl}. Enable the App Embed and click Save in Shopify Theme Editor.`,
      targetUrl: params.targetUrl,
      productHandle: params.reference.handle,
      aixshopScriptFound: false,
      aixshopBlockCount: 0,
      thirdPartySchemaPresent,
      jsonLdValid: false,
      matchesShopifyAdminData: false,
      marketsCurrencyDifferenceDetected: false,
      diffs: [],
      issues: [
        `Missing <script type="application/ld+json" id="${AIXSHOP_SCHEMA_SCRIPT_ID}"> on live storefront page.`,
      ],
      warnings: thirdPartySchemaPresent
        ? ['Existing third-party Product JSON-LD was detected on this page.']
        : [],
      outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
    };
  }

  const issues: string[] = [];
  const warnings: string[] = [];

  if (aixshopScripts.length > 1) {
    issues.push(
      `Duplicate #${AIXSHOP_SCHEMA_SCRIPT_ID} blocks (${aixshopScripts.length}) detected on page; expected exactly 1.`
    );
  }

  if (thirdPartySchemaPresent) {
    warnings.push(
      'Another theme or app Product JSON-LD block is also present on this page alongside AIXSHOP.'
    );
  }

  const primaryScript = aixshopScripts[0];
  if (primaryScript.parseError || !primaryScript.parsed) {
    return {
      executedAt,
      mode: 'activation',
      outcome: 'failed',
      summary: `#${AIXSHOP_SCHEMA_SCRIPT_ID} was found but contains invalid JSON-LD.`,
      targetUrl: params.targetUrl,
      productHandle: params.reference.handle,
      aixshopScriptFound: true,
      aixshopBlockCount: aixshopScripts.length,
      thirdPartySchemaPresent,
      jsonLdValid: false,
      matchesShopifyAdminData: false,
      marketsCurrencyDifferenceDetected: false,
      diffs: [],
      issues: [primaryScript.parseError || 'Malformed JSON-LD inside AIXSHOP script block', ...issues],
      warnings,
      outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
    };
  }

  // Ensure no internal AIXSHOP validation/audit metadata leaked into public JSON-LD
  const serializedLower = primaryScript.rawContent.toLowerCase();
  if (serializedLower.includes('aixshopvalidation') || serializedLower.includes('truthboundary')) {
    issues.push('Internal AIXSHOP validation metadata must not be emitted inside public storefront JSON-LD.');
  }

  const { entities } = extractEntitiesFromParsedScript(primaryScript);
  if (entities.length !== 1) {
    return {
      executedAt,
      mode: 'activation',
      outcome: 'failed',
      summary: `#${AIXSHOP_SCHEMA_SCRIPT_ID} must contain exactly 1 Product or ProductGroup entity (found ${entities.length}).`,
      targetUrl: params.targetUrl,
      productHandle: params.reference.handle,
      aixshopScriptFound: true,
      aixshopBlockCount: aixshopScripts.length,
      thirdPartySchemaPresent,
      jsonLdValid: false,
      matchesShopifyAdminData: false,
      marketsCurrencyDifferenceDetected: false,
      diffs: [],
      issues: [`Expected 1 Product/ProductGroup entity inside #${AIXSHOP_SCHEMA_SCRIPT_ID}, found ${entities.length}.`, ...issues],
      warnings,
      outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
    };
  }

  const entity = entities[0];
  const structProblems = validateEntityStructure(entity);
  if (structProblems.length > 0) {
    issues.push(...structProblems);
  }

  const cmp = compareEntityWithShopifyProduct(entity, params.reference);
  issues.push(...cmp.issues);
  warnings.push(...cmp.warnings);

  const uniqueIssues = Array.from(new Set(issues));
  const uniqueWarnings = Array.from(new Set(warnings));
  const jsonLdValid = structProblems.length === 0;
  const matchesShopifyAdminData = uniqueIssues.length === 0;
  const outcome: VerificationOutcome = matchesShopifyAdminData ? 'live_storefront_verified' : 'failed';

  return {
    executedAt,
    mode: 'activation',
    outcome,
    summary: matchesShopifyAdminData
      ? `Live storefront verified: #${AIXSHOP_SCHEMA_SCRIPT_ID} renders valid ${entity.entityType} JSON-LD matching fresh Shopify Admin product data.`
      : `Live storefront verification failed with ${uniqueIssues.length} issue(s) on ${params.targetUrl}.`,
    targetUrl: params.targetUrl,
    productHandle: params.reference.handle,
    aixshopScriptFound: true,
    aixshopBlockCount: aixshopScripts.length,
    thirdPartySchemaPresent,
    jsonLdValid,
    matchesShopifyAdminData,
    marketsCurrencyDifferenceDetected: cmp.marketsCurrencyDifferenceDetected,
    diffs: cmp.diffs,
    issues: uniqueIssues,
    warnings: uniqueWarnings,
    outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
  };
}
