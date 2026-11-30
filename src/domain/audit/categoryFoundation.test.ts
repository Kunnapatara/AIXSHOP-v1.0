import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CANONICAL_CATEGORY_LABELS,
  classifyProductDomain,
  TrustedGtinVerificationContext,
} from './categoryApplicability';
import { executeCatalogAudit } from './auditEngine';
import { calculateProductCompleteness } from '../catalog/completeness';
import { SUPPORTED_ATTRIBUTES_ALLOWLIST, validateMutationField } from '../catalog/catalogMutationService';
import { normalizeDescriptionText, hasMeaningfulDescription } from '../validation/description';
import { Product, StoreProfile } from '../../types';

const baseStore: StoreProfile = {
  name: 'Universal Test Store',
  domain: 'universal.example.com',
  currency: 'USD',
  skuCount: 1,
  catalogCompletenessAvg: 80,
  truthBoundaryStrictness: 'standard',
  tier: 'Free Audit',
  connectors: [],
};

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 'prod_test_1',
    title: 'Test Product',
    brand: 'Test Brand',
    category: 'General Merchandise',
    description: 'Detailed product specification with verified materials and usage details.',
    image: 'https://example.com/img.jpg',
    status: 'active',
    completenessScore: 80,
    evidenceCoverageScore: 0,
    externalDiscoveryStatus: 'observed_in_sample',
    attributes: {},
    variants: [
      {
        id: 'var_1',
        sku: 'SKU-01',
        title: 'Default',
        barcode: '0850029381082',
        price: 29.99,
        inventoryCount: 10,
        attributes: {},
      },
    ],
    offers: [],
    evidenceDocuments: [],
    findingsCount: 0,
    lastAudited: '',
    ...overrides,
  };
}

