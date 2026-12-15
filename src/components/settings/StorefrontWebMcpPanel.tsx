import React, { useCallback, useEffect, useState } from 'react';
import { Bot, CheckCircle2, ExternalLink, Lock, RefreshCw, ShieldCheck } from 'lucide-react';
import { apiClient, ShopifyStatusResponse } from '../../api/client';
import { WebMcpStatusResponse } from '../../domain/webmcp/types';
import { isValidShopifyThemeEditorUrl } from '../../domain/validation/shopify';

export interface StorefrontWebMcpPanelProps {
  isAuthenticated: boolean;
  workspaceRole?: string;
  shopifyStatus: ShopifyStatusResponse | null;
  addToast?: (title: string, message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

export const StorefrontWebMcpPanel: React.FC<StorefrontWebMcpPanelProps> = ({
  isAuthenticated,
  workspaceRole,
  shopifyStatus,
  addToast,
}) => {
  const [status, setStatus] = useState<WebMcpStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canManage = workspaceRole === 'owner' || workspaceRole === 'admin';
  const isShopifyConnected = Boolean(shopifyStatus?.connected && shopifyStatus?.shopDomain);

  const loadStatus = useCallback(async () => {
    if (!isAuthenticated || typeof apiClient.getWebMcpStatus !== 'function') {
      setStatus(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.getWebMcpStatus();
      setStatus(res);
    } catch (err: any) {
      setError(err?.message || 'Unable to load WebMCP configuration.');
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, shopifyStatus?.connected, shopifyStatus?.shopDomain]);

  const handleToggle = async (field: 'enabled' | 'allowSkuDisclosure', nextValue: boolean) => {
    if (!canManage || typeof apiClient.updateWebMcpSettings !== 'function') return;
    setSaving(true);
    setError(null);
    try {
      const updated = await apiClient.updateWebMcpSettings({
        [field]: nextValue,
      });
      setStatus(updated);
      addToast?.(
        'WebMCP Settings Updated',
        field === 'enabled'
          ? `Read-only WebMCP storefront access is now ${nextValue ? 'enabled' : 'disabled'}.`
          : `Public SKU disclosure in get_product_details is now ${nextValue ? 'enabled' : 'hidden'}.`,
        'success'
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to update WebMCP settings.';
      setError(msg);
      addToast?.('WebMCP Update Failed', msg, 'error');
    } finally {
      setSaving(false);
    }
  };

  const rawEditorUrl = status?.activateAppEmbedUrl || status?.themeEditorAppsUrl || null;
  const safeEditorUrl =
    rawEditorUrl && isValidShopifyThemeEditorUrl(rawEditorUrl) ? rawEditorUrl : null;
  const publicApiOrigin =
    typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';

  return (
    <div className="bg-white border border-stone-200 rounded-2xl p-6 shadow-xs space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-stone-100">
        <div className="flex items-start gap-3">
          <div className="p-2 rounded-xl bg-stone-100 border border-stone-200 text-stone-700 shrink-0">
            <Bot className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm font-bold text-stone-900">
                Storefront WebMCP Tools (Read-Only MVP)
              </h3>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-semibold uppercase">
                Read-Only Catalog
              </span>
            </div>
            <p className="text-xs text-stone-500 mt-0.5">
              Separate Shopify Theme App Embed (<code>aixshop-webmcp</code>) registering imperative{' '}
              <code>document.modelContext</code> read-only tools for browser AI agents without touching your structured data block.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadStatus()}
          disabled={loading || !isAuthenticated}
          className="px-3 py-1.5 bg-white border border-stone-300 hover:border-stone-400 text-xs font-medium text-stone-700 rounded-lg transition-colors inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {!isAuthenticated ? (
        <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200 text-xs text-stone-600">
          Sign in to a workspace to inspect verified storefront origins and manage WebMCP read-only settings.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div className="p-3.5 rounded-xl border border-stone-200 bg-stone-50 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-stone-900 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Verified Storefront Tenant Binding</span>
                </span>
                {isShopifyConnected ? (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-semibold">
                    READY
                  </span>
                ) : (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 font-semibold">
                    SHOPIFY REQUIRED
                  </span>
                )}
              </div>
              <p className="text-[11px] text-stone-600 leading-relaxed">
                {status?.verifiedOrigins?.length
                  ? `Authorized HTTPS origins: ${status.verifiedOrigins.join(', ')}`
                  : 'Connect your Shopify store above to authorize storefront origin verification.'}
              </p>
              {publicApiOrigin && (
                <p className="text-[11px] text-stone-500 font-mono break-all">
                  Embed Public API Base URL: {publicApiOrigin}
                </p>
              )}
            </div>

            <div className="p-3.5 rounded-xl border border-stone-200 bg-stone-50 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-stone-900 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-stone-700" />
                  <span>Exposed Read-Only Tools (Phase 1)</span>
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(status?.tools || [
                  'search_products',
                  'get_product_details',
                  'check_price_availability',
                  'compare_products',
                ]).map((tool) => (
                  <code
                    key={tool}
                    className="text-[11px] px-2 py-0.5 rounded bg-white border border-stone-200 text-stone-800 font-mono"
                  >
                    {tool}
                  </code>
                ))}
              </div>
              <p className="text-[11px] text-stone-500">
                Strict read-only guarantees: cart, checkout, order, customer, and price mutation actions are disabled.
              </p>
            </div>
          </div>

          <div className="space-y-3 pt-1">
            <label className="flex items-start justify-between gap-4 p-3 rounded-xl border border-stone-200 bg-white cursor-pointer">
              <div>
                <div className="text-xs font-semibold text-stone-900">
                  Allow Public WebMCP Read-Only Endpoints
                </div>
                <div className="text-[11px] text-stone-500 mt-0.5">
                  Controls whether your connected storefront may query public active catalog data via WebMCP tools.
                </div>
              </div>
              <input
                type="checkbox"
                checked={status ? status.settings.enabled : true}
                disabled={!canManage || saving}
                onChange={(e) => void handleToggle('enabled', e.target.checked)}
                className="mt-0.5 rounded border-stone-300 text-orange-600 focus:ring-orange-500"
              />
            </label>

            <label className="flex items-start justify-between gap-4 p-3 rounded-xl border border-stone-200 bg-white cursor-pointer">
              <div>
                <div className="text-xs font-semibold text-stone-900">
                  Disclose Variant SKUs in Public Product Details
                </div>
                <div className="text-[11px] text-stone-500 mt-0.5">
                  Off by default. Enable only if you explicitly want <code>get_product_details</code> to include variant SKU codes.
                </div>
              </div>
              <input
                type="checkbox"
                checked={Boolean(status?.settings.allowSkuDisclosure)}
                disabled={!canManage || saving}
                onChange={(e) => void handleToggle('allowSkuDisclosure', e.target.checked)}
                className="mt-0.5 rounded border-stone-300 text-orange-600 focus:ring-orange-500"
              />
            </label>
          </div>

          {error && (
            <p role="alert" className="text-xs text-red-600">
              {error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-stone-100">
            <div className="flex items-center gap-1.5 text-[11px] text-stone-500">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <span>
                Gracefully degrades without errors on browsers without <code>document.modelContext</code>.
              </span>
            </div>

            {safeEditorUrl && (
              <a
                href={safeEditorUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-3 py-1.5 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5"
              >
                <span>Open Shopify Theme Editor</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
          </div>
        </>
      )}
    </div>
  );
};
