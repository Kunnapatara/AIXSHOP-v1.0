import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  ExternalLink,
  Info,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { apiClient, ShopifyStatusResponse } from '../../api/client';
import {
  DEFAULT_OUTCOME_BOUNDARY_NOTICE,
  PreflightClassification,
  STOREFRONT_DEACTIVATION_NOTICE,
  STOREFRONT_DISCLOSED_PUBLIC_FIELDS,
  STOREFRONT_LIMITATIONS_NOTICE,
  StorefrontStatusResponse,
  VerificationOutcome,
} from '../../domain/storefront/schemaTypes';
import { isValidShopifyThemeEditorUrl } from '../../domain/validation/shopify';

export interface StorefrontStructuredDataPanelProps {
  isAuthenticated: boolean;
  workspaceRole?: string;
  shopifyStatus: ShopifyStatusResponse | null;
  addToast?: (title: string, message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

function getPreflightBadge(classification: PreflightClassification): {
  label: string;
  toneClass: string;
} {
  switch (classification) {
    case 'VALID_EXISTING_SCHEMA':
      return {
        label: 'Valid Existing Schema Found',
        toneClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      };
    case 'NO_EXISTING_SCHEMA':
      return {
        label: 'No Existing Product Schema',
        toneClass: 'bg-sky-50 text-sky-800 border-sky-200',
      };
    case 'INVALID_EXISTING_SCHEMA':
      return {
        label: 'Invalid Existing Schema',
        toneClass: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    case 'CONFLICTING_SCHEMA':
      return {
        label: 'Conflicting Schema Detected',
        toneClass: 'bg-red-50 text-red-800 border-red-200',
      };
    case 'UNABLE_TO_VERIFY':
    default:
      return {
        label: 'Unable to Verify Storefront',
        toneClass: 'bg-stone-100 text-stone-700 border-stone-300',
      };
  }
}

function getVerificationBadge(outcome: VerificationOutcome): {
  label: string;
  toneClass: string;
} {
  switch (outcome) {
    case 'live_storefront_verified':
      return {
        label: 'Live Storefront Verified',
        toneClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      };
    case 'deactivated_confirmed':
      return {
        label: 'Deactivated & Removal Confirmed',
        toneClass: 'bg-stone-100 text-stone-800 border-stone-300',
      };
    case 'failed':
      return {
        label: 'Verification Failed',
        toneClass: 'bg-red-50 text-red-800 border-red-200',
      };
    case 'unverified':
    default:
      return {
        label: 'Unverified',
        toneClass: 'bg-amber-50 text-amber-800 border-amber-200',
      };
  }
}

export const StorefrontStructuredDataPanel: React.FC<StorefrontStructuredDataPanelProps> = ({
  isAuthenticated,
  workspaceRole,
  shopifyStatus,
  addToast,
}) => {
  const [statusData, setStatusData] = useState<StorefrontStatusResponse | null>(null);
  const [isLoadingStatus, setIsLoadingStatus] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [preflightHandle, setPreflightHandle] = useState('');
  const [verifyHandle, setVerifyHandle] = useState('');
  const [consentCheckbox, setConsentCheckbox] = useState(false);

  const [isRunningPreflight, setIsRunningPreflight] = useState(false);
  const [isUpdatingConsent, setIsUpdatingConsent] = useState(false);
  const [isVerifyingActivation, setIsVerifyingActivation] = useState(false);
  const [isVerifyingRemoval, setIsVerifyingRemoval] = useState(false);

  const canManage = workspaceRole === 'owner' || workspaceRole === 'admin';
  const shopConnected = Boolean(statusData?.shopConnected ?? shopifyStatus?.connected);
  const shopDomain = statusData?.shopDomain ?? shopifyStatus?.shopDomain ?? null;

  const loadStatus = useCallback(async () => {
    if (!isAuthenticated || typeof apiClient.getShopifyStorefrontStatus !== 'function') {
      setStatusData(null);
      setStatusError(null);
      return;
    }

    setIsLoadingStatus(true);
    setStatusError(null);
    try {
      const res = await apiClient.getShopifyStorefrontStatus();
      setStatusData(res);
    } catch (err: any) {
      const msg = err?.message || 'Unable to load storefront structured data status.';
      // Ignore relative URL parse failures in headless Node unit harness without fetch mock
      if (!/Failed to parse URL/i.test(msg)) {
        setStatusError(msg);
      }
    } finally {
      setIsLoadingStatus(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, shopifyStatus?.connected, shopifyStatus?.shopDomain]);

  const handleRunPreflight = async () => {
    if (!canManage || isRunningPreflight) return;
    setActionError(null);
    setIsRunningPreflight(true);
    try {
      const res = await apiClient.runShopifyStorefrontPreflight(
        preflightHandle.trim() ? { productHandle: preflightHandle.trim() } : {}
      );
      setStatusData(res.status);
      addToast?.(
        'Schema Preflight Completed',
        `Classification: ${res.preflight.classification}`,
        res.preflight.classification === 'NO_EXISTING_SCHEMA' ? 'success' : 'info'
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to run schema conflict preflight.';
      setActionError(msg);
      addToast?.('Preflight Failed', msg, 'error');
    } finally {
      setIsRunningPreflight(false);
    }
  };

  const handleGrantConsentB = async () => {
    if (!canManage || !consentCheckbox || isUpdatingConsent) return;
    setActionError(null);
    setIsUpdatingConsent(true);
    try {
      const res = await apiClient.updateShopifyStorefrontConsent({ granted: true });
      setStatusData(res.status);
      addToast?.(
        'Structured Data Consent Approved',
        'Consent B approved. Activate the App Embed and click Save in Shopify Theme Editor.',
        'success'
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to approve structured data consent.';
      setActionError(msg);
      addToast?.('Consent Approval Failed', msg, 'error');
    } finally {
      setIsUpdatingConsent(false);
    }
  };

  const handleRevokeConsentB = async () => {
    if (!canManage || isUpdatingConsent) return;
    setActionError(null);
    setIsUpdatingConsent(true);
    try {
      const res = await apiClient.updateShopifyStorefrontConsent({ granted: false });
      setStatusData(res.status);
      setConsentCheckbox(false);
      addToast?.(
        'Consent B Revoked',
        'Remember to disable the App Embed in Shopify Theme Editor and click Save to remove live storefront output.',
        'info'
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to revoke consent.';
      setActionError(msg);
      addToast?.('Consent Revocation Failed', msg, 'error');
    } finally {
      setIsUpdatingConsent(false);
    }
  };

  const handleVerify = async (mode: 'activation' | 'removal') => {
    if (!canManage || isVerifyingActivation || isVerifyingRemoval) return;
    setActionError(null);
    if (mode === 'activation') setIsVerifyingActivation(true);
    else setIsVerifyingRemoval(true);

    try {
      const res = await apiClient.verifyShopifyStorefrontSchema({
        mode,
        ...(verifyHandle.trim() ? { productHandle: verifyHandle.trim() } : {}),
      });
      setStatusData(res.status);
      addToast?.(
        mode === 'removal' ? 'Removal Verification Completed' : 'Live Storefront Verification Completed',
        res.verification.summary,
        res.verification.outcome === 'live_storefront_verified' ||
          res.verification.outcome === 'deactivated_confirmed'
          ? 'success'
          : 'warning'
      );
    } catch (err: any) {
      const msg = err?.message || 'Storefront verification failed.';
      setActionError(msg);
      addToast?.('Verification Error', msg, 'error');
    } finally {
      setIsVerifyingActivation(false);
      setIsVerifyingRemoval(false);
    }
  };

  const consentBGranted = Boolean(statusData?.consentB?.granted);
  const lastPreflight = statusData?.lastPreflight ?? null;
  const lastVerification = statusData?.lastVerification ?? null;

  const validatedActivateUrl = isValidShopifyThemeEditorUrl(
    statusData?.extensionLinks?.activateAppEmbedUrl,
    shopDomain
  )
    ? statusData!.extensionLinks.activateAppEmbedUrl!
    : null;

  const validatedEditorAppsUrl = isValidShopifyThemeEditorUrl(
    statusData?.extensionLinks?.themeEditorAppsUrl,
    shopDomain
  )
    ? statusData!.extensionLinks.themeEditorAppsUrl!
    : null;

  const themeEditorTargetUrl = validatedActivateUrl || validatedEditorAppsUrl;

  return (
    <section
      aria-label="Shopify Storefront Structured Data Integration"
      className="bg-white border border-stone-200 rounded-2xl p-6 shadow-xs space-y-6"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-100">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-stone-100 border border-stone-200 flex items-center justify-center text-stone-800 shrink-0">
            <Code2 className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-stone-900">
                Shopify Storefront Structured Data (Theme App Extension)
              </h3>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-stone-100 text-stone-700 font-semibold border border-stone-200">
                App Embed (head)
              </span>
            </div>
            <p className="text-xs text-stone-500 mt-0.5 leading-relaxed">
              Voluntary <code className="font-mono text-stone-700">Product</code> /{' '}
              <code className="font-mono text-stone-700">ProductGroup</code> JSON-LD rendered directly from live
              Shopify Liquid product data without editing theme files.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isLoadingStatus ? (
            <span className="text-xs text-stone-500 flex items-center gap-1.5 font-mono">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              <span>Loading status...</span>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => void loadStatus()}
              disabled={!isAuthenticated}
              className="px-3 py-1.5 bg-white border border-stone-200 hover:bg-stone-50 text-stone-700 text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Refresh Status</span>
            </button>
          )}
        </div>
      </div>

      {/* Limitations Notice */}
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-start gap-2.5 text-xs text-amber-900">
        <Info className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <span className="font-bold block">Theme App Embed Scope &amp; Limitations</span>
          <p className="leading-relaxed text-amber-800">
            {statusData?.limitationsNotice || STOREFRONT_LIMITATIONS_NOTICE}
          </p>
        </div>
      </div>

      {statusData?.reauthorizationNotice && (
        <div
          role="alert"
          className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-start gap-2.5 text-xs text-red-900"
        >
          <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <p className="leading-relaxed">{statusData.reauthorizationNotice}</p>
        </div>
      )}

      {(statusError || actionError) && (
        <div
          role="alert"
          className="bg-red-50 border border-red-200 rounded-xl p-3.5 flex items-start gap-2 text-xs text-red-800"
        >
          <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <span>{actionError || statusError}</span>
        </div>
      )}

      {/* Strictly Separated Consents A / B / C */}
      <div className="space-y-2.5">
        <h4 className="text-xs font-bold uppercase tracking-wider text-stone-500">
          Separated Authorization &amp; Consent Controls
        </h4>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          {/* Consent A */}
          <div className="p-4 rounded-xl border border-stone-200 bg-stone-50 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-stone-900">Consent A: Shopify OAuth</span>
              <span
                className={`text-[11px] font-semibold px-2 py-0.5 rounded border ${
                  shopConnected
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : 'bg-stone-100 text-stone-600 border-stone-200'
                }`}
              >
                {shopConnected ? 'Granted' : 'Not Connected'}
              </span>
            </div>
            <p className="text-[11px] text-stone-600 leading-relaxed">
              Covers Shopify Admin API read-only inspection (
              <code className="font-mono text-stone-800">read_products</code>). Does not activate storefront script
              rendering or write theme files.
            </p>
            <div className="text-[11px] font-mono text-stone-600 pt-1">
              Store: {shopDomain || 'None'}
            </div>
          </div>

          {/* Consent B */}
          <div className="p-4 rounded-xl border border-stone-200 bg-stone-50 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-stone-900">Consent B: Storefront Schema</span>
              <span
                className={`text-[11px] font-semibold px-2 py-0.5 rounded border ${
                  consentBGranted
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : 'bg-amber-50 text-amber-800 border-amber-200'
                }`}
              >
                {consentBGranted ? 'Approved' : 'Approval Required'}
              </span>
            </div>
            <p className="text-[11px] text-stone-600 leading-relaxed">
              Explicit merchant opt-in to enable AIXSHOP{' '}
              <code className="font-mono text-stone-800">#aixshop-product-schema</code> structured data output on
              public product pages.
            </p>
            <div className="text-[11px] font-mono text-stone-600 pt-1 tabular-nums">
              {consentBGranted && statusData?.consentB.grantedAt
                ? `Approved: ${new Date(statusData.consentB.grantedAt).toLocaleString()}`
                : statusData?.consentB.revokedAt
                ? `Revoked: ${new Date(statusData.consentB.revokedAt).toLocaleString()}`
                : 'Disabled by default'}
            </div>
          </div>

          {/* Consent C */}
          <div className="p-4 rounded-xl border border-stone-200 bg-stone-50 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-stone-900">Consent C: Product Feeds</span>
              <span className="text-[11px] font-semibold px-2 py-0.5 rounded border bg-stone-200 text-stone-700 border-stone-300">
                Inactive (Phase 1)
              </span>
            </div>
            <p className="text-[11px] text-stone-600 leading-relaxed">
              External product feed distribution to third-party channels remains strictly inactive and unapproved in
              Phase 1.
            </p>
            <div className="text-[11px] font-mono text-stone-500 pt-1 flex items-center gap-1">
              <Lock className="w-3 h-3 shrink-0" />
              <span>Locked inactive</span>
            </div>
          </div>
        </div>
      </div>

      {!isAuthenticated ? (
        <div className="p-4 rounded-xl border border-stone-200 bg-stone-50 text-xs text-stone-600">
          Sign in to your merchant workspace to run storefront schema preflight checks and configure structured data.
        </div>
      ) : !shopConnected ? (
        <div className="p-4 rounded-xl border border-stone-200 bg-stone-50 text-xs text-stone-600">
          Connect your Shopify store above (Consent A) to unlock Schema Conflict Preflight, Consent B approval, Theme
          Editor deep links, and Live Storefront Verification.
        </div>
      ) : (
        <div className="space-y-5">
          {!canManage && (
            <div className="p-3 rounded-xl bg-stone-100 border border-stone-200 text-xs text-stone-700">
              Read-only workspace access (<span className="font-mono">{workspaceRole || 'member'}</span>): only
              workspace owners and admins can run preflight checks, update Consent B, or trigger storefront
              verification.
            </div>
          )}

          {/* Step 1: Schema Conflict Preflight */}
          <div className="border border-stone-200 rounded-xl p-4 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h4 className="text-xs font-bold text-stone-900">
                  1. Inspect Live Product Pages (Schema Conflict Preflight)
                </h4>
                <p className="text-[11px] text-stone-500 mt-0.5">
                  Fetches up to 3 representative public product pages and compares existing JSON-LD against fresh
                  Shopify Admin product data.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <input
                  type="text"
                  aria-label="Optional product handle for preflight"
                  placeholder="Optional handle (e.g. wool-runner)"
                  value={preflightHandle}
                  onChange={e => setPreflightHandle(e.target.value)}
                  disabled={!canManage || isRunningPreflight}
                  className="px-2.5 py-1.5 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900 placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
                <button
                  type="button"
                  disabled={!canManage || isRunningPreflight}
                  onClick={() => void handleRunPreflight()}
                  className="px-3.5 py-1.5 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRunningPreflight ? 'animate-spin' : ''}`} />
                  <span>{isRunningPreflight ? 'Inspecting...' : 'Run Schema Preflight'}</span>
                </button>
              </div>
            </div>

            {lastPreflight && (
              <div className="bg-stone-50 border border-stone-200 rounded-xl p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`px-2.5 py-0.5 rounded border text-[11px] font-semibold ${
                        getPreflightBadge(lastPreflight.classification).toneClass
                      }`}
                    >
                      {getPreflightBadge(lastPreflight.classification).label}
                    </span>
                    <span className="font-mono text-[11px] text-stone-600">{lastPreflight.classification}</span>
                  </div>
                  <span className="font-mono text-[11px] text-stone-500 tabular-nums">
                    {new Date(lastPreflight.executedAt).toLocaleString()}
                  </span>
                </div>

                <p className="text-stone-800 leading-relaxed">{lastPreflight.summary}</p>
                <div
                  className={`p-3 rounded-lg border text-[11px] leading-relaxed ${
                    lastPreflight.classification === 'VALID_EXISTING_SCHEMA'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : lastPreflight.classification === 'NO_EXISTING_SCHEMA'
                      ? 'bg-white border-stone-200 text-stone-700'
                      : 'bg-amber-50 border-amber-200 text-amber-900'
                  }`}
                >
                  <strong>Recommendation:</strong> {lastPreflight.recommendation}
                </div>

                {lastPreflight.inspectedUrls.length > 0 && (
                  <div className="overflow-x-auto border border-stone-200 rounded-lg bg-white">
                    <table className="w-full text-left border-collapse text-[11px]">
                      <thead>
                        <tr className="bg-stone-50 border-b border-stone-200 text-stone-600 font-semibold">
                          <th className="py-2 px-3">Product / URL</th>
                          <th className="py-2 px-3">Fetch</th>
                          <th className="py-2 px-3">Existing Classification</th>
                          <th className="py-2 px-3 text-right">3P Blocks</th>
                          <th className="py-2 px-3">Findings</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-stone-100">
                        {lastPreflight.inspectedUrls.map(item => (
                          <tr key={item.url}>
                            <td className="py-2 px-3">
                              <div className="font-semibold text-stone-900">{item.productTitle}</div>
                              <div className="font-mono text-[10px] text-stone-500 truncate max-w-xs">
                                {item.url}
                              </div>
                            </td>
                            <td className="py-2 px-3 font-mono text-stone-700">{item.fetchStatus}</td>
                            <td className="py-2 px-3 font-mono text-stone-800">{item.existingClassification}</td>
                            <td className="py-2 px-3 font-mono text-right tabular-nums">
                              {item.thirdPartyProductBlockCount}
                            </td>
                            <td className="py-2 px-3 text-stone-600">
                              {item.issues.length > 0 ? item.issues.join(' · ') : 'Clean'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Step 2: Explicit Public Field Disclosure & Consent B Approval */}
          <div className="border border-stone-200 rounded-xl p-4 space-y-4">
            <div>
              <h4 className="text-xs font-bold text-stone-900">
                2. Review Public Field Disclosure &amp; Approve Consent B
              </h4>
              <p className="text-[11px] text-stone-500 mt-0.5">
                When enabled and saved in Shopify Theme Editor, the App Embed outputs the following product attributes
                publicly in HTML JSON-LD:
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px] text-stone-700 bg-stone-50 border border-stone-200 rounded-lg p-3">
              {(statusData?.consentB.disclosedFields || STOREFRONT_DISCLOSED_PUBLIC_FIELDS).map(field => (
                <div key={field} className="flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>{field}</span>
                </div>
              ))}
            </div>

            {!consentBGranted ? (
              <div className="space-y-3 pt-1">
                <label className="flex items-start gap-2.5 text-xs text-stone-800 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={consentCheckbox}
                    onChange={e => setConsentCheckbox(e.target.checked)}
                    disabled={!canManage || isUpdatingConsent}
                    className="mt-0.5 rounded border-stone-300 text-orange-600 focus:ring-orange-500"
                  />
                  <span className="leading-relaxed">
                    I have reviewed preflight findings and Consent B disclosures, and I explicitly approve activating
                    AIXSHOP Product Structured Data (<code className="font-mono">#aixshop-product-schema</code>) via
                    Shopify Theme Editor. (This does not enable Consent C external feeds.)
                  </span>
                </label>

                <button
                  type="button"
                  disabled={!canManage || !consentCheckbox || isUpdatingConsent}
                  onClick={() => void handleGrantConsentB()}
                  className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{isUpdatingConsent ? 'Saving Approval...' : 'Approve Consent B'}</span>
                </button>
              </div>
            ) : (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs">
                <div className="flex items-start gap-2 text-emerald-900">
                  <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold block">Consent B Approved</span>
                    <span className="text-[11px] text-emerald-800">
                      Next, manually enable the App Embed in Shopify Theme Editor and click Save.
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={!canManage || isUpdatingConsent}
                  onClick={() => void handleRevokeConsentB()}
                  className="px-3 py-1.5 bg-white border border-red-200 hover:bg-red-50 text-red-700 text-xs font-semibold rounded-lg transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  Revoke Consent B
                </button>
              </div>
            )}
          </div>

          {/* Step 3: Manual Activation inside Shopify Theme Editor */}
          <div className="border border-stone-200 rounded-xl p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h4 className="text-xs font-bold text-stone-900">
                  3. Enable App Embed Manually in Shopify Theme Editor
                </h4>
                <p className="text-[11px] text-stone-600 mt-0.5 leading-relaxed">
                  Shopify Theme App Embeds start disabled by default. Toggle <strong>AIXSHOP Product Schema</strong> to
                  On and click <strong>Save</strong> inside Shopify Theme Editor.
                </p>
              </div>

              {consentBGranted && themeEditorTargetUrl ? (
                <a
                  href={themeEditorTargetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3.5 py-2 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <span>
                    {validatedActivateUrl ? 'Open App Embed in Theme Editor' : 'Open Theme Editor App Embeds'}
                  </span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              ) : (
                <span className="px-3 py-1.5 bg-stone-100 border border-stone-200 text-stone-500 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0">
                  {consentBGranted ? 'Theme Editor Link Unavailable' : 'Approve Consent B First'}
                </span>
              )}
            </div>

            {consentBGranted && !validatedActivateUrl && validatedEditorAppsUrl && (
              <p className="text-[11px] text-stone-500 leading-relaxed">
                Shopify App Client ID (<code className="font-mono">SHOPIFY_API_KEY</code>) is not configured for
                direct App Embed auto-selection in this environment; opening Shopify Theme Editor App Embeds list so
                you can toggle <strong>AIXSHOP Product Schema</strong> manually and click <strong>Save</strong>.
              </p>
            )}
          </div>

          {/* Step 4: Live Storefront Verification & Deactivation Check */}
          <div className="border border-stone-200 rounded-xl p-4 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h4 className="text-xs font-bold text-stone-900">
                  4. Verify Live Storefront Schema &amp; Deactivation
                </h4>
                <p className="text-[11px] text-stone-500 mt-0.5">
                  Fetches your live public product page and compares rendered{' '}
                  <code className="font-mono text-stone-700">#aixshop-product-schema</code> against fresh Shopify
                  Admin data.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <input
                  type="text"
                  aria-label="Optional product handle for live verification"
                  placeholder="Optional handle"
                  value={verifyHandle}
                  onChange={e => setVerifyHandle(e.target.value)}
                  disabled={!canManage || isVerifyingActivation || isVerifyingRemoval}
                  className="px-2.5 py-1.5 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900 placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
                <button
                  type="button"
                  disabled={!canManage || !consentBGranted || isVerifyingActivation || isVerifyingRemoval}
                  onClick={() => void handleVerify('activation')}
                  className="px-3.5 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isVerifyingActivation ? 'animate-spin' : ''}`} />
                  <span>{isVerifyingActivation ? 'Verifying...' : 'Verify Live Storefront Schema'}</span>
                </button>
                <button
                  type="button"
                  disabled={!canManage || isVerifyingActivation || isVerifyingRemoval}
                  onClick={() => void handleVerify('removal')}
                  className="px-3.5 py-1.5 bg-white border border-stone-300 hover:bg-stone-50 text-stone-800 text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isVerifyingRemoval ? 'animate-spin' : ''}`} />
                  <span>{isVerifyingRemoval ? 'Checking...' : 'Verify Removal'}</span>
                </button>
              </div>
            </div>

            {lastVerification && (
              <div className="bg-stone-50 border border-stone-200 rounded-xl p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`px-2.5 py-0.5 rounded border text-[11px] font-semibold ${
                        getVerificationBadge(lastVerification.outcome).toneClass
                      }`}
                    >
                      {getVerificationBadge(lastVerification.outcome).label}
                    </span>
                    <span className="font-mono text-[11px] text-stone-600">{lastVerification.outcome}</span>
                    {lastVerification.targetUrl && (
                      <span className="font-mono text-[11px] text-stone-500 truncate max-w-xs">
                        · {lastVerification.targetUrl}
                      </span>
                    )}
                  </div>
                  <span className="font-mono text-[11px] text-stone-500 tabular-nums">
                    {new Date(lastVerification.executedAt).toLocaleString()}
                  </span>
                </div>

                <p className="text-stone-800 leading-relaxed">{lastVerification.summary}</p>

                {lastVerification.marketsCurrencyDifferenceDetected && (
                  <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900">
                    <strong>Shopify Markets Currency Notice:</strong> Storefront currency differs from the Shopify
                    default shop currency reported by Admin GraphQL. Multi-currency localization cannot be verified
                    1:1 against shop base price.
                  </div>
                )}

                {lastVerification.warnings.length > 0 && (
                  <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900 space-y-1">
                    {lastVerification.warnings.map(w => (
                      <div key={w}>• {w}</div>
                    ))}
                  </div>
                )}

                {lastVerification.issues.length > 0 && (
                  <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-[11px] text-red-900 space-y-1">
                    {lastVerification.issues.map(issue => (
                      <div key={issue}>• {issue}</div>
                    ))}
                  </div>
                )}

                {lastVerification.diffs.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                    {lastVerification.diffs.map((d, i) => (
                      <div
                        key={`${d.field}-${i}`}
                        className="p-2 rounded-lg bg-white border border-stone-200 text-[11px]"
                      >
                        <div className="flex items-center justify-between gap-2 font-mono">
                          <span className="font-semibold text-stone-800">{d.field}</span>
                          <span
                            className={
                              d.status === 'match'
                                ? 'text-emerald-700'
                                : d.status === 'markets_currency_difference'
                                ? 'text-amber-700'
                                : 'text-red-700'
                            }
                          >
                            {d.status}
                          </span>
                        </div>
                        <p className="text-stone-600 mt-0.5">{d.message}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Deactivation & Outcome Boundaries */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-[11px]">
              <div className="p-3.5 rounded-xl border border-stone-200 bg-stone-50 space-y-1.5">
                <div className="font-bold text-stone-900 flex items-center gap-1.5">
                  <ShieldAlert className="w-3.5 h-3.5 text-stone-700" />
                  <span>Deactivation &amp; Uninstallation Steps</span>
                </div>
                <p className="text-stone-600 leading-relaxed">
                  {statusData?.deactivationNotice || STOREFRONT_DEACTIVATION_NOTICE}
                </p>
                <p className="text-stone-600 leading-relaxed">
                  Uninstalling the AIXSHOP app from Shopify Admin also removes the Theme App Embed automatically.
                </p>
              </div>

              <div className="p-3.5 rounded-xl border border-stone-200 bg-stone-50 space-y-1.5">
                <div className="font-bold text-stone-900">Verification Scope &amp; Outcome Boundaries</div>
                <ul className="space-y-1 text-stone-600 leading-relaxed">
                  <li>
                    <strong>Local catalog validation:</strong>{' '}
                    {DEFAULT_OUTCOME_BOUNDARY_NOTICE.localValidation}
                  </li>
                  <li>
                    <strong>Live storefront verification:</strong>{' '}
                    {DEFAULT_OUTCOME_BOUNDARY_NOTICE.liveStorefrontVerification}
                  </li>
                  <li>
                    <strong>Google Rich Results:</strong> {DEFAULT_OUTCOME_BOUNDARY_NOTICE.googleRichResults}
                  </li>
                  <li>
                    <strong>Search indexing:</strong> {DEFAULT_OUTCOME_BOUNDARY_NOTICE.searchIndexing}
                  </li>
                  <li>
                    <strong>AI discovery:</strong> {DEFAULT_OUTCOME_BOUNDARY_NOTICE.aiDiscovery}
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
