import { Product, Variant } from '../../types';
import { validateGtin } from '../validation/gtin';
import {
  AttributedValue,
  CategorySchemaAssessment,
  ConfidenceScoreBreakdown,
  FactVerificationStatus,
  ProductKnowledgeRecord,
  ProductSemanticUnderstanding,
  ProvenanceRecord,
  VariantIntelligenceEntry,
} from './types';
import { AiProductAnalysisOutput, AiProviderAnalysisResult } from '../../server/ai/aiProvider';

interface CategorySchemaDefinition {
  schemaCategory: string;
  keywords: RegExp;
  expectedAttributes: string[];
}

const CATEGORY_SCHEMAS: CategorySchemaDefinition[] = [
  {
    schemaCategory: 'Electronics & Audio',
    keywords: /\b(electronic|audio|headphone|earbud|speaker|charger|cable|camera|laptop|phone|smartwatch|lamp|led|watt|usb)\b/i,
    expectedAttributes: ['brand', 'material', 'color', 'dimensions', 'weight', 'power_or_voltage', 'connectivity', 'warranty'],
  },
  {
    schemaCategory: 'Apparel & Footwear',
    keywords: /\b(apparel|clothing|shirt|tee|hoodie|jacket|dress|pants|denim|shoe|sneaker|boot|sock|apron|wear|garment)\b/i,
    expectedAttributes: ['brand', 'material', 'color', 'size', 'fit_or_cut', 'care_instructions', 'gender_or_age_group'],
  },
  {
    schemaCategory: 'Coffee, Tea & Beverages',
    keywords: /\b(coffee|espresso|roast|tea|matcha|brew|pour over|bean|grind|beverage|drink)\b/i,
    expectedAttributes: ['brand', 'origin', 'roast_or_grade', 'weight', 'ingredients', 'dietary_or_organic', 'shelf_life'],
  },
  {
    schemaCategory: 'Home Fragrance & Candles',
    keywords: /\b(candle|fragrance|scent|diffuser|incense|wax|essential oil|aroma)\b/i,
    expectedAttributes: ['brand', 'material', 'scent_notes', 'weight', 'burn_time', 'dimensions', 'warnings_or_safety'],
  },
  {
    schemaCategory: 'Cosmetics & Skincare',
    keywords: /\b(skincare|cosmetic|serum|cream|lotion|cleanser|soap|shampoo|makeup|spf|moisturizer|balm)\b/i,
    expectedAttributes: ['brand', 'ingredients', 'skin_type', 'volume_or_weight', 'usage_instructions', 'allergens'],
  },
  {
    schemaCategory: 'Home & Kitchen Goods',
    keywords: /\b(ceramic|mug|cup|bowl|plate|kitchen|home|furniture|chair|table|bedding|towel|rug|cookware|pan|bottle)\b/i,
    expectedAttributes: ['brand', 'material', 'color', 'dimensions', 'weight', 'care_instructions'],
  },
  {
    schemaCategory: 'Sports & Outdoors',
    keywords: /\b(sport|fitness|yoga|camping|hiking|bike|cycling|gym|bottle|outdoor|backpack|tent)\b/i,
    expectedAttributes: ['brand', 'material', 'color', 'size', 'dimensions', 'weight', 'usage_rating'],
  },
  {
    schemaCategory: 'Digital Goods & Gift Cards',
    keywords: /\b(digital|ebook|software|license|download|gift card|voucher|subscription)\b/i,
    expectedAttributes: ['brand', 'delivery_format', 'validity_terms', 'compatibility'],
  },
];

const DEFAULT_CATEGORY_SCHEMA: CategorySchemaDefinition = {
  schemaCategory: 'General Retail',
  keywords: /.*/,
  expectedAttributes: ['brand', 'material', 'color', 'size', 'dimensions', 'weight'],
};

export function resolveCategorySchema(product: Product): CategorySchemaDefinition {
  const haystack = `${product.category} ${product.title} ${product.description}`;
  for (const def of CATEGORY_SCHEMAS) {
    if (def.keywords.test(haystack)) {
      return def;
    }
  }
  return DEFAULT_CATEGORY_SCHEMA;
}

