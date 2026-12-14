import React, { useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { apiClient, ReportEntitlement } from '../api/client';
import { ReportPaywallBanner } from '../components/billing/ReportPaywallBanner';
import {
  evaluateFeedReadiness,
  mapProductVariantsToGmcRows,
  mapProductVariantsToMetaRows,
  mapProductToSchemaOrgJsonLd,
  exportToCsv,
  FeedPlatform,
  FeedReadinessReport,
} from '../domain/feed/feedValidationEngine';
import { FeedPlatformStatusRecord } from '../domain/intelligence/types';
import { Download, RefreshCw, CheckCircle2, AlertCircle, AlertTriangle, Send, Link2 } from 'lucide-react';

const PLATFORMS: { id: FeedPlatform; label: string }[] = [
  { id: 'google_merchant_center', label: 'Google Merchant Center' },
  { id: 'meta_commerce', label: 'Meta Commerce Catalog' },
  { id: 'schema_org', label: 'Schema.org JSON-LD' },
];

export const FeedReadinessPage: React.FC = () => {
  const {
    products,
    storeProfile,
    viewProductDetail,
    addToast,
    navigateTo,
    reportEntitlement: contextEntitlement,
    preliminarySummary,
  } = useApp();
  const { isAuthenticated } = useAuth();

  const [platform, setPlatform] = useState<FeedPlatform>('google_merchant_center');
  const [report, setReport] = useState<FeedReadinessReport | null>(null);
  const [feedEntitlement, setFeedEntitlement] = useState<ReportEntitlement | null>(null);
  const [isFeedLocked, setIsFeedLocked] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filterMode, setFilterMode] = useState<'all' | 'invalid' | 'valid'>('all');
  const [platformStatus, setPlatformStatus] = useState<FeedPlatformStatusRecord | null>(null);
  const [connectors, setConnectors] = useState<any[]>([]);
  const [submittingFeed, setSubmittingFeed] = useState(false);
  const [submissionNotice, setSubmissionNotice] = useState<string | null>(null);

  const effectiveEntitlement = feedEntitlement || contextEntitlement || null;
  const exportLocked = Boolean(
    isAuthenticated && (isFeedLocked || (effectiveEntitlement && !effectiveEntitlement.hasFullReportAccess))
  );

  const loadConnectors = React.useCallback(async () => {
    if (!isAuthenticated) {
      setConnectors([]);
      return;
    }
    try {
      const res = await apiClient.getFeedConnectors();
      setConnectors(res.connectors || []);
    } catch {
      // non-blocking
    }
  }, [isAuthenticated]);

  const runValidation = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    setSubmissionNotice(null);
    try {
      if (isAuthenticated) {
        const res = await apiClient.validateFeed(platform);
        setReport(res.report);
        setPlatformStatus(res.platformStatus || null);
        setFeedEntitlement(res.reportEntitlement || null);
        setIsFeedLocked(Boolean(res.isLocked || (res.reportEntitlement && !res.reportEntitlement.hasFullReportAccess)));
        loadConnectors();
      } else {
        setFeedEntitlement(null);
        setIsFeedLocked(false);
        setPlatformStatus(null);
        setReport(evaluateFeedReadiness(products, platform));
      }
    } catch (err: any) {
      if (err?.code === 'REPORT_PAYMENT_REQUIRED' || err?.status === 403) {
        setReport(null);
        if (err?.reportEntitlement) {
          setFeedEntitlement(err.reportEntitlement);
        }
        setIsFeedLocked(true);
        setError(null);
      } else {
        setError(err.message || 'Failed to validate product feed');
      }
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated, platform, products, loadConnectors]);

  useEffect(() => {
    runValidation();
  }, [runValidation]);

  const handleSubmitFeed = async () => {
    if (!isAuthenticated || exportLocked) return;
    setSubmittingFeed(true);
    setSubmissionNotice(null);
    try {
      const res = await apiClient.submitFeed(platform);
      if (res.platformStatus) setPlatformStatus(res.platformStatus);
      setSubmissionNotice(res.submission?.message || 'External connector is not connected.');
      addToast(
        res.submission?.submitted ? 'Feed Submitted' : 'External Connector Not Connected',
        res.submission?.message || 'External credentials are required for live feed submission.',
        res.submission?.submitted ? 'success' : 'warning'
      );
      loadConnectors();
    } catch (err: any) {
      setSubmissionNotice(err.message || 'Could not submit feed.');
      addToast('Submission Error', err.message || 'Failed to check external feed adapter.', 'error');
    } finally {
      setSubmittingFeed(false);
    }
  };

  const handleExport = (exportFilter: 'all' | 'valid_only') => {
    if (exportLocked) {
      addToast('Paid Plan Required', 'Upgrade to Starter, Growth, or Enterprise to export canonical feeds.', 'warning');
      navigateTo('settings', 'subscription');
      return;
    }
    const format = platform === 'schema_org' ? 'json' : 'csv';
    if (isAuthenticated) {
      window.location.href = apiClient.getFeedExportUrl(platform, format, exportFilter);
      return;
    }

    // Local demo export fallback
    const currency = storeProfile.currency || 'USD';
    const evalMap = new Map((report?.evaluations || []).map((e) => [e.productId, e]));
    let targetProducts = products;
    if (exportFilter === 'valid_only' && report) {
      const validIds = new Set(report.evaluations.filter((e) => e.isValid).map((e) => e.productId));
      targetProducts = products.filter((p) => validIds.has(p.id));
    }

    let content = '';
    let mime = 'text/csv;charset=utf-8';
    let ext = 'csv';

    if (platform === 'schema_org') {
      content = JSON.stringify(
        targetProducts.map((p) => {
          const item = mapProductToSchemaOrgJsonLd(p, currency);
          if (exportFilter === 'all') {
            const ev = evalMap.get(p.id);
            item.aixshopValidation = {
              validationScope: 'local_structural_check_only',
              externalPlatformAccepted: false,
              status: ev?.isValid ? 'valid' : 'invalid',
              errors: (ev?.errors || []).map((e) => `${e.field}: ${e.message}`),
            };
          }
          return item;
        }),
        null,
        2
      );
      mime = 'application/json;charset=utf-8';
      ext = 'json';
    } else if (platform === 'meta_commerce') {
      content = exportToCsv(
        targetProducts.flatMap((p) => {
          const ev = evalMap.get(p.id);
          return mapProductVariantsToMetaRows(p, currency).map((row) => {
            if (exportFilter === 'all') {
              row.validation_status = ev?.isValid ? 'valid' : 'invalid';
              row.validation_errors = (ev?.errors || []).map((e) => `${e.field}: ${e.message}`).join('; ');
            }
            return row;
          });
        })
      );
    } else {
      content = exportToCsv(
        targetProducts.flatMap((p) => {
          const ev = evalMap.get(p.id);
          return mapProductVariantsToGmcRows(p, currency).map((row) => {
            if (exportFilter === 'all') {
              row.validation_status = ev?.isValid ? 'valid' : 'invalid';
              row.validation_errors = (ev?.errors || []).map((e) => `${e.field}: ${e.message}`).join('; ');
            }
            return row;
          });
        })
      );
    }

    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${platform}_feed_${exportFilter}.${ext}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    addToast('Feed Exported', `Downloaded ${targetProducts.length} products in ${ext.toUpperCase()} format.`, 'success');
  };

  const displayedEvaluations = (report?.evaluations || []).filter((e) => {
    if (filterMode === 'invalid') return !e.isValid;
    if (filterMode === 'valid') return e.isValid;
    return true;
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-200">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-stone-950">
            Feed Readiness & Canonical Export
          </h1>
          <p className="text-xs text-stone-500 mt-1">
            Validate catalog fields against Google Merchant Center, Meta Commerce, and Schema.org structured feed contracts before syndication.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            onClick={() => handleExport('valid_only')}
            disabled={exportLocked || !report || report.validProductsCount === 0}
            className="px-3.5 py-2 border border-stone-200 bg-white hover:bg-stone-50 text-stone-800 text-xs font-semibold rounded-lg flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export Valid Only</span>
          </button>
          <button
            onClick={() => handleExport('all')}
            disabled={exportLocked || !report || report.totalProducts === 0}
            className="px-3.5 py-2 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{platform === 'schema_org' ? 'Export JSON-LD' : 'Export Full CSV'}</span>
          </button>
        </div>
      </div>

      {exportLocked && effectiveEntitlement && (
        <ReportPaywallBanner
          entitlement={effectiveEntitlement}
          preliminarySummary={preliminarySummary}
          contextLabel="Per-SKU feed diagnostics and CSV/JSON-LD feed exports require an active paid subscription."
          onUpgrade={() => navigateTo('settings', 'subscription')}
        />
      )}

      {/* Platform Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 p-1 bg-stone-100 rounded-lg border border-stone-200">
          {PLATFORMS.map((p) => (
            <button
              key={p.id}
              onClick={() => setPlatform(p.id)}
              className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                platform === p.id
                  ? 'bg-white text-stone-950 shadow-2xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        <button
          onClick={runValidation}
          disabled={loading}
          className="px-3 py-1.5 border border-stone-200 bg-white hover:bg-stone-50 rounded-lg text-xs font-medium text-stone-700 flex items-center gap-1.5 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Re-validate</span>
        </button>
      </div>

      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {exportLocked ? (
        <div className="bg-white border border-stone-200 rounded-2xl p-12 text-center shadow-xs space-y-2">
          <AlertTriangle className="w-10 h-10 text-amber-500 mx-auto" />
          <h3 className="text-base font-bold text-stone-900">Feed Validation &amp; Export Locked</h3>
          <p className="text-xs text-stone-500 max-w-md mx-auto">
            Feed readiness scores, blocking defect counts, and CSV/JSON-LD exports are available only after activating a paid plan.
          </p>
        </div>
      ) : report && (
        <>
          <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>
                {report.limitationsNotice ||
                  'Local structural check only: passing validation does not verify Google Merchant Center or Meta Commerce approval.'}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded border bg-white border-amber-300 text-amber-900">
                Lifecycle: {(platformStatus?.lifecycleStatus || report.lifecycleStatus || 'locally_validated').replace(/_/g, ' ')}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white border border-stone-200 rounded-xl p-4">
              <span className="text-xs font-medium text-stone-500 block">Feed Readiness</span>
              <span className="text-2xl font-bold font-mono tabular-nums text-stone-950 mt-1 block">
                {report.readinessScore}%
              </span>
            </div>
            <div className="bg-white border border-stone-200 rounded-xl p-4">
              <span className="text-xs font-medium text-stone-500 block">Valid Products</span>
              <span className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1 block">
                {report.validProductsCount}
              </span>
            </div>
            <div className="bg-white border border-stone-200 rounded-xl p-4">
              <span className="text-xs font-medium text-stone-500 block">Rejected / Incomplete</span>
              <span className="text-2xl font-bold font-mono tabular-nums text-red-700 mt-1 block">
                {report.invalidProductsCount}
              </span>
            </div>
            <div className="bg-white border border-stone-200 rounded-xl p-4">
              <span className="text-xs font-medium text-stone-500 block">Total Evaluated</span>
              <span className="text-2xl font-bold font-mono tabular-nums text-stone-950 mt-1 block">
                {report.totalProducts}
              </span>
            </div>
          </div>

          {report.variantConsistencySummary && (
            <div className="bg-white border border-stone-200 rounded-xl p-4 space-y-2">
              <h2 className="text-xs font-bold text-stone-900">Variant &amp; SKU Consistency Summary</h2>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
                <div className="p-2.5 bg-stone-50 rounded-lg border border-stone-200/80">
                  <span className="text-[10px] text-stone-500 block">Variants Evaluated</span>
                  <span className="font-bold font-mono text-stone-900">{report.variantConsistencySummary.totalVariantsEvaluated}</span>
                </div>
                <div className="p-2.5 bg-stone-50 rounded-lg border border-stone-200/80">
                  <span className="text-[10px] text-stone-500 block">Valid GTINs</span>
                  <span className="font-bold font-mono text-emerald-700">{report.variantConsistencySummary.variantsWithValidGtin}</span>
                </div>
                <div className="p-2.5 bg-stone-50 rounded-lg border border-stone-200/80">
                  <span className="text-[10px] text-stone-500 block">Missing Price</span>
                  <span className="font-bold font-mono text-amber-700">{report.variantConsistencySummary.variantsMissingPrice}</span>
                </div>
                <div className="p-2.5 bg-stone-50 rounded-lg border border-stone-200/80">
                  <span className="text-[10px] text-stone-500 block">Multi-Variant Products</span>
                  <span className="font-bold font-mono text-stone-900">{report.variantConsistencySummary.multiVariantProductsCount}</span>
                </div>
                <div className="p-2.5 bg-stone-50 rounded-lg border border-stone-200/80">
                  <span className="text-[10px] text-stone-500 block">Duplicate SKU Conflicts</span>
                  <span className="font-bold font-mono text-red-700">{report.variantConsistencySummary.duplicateSkuConflictsCount}</span>
                </div>
              </div>
            </div>
          )}

          {Object.keys(report.summaryErrors).length > 0 && (
            <div className="bg-white border border-stone-200 rounded-xl p-4 space-y-3">
              <div>
                <h2 className="text-xs font-bold text-stone-900 mb-2">Blocking Field Defects</h2>
                <div className="flex flex-wrap gap-4 text-xs font-mono tabular-nums text-stone-700">
                  {Object.entries(report.summaryErrors).map(([field, count]) => (
                    <span key={field}>
                      {field}: <strong className="text-red-700">{count}</strong>
                    </span>
                  ))}
                </div>
              </div>
              {report.remediationHints && report.remediationHints.length > 0 && (
                <div className="pt-2 border-t border-stone-100 space-y-1.5 text-xs">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-stone-500">Prioritized Feed Remediation Hints</h3>
                  {report.remediationHints.map((hint, idx) => (
                    <div key={idx} className="text-stone-700">
                      <span className="font-mono font-semibold text-stone-900">{hint.field}</span> ({hint.affectedCount}): {hint.guidance}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {isAuthenticated && (
            <div className="bg-white border border-stone-200 rounded-xl p-4 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <Link2 className="w-4 h-4 text-stone-600" />
                    <h2 className="text-xs font-bold text-stone-900">External Syndication Connectors</h2>
                  </div>
                  <p className="text-xs text-stone-500 mt-0.5">
                    Live submission uses pluggable external API adapters and truthfully reports not_connected unless official credentials are configured.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleSubmitFeed}
                  disabled={submittingFeed || exportLocked}
                  className="px-3.5 py-2 border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 text-xs font-semibold rounded-lg flex items-center gap-1.5 shrink-0 disabled:opacity-50 cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{submittingFeed ? 'Checking Connector...' : 'Attempt Live Feed Submit'}</span>
                </button>
              </div>

              {submissionNotice && (
                <div className="p-3 bg-stone-50 border border-stone-200 rounded-lg text-xs text-stone-800">
                  {submissionNotice}
                </div>
              )}

              {connectors.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                  {connectors.map((c) => (
                    <div key={c.platform} className="p-3 bg-stone-50 rounded-lg border border-stone-200/80 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-stone-900">{c.providerName || c.platform}</span>
                        <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded border font-semibold ${
                          c.status === 'configured'
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            : 'bg-stone-100 text-stone-700 border-stone-200'
                        }`}>
                          {c.status}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-stone-600">
                        Lifecycle: {c.lifecycleStatus}
                      </div>
                      <p className="text-[11px] text-stone-500">{c.message}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Filter & Table */}
          <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-stone-200 flex items-center justify-between gap-3">
              <h2 className="text-xs font-bold text-stone-900">Product Feed Validation Matrix</h2>
              <div className="flex items-center gap-1 p-0.5 bg-stone-100 rounded-md text-xs">
                {(['all', 'invalid', 'valid'] as const).map((m) => (
                  <button
                    key={m}
                    onClick={() => setFilterMode(m)}
                    className={`px-2.5 py-1 rounded capitalize font-medium cursor-pointer ${
                      filterMode === m ? 'bg-white text-stone-900 shadow-2xs' : 'text-stone-600'
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>

            {displayedEvaluations.length === 0 ? (
              <div className="p-8 text-center text-xs text-stone-500">
                No products match the selected validation filter.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-stone-200 bg-stone-50 text-stone-600 font-semibold">
                      <th className="py-2.5 px-4">Product / SKU</th>
                      <th className="py-2.5 px-4">Feed Status</th>
                      <th className="py-2.5 px-4">Blocking Errors</th>
                      <th className="py-2.5 px-4">Warnings</th>
                      <th className="py-2.5 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {displayedEvaluations.slice(0, 60).map((ev) => (
                      <tr key={ev.productId} className="hover:bg-stone-50/70">
                        <td className="py-3 px-4">
                          <div className="font-semibold text-stone-900">{ev.title}</div>
                          <div className={`font-mono text-[11px] ${ev.sku ? 'text-stone-500' : 'text-red-600'}`}>
                            {ev.sku || 'Missing SKU'}
                          </div>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          {ev.isValid ? (
                            <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Ready
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 font-semibold text-red-700">
                              <AlertCircle className="w-3.5 h-3.5" />
                              Rejected
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-red-700">
                          {ev.errors.length > 0 ? ev.errors.map((e) => e.field).join(', ') : '—'}
                        </td>
                        <td className="py-3 px-4 text-amber-700">
                          {ev.warnings.length > 0 ? ev.warnings.map((w) => w.field).join(', ') : '—'}
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            onClick={() => viewProductDetail(ev.productId)}
                            className="text-orange-700 hover:text-orange-800 font-medium cursor-pointer"
                          >
                            Inspect
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
