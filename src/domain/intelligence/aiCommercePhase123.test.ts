import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStoreKnowledgeProfile,
  parseStorefrontHtmlSignals,
} from '../businessProfile/storeUnderstandingEngine';
import { buildProductKnowledgeRecord } from './productKnowledgeEngine';
import { detectDuplicatesAndConflicts } from './duplicateConflictEngine';
import { buildUnifiedProductIntelligence } from './confidenceAndRecommendations';
import { evaluateDiscoveryReadiness } from '../aiDiscovery/discoveryEngine';
import { buildDiscoveryIntelligenceInsights } from '../aiDiscovery/discoveryIntelligenceBridge';
import { evaluateFeedReadiness } from '../feed/feedValidationEngine';
import {
  computeVisibilityTrendAnalytics,
  DefaultUnconnectedVisibilityMonitorAdapter,
} from '../monitoring/visibilityAnalytics';
import { getExternalFeedAdapter } from '../../server/feed/externalFeedAdapters';
import { Product } from '../../types';

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: overrides.id || 'prod_1',
    title: overrides.title || 'Kanso Ceramic Coffee Pour Over Set',
    brand: overrides.brand || 'Kanso Goods',
    category: overrides.category || 'Coffee & Tea',
    description:
      overrides.description ||
      'Handcrafted stoneware ceramic pour over coffee brewer for specialty pour-over brewing.',
    image: overrides.image || 'https://kanso.example.com/images/pour-over.jpg',
    status: overrides.status || 'active',
    attributes: overrides.attributes || {
      Material: 'Ceramic',
      Color: 'Matte White',
      Origin: 'Japan',
    },
    variants: overrides.variants || [
      {
        id: 'var_1',
        title: 'Matte White / 500ml',
        sku: 'KAN-PO-01-WHT',
        barcode: '4901234567894',
        price: 48,
        inventoryCount: 20,
        attributes: { Color: 'Matte White', Size: '500ml' },
      },
    ],
    offers: overrides.offers || [
      {
        id: 'off_1',
        channel: 'Direct Storefront',
        price: 48,
        currency: 'USD',
        availability: 'in_stock',
        condition: 'new',
        url: 'https://kanso.example.com/products/pour-over',
        merchantId: 'merchant_kanso',
        lastSync: '2026-12-01T00:00:00.000Z',
      },
    ],
    evidenceDocuments: overrides.evidenceDocuments || [],
    completenessScore: overrides.completenessScore ?? 85,
    evidenceCoverageScore: overrides.evidenceCoverageScore ?? 50,
    externalDiscoveryStatus: overrides.externalDiscoveryStatus || 'observed_in_sample',
    findingsCount: overrides.findingsCount ?? 0,
    lastAudited: overrides.lastAudited || '2026-12-01T00:00:00.000Z',
    sourceClassification: overrides.sourceClassification || 'manual_import',
    ...overrides,
  };
}