const MATERIAL_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\borganic cotton\b/i, label: 'Organic Cotton' },
  { pattern: /\b100%\s*cotton|\bcotton\b/i, label: 'Cotton' },
  { pattern: /\blinen\b/i, label: 'Linen' },
  { pattern: /\bmerino wool|\bwool\b/i, label: 'Wool' },
  { pattern: /\bleather\b/i, label: 'Leather' },
  { pattern: /\bvegan leather|\bfaux leather|\bpu leather\b/i, label: 'Synthetic / Faux Leather' },
  { pattern: /\bstainless steel\b/i, label: 'Stainless Steel' },
  { pattern: /\baluminum|\baluminium\b/i, label: 'Aluminum' },
  { pattern: /\bstoneware\b/i, label: 'Stoneware' },
  { pattern: /\bporcelain\b/i, label: 'Porcelain' },
  { pattern: /\bceramic\b/i, label: 'Ceramic' },
  { pattern: /\bborosilicate glass|\bglass\b/i, label: 'Glass' },
  { pattern: /\bsoy wax\b/i, label: 'Soy Wax' },
  { pattern: /\bbeeswax\b/i, label: 'Beeswax' },
  { pattern: /\bpolyester\b/i, label: 'Polyester' },
  { pattern: /\bnylon\b/i, label: 'Nylon' },
  { pattern: /\bsilicone\b/i, label: 'Silicone' },
  { pattern: /\bbamboo\b/i, label: 'Bamboo' },
  { pattern: /\boak|\bwalnut|\bwood\b/i, label: 'Wood' },
  { pattern: /\bplastic|\bpolycarbonate|\babs\b/i, label: 'Plastic' },
];

const COLOR_WORDS = [
  'black', 'white', 'ivory', 'cream', 'beige', 'sand', 'navy', 'blue', 'sky blue',
  'red', 'crimson', 'burgundy', 'green', 'sage', 'olive', 'emerald', 'forest',
  'brown', 'espresso', 'tan', 'charcoal', 'gray', 'grey', 'silver', 'gold',
  'bronze', 'copper', 'amber', 'pink', 'rose', 'purple', 'lavender', 'yellow', 'orange', 'terracotta',
];

function capitalizeWords(val: string): string {
  return val.replace(/\b\w/g, (c) => c.toUpperCase());
}

