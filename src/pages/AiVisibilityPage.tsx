import React, { useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { apiClient } from '../api/client';
import {
  VisibilityObservationHistoryRecord,
  VisibilitySummary,
} from '../domain/monitoring/aiVisibilityTypes';
import { VisibilityTrendAnalytics } from '../domain/monitoring/visibilityAnalytics';
import { UploadCloud, AlertCircle, BarChart3, PlusCircle, ExternalLink, Info } from 'lucide-react';

const SAMPLE_CSV_TEMPLATE = `date,platform,brand_mentions,product_mentions,website_clicks,topic,citation_url,position,context
2026-11-01,ChatGPT Search,14,29,11,ceramic coffee pour over,https://example.com/products/pour-over,2,"Cited ceramic dripper guide"
2026-11-02,Perplexity Shopping,9,18,7,linen kitchen apron,https://example.com/products/linen-apron,1,"Featured in kitchenware comparison"`;

export const AiVisibilityPage: React.FC = () => {
  const { addToast } = useApp();
  const { isAuthenticated, openAuthModal } = useAuth();

  const [summary, setSummary] = useState<VisibilitySummary | null>(null);
  const [analytics, setAnalytics] = useState<VisibilityTrendAnalytics | null>(null);
  const [history, setHistory] = useState<VisibilityObservationHistoryRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [recordingManual, setRecordingManual] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [csvInput, setCsvInput] = useState('');
  const [filename, setFilename] = useState('merchant_visibility_export.csv');
  const [showUploadForm, setShowUploadForm] = useState(false);
  const [showManualForm, setShowManualForm] = useState(false);

  const [manualDate, setManualDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [manualPlatform, setManualPlatform] = useState('ChatGPT Search');
  const [manualTopic, setManualTopic] = useState('');
  const [manualBrandMentions, setManualBrandMentions] = useState('1');
  const [manualProductMentions, setManualProductMentions] = useState('1');
  const [manualClicks, setManualClicks] = useState('0');
  const [manualCitationUrl, setManualCitationUrl] = useState('');
  const [manualRank, setManualRank] = useState('');
  const [manualContext, setManualContext] = useState('');

  const loadSummary = React.useCallback(async () => {
    if (!isAuthenticated) {
      setSummary({
        connected: false,
        status: 'DATA_SOURCE_NOT_CONNECTED',
        message: 'DATA SOURCE NOT CONNECTED - Sign in and upload verified merchant analytics CSV exports.',
        totalBrandMentions: 0,
        totalProductMentions: 0,
        totalWebsiteClicks: 0,
        platforms: [],
        recentObservations: [],
        imports: [],
      });
      setAnalytics(null);
      setHistory([]);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.getVisibilityAnalytics();
      setSummary(res.summary);
      setAnalytics(res.analytics);
      setHistory(res.history || []);
    } catch (err: any) {
      setError(err.message || 'Failed to load visibility summary');
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary]);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFilename(file.name);
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = typeof ev.target?.result === 'string' ? ev.target.result : '';
      setCsvInput(text);
    };
    reader.readAsText(file);
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthenticated) {
      openAuthModal('login');
      return;
    }
    if (!csvInput.trim()) {
      addToast('Missing CSV Data', 'Please select or paste CSV analytics rows first.', 'warning');
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const res = await apiClient.uploadVisibilityCsv(csvInput, filename);
      setShowUploadForm(false);
      setCsvInput('');
      await loadSummary();
      addToast(
        'Analytics Imported',
        `Imported ${res.import?.rowCount || 0} deduplicated observation rows.`,
        'success'
      );
    } catch (err: any) {
      setError(err.message || 'Failed to import CSV analytics');
      addToast('Import Failed', err.message || 'Invalid CSV analytics format.', 'error');
    } finally {
      setUploading(false);
    }
  };

  const handleRecordManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthenticated) {
      openAuthModal('login');
      return;
    }
    setRecordingManual(true);
    setError(null);
    try {
      const res = await apiClient.recordVisibilityObservation({
        observationDate: manualDate,
        platform: manualPlatform,
        discoveryTopic: manualTopic,
        brandMentions: Number(manualBrandMentions) || 0,
        productMentions: Number(manualProductMentions) || 0,
        websiteClicks: Number(manualClicks) || 0,
        citationUrl: manualCitationUrl.trim() || undefined,
        positionRank: manualRank.trim() ? Number(manualRank) : null,
        mentionContext: manualContext.trim() || undefined,
      });
      setSummary(res.summary);
      setAnalytics(res.analytics);
      setHistory(res.history || []);
      setShowManualForm(false);
      setManualTopic('');
      setManualCitationUrl('');
      setManualContext('');
      addToast('Observation Recorded', 'Manual AI visibility observation persisted and indexed.', 'success');
    } catch (err: any) {
      setError(err.message || 'Failed to record manual observation');
      addToast('Record Failed', err.message || 'Could not save manual observation.', 'error');
    } finally {
      setRecordingManual(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-200">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-stone-950">
            AI Visibility Monitoring
          </h1>
          <p className="text-xs text-stone-500 mt-1">
            Evidence-backed tracking of verified merchant AI referral and citation analytics. No synthetic or simulated visibility metrics are generated.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            onClick={() => setShowManualForm((v) => !v)}
            className="px-3.5 py-2 border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 text-xs font-semibold rounded-lg flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <PlusCircle className="w-3.5 h-3.5" />
            <span>{showManualForm ? 'Close Manual Entry' : 'Record Observation'}</span>
          </button>
          <button
            onClick={() => setShowUploadForm((v) => !v)}
            className="px-4 py-2 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <UploadCloud className="w-3.5 h-3.5" />
            <span>{showUploadForm ? 'Close Import Panel' : 'Import Analytics CSV'}</span>
          </button>
        </div>
      </div>

      {analytics && (
        <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 flex items-start gap-2">
          <Info className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <span>
            <strong className="font-mono uppercase mr-1.5">Automated Monitor: {analytics.externalMonitorStatus}</strong>
            {analytics.externalMonitorNotice}
          </span>
        </div>
      )}

      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {showUploadForm && (
        <form onSubmit={handleUpload} className="bg-white border border-stone-200 rounded-xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-stone-900">Upload Verified Merchant Analytics CSV</h2>
              <p className="text-xs text-stone-500">
                Required columns: <code className="font-mono">date</code> (strict YYYY-MM-DD) and <code className="font-mono">platform</code> (e.g. ChatGPT Search, Perplexity Shopping). Integers must be non-negative; malformed rows fail atomically without defaults.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCsvInput(SAMPLE_CSV_TEMPLATE)}
              className="text-xs font-medium text-orange-700 hover:text-orange-800 whitespace-nowrap cursor-pointer"
            >
              Load CSV Column Example
            </button>
          </div>

          <div className="flex flex-col sm:flex-row gap-3 items-start sm:items-center">
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={handleFileSelect}
              className="text-xs text-stone-700 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-stone-300 file:text-xs file:font-semibold file:bg-stone-50 file:text-stone-800 hover:file:bg-stone-100"
            />
            <input
              type="text"
              value={filename}
              onChange={(e) => setFilename(e.target.value)}
              placeholder="Import filename label"
              className="px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-800"
            />
          </div>

          <textarea
            rows={5}
            value={csvInput}
            onChange={(e) => setCsvInput(e.target.value)}
            placeholder="Paste CSV content here..."
            className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
          />

          <div className="flex justify-end gap-2">
            <button
              type="submit"
              disabled={uploading}
              className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold rounded-lg disabled:opacity-50 cursor-pointer"
            >
              {uploading ? 'Importing...' : 'Ingest & Deduplicate CSV'}
            </button>
          </div>
        </form>
      )}

      {showManualForm && (
        <form onSubmit={handleRecordManual} className="bg-white border border-stone-200 rounded-xl p-5 space-y-4">
          <div>
            <h2 className="text-sm font-bold text-stone-900">Record Verified Manual AI Observation</h2>
            <p className="text-xs text-stone-500">
              Log a specific observed citation, prompt/query, position rank, and excerpt from an AI shopping interface.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Observation Date</label>
              <input type="date" value={manualDate} onChange={(e) => setManualDate(e.target.value)} className="w-full px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg font-mono" required />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">AI Platform</label>
              <select value={manualPlatform} onChange={(e) => setManualPlatform(e.target.value)} className="w-full px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg">
                <option value="ChatGPT Search">ChatGPT Search</option>
                <option value="Perplexity Shopping">Perplexity Shopping</option>
                <option value="Google AI Overviews">Google AI Overviews</option>
                <option value="Google Gemini">Google Gemini</option>
                <option value="Claude">Claude</option>
                <option value="Microsoft Copilot">Microsoft Copilot</option>
              </select>
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Prompt / Discovery Topic</label>
              <input type="text" value={manualTopic} onChange={(e) => setManualTopic(e.target.value)} placeholder="e.g. ceramic pour over" className="w-full px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg" />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Brand Mentions</label>
              <input type="number" min={0} value={manualBrandMentions} onChange={(e) => setManualBrandMentions(e.target.value)} className="w-full px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg font-mono" />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Product Mentions</label>
              <input type="number" min={0} value={manualProductMentions} onChange={(e) => setManualProductMentions(e.target.value)} className="w-full px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg font-mono" />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Website Clicks</label>
              <input type="number" min={0} value={manualClicks} onChange={(e) => setManualClicks(e.target.value)} className="w-full px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg font-mono" />
            </div>
            <div className="sm:col-span-2">
              <label className="block font-semibold text-stone-700 mb-1">Citation URL (Optional)</label>
              <input type="url" value={manualCitationUrl} onChange={(e) => setManualCitationUrl(e.target.value)} placeholder="https://example.com/products/item" className="w-full px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg font-mono" />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Position Rank (Optional)</label>
              <input type="number" min={1} max={1000} value={manualRank} onChange={(e) => setManualRank(e.target.value)} placeholder="e.g. 2" className="w-full px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg font-mono" />
            </div>
          </div>
          <div className="text-xs">
            <label className="block font-semibold text-stone-700 mb-1">Observed Mention Excerpt / Context</label>
            <input type="text" value={manualContext} onChange={(e) => setManualContext(e.target.value)} placeholder="Brief observed citation snippet..." className="w-full px-3 py-1.5 bg-stone-50 border border-stone-300 rounded-lg" />
          </div>
          <div className="flex justify-end">
            <button type="submit" disabled={recordingManual} className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold rounded-lg disabled:opacity-50 cursor-pointer">
              {recordingManual ? 'Saving...' : 'Save Manual Observation'}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="h-48 bg-white border border-stone-200 rounded-xl animate-pulse" />
      ) : summary && !summary.connected ? (
        <div className="bg-white border border-stone-200 rounded-xl p-10 text-center space-y-3">
          <BarChart3 className="w-8 h-8 text-stone-400 mx-auto" />
          <div className="text-xs font-mono font-semibold text-stone-600 uppercase tracking-wide">
            {summary.status.replace(/_/g, ' ')}
          </div>
          <h2 className="text-base font-bold text-stone-900">No Verified AI Visibility Data Connected</h2>
          <p className="text-xs text-stone-500 max-w-md mx-auto leading-relaxed">
            {summary.message}. AIXSHOP does not fabricate AI search rankings or synthetic mention counts. Upload verified analytics exports from your search or referral telemetry to populate this view.
          </p>
          <div className="pt-2">
            <button
              onClick={() => (isAuthenticated ? setShowUploadForm(true) : openAuthModal('login'))}
              className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold rounded-lg cursor-pointer"
            >
              {isAuthenticated ? 'Import Analytics CSV' : 'Sign In to Import Data'}
            </button>
          </div>
        </div>
      ) : summary ? (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="bg-white border border-stone-200 rounded-xl p-4">
              <span className="text-xs font-medium text-stone-500 block">Brand Mentions</span>
              <span className="text-2xl font-bold font-mono tabular-nums text-stone-950 mt-1 block">
                {summary.totalBrandMentions}
              </span>
            </div>
            <div className="bg-white border border-stone-200 rounded-xl p-4">
              <span className="text-xs font-medium text-stone-500 block">Product Citations</span>
              <span className="text-2xl font-bold font-mono tabular-nums text-stone-950 mt-1 block">
                {summary.totalProductMentions}
              </span>
            </div>
            <div className="bg-white border border-stone-200 rounded-xl p-4">
              <span className="text-xs font-medium text-stone-500 block">Verified Website Clicks</span>
              <span className="text-2xl font-bold font-mono tabular-nums text-stone-950 mt-1 block">
                {summary.totalWebsiteClicks}
              </span>
            </div>
          </div>

          {/* Platform Breakdown */}
          {summary.platforms.length > 0 && (
            <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-stone-200">
                <h2 className="text-xs font-bold text-stone-900">Platform Breakdown</h2>
              </div>
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-stone-200 bg-stone-50 text-stone-600 font-semibold">
                    <th className="py-2.5 px-4">Platform</th>
                    <th className="py-2.5 px-4 text-right">Total Mentions</th>
                    <th className="py-2.5 px-4 text-right">Website Clicks</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 font-mono tabular-nums">
                  {summary.platforms.map((p) => (
                    <tr key={p.platform}>
                      <td className="py-2.5 px-4 font-sans font-medium text-stone-900">{p.platform}</td>
                      <td className="py-2.5 px-4 text-right">{p.mentions}</td>
                      <td className="py-2.5 px-4 text-right">{p.clicks}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Observations Table */}
          <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-stone-200 flex items-center justify-between">
              <h2 className="text-xs font-bold text-stone-900">Recent Verified Observations</h2>
              <span className="text-xs font-mono text-stone-500">
                {summary.imports.length} import batch(es)
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-stone-200 bg-stone-50 text-stone-600 font-semibold">
                    <th className="py-2.5 px-4">Date</th>
                    <th className="py-2.5 px-4">Platform</th>
                    <th className="py-2.5 px-4">Prompt / Topic &amp; Citation</th>
                    <th className="py-2.5 px-4 text-right">Rank</th>
                    <th className="py-2.5 px-4 text-right">Brand</th>
                    <th className="py-2.5 px-4 text-right">Product</th>
                    <th className="py-2.5 px-4 text-right">Clicks</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {summary.recentObservations.map((obs) => (
                    <tr key={obs.id} className="hover:bg-stone-50/70">
                      <td className="py-2.5 px-4 font-mono tabular-nums text-stone-700">{obs.observationDate}</td>
                      <td className="py-2.5 px-4 font-medium text-stone-900">{obs.platform}</td>
                      <td className="py-2.5 px-4 text-stone-600">
                        <div>{obs.discoveryTopic || '—'}</div>
                        {obs.citationUrl && (
                          <a href={obs.citationUrl} target="_blank" rel="noopener noreferrer" className="text-[11px] font-mono text-orange-700 inline-flex items-center gap-1 hover:underline">
                            <span>{obs.citationUrl}</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                        {obs.mentionContext && (
                          <div className="text-[11px] text-stone-500 italic">{obs.mentionContext}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{obs.positionRank ?? '—'}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{obs.brandMentions}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{obs.productMentions}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{obs.websiteClicks}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Analytics: Daily Trend Delta, Tracked Prompts, Cited Sources & Audit History */}
          {analytics && analytics.hasData && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white border border-stone-200 rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between border-b border-stone-100 pb-2">
                  <h2 className="text-xs font-bold text-stone-900">Tracked Prompts &amp; Queries</h2>
                  <span className="text-[11px] font-mono text-stone-500">
                    7d Delta: {analytics.mentionDeltaRecentVsPrior.delta >= 0 ? '+' : ''}
                    {analytics.mentionDeltaRecentVsPrior.delta} mentions
                  </span>
                </div>
                {analytics.trackedPrompts.length === 0 ? (
                  <p className="text-xs text-stone-500">No topic/prompt labels provided yet.</p>
                ) : (
                  <div className="space-y-2 text-xs">
                    {analytics.trackedPrompts.slice(0, 8).map((tp) => (
                      <div key={tp.promptOrTopic} className="p-2.5 bg-stone-50 rounded-lg border border-stone-200/80 flex items-center justify-between gap-2">
                        <div>
                          <div className="font-semibold text-stone-900">{tp.promptOrTopic}</div>
                          <div className="text-[11px] text-stone-500 font-mono">
                            {tp.platforms.join(', ')} · Best Rank: {tp.bestPositionRank ?? '—'}
                          </div>
                        </div>
                        <div className="text-right font-mono text-[11px] text-stone-700">
                          {tp.brandMentions + tp.productMentions} mentions · {tp.websiteClicks} clicks
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="bg-white border border-stone-200 rounded-xl p-4 space-y-3">
                <h2 className="text-xs font-bold text-stone-900 border-b border-stone-100 pb-2">
                  Cited Source URLs &amp; Audit History ({history.length})
                </h2>
                {analytics.citedSources.length > 0 && (
                  <div className="space-y-1.5 text-xs">
                    {analytics.citedSources.slice(0, 6).map((cs) => (
                      <div key={cs.citationUrl} className="p-2 bg-stone-50 rounded-lg border border-stone-200/80 flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] text-stone-800 truncate">{cs.citationUrl}</span>
                        <span className="font-mono text-[11px] text-stone-600 shrink-0">{cs.mentionCount} mentions</span>
                      </div>
                    ))}
                  </div>
                )}
                {history.length > 0 && (
                  <div className="pt-2 border-t border-stone-100 space-y-1 text-[11px] font-mono text-stone-600">
                    {history.slice(0, 5).map((h) => (
                      <div key={h.id} className="flex items-center justify-between gap-2">
                        <span>{h.eventType}: {h.observationDate} · {h.platform}</span>
                        <span>{new Date(h.createdAt).toLocaleDateString()}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
};
