import { Product } from '../../types';
import {
  CatalogConflictIssue,
  DuplicateCluster,
  DuplicateConflictReport,
  ProductKnowledgeRecord,
} from './types';

function normalizeText(raw: string): string {
  return (raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(raw: string): string[] {
  const stop = new Set(['the', 'and', 'for', 'with', 'new', 'set', 'pack', 'pcs', 'edition']);
  return normalizeText(raw)
    .split(' ')
    .filter((w) => w.length > 1 && !stop.has(w));
}

function stripVariantSuffix(title: string): string {
  return normalizeText(
    (title || '').replace(/\s*[-–|(/]\s*(xs|s|m|l|xl|xxl|small|medium|large|black|white|blue|red|green|gray|grey|pink|ivory|navy|\d+\s?(?:ml|g|oz|pack))\)?$/i, '')
  );
}

function jaccardSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}

export function detectDuplicatesAndConflicts(
  products: Product[],
  productKnowledgeList: ProductKnowledgeRecord[]
): DuplicateConflictReport {
  const clusters: DuplicateCluster[] = [];
  const conflicts: CatalogConflictIssue[] = [];
  const pairSeen = new Set<string>();

  const pkById = new Map(productKnowledgeList.map((pk) => [pk.productId, pk]));

  // 1. Cross-product exact identifier maps (SKU, GTIN)
  const skuToProducts = new Map<string, Product[]>();
  const gtinToProducts = new Map<string, Product[]>();

  for (const p of products) {
    const productSkus = new Set(
      (p.variants || []).map((v) => (v.sku || '').trim().toLowerCase()).filter(Boolean)
    );
    for (const sku of productSkus) {
      const list = skuToProducts.get(sku) || [];
      list.push(p);
      skuToProducts.set(sku, list);
    }

    const productGtins = new Set(
      (p.variants || []).map((v) => (v.barcode || '').trim()).filter((b) => b.length >= 8)
    );
    for (const gtin of productGtins) {
      const list = gtinToProducts.get(gtin) || [];
      list.push(p);
      gtinToProducts.set(gtin, list);
    }
  }

  let clusterSeq = 1;
  let conflictSeq = 1;

  for (const [sku, list] of skuToProducts.entries()) {
    if (list.length < 2) continue;
    const ids = list.map((p) => p.id);
    clusters.push({
      clusterId: `dup_sku_${clusterSeq++}`,
      matchTier: 'exact_match',
      similarityScore: 1.0,
      productIds: ids,
      productTitles: list.map((p) => p.title),
      matchedIdentifiers: [`SKU:${sku}`],
      reasons: [`Shared identical SKU "${sku}" across ${list.length} distinct product records.`],
      requiresManualReview: true,
      autoMerged: false,
    });
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        pairSeen.add([list[i].id, list[j].id].sort().join('::'));
        if (normalizeText(list[i].title) !== normalizeText(list[j].title)) {
          conflicts.push({
            id: `conf_${conflictSeq++}`,
            conflictType: 'product_identity_conflict',
            severity: 'critical',
            productId: list[i].id,
            productTitle: list[i].title,
            relatedProductId: list[j].id,
            relatedProductTitle: list[j].title,
            field: 'sku',
            values: [list[i].title, list[j].title],
            description: `SKU "${sku}" is assigned to two differently titled products ("${list[i].title}" vs "${list[j].title}").`,
            evidence: `Shared SKU=${sku} between ${list[i].id} and ${list[j].id}`,
          });
        }
      }
    }
  }

  for (const [gtin, list] of gtinToProducts.entries()) {
    if (list.length < 2) continue;
    const key = list.map((p) => p.id).sort().join('::');
    const alreadyExact = list.length === 2 && pairSeen.has(key);
    if (!alreadyExact) {
      clusters.push({
        clusterId: `dup_gtin_${clusterSeq++}`,
        matchTier: 'exact_match',
        similarityScore: 1.0,
        productIds: list.map((p) => p.id),
        productTitles: list.map((p) => p.title),
        matchedIdentifiers: [`GTIN:${gtin}`],
        reasons: [`Shared identical GTIN barcode "${gtin}" across ${list.length} product records.`],
        requiresManualReview: true,
        autoMerged: false,
      });
    }
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        pairSeen.add([list[i].id, list[j].id].sort().join('::'));
        if (normalizeText(list[i].brand) !== normalizeText(list[j].brand)) {
          conflicts.push({
            id: `conf_${conflictSeq++}`,
            conflictType: 'brand_inconsistency',
            severity: 'critical',
            productId: list[i].id,
            productTitle: list[i].title,
            relatedProductId: list[j].id,
            relatedProductTitle: list[j].title,
            field: 'brand',
            values: [list[i].brand, list[j].brand],
            description: `Shared GTIN "${gtin}" reports conflicting brands "${list[i].brand}" vs "${list[j].brand}".`,
            evidence: `GTIN=${gtin} across ${list[i].id} and ${list[j].id}`,
          });
        }
      }
    }
  }

  // 2. Pairwise semantic/title similarity + conflict detection
  for (let i = 0; i < products.length; i++) {
    const a = products[i];
    const tokensA = tokenize(a.title);
    const coreA = stripVariantSuffix(a.title);

    for (let j = i + 1; j < products.length; j++) {
      const b = products[j];
      const pairKey = [a.id, b.id].sort().join('::');
      if (pairSeen.has(pairKey)) continue;

      const tokensB = tokenize(b.title);
      const coreB = stripVariantSuffix(b.title);
      const sim = jaccardSimilarity(tokensA, tokensB);
      const sameNormTitle = normalizeText(a.title) === normalizeText(b.title) && normalizeText(a.title) !== '';
      const sameBrand = normalizeText(a.brand) !== '' && normalizeText(a.brand) === normalizeText(b.brand);
      const sameCoreDifferentSuffix = Boolean(coreA && coreA.length > 4 && coreA === coreB && !sameNormTitle);

      if (sameNormTitle && sameBrand) {
        clusters.push({
          clusterId: `dup_title_${clusterSeq++}`,
          matchTier: 'exact_match',
          similarityScore: 0.98,
          productIds: [a.id, b.id],
          productTitles: [a.title, b.title],
          matchedIdentifiers: [`TITLE:${normalizeText(a.title)}`, `BRAND:${normalizeText(a.brand)}`],
          reasons: ['Identical normalized product title and brand across separate product IDs.'],
          requiresManualReview: true,
          autoMerged: false,
        });
        pairSeen.add(pairKey);
      } else if (sim >= 0.8 || (sameNormTitle && !sameBrand)) {
        clusters.push({
          clusterId: `dup_high_${clusterSeq++}`,
          matchTier: 'high_similarity',
          similarityScore: Number(Math.max(sim, 0.82).toFixed(2)),
          productIds: [a.id, b.id],
          productTitles: [a.title, b.title],
          matchedIdentifiers: [],
          reasons: [
            sameNormTitle
              ? `Identical title "${a.title}" with differing brand ("${a.brand}" vs "${b.brand}").`
              : `High title token similarity (${Math.round(sim * 100)}%) between "${a.title}" and "${b.title}".`,
          ],
          requiresManualReview: true,
          autoMerged: false,
        });
        if (!sameBrand && (a.brand || b.brand)) {
          conflicts.push({
            id: `conf_${conflictSeq++}`,
            conflictType: 'brand_inconsistency',
            severity: 'high',
            productId: a.id,
            productTitle: a.title,
            relatedProductId: b.id,
            relatedProductTitle: b.title,
            field: 'brand',
            values: [a.brand || '(empty)', b.brand || '(empty)'],
            description: `Near-identical products declare differing brands: "${a.brand}" vs "${b.brand}".`,
            evidence: `Title similarity ${Math.round(Math.max(sim, 0.82) * 100)}%`,
          });
        }
        pairSeen.add(pairKey);
      } else if (sameCoreDifferentSuffix || sim >= 0.55) {
        clusters.push({
          clusterId: `dup_pot_${clusterSeq++}`,
          matchTier: 'potential_match',
          similarityScore: Number(Math.max(sim, sameCoreDifferentSuffix ? 0.72 : sim).toFixed(2)),
          productIds: [a.id, b.id],
          productTitles: [a.title, b.title],
          matchedIdentifiers: [],
          reasons: [
            sameCoreDifferentSuffix
              ? `Products share base name "${coreA}" with differing option suffix — likely split variants.`
              : `Moderate title overlap (${Math.round(sim * 100)}%) warrants review.`,
          ],
          requiresManualReview: true,
          autoMerged: false,
        });
        if (sameCoreDifferentSuffix) {
          conflicts.push({
            id: `conf_${conflictSeq++}`,
            conflictType: 'potential_variant_mismatch',
            severity: 'medium',
            productId: a.id,
            productTitle: a.title,
            relatedProductId: b.id,
            relatedProductTitle: b.title,
            field: 'variants',
            values: [a.title, b.title],
            description: `Products "${a.title}" and "${b.title}" appear to be sibling variants stored as separate parent products.`,
            evidence: `Shared base stem "${coreA}"`,
          });
        }
        pairSeen.add(pairKey);
      }

      // Check conflicting attributes among matched pairs
      if (pairSeen.has(pairKey)) {
        const pkA = pkById.get(a.id);
        const pkB = pkById.get(b.id);
        const matA = String(pkA?.structuredAttributes.material?.value || '').trim();
        const matB = String(pkB?.structuredAttributes.material?.value || '').trim();
        if (matA && matB && matA.toLowerCase() !== matB.toLowerCase()) {
          conflicts.push({
            id: `conf_${conflictSeq++}`,
            conflictType: 'conflicting_attributes',
            severity: 'high',
            productId: a.id,
            productTitle: a.title,
            relatedProductId: b.id,
            relatedProductTitle: b.title,
            field: 'material',
            values: [matA, matB],
            description: `Matched products report conflicting material values: "${matA}" vs "${matB}".`,
            evidence: `${a.id}.material="${matA}" vs ${b.id}.material="${matB}"`,
          });
        }
      }
    }
  }

  // 3. Single-product internal semantic & variant conflicts surfaced from ProductKnowledgeRecord
  for (const pk of productKnowledgeList) {
    for (const check of pk.semanticUnderstanding.consistencyChecks) {
      if (check.status === 'conflict') {
        conflicts.push({
          id: `conf_${conflictSeq++}`,
          conflictType: 'conflicting_attributes',
          severity: 'high',
          productId: pk.productId,
          productTitle: pk.title,
          field: check.fieldsCompared.join(' vs '),
          values: [check.message],
          description: check.message,
          evidence: `Semantic check ${check.checkId} on ${pk.productId}`,
        });
      }
    }
    for (const vConf of pk.semanticUnderstanding.productVsVariantConflicts) {
      conflicts.push({
        id: `conf_${conflictSeq++}`,
        conflictType: 'potential_variant_mismatch',
        severity: vConf.severity,
        productId: pk.productId,
        productTitle: pk.title,
        field: vConf.field,
        values: [vConf.productValue, vConf.variantValue],
        description: vConf.message,
        evidence: `Product ${pk.productId} vs variant SKU ${vConf.variantSku}`,
      });
    }
  }

  return {
    totalProductsScanned: products.length,
    exactMatchCount: clusters.filter((c) => c.matchTier === 'exact_match').length,
    highSimilarityCount: clusters.filter((c) => c.matchTier === 'high_similarity').length,
    potentialMatchCount: clusters.filter((c) => c.matchTier === 'potential_match').length,
    conflictCount: conflicts.length,
    clusters,
    conflicts,
    policyNotice:
      'Non-destructive detection only: AIXSHOP never auto-merges or deletes products/variants. Merchant review is required.',
  };
}