export function extractDeterministicAttributesFromProduct(product: Product): Record<string, string> {
  const extracted: Record<string, string> = {};
  const attrs = product.attributes || {};
  const text = `${product.title || ''} ${product.description || ''}`;

  // Normalize existing structured attributes first
  for (const [rawKey, rawVal] of Object.entries(attrs)) {
    if (typeof rawVal === 'string' && rawVal.trim()) {
      extracted[rawKey.trim()] = rawVal.trim();
    }
  }

  // Material extraction from text if missing
  if (!extracted.material && !extracted.Material) {
    for (const mp of MATERIAL_PATTERNS) {
      if (mp.pattern.test(text)) {
        extracted.material = mp.label;
        break;
      }
    }
  }

  // Color extraction from variants or text
  const variantColors = Array.from(
    new Set(
      (product.variants || [])
        .map((v) => v.attributes?.color || v.attributes?.Color)
        .filter((c): c is string => Boolean(c && c.trim()))
    )
  );
  if (!extracted.color && !extracted.Color) {
    if (variantColors.length > 0) {
      extracted.color = variantColors.join(', ');
    } else {
      const lowerText = text.toLowerCase();
      const matchedColor = COLOR_WORDS.find((cw) => new RegExp(`\\b${cw}\\b`, 'i').test(lowerText));
      if (matchedColor) {
        extracted.color = capitalizeWords(matchedColor);
      }
    }
  }

  // Size extraction from variants or text
  const variantSizes = Array.from(
    new Set(
      (product.variants || [])
        .map((v) => v.attributes?.size || v.attributes?.Size)
        .filter((s): s is string => Boolean(s && s.trim()))
    )
  );
  if (!extracted.size && !extracted.Size && variantSizes.length > 0) {
    extracted.size = variantSizes.join(', ');
  }

  // Weight extraction (e.g., 250g, 1.5 kg, 12 oz, 500 ml)
  if (!extracted.weight && !extracted.Weight) {
    const weightMatch = text.match(/\b(\d+(?:\.\d+)?\s?(?:kg|g|grams|oz|lbs?|lb))\b/i);
    if (weightMatch) {
      extracted.weight = weightMatch[1].replace(/\s+/g, ' ').trim();
    }
  }
  if (!extracted.volume_or_weight && !extracted.volume) {
    const volMatch = text.match(/\b(\d+(?:\.\d+)?\s?(?:ml|l|fl\s?oz))\b/i);
    if (volMatch) {
      extracted.volume_or_weight = volMatch[1].replace(/\s+/g, ' ').trim();
    }
  }

  // Dimensions extraction (e.g., 12 x 8 x 4 cm, 30cm x 20cm)
  if (!extracted.dimensions && !extracted.Dimensions) {
    const dimMatch = text.match(
      /\b(\d+(?:\.\d+)?\s?(?:mm|cm|m|in|inch|inches|")?\s?[x×]\s?\d+(?:\.\d+)?(?:\s?[x×]\s?\d+(?:\.\d+)?)?\s?(?:mm|cm|m|in|inches))\b/i
    );
    if (dimMatch) {
      extracted.dimensions = dimMatch[1].replace(/\s+/g, ' ').trim();
    }
  }

  // Ingredients / origin / warranty / power extraction
  if (!extracted.ingredients) {
    const ingMatch = text.match(/ingredients?\s*:\s*([^.;\n]{5,180})/i);
    if (ingMatch) {
      extracted.ingredients = ingMatch[1].trim();
    }
  }
  if (!extracted.origin && !extracted.country_of_origin) {
    const origMatch = text.match(/\b(?:made in|sourced from|origin:|grown in|roasted in)\s+([A-Z][a-zA-Z\s]{2,40})/i);
    if (origMatch) {
      extracted.origin = origMatch[1].trim().replace(/[.,;]$/, '');
    }
  }
  if (!extracted.power_or_voltage) {
    const pwrMatch = text.match(/\b(\d+(?:\.\d+)?\s?(?:W|watts|V|volts|mAh|Hz))\b/i);
    if (pwrMatch) {
      extracted.power_or_voltage = pwrMatch[1].trim();
    }
  }

  return extracted;
}

function makeFieldProvenance(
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

function inferSourceAndMethod(product: Product): {
  source: ProvenanceRecord['source'];
  method: ProvenanceRecord['extractionMethod'];
  verStatus: FactVerificationStatus;
} {
  if (product.sourceClassification === 'shopify_oauth') {
    return { source: 'shopify_oauth', method: 'shopify_graphql_sync', verStatus: 'self_declared' };
  }
  if (product.sourceClassification === 'public_feed') {
    return { source: 'public_storefront', method: 'json_ld_parser', verStatus: 'unverified' };
  }
  return { source: 'merchant_self_declared', method: 'merchant_input', verStatus: 'self_declared' };
}

function tokenizeTitle(title: string): string[] {
  return (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

function computeTokenJaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const x of setA) {
    if (setB.has(x)) inter++;
  }
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : inter / union;
}

function areMaterialsCompatible(aRaw: string, bRaw: string): boolean {
  const a = aRaw.trim().toLowerCase();
  const b = bRaw.trim().toLowerCase();
  if (!a || !b) return true;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const families: string[][] = [
    ['ceramic', 'stoneware', 'porcelain'],
    ['cotton', 'organic cotton'],
    ['steel', 'stainless steel'],
    ['glass', 'borosilicate glass'],
    ['wood', 'oak', 'walnut', 'bamboo'],
  ];
  return families.some((fam) => fam.includes(a) && fam.includes(b));
}

function checkMaterialContradictions(product: Product, extracted: Record<string, string>): Array<{
  checkId: string;
  status: 'consistent' | 'warning' | 'conflict';
  fieldsCompared: string[];
  message: string;
}> {
  const checks: ProductSemanticUnderstanding['consistencyChecks'] = [];
  const titleLower = (product.title || '').toLowerCase();
  const descLower = (product.description || '').toLowerCase();
  const attrMaterial = (extracted.material || extracted.Material || '').toLowerCase();

  // Check material consistency across title vs attributes vs description
  const titleMaterial = MATERIAL_PATTERNS.find((m) => m.pattern.test(titleLower));
  const descMaterial = MATERIAL_PATTERNS.find((m) => m.pattern.test(descLower));

  if (titleMaterial && attrMaterial && !areMaterialsCompatible(titleMaterial.label, attrMaterial)) {
    checks.push({
      checkId: 'material_title_vs_attr',
      status: 'conflict',
      fieldsCompared: ['title', 'attributes.material'],
      message: `Title indicates "${titleMaterial.label}", whereas structured attribute material states "${extracted.material || extracted.Material}".`,
    });
  } else if (descMaterial && attrMaterial && !areMaterialsCompatible(descMaterial.label, attrMaterial)) {
    checks.push({
      checkId: 'material_desc_vs_attr',
      status: 'conflict',
      fieldsCompared: ['description', 'attributes.material'],
      message: `Description states "${descMaterial.label}", whereas structured attribute material states "${extracted.material || extracted.Material}".`,
    });
  } else if (titleMaterial && descMaterial && !areMaterialsCompatible(titleMaterial.label, descMaterial.label)) {
    checks.push({
      checkId: 'material_title_vs_desc',
      status: 'warning',
      fieldsCompared: ['title', 'description'],
      message: `Title mentions "${titleMaterial.label}" while description references "${descMaterial.label}". Verify composition clarity.`,
    });
  } else if (attrMaterial) {
    checks.push({
      checkId: 'material_consistency',
      status: 'consistent',
      fieldsCompared: ['title', 'description', 'attributes.material'],
      message: `Material specification ("${extracted.material || extracted.Material}") aligns across product copy and attributes.`,
    });
  }

  // Check brand consistency between product.brand and structured attribute brand
  const brand = (product.brand || '').trim();
  const attrBrand = (extracted.brand || extracted.Brand || '').trim();
  if (!brand || ['unknown', 'unspecified', 'n/a'].includes(brand.toLowerCase())) {
    checks.push({
      checkId: 'brand_presence',
      status: 'warning',
      fieldsCompared: ['brand'],
      message: 'Product brand is missing or generic, reducing entity resolution confidence.',
    });
  } else if (attrBrand && attrBrand.toLowerCase() !== brand.toLowerCase()) {
    checks.push({
      checkId: 'brand_vs_attr',
      status: 'conflict',
      fieldsCompared: ['brand', 'attributes.brand'],
      message: `Canonical brand "${brand}" conflicts with structured attribute brand "${attrBrand}".`,
    });
  } else {
    checks.push({
      checkId: 'brand_presence',
      status: 'consistent',
      fieldsCompared: ['brand', 'title'],
      message: `Canonical brand "${brand}" is explicitly populated.`,
    });
  }

  // Check weight/capacity numeric alignment if both title and attribute specify weight
  const titleWeight = (product.title || '').match(/\b(\d+(?:\.\d+)?\s?(?:kg|g|oz|ml|l))\b/i)?.[1]?.toLowerCase().replace(/\s+/g, '');
  const attrWeight = (extracted.weight || extracted.volume_or_weight || '').toLowerCase().replace(/\s+/g, '');
  if (titleWeight && attrWeight && titleWeight !== attrWeight && !attrWeight.includes(titleWeight)) {
    checks.push({
      checkId: 'weight_title_vs_attr',
      status: 'conflict',
      fieldsCompared: ['title', 'attributes.weight'],
      message: `Title specifies "${titleWeight}" while structured attribute specifies "${extracted.weight || extracted.volume_or_weight}".`,
    });
  }

  return checks;
}

export function buildProductKnowledgeRecord(params: {
  product: Product;
  allProducts: Product[];
  aiAnalysis?: AiProviderAnalysisResult<AiProductAnalysisOutput> | null;
  hasExternalStoreVerification?: boolean;
}): ProductKnowledgeRecord {
  const { product, allProducts } = params;
  const nowIso = new Date().toISOString();
  const baseOrigin = inferSourceAndMethod(product);
  const categoryDef = resolveCategorySchema(product);
  const deterministicAttrs = extractDeterministicAttributesFromProduct(product);

  const aiData = params.aiAnalysis?.usedAi ? params.aiAnalysis.data : undefined;
  const aiSimulated = Boolean(params.aiAnalysis?.isSimulated);
  const aiMethod: ProvenanceRecord['extractionMethod'] = aiSimulated ? 'mock_ai_provider' : 'gemini_ai';

  // Build structuredAttributes with strict provenance per field
  const structuredAttributes: ProductKnowledgeRecord['structuredAttributes'] = {};
  const setAttr = (
    key: string,
    value: string | string[] | number | boolean | null,
    prov: ProvenanceRecord
  ) => {
    structuredAttributes[key] = { value, provenance: prov };
  };

  setAttr(
    'name',
    product.title || '',
    makeFieldProvenance(baseOrigin.source, baseOrigin.method, 'Canonical product title', product.title ? 0.9 : 0.1, baseOrigin.verStatus, nowIso)
  );
  setAttr(
    'brand',
    product.brand || '',
    makeFieldProvenance(baseOrigin.source, baseOrigin.method, 'Product brand attribute', product.brand ? 0.85 : 0.1, baseOrigin.verStatus, nowIso)
  );
  setAttr(
    'category',
    product.category || '',
    makeFieldProvenance(baseOrigin.source, baseOrigin.method, 'Catalog product category', product.category ? 0.85 : 0.15, baseOrigin.verStatus, nowIso)
  );
  setAttr(
    'productType',
    aiData?.productType || categoryDef.schemaCategory,
    aiData?.productType
      ? makeFieldProvenance('ai_inference', aiMethod, 'AI-classified product type', aiData.confidence, 'ai_inferred', nowIso, aiSimulated)
      : makeFieldProvenance('deterministic_parser', 'deterministic_nlp', `Matched category schema "${categoryDef.schemaCategory}"`, 0.78, 'unverified', nowIso)
  );
  setAttr(
    'description',
    product.description || '',
    makeFieldProvenance(baseOrigin.source, baseOrigin.method, 'Product description copy', product.description?.length > 20 ? 0.85 : 0.2, baseOrigin.verStatus, nowIso)
  );

  const primaryVariant = product.variants?.[0];
  const primaryOffer = product.offers?.[0];
  const validGtins = (product.variants || []).map((v) => v.barcode).filter((b) => Boolean(b && validateGtin(b).isValid));
  const hasVerifiedEvidenceDoc = (product.evidenceDocuments || []).some(
    (d) => d.status === 'verified' || d.externalVerificationStatus === 'external_registry_verified' || d.externalVerificationStatus === 'reviewer_verified'
  );

  setAttr(
    'sku',
    primaryVariant?.sku || null,
    makeFieldProvenance(baseOrigin.source, baseOrigin.method, `${(product.variants || []).length} variant SKU(s)`, primaryVariant?.sku ? 0.9 : 0.1, baseOrigin.verStatus, nowIso)
  );
  setAttr(
    'gtin',
    validGtins[0] || primaryVariant?.barcode || null,
    makeFieldProvenance(
      validGtins.length > 0 && hasVerifiedEvidenceDoc ? 'external_verified' : baseOrigin.source,
      baseOrigin.method,
      validGtins.length > 0 ? `Valid GTIN check digit (${validGtins.length}/${product.variants.length} variants)` : 'No valid GTIN barcode found',
      validGtins.length > 0 ? 0.92 : 0.15,
      validGtins.length > 0 && hasVerifiedEvidenceDoc ? 'verified' : baseOrigin.verStatus,
      nowIso
    )
  );
  setAttr(
    'price',
    primaryVariant?.price ?? primaryOffer?.price ?? null,
    makeFieldProvenance(baseOrigin.source, baseOrigin.method, 'Primary variant/offer price', primaryVariant?.price != null ? 0.9 : 0.2, baseOrigin.verStatus, nowIso)
  );
  setAttr(
    'availability',
    primaryOffer?.availability || (typeof primaryVariant?.inventoryCount === 'number' ? (primaryVariant.inventoryCount > 0 ? 'in_stock' : 'out_of_stock') : 'unknown'),
    makeFieldProvenance(baseOrigin.source, baseOrigin.method, 'Offer/inventory availability state', 0.85, baseOrigin.verStatus, nowIso)
  );
  setAttr(
    'images',
    product.image ? [product.image] : [],
    makeFieldProvenance(baseOrigin.source, baseOrigin.method, 'Primary product image URL', product.image ? 0.9 : 0.1, baseOrigin.verStatus, nowIso)
  );

  // Merge deterministic attributes + optional AI extracted attributes (never overriding explicit merchant attributes)
  const rawMerchantKeys = new Set(Object.keys(product.attributes || {}).map((k) => k.toLowerCase()));
  for (const [key, val] of Object.entries(deterministicAttrs)) {
    const isDirectMerchant = rawMerchantKeys.has(key.toLowerCase());
    setAttr(
      key.toLowerCase(),
      val,
      makeFieldProvenance(
        isDirectMerchant ? baseOrigin.source : 'deterministic_parser',
        isDirectMerchant ? baseOrigin.method : 'deterministic_nlp',
        isDirectMerchant ? `Explicitly stored in product.attributes.${key}` : `Parsed deterministically from product title/description/variants`,
        isDirectMerchant ? 0.9 : 0.72,
        isDirectMerchant ? baseOrigin.verStatus : 'unverified',
        nowIso
      )
    );
  }

  if (aiData?.extractedAttributes) {
    for (const [k, v] of Object.entries(aiData.extractedAttributes)) {
      const normK = k.toLowerCase();
      if (!structuredAttributes[normK] && typeof v === 'string' && v.trim()) {
        setAttr(
          normK,
          v.trim(),
          makeFieldProvenance(
            'ai_inference',
            aiMethod,
            `Extracted by ${params.aiAnalysis?.providerName || 'AI provider'}`,
            aiData.confidence,
            'ai_inferred',
            nowIso,
            aiSimulated
          )
        );
      }
    }
  }

  // Category-aware assessment
  const populatedKeys = new Set(Object.keys(structuredAttributes).filter((k) => {
    const val = structuredAttributes[k]?.value;
    if (val === null || val === undefined) return false;
    if (typeof val === 'string') return val.trim().length > 0;
    if (Array.isArray(val)) return val.length > 0;
    return true;
  }));

  const expectedAttributes = categoryDef.expectedAttributes;
  const populatedExpected = expectedAttributes.filter((ea) => populatedKeys.has(ea));
  const missingRecommendedAttributes = expectedAttributes.filter((ea) => !populatedKeys.has(ea));
  const categorySchema: CategorySchemaAssessment = {
    schemaCategory: categoryDef.schemaCategory,
    expectedAttributes,
    populatedAttributes: populatedExpected,
    missingRecommendedAttributes,
    coverageRatio: expectedAttributes.length > 0 ? Number((populatedExpected.length / expectedAttributes.length).toFixed(2)) : 1,
  };

  // Variant Understanding & Product vs Variant conflict checks
  const optionAxesSet = new Set<string>();
  const variantEntries: VariantIntelligenceEntry[] = [];
  const productVsVariantConflicts: ProductSemanticUnderstanding['productVsVariantConflicts'] = [];
  const seenSkus = new Map<string, string>();
  const seenOptionSignatures = new Map<string, string>();
  let hasVariantCollisions = false;

  const productMat = String(structuredAttributes.material?.value || '').trim().toLowerCase();

  for (const v of product.variants || []) {
    const vIssues: string[] = [];
    const gtinCheck = v.barcode ? validateGtin(v.barcode) : { isValid: false, reason: 'Missing GTIN' };
    if (!v.sku || !v.sku.trim()) {
      vIssues.push('Missing variant SKU');
    } else {
      const skuNorm = v.sku.trim().toLowerCase();
      if (seenSkus.has(skuNorm)) {
        hasVariantCollisions = true;
        vIssues.push(`Duplicate SKU "${v.sku}" collides with variant ${seenSkus.get(skuNorm)}`);
      } else {
        seenSkus.set(skuNorm, v.id);
      }
    }
    if (!gtinCheck.isValid) {
      vIssues.push(v.barcode ? `Invalid GTIN "${v.barcode}"` : 'Missing GTIN/UPC/EAN');
    }
    if (v.price === null || v.price === undefined || v.price <= 0) {
      vIssues.push('Missing or non-positive variant price');
    }

    const optionPairs: Record<string, string> = {};
    const variantSpecificSpecs: Record<string, string> = {};
    for (const [ok, ov] of Object.entries(v.attributes || {})) {
      if (typeof ov !== 'string' || !ov.trim()) continue;
      const lowerOk = ok.toLowerCase();
      if (['color', 'size', 'style', 'finish', 'pack', 'capacity', 'grind', 'weight', 'scent'].includes(lowerOk)) {
        optionAxesSet.add(ok);
        optionPairs[ok] = ov.trim();
      } else {
        variantSpecificSpecs[ok] = ov.trim();
      }
    }

    if ((product.variants || []).length > 1) {
      const sig = Object.entries(optionPairs)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, val]) => `${k.toLowerCase()}=${val.toLowerCase()}`)
        .join('|');
      if (sig) {
        if (seenOptionSignatures.has(sig)) {
          hasVariantCollisions = true;
          vIssues.push(`Option values (${sig}) collide with variant ${seenOptionSignatures.get(sig)}`);
        } else {
          seenOptionSignatures.set(sig, v.id);
        }
      } else {
        vIssues.push('Multi-variant child lacks distinguishing option attributes');
      }
    }

    const vMat = (v.attributes?.material || v.attributes?.Material || '').trim().toLowerCase();
    if (productMat && vMat && vMat !== productMat && !productMat.includes(vMat) && !vMat.includes(productMat)) {
      productVsVariantConflicts.push({
        variantId: v.id,
        variantSku: v.sku || v.id,
        field: 'material',
        productValue: String(structuredAttributes.material?.value || ''),
        variantValue: v.attributes?.material || v.attributes?.Material || '',
        severity: 'medium',
        message: `Variant SKU "${v.sku}" material (${vMat}) conflicts with parent product material (${productMat}).`,
      });
    }

    const availability: VariantIntelligenceEntry['availability'] =
      typeof v.inventoryCount === 'number'
        ? v.inventoryCount > 0
          ? 'in_stock'
          : 'out_of_stock'
        : primaryOffer?.availability === 'in_stock'
        ? 'in_stock'
        : primaryOffer?.availability === 'out_of_stock'
        ? 'out_of_stock'
        : 'unknown';

    variantEntries.push({
      variantId: v.id,
      parentProductId: product.id,
      sku: v.sku || '',
      title: v.title || '',
      barcode: v.barcode || '',
      gtinValid: Boolean(gtinCheck.isValid),
      price: v.price ?? null,
      inventoryCount: v.inventoryCount ?? null,
      availability,
      optionPairs,
      variantSpecificSpecs,
      issues: vIssues,
      provenance: makeFieldProvenance(
        baseOrigin.source,
        baseOrigin.method,
        `Child variant of ${product.id} (SKU: ${v.sku || 'missing'})`,
        vIssues.length === 0 ? 0.92 : 0.6,
        baseOrigin.verStatus,
        nowIso
      ),
    });
  }

  // Semantic understanding: function, features, sibling disambiguation, consistency checks
  const myTokens = tokenizeTitle(product.title);
  const similarTitlePeers: ProductSemanticUnderstanding['similarTitlePeers'] = [];
  for (const peer of allProducts) {
    if (peer.id === product.id) continue;
    const sim = computeTokenJaccard(myTokens, tokenizeTitle(peer.title));
    if (sim >= 0.4) {
      const diffs: string[] = [];
      if (peer.brand !== product.brand) diffs.push(`brand "${peer.brand}" vs "${product.brand}"`);
      if (peer.category !== product.category) diffs.push(`category "${peer.category}" vs "${product.category}"`);
      const myPrice = product.variants?.[0]?.price;
      const peerPrice = peer.variants?.[0]?.price;
      if (typeof myPrice === 'number' && typeof peerPrice === 'number' && myPrice !== peerPrice) {
        diffs.push(`price ${myPrice} vs ${peerPrice}`);
      }
      if (diffs.length === 0) {
        diffs.push(`SKU ${peer.variants?.[0]?.sku || peer.id} vs ${product.variants?.[0]?.sku || product.id}`);
      }
      similarTitlePeers.push({
        productId: peer.id,
        title: peer.title,
        distinguishingDifference: diffs.join('; '),
      });
    }
  }

  const consistencyChecks = checkMaterialContradictions(product, deterministicAttrs);
  const descSentences = (product.description || '')
    .split(/[.!?]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 12);

  const semanticUnderstanding: ProductSemanticUnderstanding = {
    primaryFunction:
      aiData?.primaryFunction ||
      descSentences[0] ||
      `${product.title} categorized under ${categoryDef.schemaCategory}.`,
    keyFeatures:
      aiData?.keyFeatures && aiData.keyFeatures.length > 0
        ? aiData.keyFeatures
        : [
            ...descSentences.slice(0, 3),
            ...Object.entries(deterministicAttrs)
              .slice(0, 4)
              .map(([k, v]) => `${k}: ${v}`),
          ].slice(0, 5),
    targetUseCases:
      aiData?.targetUseCases && aiData.targetUseCases.length > 0
        ? aiData.targetUseCases
        : [categoryDef.schemaCategory],
    distinguishingSummary:
      similarTitlePeers.length > 0
        ? `Distinguished from ${similarTitlePeers.length} similar catalog product(s) by ${similarTitlePeers[0].distinguishingDifference}.`
        : `${product.brand || 'Unbranded'} · ${categoryDef.schemaCategory} · ${variantEntries.length} variant(s).`,
    similarTitlePeers: similarTitlePeers.slice(0, 5),
    consistencyChecks,
    productVsVariantConflicts,
  };

  // Explainable Confidence & Verification Separation
  const hasConflict =
    consistencyChecks.some((c) => c.status === 'conflict') ||
    productVsVariantConflicts.length > 0;
  const verificationStatus: ConfidenceScoreBreakdown['verificationStatus'] = hasConflict
    ? 'conflicting'
    : hasVerifiedEvidenceDoc || (params.hasExternalStoreVerification && validGtins.length > 0)
    ? 'externally_verified'
    : product.sourceClassification === 'shopify_oauth' || Object.keys(product.attributes || {}).length > 0
    ? 'merchant_declared_only'
    : 'unverified';

  const sourceTrustScore =
    verificationStatus === 'externally_verified'
      ? 95
      : product.sourceClassification === 'shopify_oauth'
      ? 78
      : product.sourceClassification === 'public_feed'
      ? 62
      : 55;

  const conflictPenalty =
    consistencyChecks.filter((c) => c.status === 'conflict').length * 22 +
    consistencyChecks.filter((c) => c.status === 'warning').length * 8 +
    productVsVariantConflicts.length * 15 +
    (hasVariantCollisions ? 15 : 0);
  const consistencyScore = Math.max(15, 100 - conflictPenalty);

  const verifiedDocCount = (product.evidenceDocuments || []).filter((d) => d.status === 'verified').length;
  const totalDocCount = (product.evidenceDocuments || []).length;
  const evidenceDepthScore = Math.min(
    100,
    Math.round(
      (validGtins.length > 0 ? 35 : 0) +
        Math.min(verifiedDocCount * 35, 45) +
        Math.min(totalDocCount * 15, 20)
    )
  );

  const analysisClarityScore = Math.min(
    100,
    Math.round(
      categorySchema.coverageRatio * 65 +
        (product.description && product.description.length >= 40 ? 20 : 5) +
        (variantEntries.length > 0 && variantEntries.every((v) => v.sku) ? 15 : 0)
    )
  );

  const overallScore = Math.round(
    sourceTrustScore * 0.3 +
      consistencyScore * 0.3 +
      evidenceDepthScore * 0.2 +
      analysisClarityScore * 0.2
  );

  const confidenceBreakdown: ConfidenceScoreBreakdown = {
    overallScore,
    sourceTrustScore,
    consistencyScore,
    evidenceDepthScore,
    analysisClarityScore,
    verificationStatus,
    explanation:
      verificationStatus === 'externally_verified'
        ? `Confidence ${overallScore}/100 backed by externally verified evidence/GTIN and consistent structured attributes.`
        : verificationStatus === 'conflicting'
        ? `Confidence ${overallScore}/100 penalized due to detected semantic or variant conflicts. Manual review required.`
        : `Confidence ${overallScore}/100 reflects internal consistency & schema coverage (${Math.round(categorySchema.coverageRatio * 100)}%), NOT external verification (status: ${verificationStatus}).`,
  };

  return {
    productId: product.id,
    title: product.title,
    brand: product.brand,
    category: product.category,
    productType: String(structuredAttributes.productType?.value || categoryDef.schemaCategory),
    skuSummary:
      variantEntries.length > 1
        ? `${variantEntries[0]?.sku || 'N/A'} (+${variantEntries.length - 1} variants)`
        : variantEntries[0]?.sku || 'No SKU',
    structuredAttributes,
    categorySchema,
    semanticUnderstanding,
    variantRelationships: {
      parentProductId: product.id,
      variantCount: variantEntries.length,
      optionAxes: Array.from(optionAxesSet),
      variants: variantEntries,
      hasVariantCollisions,
    },
    confidenceBreakdown,
    verificationStatus,
    analyzedAt: nowIso,
  };
}