describe('AI Commerce Phase 1–3 Domain Engines', () => {
  test('1. Store Understanding parses HTML/JSON-LD and strictly separates provenance sources', () => {
    const html = `
      <!doctype html>
      <html lang="en-US">
        <head>
          <title>Kanso Living — Specialty Coffee &amp; Ceramic Kitchenware</title>
          <meta name="description" content="Direct-to-consumer ceramic pour over brewers and minimalist kitchen essentials." />
          <meta property="og:site_name" content="Kanso Living Official" />
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Organization",
              "name": "Kanso Living Co.",
              "url": "https://kanso.example.com",
              "description": "Specialty ceramic coffee equipment and kitchenware crafted in Kyoto.",
              "sameAs": ["https://instagram.com/kansoliving"]
            }
          </script>
        </head>
        <body><h1>Welcome to Kanso Living</h1></body>
      </html>
    `;

    const parsed = parseStorefrontHtmlSignals(html);
    assert.equal(parsed.jsonLdOrganizationFound, true);
    assert.equal(parsed.organizationName, 'Kanso Living Co.');
    assert.equal(parsed.language, 'en-US');

    const profile = buildStoreKnowledgeProfile({
      workspaceId: 'ws_1',
      storeProfile: {
        name: 'Kanso Store',
        domain: 'kanso.example.com',
        currency: 'USD',
        skuCount: 2,
        catalogCompletenessAvg: 80,
        truthBoundaryStrictness: 'standard',
        tier: 'Growth',
        connectors: [],
      },
      businessProfile: {
        id: 'bp_ws_1',
        workspaceId: 'ws_1',
        legalBusinessName: 'Kanso Mercantile LLC',
        publicBrandName: 'Kanso Mercantile',
        brandDescription: 'Merchant-declared specialty kitchenware brand.',
        officialWebsite: 'https://kanso.example.com',
        primaryDomain: 'kanso.example.com',
        contactEmail: 'hello@kanso.example.com',
        contactPhone: '+1-555-0100',
        businessAddress: '100 Main St',
        supportUrl: 'https://kanso.example.com/support',
        shippingPolicyUrl: 'https://kanso.example.com/shipping',
        returnPolicyUrl: 'https://kanso.example.com/returns',
        refundPolicyUrl: 'https://kanso.example.com/refunds',
        privacyPolicyUrl: 'https://kanso.example.com/privacy',
        termsOfServiceUrl: 'https://kanso.example.com/terms',
        logoUrl: '',
        socialProfiles: [],
        verificationStatus: 'merchant_self_declared',
        verificationSource: null,
        verificationEvidence: null,
        lastVerifiedAt: null,
        updatedAt: new Date().toISOString(),
      },
      shopifyConnection: null,
      products: [makeProduct()],
      storefrontHtml: html,
      storefrontUrl: 'https://kanso.example.com',
      aiProviderStatus: 'not_configured',
    });

    assert.equal(profile.brandIdentity.publicBrandName.value, 'Kanso Mercantile');
    assert.equal(profile.brandIdentity.publicBrandName.provenance.source, 'merchant_self_declared');
    assert.equal(profile.brandIdentity.publicBrandName.provenance.verificationStatus, 'self_declared');
    assert.equal(profile.storeContext.jsonLdOrganizationFound, true);
    assert.equal(profile.storeContext.hasPublicStorefrontSchema, true);
    assert.equal(profile.verificationStatus, 'merchant_self_declared');
    assert.ok(profile.sourceEvidence.some((e) => e.sourceType === 'public_storefront'));
    assert.ok(profile.sourceEvidence.some((e) => e.sourceType === 'merchant_profile'));
  });

  test('2. Product Knowledge detects semantic consistency issues, variant conflicts, similar-title disambiguation, and decouples Confidence from Verification', () => {
    const p1 = makeProduct({
      id: 'p_ceramic',
      title: 'Kanso Travel Mug - Insulated',
      brand: 'Kanso Goods',
      category: 'Home & Kitchen',
      description: '100% plastic outer shell travel mug for daily commuting.',
      attributes: {
        Material: 'Stainless Steel', // conflicts with description mentioning plastic
        Brand: 'OtherBrand', // conflicts with product brand
      },
      variants: [
        {
          id: 'v1',
          title: 'Stainless Steel / 350ml',
          sku: 'KAN-MUG-350',
          barcode: '4901234567894',
          price: 34,
          inventoryCount: 10,
          attributes: { Material: 'Glass', Size: '350ml' }, // product vs variant conflict (Stainless Steel vs Glass)
        },
      ],
    });
    const p2 = makeProduct({
      id: 'p_ceramic_pro',
      title: 'Kanso Travel Mug - Insulated Pro',
      brand: 'Kanso Goods',
      category: 'Home & Kitchen',
      description: 'Pro stainless steel travel mug with ceramic lid.',
      variants: [
        {
          id: 'v2',
          title: 'Black / 500ml',
          sku: 'KAN-MUG-500',
          barcode: '4901234567894', // shared barcode with p1 for duplicate check
          price: 42,
          inventoryCount: 5,
          attributes: { Color: 'Black', Size: '500ml' },
        },
      ],
    });

    const pk1 = buildProductKnowledgeRecord({
      product: p1,
      allProducts: [p1, p2],
      hasExternalStoreVerification: false,
    });

    assert.equal(pk1.categorySchema.schemaCategory, 'Home & Kitchen Goods');
    assert.ok(pk1.semanticUnderstanding.similarTitlePeers.some((peer) => peer.productId === 'p_ceramic_pro'));
    assert.ok(pk1.semanticUnderstanding.consistencyChecks.some((c) => c.status === 'conflict'));
    assert.ok(pk1.semanticUnderstanding.productVsVariantConflicts.length >= 1);
    assert.equal(pk1.verificationStatus, 'conflicting');

    // Clean product without external verification still must NOT be externally_verified
    const cleanP = makeProduct({ id: 'p_clean', evidenceDocuments: [] });
    const cleanPk = buildProductKnowledgeRecord({
      product: cleanP,
      allProducts: [cleanP],
      hasExternalStoreVerification: false,
    });
    assert.ok(cleanPk.confidenceBreakdown.overallScore > 40);
    assert.notEqual(cleanPk.verificationStatus, 'externally_verified');
    assert.equal(cleanPk.verificationStatus, 'merchant_declared_only');

    // Duplicate & Conflict Detection must never auto-merge
    const dupReport = detectDuplicatesAndConflicts([p1, p2], [pk1, buildProductKnowledgeRecord({ product: p2, allProducts: [p1, p2], hasExternalStoreVerification: false })]);
    assert.ok(dupReport.exactMatchCount >= 1);
    assert.ok(dupReport.conflicts.length >= 1);
    for (const cluster of dupReport.clusters) {
      assert.equal(cluster.requiresManualReview, true);
      assert.equal(cluster.autoMerged, false);
    }
  });

  test('3. Discovery bridge enriches explanations without altering deterministic 8-dimension score', () => {
    const products = [makeProduct()];
    const readinessBefore = evaluateDiscoveryReadiness(products, 'kanso.example.com');
    const readinessSnapshot = JSON.parse(JSON.stringify(readinessBefore));

    const intel = buildUnifiedProductIntelligence({
      workspaceId: 'ws_1',
      storeProfile: null,
      businessProfile: null,
      shopifyConnection: null,
      products,
      aiProviderStatus: 'not_configured',
      discoveryResult: readinessBefore,
    });

    const insights = buildDiscoveryIntelligenceInsights({
      readiness: readinessBefore,
      storeKnowledge: intel.storeKnowledge,
      productKnowledgeList: intel.productKnowledgeList,
    });

    assert.equal(readinessBefore.overallScore, readinessSnapshot.overallScore);
    assert.deepEqual(readinessBefore.dimensions, readinessSnapshot.dimensions);
    assert.equal(insights.dimensionExplanations.length, Object.keys(readinessBefore.dimensions).length);
    assert.ok(insights.prioritizedRemediationPlan.length >= 1);
  });

  test('4. Feed readiness & external connector honestly report locally_validated and not_connected', async () => {
    const p = makeProduct();
    const report = evaluateFeedReadiness([p], 'google_merchant_center', 'USD');
    assert.equal(report.lifecycleStatus, 'locally_validated');
    assert.equal(report.externalPlatformAccepted, false);
    assert.equal(report.variantConsistencySummary?.totalVariantsEvaluated, 1);

    const adapter = getExternalFeedAdapter('google_merchant_center');
    const status = adapter.getConnectorStatus();
    assert.equal(status.status, 'not_connected');
    assert.equal(status.connected, false);

    const submitRes = await adapter.submitFeed({
      workspaceId: 'ws_1',
      rowCount: 1,
      payloadDigest: 'abcd1234',
    });
    assert.equal(submitRes.submitted, false);
    assert.equal(submitRes.status, 'not_connected');
    assert.equal(submitRes.externalPlatformAccepted, false);
  });

  test('5. Visibility analytics tracks prompts, cited sources, daily deltas, and unconnected monitor', () => {
    const monitor = new DefaultUnconnectedVisibilityMonitorAdapter().getStatus();
    assert.equal(monitor.status, 'not_connected');
    assert.equal(monitor.supportsAutomatedProbing, false);

    const analytics = computeVisibilityTrendAnalytics([
      {
        id: 'vm_1',
        workspaceId: 'ws_1',
        importId: 'vimp_1',
        observationDate: '2026-11-01',
        platform: 'ChatGPT Search',
        brandMentions: 4,
        productMentions: 8,
        websiteClicks: 3,
        discoveryTopic: 'ceramic pour over',
        topicPresence: 'specified',
        evidenceSource: 'csv',
        citationUrl: 'https://kanso.example.com/products/pour-over',
        mentionContext: 'Cited for Kyoto stoneware',
        positionRank: 2,
        mentionedProducts: ['KAN-PO-01'],
        createdAt: '2026-11-02T00:00:00.000Z',
      },
      {
        id: 'vm_2',
        workspaceId: 'ws_1',
        importId: 'vimp_1',
        observationDate: '2026-11-10',
        platform: 'Perplexity Shopping',
        brandMentions: 6,
        productMentions: 12,
        websiteClicks: 5,
        discoveryTopic: 'ceramic pour over',
        topicPresence: 'specified',
        evidenceSource: 'csv',
        citationUrl: 'https://kanso.example.com/products/pour-over',
        mentionContext: 'Featured at #1',
        positionRank: 1,
        mentionedProducts: ['KAN-PO-01'],
        createdAt: '2026-11-11T00:00:00.000Z',
      },
    ]);

    assert.equal(analytics.hasData, true);
    assert.equal(analytics.externalMonitorStatus, 'not_connected');
    assert.equal(analytics.trackedPrompts.length, 1);
    assert.equal(analytics.trackedPrompts[0].bestPositionRank, 1);
    assert.equal(analytics.citedSources.length, 1);
    assert.equal(analytics.citedSources[0].citationUrl, 'https://kanso.example.com/products/pour-over');
    assert.equal(analytics.mentionDeltaRecentVsPrior.recentMentions, 18);
    assert.equal(analytics.mentionDeltaRecentVsPrior.priorMentions, 12);
    assert.equal(analytics.mentionDeltaRecentVsPrior.delta, 6);
  });
});