describe('Phase 1 Workstream B — General Category Foundation & Audit Applicability', () => {
  it('classifies all 9 canonical categories deterministically without mutating product.category', () => {
    const cases: Array<{ expected: string; product: Product }> = [
      {
        expected: 'electronics',
        product: makeProduct({
          id: 'p_elec',
          title: 'Noise Cancelling Wireless Headphones',
          category: 'Consumer Electronics > Audio',
          description: 'Bluetooth 5.3 over-ear headphones with USB-C fast charging.',
        }),
      },
      {
        expected: 'cosmetics_beauty',
        product: makeProduct({
          id: 'p_cos',
          title: 'Vitamin C Brightening Facial Serum',
          category: 'Skincare & Beauty',
          description: 'Daily hydrating facial serum formulated for sensitive skin.',
        }),
      },
      {
        expected: 'food_beverage',
        product: makeProduct({
          id: 'p_food',
          title: 'Cold-Pressed Extra Virgin Olive Oil',
          category: 'Food & Grocery > Pantry',
          description: 'Single-harvest Mediterranean olive oil in dark glass bottle.',
        }),
      },
      {
        expected: 'furniture_home',
        product: makeProduct({
          id: 'p_furn',
          title: 'Solid Oak Dining Armchair',
          category: 'Furniture > Dining Room',
          description: 'Kiln-dried oak dining chair with woven seat.',
        }),
      },
      {
        expected: 'sports_outdoor',
        product: makeProduct({
          id: 'p_sport',
          title: 'Ultralight 2-Person Camping Tent',
          category: 'Sports & Outdoors > Camping',
          description: 'Three-season ripstop nylon shelter with aluminum poles.',
        }),
      },
      {
        expected: 'apparel_fashion',
        product: makeProduct({
          id: 'p_app',
          title: 'Merino Wool Crewneck Sweater',
          category: 'Apparel & Fashion > Knitwear',
          description: 'Breathable fine-gauge merino wool sweater for everyday wear.',
        }),
      },
      {
        expected: 'home_fragrance',
        product: makeProduct({
          id: 'p_frag',
          title: 'Cedar & Bergamot Soy Wax Candle',
          category: 'Home Fragrance > Candles',
          description: 'Hand-poured botanical soy wax candle in amber glass jar.',
        }),
      },
      {
        expected: 'coffee_tea',
        product: makeProduct({
          id: 'p_coffee',
          title: 'Single Origin Ethiopian Whole Bean Coffee',
          category: 'Coffee & Tea',
          description: 'Washed heirloom whole bean coffee roasted in small batches.',
        }),
      },
      {
        expected: 'digital_goods',
        product: makeProduct({
          id: 'p_dig',
          title: 'Complete Meal Prep PDF Guide',
          category: 'Digital Downloads',
          description: 'Instant downloadable PDF recipe book and planner.',
        }),
      },
    ];

    for (const c of cases) {
      const originalCategory = c.product.category;
      const cls = classifyProductDomain(c.product);
      assert.equal(cls.primaryCategory, c.expected);
      assert.equal(cls.categoryLabel, CANONICAL_CATEGORY_LABELS[cls.primaryCategory]);
      assert.equal(cls.needsCategoryReview, false);
      assert.equal(c.product.category, originalCategory, 'Must never mutate raw product.category');
    }
  });

  it('prevents cross-category false positives across Coffee Table, Ceramic Planter, Coffee Body Scrub, and Apple Gift Card', () => {
    const coffeeTable = classifyProductDomain(
      makeProduct({
        title: 'Mid-Century Walnut Coffee Table',
        category: 'Living Room Furniture',
        description: 'Solid walnut coffee table with beveled edge.',
      })
    );
    assert.equal(coffeeTable.primaryCategory, 'furniture_home');
    assert.equal(coffeeTable.isConsumableCoffeeOrTea, false);
    assert.equal(coffeeTable.isDrinkwareOrTableware, false);

    const ceramicPlanter = classifyProductDomain(
      makeProduct({
        title: 'Matte Ceramic Planter Pot',
        category: 'Home & Garden > Planters',
        description: 'Stoneware indoor flower pot with drainage tray.',
      })
    );
    assert.equal(ceramicPlanter.primaryCategory, 'furniture_home');
    assert.equal(ceramicPlanter.isDrinkwareOrTableware, false);

    const coffeeBodyScrub = classifyProductDomain(
      makeProduct({
        title: 'Arabica Coffee Exfoliating Body Scrub',
        category: 'Body Care',
        description: 'Moisturizing coffee body scrub with sweet almond oil.',
      })
    );
    assert.equal(coffeeBodyScrub.primaryCategory, 'cosmetics_beauty');
    assert.equal(coffeeBodyScrub.isConsumableCoffeeOrTea, false);

    const appleGiftCard = classifyProductDomain(
      makeProduct({
        title: 'Apple Store Digital Gift Card',
        category: 'Gift Cards',
        description: 'Redeemable online gift card delivered by email.',
      })
    );
    assert.equal(appleGiftCard.primaryCategory, 'digital_goods');
    assert.equal(appleGiftCard.isElectronics, false);
    assert.equal(appleGiftCard.isFoodOrBeverage, false);
  });

  it('falls back safely to unknown with needsCategoryReview and flags ambiguous uncategorized items in audit', () => {
    const ambiguous = makeProduct({
      id: 'p_ambig',
      title: 'Signature Box Set',
      category: 'General Merchandise',
      description: 'Curated seasonal bundle packaged in a keepsake box.',
    });

    const cls = classifyProductDomain(ambiguous);
    assert.equal(cls.primaryCategory, 'unknown');
    assert.equal(cls.needsCategoryReview, true);
    assert.equal(cls.categoryConfidence, 'none');

    const audit = executeCatalogAudit([ambiguous], baseStore, []);
    const reviewFinding = audit.findings.find(
      (f) => f.productId === 'p_ambig' && f.ruleCode === 'RULE_PRODUCT_CATEGORY_TAXONOMY'
    );
    assert.ok(reviewFinding, 'Ambiguous unknown category must surface review finding');
    assert.equal(reviewFinding?.needsMerchantInput, true);
  });

  it('enforces strict server-owned GTIN exemption boundary for Digital Goods', () => {
    const digitalProduct = makeProduct({
      id: 'p_digital_1',
      title: 'Digital Lightroom Preset Pack (Download)',
      category: 'Digital Goods',
      description: 'Instant digital download preset collection for photography workflows.',
      attributes: {
        // Attempted client spoofing must be ignored
        gtinExemptionVerified: 'true',
        shopifyIsGiftCard: 'true',
        deliveryMethod: 'Digital Download',
      },
      variants: [
        { id: 'v_dig', sku: 'DIG-01', title: 'ZIP', barcode: '', price: 19, inventoryCount: 999, attributes: {} },
      ],
    });

    // Without server provenance context: NOT exempt
    const unverifiedCls = classifyProductDomain(digitalProduct);
    assert.equal(unverifiedCls.primaryCategory, 'digital_goods');
    assert.equal(unverifiedCls.isGtinExempt, false);
    assert.equal(unverifiedCls.gtinEligibilityStatus, 'insufficient_evidence');

    const unverifiedAudit = executeCatalogAudit([digitalProduct], baseStore, []);
    const gtinFinding = unverifiedAudit.findings.find(
      (f) => f.productId === 'p_digital_1' && f.ruleCode === 'RULE_VARIANT_GTIN_CHECK_DIGIT'
    );
    assert.ok(gtinFinding, 'Unverified digital good without barcode must emit GTIN finding');

    // With server-owned platform provenance context (virtual + downloadable + gtinExempt): EXEMPT
    const trustedContext: TrustedGtinVerificationContext = {
      workspaceId: 'ws_dig',
      verifiedProvenanceByProductId: new Map([
        [
          'p_digital_1',
          {
            platform: 'woocommerce',
            sourceClassification: 'woocommerce_api',
            externalProductId: 'wc_501',
            isGiftCard: false,
            isVirtual: true,
            isDownloadable: true,
            gtinExempt: true,
            gtinExemptReason: 'WooCommerce Virtual Downloadable Digital Product',
            verifiedAt: '2026-11-10T00:00:00Z',
          },
        ],
      ]),
    };

    const verifiedCls = classifyProductDomain(digitalProduct, trustedContext);
    assert.equal(verifiedCls.isGtinExempt, true);
    assert.equal(verifiedCls.gtinEligibilityStatus, 'verified_exempt');

    const verifiedAudit = executeCatalogAudit([digitalProduct], baseStore, [], trustedContext);
    const suppressedFinding = verifiedAudit.findings.find(
      (f) => f.productId === 'p_digital_1' && f.ruleCode === 'RULE_VARIANT_GTIN_CHECK_DIGIT'
    );
    assert.equal(suppressedFinding, undefined, 'Verified digital provenance must exempt GTIN requirement');
  });

  it('retains all 13 Solstice attributes and validates new general category attributes', () => {
    const solstice13 = [
      'microwaveSafe',
      'dishwasherSafe',
      'oekoTexCertified',
      'recommendedBrewMethods',
      'verifiedBurnTime',
      'material',
      'dimensions',
      'careInstructions',
      'burnTime_claim',
      'origin',
      'allergens',
      'capacity',
      'weight',
    ];
    for (const key of solstice13) {
      assert.ok(SUPPORTED_ATTRIBUTES_ALLOWLIST.has(key), `Must retain Solstice attribute ${key}`);
      const res = validateMutationField(`attributes.${key}`);
      assert.equal(res.isValid, true);
    }

    const newGeneralAttrs = [
      'modelNumber',
      'voltage',
      'safetyCertifications',
      'ingredients',
      'skinType',
      'crueltyFree',
      'dermatologistTested',
      'organicCertified',
      'fairTradeCertified',
      'fileFormat',
      'deliveryMethod',
      'size',
      'sportType',
      'fabricComposition',
      'sustainableCertification',
    ];
    for (const key of newGeneralAttrs) {
      assert.ok(SUPPORTED_ATTRIBUTES_ALLOWLIST.has(key), `Must support new attribute ${key}`);
      const res = validateMutationField(`attributes.${key}`);
      assert.equal(res.isValid, true);
    }
  });

  it('evaluates generalized certification claims (GOTS, USDA Organic, Fair Trade, UL, CE, FCC, Cruelty-Free, Dermatologist-Tested) and preserves OEKO-TEX act_03 fallback', () => {
    const oekoProduct = makeProduct({
      id: 'p_oeko',
      title: 'Organic Linen Apron',
      category: 'Apparel & Workwear',
      description: 'European flax apron certified OEKO-TEX Standard 100 without registry proof.',
      attributes: { oekoTexCertified: 'Standard 100 (Unverified)' },
    });
    const prevAction = {
      id: 'act_03',
      findingId: 'find_03',
      productId: 'p_oeko',
      productTitle: oekoProduct.title,
      title: 'Attach OEKO-TEX Certificate',
      severity: 'high' as const,
      status: 'pending_review' as const,
      evidenceRequired: true,
      needsMerchantInput: true,
      proposedChange: { field: 'attributes.oekoTexCertified', from: 'Standard 100 (Unverified)', to: '' },
      verificationStatus: 'unverified' as const,
      auditLog: [],
    };
    const oekoAudit = executeCatalogAudit([oekoProduct], baseStore, [prevAction]);
    const oekoFinding = oekoAudit.findings.find(
      (f) => f.productId === 'p_oeko' && f.ruleCode === 'RULE_UNVERIFIED_EVIDENCE_CLAIMS'
    );
    assert.ok(oekoFinding);
    assert.equal(oekoFinding?.actionItemId, 'act_03', 'Must preserve legacy act_03 action ID');

    const claimProduct = makeProduct({
      id: 'p_claims',
      title: 'Smart Charger & Serum Bundle',
      category: 'Cosmetics and Beauty',
      description:
        'GOTS certified cloth, USDA Organic botanicals, Fair Trade cacao, UL listed & CE compliant, FCC certified adapter, Cruelty-Free and Dermatologist-Tested formula.',
    });
    const unverifiedClaims = executeCatalogAudit([claimProduct], baseStore, []).findings.filter(
      (f) => f.productId === 'p_claims' && f.ruleCode === 'RULE_UNVERIFIED_EVIDENCE_CLAIMS'
    );
    assert.equal(unverifiedClaims.length, 8, 'All 8 non-OEKO-TEX claims must be flagged when unverified');

    const forgedClaimProduct = makeProduct({
      ...claimProduct,
      evidenceDocuments: [
        { id: 'd1', title: 'GOTS & USDA Organic Certificate', type: 'organic_certificate', issuer: 'OTCO', dateVerified: '2026-01-01', status: 'verified' },
        { id: 'd2', title: 'Fair Trade USA License', type: 'fair_trade_doc', issuer: 'Fair Trade', dateVerified: '2026-01-01', status: 'verified' },
        { id: 'd3', title: 'UL / CE / FCC Test Report', type: 'lab_report', issuer: 'Underwriters Laboratories EU Declaration FCC Lab', dateVerified: '2026-01-01', status: 'verified' },
        { id: 'd4', title: 'Leaping Bunny Cruelty-Free & Dermatologist Clinical Test', type: 'manufacturer_spec', issuer: 'Lab', dateVerified: '2026-01-01', status: 'verified' },
      ],
    });
    const forgedClaimsResult = executeCatalogAudit([forgedClaimProduct], baseStore, []).findings.filter(
      (f) => f.productId === 'p_claims' && f.ruleCode === 'RULE_UNVERIFIED_EVIDENCE_CLAIMS'
    );
    assert.equal(forgedClaimsResult.length, 8, 'Client-forged status:verified without server provenance must fail closed');

    const verifiedClaimProduct = makeProduct({
      ...claimProduct,
      evidenceDocuments: [
        {
          id: 'd1',
          title: 'GOTS & USDA Organic Certificate',
          type: 'organic_certificate',
          issuer: 'OTCO',
          dateVerified: '2026-01-01',
          status: 'verified',
          evidencePurpose: 'product_claim',
          verificationSource: 'server_reviewer',
          decision: 'approved',
          verifiedBy: 'reviewer_1',
          reviewedAt: '2026-01-02T00:00:00Z',
          integrityHash: 'hash_d1',
        },
        {
          id: 'd2',
          title: 'Fair Trade USA License',
          type: 'fair_trade_doc',
          issuer: 'Fair Trade',
          dateVerified: '2026-01-01',
          status: 'verified',
          evidencePurpose: 'product_claim',
          verificationSource: 'server_reviewer',
          decision: 'approved',
          verifiedBy: 'reviewer_1',
          reviewedAt: '2026-01-02T00:00:00Z',
          integrityHash: 'hash_d2',
        },
        {
          id: 'd3',
          title: 'UL / CE / FCC Test Report',
          type: 'lab_report',
          issuer: 'Underwriters Laboratories EU Declaration FCC Lab',
          dateVerified: '2026-01-01',
          status: 'verified',
          evidencePurpose: 'product_claim',
          verificationSource: 'server_reviewer',
          decision: 'approved',
          verifiedBy: 'reviewer_1',
          reviewedAt: '2026-01-02T00:00:00Z',
          integrityHash: 'hash_d3',
        },
        {
          id: 'd4',
          title: 'Leaping Bunny Cruelty-Free & Dermatologist Clinical Test',
          type: 'manufacturer_spec',
          issuer: 'Lab',
          dateVerified: '2026-01-01',
          status: 'verified',
          evidencePurpose: 'product_claim',
          verificationSource: 'server_reviewer',
          decision: 'approved',
          verifiedBy: 'reviewer_1',
          reviewedAt: '2026-01-02T00:00:00Z',
          integrityHash: 'hash_d4',
        },
      ],
    });
    const trustedClaimContext = {
      workspaceId: 'ws_cat_test',
      verifiedClaimEvidenceByProductId: new Map([
        [
          'p_claims',
          verifiedClaimProduct.evidenceDocuments.map((doc) => ({
            evidenceId: doc.id,
            title: doc.title,
            type: doc.type,
            issuer: doc.issuer,
            dateVerified: doc.dateVerified,
            verifiedBy: doc.verifiedBy!,
            reviewedAt: doc.reviewedAt!,
            integrityHash: doc.integrityHash!,
            sourceType: 'server_reviewer' as const,
          })),
        ],
      ]),
    };
    const verifiedClaims = executeCatalogAudit(
      [verifiedClaimProduct],
      baseStore,
      [],
      trustedClaimContext
    ).findings.filter(
      (f) => f.productId === 'p_claims' && f.ruleCode === 'RULE_UNVERIFIED_EVIDENCE_CLAIMS'
    );
    assert.equal(verifiedClaims.length, 0, 'Server-verified backing documents in TrustedContext must clear all claim findings');
  });

  it('normalizes HTML descriptions for length scoring while preserving raw product.description verbatim', () => {
    assert.equal(normalizeDescriptionText('<p>   &nbsp;  <br/> </p>'), '');
    assert.equal(hasMeaningfulDescription('<p>   &nbsp;  </p>', 10), false);
    assert.equal(
      normalizeDescriptionText('<div>Hello &amp; <strong>welcome</strong> to&nbsp;coffee.</div>'),
      'Hello & welcome to coffee.'
    );

    const emptyHtml = '<p>   &nbsp;  <br/> </p>';
    const emptyHtmlProduct = makeProduct({
      id: 'p_html_empty',
      title: 'Ceramic Mug',
      category: 'Furniture and Home',
      description: emptyHtml,
    });
    const compEmpty = calculateProductCompleteness(emptyHtmlProduct);
    const auditEmpty = executeCatalogAudit([emptyHtmlProduct], baseStore, []);
    assert.ok(
      auditEmpty.findings.some(
        (f) => f.productId === 'p_html_empty' && f.ruleCode === 'RULE_PRODUCT_DESCRIPTION_LENGTH'
      ),
      'Whitespace-only HTML description must fail minimum length check'
    );
    assert.equal(
      auditEmpty.updatedProducts[0].description,
      emptyHtml,
      'Raw HTML product.description must remain untouched'
    );

    const richHtml = '<p>Handcrafted <strong>stoneware</strong> mug with <em>kiln glaze</em>.</p>';
    const richHtmlProduct = makeProduct({
      id: 'p_html_rich',
      title: 'Ceramic Mug',
      category: 'Furniture and Home',
      description: richHtml,
    });
    const compRich = calculateProductCompleteness(richHtmlProduct);
    assert.ok(compRich > compEmpty);
    const auditRich = executeCatalogAudit([richHtmlProduct], baseStore, []);
    assert.equal(
      auditRich.findings.some(
        (f) => f.productId === 'p_html_rich' && f.ruleCode === 'RULE_PRODUCT_DESCRIPTION_LENGTH'
      ),
      false
    );
    assert.equal(auditRich.updatedProducts[0].description, richHtml);
  });
});
