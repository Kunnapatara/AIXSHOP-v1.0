import React, { useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import { useOptionalAuth } from '../context/AuthContext';
import { apiClient } from '../api/client';
import {
  StoreKnowledgeProfile,
  UnifiedProductIntelligenceSnapshot,
} from '../domain/intelligence/types';
import {
  AiProviderStatusBadge,
  VerificationStatusBadge,
} from '../components/intelligence/ProvenanceBadge';
import { ReportPaywallBanner } from '../components/billing/ReportPaywallBanner';
import { 
  ArrowRight, 
  SearchCheck, 
  Layers, 
  CheckSquare, 
  AlertTriangle, 
  ShieldCheck, 
  FileText, 
  Store, 
  Package, 
  ExternalLink,
  ChevronRight,
  Sparkles,
  Info,
  Globe
} from 'lucide-react';

export const HomePage: React.FC = () => {
  const {
    storeProfile,
    products,
    findings,
    actionItems,
    navigateTo,
    viewProductDetail,
    isCloudWorkspace,
    reportEntitlement,
    preliminarySummary,
  } = useApp();
  const auth = useOptionalAuth();
  const isAuthenticated = Boolean(auth?.isAuthenticated);

  const totalVariants = products.reduce((sum, p) => sum + p.variants.length, 0);
  const totalOffers = products.reduce((sum, p) => sum + p.offers.length, 0);
  const criticalFindings = findings.filter(f => f.severity === 'critical');
  const pendingActions = actionItems.filter(a => a.status === 'pending_review');
  const recentFindings = findings.slice(0, 4);
  const isReportLocked = Boolean(isCloudWorkspace && reportEntitlement && !reportEntitlement.hasFullReportAccess);

  const [storeKnowledge, setStoreKnowledge] = useState<StoreKnowledgeProfile | null>(null);
  const [intelligenceSummary, setIntelligenceSummary] = useState<UnifiedProductIntelligenceSnapshot | null>(null);

  const hasPaidReportAccess = Boolean(reportEntitlement?.hasFullReportAccess);

  useEffect(() => {
    if (!isAuthenticated) {
      setStoreKnowledge(null);
      setIntelligenceSummary(null);
      return;
    }
    let active = true;
    apiClient
      .getStoreKnowledge()
      .then((res) => {
        if (active && res.storeKnowledge) setStoreKnowledge(res.storeKnowledge);
      })
      .catch(() => {
        // Ignore non-blocking summary load error on home overview
      });

    if (hasPaidReportAccess) {
      apiClient
        .getIntelligenceSummary()
        .then((res) => {
          if (active && res.intelligence) setIntelligenceSummary(res.intelligence);
        })
        .catch(() => {
          // Paid-plan gated or empty catalog
        });
    } else {
      setIntelligenceSummary(null);
    }

    return () => {
      active = false;
    };
  }, [isAuthenticated, hasPaidReportAccess]);

  return (
    <div className="space-y-8">
      {isReportLocked && reportEntitlement && (
        <ReportPaywallBanner
          entitlement={reportEntitlement}
          preliminarySummary={preliminarySummary}
          onUpgrade={() => navigateTo('settings', 'subscription')}
        />
      )}
      {/* Store Identity & Banner */}
      <div className="bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-3.5">
          <div className="w-12 h-12 rounded-xl bg-orange-100 border border-orange-200 flex items-center justify-center text-orange-700 shrink-0">
            <Store className="w-6 h-6" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-stone-950">
                {storeProfile.name || 'Merchant Workspace'}
              </h1>
              {(() => {
                const isShopifyOAuth = Boolean(storeProfile.shopifyConnected || storeProfile.sourceClassification === 'shopify_oauth');
                const cls = storeProfile.sourceClassification;
                const badgeConfig = isShopifyOAuth
                  ? { label: 'Full Shopify Sync (OAuth)', clsName: 'text-emerald-800 bg-emerald-50 border-emerald-200' }
                  : cls === 'woocommerce_api'
                  ? { label: 'WooCommerce REST API', clsName: 'text-purple-800 bg-purple-50 border-purple-200' }
                  : cls === 'csv_import'
                  ? { label: 'CSV / Excel Import', clsName: 'text-indigo-800 bg-indigo-50 border-indigo-200' }
                  : cls === 'public_feed'
                  ? { label: 'Public Store Discovery (Limited Sample ≤25)', clsName: 'text-blue-800 bg-blue-50 border-blue-200' }
                  : cls === 'manual_import'
                  ? { label: 'Manual Import', clsName: 'text-stone-700 bg-stone-100 border-stone-200' }
                  : cls === 'demo'
                  ? { label: 'Demo Data', clsName: 'text-amber-800 bg-amber-50 border-amber-200' }
                  : storeProfile.domain || storeProfile.websiteUrl
                  ? { label: 'General Website', clsName: 'text-stone-700 bg-stone-100 border-stone-200' }
                  : { label: 'Website Not Configured', clsName: 'text-stone-500 bg-stone-50 border-stone-200' };
                return (
                  <span className={`text-xs font-mono font-medium border px-2 py-0.5 rounded-md ${badgeConfig.clsName}`}>
                    {badgeConfig.label}
                  </span>
                );
              })()}
            </div>
            <p className="text-xs text-stone-500 font-mono mt-0.5">
              {storeProfile.platform || (storeProfile.shopifyConnected ? 'Shopify Admin GraphQL API (2026-10)' : 'No catalog feed connected')}
              {' · '}
              {storeProfile.shopifyConnected && storeProfile.shopifyShopDomain
                ? `Full Shopify Sync (OAuth): ${storeProfile.shopifyShopDomain}`
                : storeProfile.domain || storeProfile.websiteUrl || 'No website URL configured'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            onClick={() => navigateTo('audit')}
            className="px-3.5 py-2 text-xs font-medium text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg transition-colors flex items-center gap-1.5 min-h-[38px]"
          >
            <SearchCheck className="w-3.5 h-3.5 text-stone-600" />
            <span>Store Audit</span>
          </button>
          <button
            onClick={() => navigateTo('actions')}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors flex items-center gap-1.5 shadow-xs min-h-[38px]"
          >
            <span>{isReportLocked ? 'Action Queue (Locked)' : `Action Queue (${pendingActions.length})`}</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Tri-Partite Intelligence Metrics (Strict Semantic Separation) */}
      <div>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-bold uppercase tracking-wider text-stone-500">
            Catalog Intelligence & Discovery Metrics
          </h2>
          <span className="text-xs text-stone-400 font-mono">
            Derived from active store feed
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 sm:gap-6">
          {/* 1. Catalog Completeness */}
          <div className="bg-white border border-stone-200 rounded-2xl p-5 shadow-xs relative flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-stone-600">
                  1. Catalog Completeness
                </span>
                <span className="text-xs font-mono text-stone-400">Internal Richness</span>
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-3xl sm:text-4xl font-extrabold font-mono text-stone-950 tabular-nums">
                  {isReportLocked ? 'Locked' : `${storeProfile.catalogCompletenessAvg ?? 0}%`}
                </span>
                {!isReportLocked && <span className="text-xs text-stone-500 font-mono">/ 100</span>}
              </div>
              <p className="text-xs text-stone-600 mt-2 leading-relaxed">
                Measures field population, attribute granularity (materials, dimensions, allergens), and structured schema.org data.
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-stone-100 flex items-center justify-between text-xs text-stone-500 font-mono">
              <span>{products.length} Products</span>
              <span>{totalVariants} Variants</span>
            </div>
          </div>

          {/* 2. Evidence Coverage */}
          <div className="bg-white border border-stone-200 rounded-2xl p-5 shadow-xs relative flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-stone-600">
                  2. Evidence Coverage
                </span>
                <span className="text-xs font-mono text-stone-400">Claim Backing</span>
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-3xl sm:text-4xl font-extrabold font-mono text-stone-950 tabular-nums">
                  {isReportLocked
                    ? 'Locked'
                    : storeProfile.evidenceCoverageAvg != null
                    ? `${storeProfile.evidenceCoverageAvg}%`
                    : '—'}
                </span>
                {!isReportLocked && storeProfile.evidenceCoverageAvg != null && (
                  <span className="text-xs text-stone-500 font-mono">/ 100</span>
                )}
              </div>
              <p className="text-xs text-stone-600 mt-2 leading-relaxed">
                Measures specifications substantiated by verifiable documents (lab cupping sheets, OEKO-TEX licenses, GTIN barcodes).
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-stone-100 flex items-center justify-between text-xs text-stone-500 font-mono">
              <span>Strict Truth Policy</span>
              <span className="text-amber-700">{isReportLocked ? 'Upgrade Required' : 'Evidence Verification'}</span>
            </div>
          </div>

          {/* 3. External AI Discovery Observations */}
          <div className="bg-white border border-stone-200 rounded-2xl p-5 shadow-xs relative flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-stone-600">
                  3. External AI Observations
                </span>
                <span className="text-xs font-mono text-stone-400">Empirical Sample</span>
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-3xl sm:text-4xl font-extrabold font-mono text-stone-950 tabular-nums">
                  {isReportLocked ? 'Locked' : 'Observation Probe'}
                </span>
              </div>
              <p className="text-xs text-stone-600 mt-2 leading-relaxed">
                Sample queries where products were observed in search grounding. Clearly labeled as sample observation, not guaranteed ranking.
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-stone-100 flex items-center justify-between text-xs text-stone-500">
              <span className="text-stone-400 font-mono">{isReportLocked ? 'Paid plan required' : 'Sample Observation'}</span>
              <span className="text-stone-500">No ranking guarantee</span>
            </div>
          </div>
        </div>
      </div>

      {/* Commercial Offers vs Products Distinction */}
      <div className="bg-stone-50 border border-stone-200 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-stone-600">
              Canonical Model: Product ≠ Commercial Offer
            </h3>
            <p className="text-xs text-stone-600 mt-1">
              Your store maintains <strong className="text-stone-900">{products.length} canonical products</strong> with <strong className="text-stone-900">{totalVariants} variants</strong> distributed across <strong className="text-stone-900">{totalOffers} commercial offers</strong> (Direct Storefront, Google Shopping Feed, B2B).
            </p>
          </div>
          <button
            onClick={() => navigateTo('products')}
            className="px-3 py-1.5 bg-white border border-stone-300 hover:border-stone-400 text-xs font-medium text-stone-800 rounded-lg shrink-0 flex items-center gap-1.5 min-h-[36px]"
          >
            <span>Explore Catalog</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Store Knowledge & Product Intelligence Overview */}
      {isAuthenticated && (
        <div className="bg-white border border-stone-200 rounded-2xl p-5 shadow-xs space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-stone-100">
            <div className="flex flex-wrap items-center gap-2">
              <Sparkles className="w-4 h-4 text-orange-600" />
              <h2 className="text-sm font-bold text-stone-950">Store Understanding &amp; Product Intelligence</h2>
              {storeKnowledge && (
                <>
                  <VerificationStatusBadge status={storeKnowledge.verificationStatus} />
                  <AiProviderStatusBadge status={storeKnowledge.aiProviderStatus} />
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => navigateTo('business-profile')}
                className="px-3 py-1.5 border border-stone-200 hover:bg-stone-50 rounded-lg text-xs font-semibold text-stone-800 cursor-pointer flex items-center gap-1"
              >
                <Globe className="w-3.5 h-3.5" />
                <span>Business &amp; Domain Verification</span>
              </button>
              <button
                onClick={() => navigateTo('ai-discovery')}
                className="px-3 py-1.5 bg-stone-900 hover:bg-stone-800 text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                AI Discovery
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200/80 space-y-1">
              <span className="text-[11px] font-semibold text-stone-500 uppercase block">Store Knowledge</span>
              <span className="text-sm font-bold text-stone-950 block">
                {storeKnowledge?.businessType.value || 'Pending Analysis'}
              </span>
              <span className="text-stone-600 block">
                {storeKnowledge?.primaryProductGroups.value.length
                  ? `Groups: ${storeKnowledge.primaryProductGroups.value.slice(0, 3).join(', ')}`
                  : 'Open Business Profile to analyze storefront signals'}
              </span>
            </div>

            <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200/80 space-y-1">
              <span className="text-[11px] font-semibold text-stone-500 uppercase block">Confidence vs Verification</span>
              <span className="text-sm font-bold font-mono text-stone-950 block">
                {isReportLocked
                  ? 'Locked (Paid Plan)'
                  : intelligenceSummary
                  ? `Avg Confidence ${intelligenceSummary.summaryStats.avgConfidenceScore}/100`
                  : 'Ready to Analyze'}
              </span>
              <span className="text-stone-600 block">
                {isReportLocked
                  ? 'Upgrade to unlock product intelligence'
                  : intelligenceSummary
                  ? `${intelligenceSummary.summaryStats.externallyVerifiedProductsCount} externally verified of ${intelligenceSummary.summaryStats.productsAnalyzed}`
                  : 'Run Unified Product Intelligence inside Store Audit'}
              </span>
            </div>

            <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200/80 space-y-1">
              <span className="text-[11px] font-semibold text-stone-500 uppercase block">Duplicates &amp; Conflicts</span>
              <span className="text-sm font-bold font-mono text-stone-950 block">
                {isReportLocked
                  ? 'Locked (Paid Plan)'
                  : intelligenceSummary
                  ? `${intelligenceSummary.summaryStats.exactDuplicatesCount + intelligenceSummary.summaryStats.highSimilarityCount + intelligenceSummary.summaryStats.potentialMatchesCount} clusters · ${intelligenceSummary.summaryStats.conflictsCount} conflicts`
                  : 'No conflicts loaded'}
              </span>
              <span className="text-stone-600 block">
                Manual review only (never auto-merged)
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Two Column Section: Priority Findings & Recommended Next Actions */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Column: Priority Findings Feed (7 Cols) */}
        <div className="lg:col-span-7 bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 shadow-xs space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-stone-100">
            <div>
              <h2 className="text-base font-bold text-stone-950">
                Priority Catalog Findings
              </h2>
              <p className="text-xs text-stone-500">
                {isReportLocked ? 'Paid plan required to inspect catalog audit findings' : `${criticalFindings.length} critical issues limiting discovery`}
              </p>
            </div>
            <button
              onClick={() => navigateTo(isReportLocked ? 'settings' : 'audit', isReportLocked ? 'subscription' : undefined)}
              className="text-xs font-semibold text-orange-600 hover:text-orange-700 flex items-center gap-1"
            >
              <span>{isReportLocked ? 'Upgrade Plan' : `View All (${findings.length})`}</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {isReportLocked ? (
            <div className="p-6 bg-stone-50 border border-stone-200 rounded-xl text-center space-y-2">
              <ShieldCheck className="w-8 h-8 text-amber-500 mx-auto" />
              <p className="text-xs font-semibold text-stone-900">Audit Results Locked on Free Audit</p>
              <p className="text-xs text-stone-500">
                Audit findings, severity breakdowns, and product-level diagnostics require an active paid subscription.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {recentFindings.map(finding => {
                const severityStyles = {
                  critical: 'text-rose-700 bg-rose-50 border-rose-200',
                  high: 'text-amber-700 bg-amber-50 border-amber-200',
                  medium: 'text-stone-700 bg-stone-100 border-stone-200',
                  low: 'text-stone-600 bg-stone-50 border-stone-200',
                };

                return (
                  <div
                    key={finding.id}
                    className="p-3.5 rounded-xl border border-stone-200/90 hover:border-stone-300 transition-colors bg-stone-50/40"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className={`text-[11px] font-semibold font-mono uppercase px-2 py-0.5 rounded border ${severityStyles[finding.severity]}`}>
                          {finding.severity}
                        </span>
                        <span className="text-xs text-stone-500 font-mono capitalize">
                          {finding.scope} scope
                        </span>
                      </div>
                      {finding.productId && (
                        <button
                          onClick={() => viewProductDetail(finding.productId!, 'home')}
                          className="text-xs text-stone-500 hover:text-stone-900 font-medium underline flex items-center gap-1"
                        >
                          <span>Product</span>
                          <ExternalLink className="w-3 h-3" />
                        </button>
                      )}
                    </div>

                    <h3 className="text-sm font-bold text-stone-900 mt-2 leading-snug">
                      {finding.title}
                    </h3>

                    <p className="text-xs text-stone-600 mt-1 line-clamp-2 leading-relaxed">
                      {finding.description}
                    </p>

                    <div className="mt-2.5 pt-2 border-t border-stone-200/60 flex items-center justify-between text-xs">
                      <span className="text-stone-500 italic">
                        Why it matters: {finding.whyItMatters.substring(0, 70)}...
                      </span>
                      <button
                        onClick={() => navigateTo('actions', finding.actionItemId)}
                        className="text-xs font-semibold text-orange-600 hover:text-orange-700 shrink-0 ml-2"
                      >
                        Remediate →
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Column: Recommended Next Actions Queue (5 Cols) */}
        <div className="lg:col-span-5 bg-white border border-stone-200 rounded-2xl p-5 sm:p-6 shadow-xs flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center justify-between pb-3 border-b border-stone-100">
              <div>
                <h2 className="text-base font-bold text-stone-950">
                  Recommended Next Actions
                </h2>
                <p className="text-xs text-stone-500">
                  {isReportLocked ? 'Paid plan required for remediation workflow' : `${pendingActions.length} items awaiting review`}
                </p>
              </div>
              <button
                onClick={() => navigateTo(isReportLocked ? 'settings' : 'actions', isReportLocked ? 'subscription' : undefined)}
                className="text-xs font-semibold text-orange-600 hover:text-orange-700 flex items-center gap-1"
              >
                <span>{isReportLocked ? 'Upgrade Plan' : 'Action Center'}</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {isReportLocked ? (
              <div className="mt-3 p-6 bg-stone-50 border border-stone-200 rounded-xl text-center space-y-2">
                <CheckSquare className="w-8 h-8 text-amber-500 mx-auto" />
                <p className="text-xs font-semibold text-stone-900">Action Queue Locked</p>
                <p className="text-xs text-stone-500">
                  Activate Starter, Growth, or Enterprise to generate and review remediation actions.
                </p>
              </div>
            ) : (
              <div className="mt-3 space-y-3">
                {pendingActions.slice(0, 3).map(action => (
                  <div key={action.id} className="p-3 bg-stone-50 rounded-xl border border-stone-200">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-stone-900 leading-snug">
                        {action.title}
                      </span>
                      <span className="text-[10px] font-mono font-medium text-amber-800 bg-amber-100 px-1.5 py-0.5 rounded">
                        {action.severity}
                      </span>
                    </div>
                    <p className="text-xs font-mono text-stone-500 mt-1">
                      {action.proposedChange.field}: {action.proposedChange.to}
                    </p>
                    <div className="mt-2 flex items-center justify-between pt-2 border-t border-stone-200/60">
                      <span className="text-[11px] text-stone-500">
                        {action.evidenceRequired ? 'Evidence required' : 'Self-certifiable'}
                      </span>
                      <button
                        onClick={() => navigateTo('actions', action.id)}
                        className="text-xs font-semibold text-stone-900 hover:text-orange-600"
                      >
                        Review & Approve
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Quick Shortcuts to Primary Destinations */}
          <div className="pt-4 border-t border-stone-100 grid grid-cols-2 gap-2 text-xs">
            <button
              onClick={() => navigateTo('audit')}
              className="p-3 bg-stone-50 hover:bg-stone-100 rounded-xl border border-stone-200 text-left font-medium text-stone-800 flex flex-col justify-between"
            >
              <SearchCheck className="w-4 h-4 text-orange-600 mb-1" />
              <span>Full Audit Findings</span>
            </button>
            <button
              onClick={() => navigateTo('products')}
              className="p-3 bg-stone-50 hover:bg-stone-100 rounded-xl border border-stone-200 text-left font-medium text-stone-800 flex flex-col justify-between"
            >
              <Layers className="w-4 h-4 text-orange-600 mb-1" />
              <span>Manage Products</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
