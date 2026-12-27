import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Eye,
  FileSearch,
  Filter,
  History,
  Info,
  Layers,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  apiClient,
  type HydratedBeforeAfterEvidence,
  type ReportEntitlement,
  type RiskIssueDetailApiResponse,
  type RiskIssueListItem,
  type RiskIssueSummaryCounts,
} from '../api/client';
import { ReportPaywallBanner } from '../components/billing/ReportPaywallBanner';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import {
  formatRiskIssueTypeLabel,
  formatRiskStatusLabel,
  RISK_ISSUE_SEVERITIES,
  RISK_ISSUE_STATUSES,
  RISK_ISSUE_TYPES,
} from '../domain/protection/riskStatusTransitions';
import type { RecoveryVerificationEvidence } from '../domain/protection/recoveryTypes';
import type { RiskIssueStatus, RiskIssueType } from '../domain/protection/riskTypes';
import type { FindingSeverity } from '../types';

const PAGE_SIZE = 25;

type SortField = 'priority_score' | 'detected_at' | 'updated_at';
type SortOrder = 'asc' | 'desc';

function getSeverityBadgeClass(severity: FindingSeverity): string {
  switch (severity) {
    case 'critical':
      return 'bg-rose-50 text-rose-800 border-rose-200';
    case 'high':
      return 'bg-orange-50 text-orange-800 border-orange-200';
    case 'medium':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'low':
    default:
      return 'bg-stone-100 text-stone-700 border-stone-200';
  }
}

function getStatusBadgeClass(status: RiskIssueStatus): string {
  switch (status) {
    case 'open':
      return 'bg-rose-50 text-rose-800 border-rose-200';
    case 'acknowledged':
      return 'bg-sky-50 text-sky-800 border-sky-200';
    case 'in_progress':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'verification_failed':
      return 'bg-orange-50 text-orange-900 border-orange-300';
    case 'resolved':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'reopened':
      return 'bg-purple-50 text-purple-800 border-purple-200';
    default:
      return 'bg-stone-100 text-stone-700 border-stone-200';
  }
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatJsonValue(value: unknown, availability?: string): string {
  if (availability && availability !== 'available' && (value === null || value === undefined)) {
    return `[${availability}]`;
  }
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value || '(empty string)';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function isSafeHttpUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function getTransitionButtonLabel(status: RiskIssueStatus): string {
  switch (status) {
    case 'acknowledged':
      return 'Acknowledge';
    case 'in_progress':
      return 'Start Progress';
    case 'verification_failed':
      return 'Mark Verification Failed';
    case 'resolved':
      return 'Resolve Risk';
    case 'reopened':
      return 'Reopen Risk';
    default:
      return formatRiskStatusLabel(status);
  }
}

function getTransitionButtonClass(status: RiskIssueStatus): string {
  switch (status) {
    case 'resolved':
      return 'bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-600';
    case 'acknowledged':
      return 'bg-stone-900 hover:bg-stone-800 text-white border-stone-900';
    case 'reopened':
      return 'bg-amber-600 hover:bg-amber-700 text-white border-amber-600';
    case 'verification_failed':
      return 'bg-rose-50 hover:bg-rose-100 text-rose-800 border-rose-200';
    default:
      return 'bg-white hover:bg-stone-50 text-stone-800 border-stone-300';
  }
}

interface PendingTransitionState {
  targetStatus: RiskIssueStatus;
  note: string;
  verificationSummary: string;
  verificationOutcome: RecoveryVerificationEvidence['verificationOutcome'];
  beforeEvidenceRef: string;
  afterEvidenceRef: string;
}

export const RiskManagementPage: React.FC = () => {
  const { isAuthenticated, activeWorkspace, openAuthModal } = useAuth();
  const {
    products,
    viewProductDetail,
    navigateTo,
    reportEntitlement: contextEntitlement,
    preliminarySummary,
    addToast,
  } = useApp();

  const workspaceRole = activeWorkspace?.role || 'viewer';
  const canMutate = workspaceRole === 'owner' || workspaceRole === 'admin' || workspaceRole === 'member';

  // Filters & sorting
  const [statusFilter, setStatusFilter] = useState<'' | RiskIssueStatus>('');
  const [severityFilter, setSeverityFilter] = useState<'' | FindingSeverity>('');
  const [typeFilter, setTypeFilter] = useState<'' | RiskIssueType>('');
  const [productIdInput, setProductIdInput] = useState<string>('');
  const [appliedProductId, setAppliedProductId] = useState<string>('');
  const [sortBy, setSortBy] = useState<SortField>('priority_score');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');
  const [offset, setOffset] = useState<number>(0);

  // Server data states
  const [items, setItems] = useState<RiskIssueListItem[]>([]);
  const [summary, setSummary] = useState<RiskIssueSummaryCounts | null>(null);
  const [total, setTotal] = useState<number>(0);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lockedEntitlement, setLockedEntitlement] = useState<ReportEntitlement | null>(null);

  // Detail modal states
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RiskIssueDetailApiResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Mutation confirmation states
  const [pendingTransition, setPendingTransition] = useState<PendingTransitionState | null>(null);
  const [mutationSubmitting, setMutationSubmitting] = useState<boolean>(false);
  const [mutationError, setMutationError] = useState<string | null>(null);

  const effectiveLockedEntitlement =
    lockedEntitlement ||
    (contextEntitlement && !contextEntitlement.hasFullReportAccess ? contextEntitlement : null);

  const fetchRisks = useCallback(async () => {
    if (!isAuthenticated) {
      setItems([]);
      setSummary(null);
      setTotal(0);
      setHasMore(false);
      setErrorMessage(null);
      setLockedEntitlement(null);
      return;
    }

    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await apiClient.listRiskIssues({
        limit: PAGE_SIZE,
        offset,
        status: statusFilter || undefined,
        severity: severityFilter || undefined,
        issueType: typeFilter || undefined,
        productId: appliedProductId || undefined,
        sortBy,
        sortOrder,
      });
      setItems(res.items);
      setTotal(res.total);
      setHasMore(res.hasMore);
      setSummary(res.summary);
      setLockedEntitlement(null);
    } catch (err: any) {
      const code = err?.code || '';
      if (err?.status === 403 && code === 'REPORT_PAYMENT_REQUIRED') {
        const ent: ReportEntitlement = err?.reportEntitlement || contextEntitlement || {
          hasFullReportAccess: false,
          accessLevel: 'preliminary',
          activeTier: 'Free Audit',
          subscriptionStatus: 'inactive',
          reasonCode: 'FREE_AUDIT_PRELIMINARY_ONLY',
          reasonMessage: err?.message || 'An active paid plan is required to access Risk Management.',
          upgradeRequired: true,
        };
        setLockedEntitlement(ent);
        setItems([]);
        setSummary(null);
        setTotal(0);
        setHasMore(false);
        setErrorMessage(null);
      } else {
        setErrorMessage(err?.message || 'Unable to load risk issues.');
      }
    } finally {
      setLoading(false);
    }
  }, [
    isAuthenticated,
    offset,
    statusFilter,
    severityFilter,
    typeFilter,
    appliedProductId,
    sortBy,
    sortOrder,
    contextEntitlement,
  ]);

  useEffect(() => {
    fetchRisks();
  }, [fetchRisks, activeWorkspace?.id]);

  const fetchIssueDetail = useCallback(async (issueId: string) => {
    setDetailLoading(true);
    setDetailError(null);
    try {
      const res = await apiClient.getRiskIssueDetail(issueId);
      setDetail(res);
    } catch (err: any) {
      setDetail(null);
      setDetailError(err?.message || 'Unable to load risk issue details.');
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const handleOpenDetail = (issueId: string) => {
    setSelectedIssueId(issueId);
    setPendingTransition(null);
    setMutationError(null);
    fetchIssueDetail(issueId);
  };

  const handleCloseDetail = () => {
    if (mutationSubmitting) return;
    setSelectedIssueId(null);
    setDetail(null);
    setDetailError(null);
    setPendingTransition(null);
    setMutationError(null);
  };

  const handleStartTransition = (targetStatus: RiskIssueStatus) => {
    setMutationError(null);
    setPendingTransition({
      targetStatus,
      note: '',
      verificationSummary: '',
      verificationOutcome: 'verified_match',
      beforeEvidenceRef: detail?.beforeAfterEvidence[0]?.changeEventId || '',
      afterEvidenceRef: detail?.snapshots[detail.snapshots.length - 1]?.id || '',
    });
  };

  const handleConfirmTransition = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !pendingTransition || mutationSubmitting) return;

    if (pendingTransition.targetStatus === 'resolved' && !pendingTransition.verificationSummary.trim()) {
      setMutationError('Verification evidence summary is required before resolving a risk issue.');
      return;
    }

    setMutationSubmitting(true);
    setMutationError(null);

    try {
      const expectedStatus = detail.issue.status;
      if (pendingTransition.targetStatus === 'acknowledged') {
        await apiClient.acknowledgeRiskIssue(detail.issue.id, {
          expectedStatus,
          note: pendingTransition.note.trim() || undefined,
        });
      } else if (pendingTransition.targetStatus === 'resolved') {
        await apiClient.resolveRiskIssue(detail.issue.id, {
          expectedStatus,
          note: pendingTransition.note.trim() || undefined,
          verificationEvidence: {
            summary: pendingTransition.verificationSummary.trim(),
            verificationOutcome: pendingTransition.verificationOutcome,
            beforeEvidenceRef: pendingTransition.beforeEvidenceRef.trim() || null,
            afterEvidenceRef: pendingTransition.afterEvidenceRef.trim() || null,
          },
        });
      } else {
        await apiClient.updateRiskIssueStatus(detail.issue.id, {
          status: pendingTransition.targetStatus,
          expectedStatus,
          note: pendingTransition.note.trim() || undefined,
        });
      }

      addToast(
        'Risk Status Updated',
        `Risk issue updated to ${formatRiskStatusLabel(pendingTransition.targetStatus)}.`,
        'success'
      );
      setPendingTransition(null);
      await Promise.all([fetchIssueDetail(detail.issue.id), fetchRisks()]);
    } catch (err: any) {
      setMutationError(err?.message || 'Failed to update risk issue status.');
    } finally {
      setMutationSubmitting(false);
    }
  };

  const handleApplyProductFilter = (e: React.FormEvent) => {
    e.preventDefault();
    setOffset(0);
    setAppliedProductId(productIdInput.trim());
  };

  const handleClearFilters = () => {
    setStatusFilter('');
    setSeverityFilter('');
    setTypeFilter('');
    setProductIdInput('');
    setAppliedProductId('');
    setSortBy('priority_score');
    setSortOrder('desc');
    setOffset(0);
  };

  const hasActiveFilters = Boolean(
    statusFilter || severityFilter || typeFilter || appliedProductId || sortBy !== 'priority_score' || sortOrder !== 'desc'
  );

  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + items.length, total);
  const canNavigateToProduct = (productId: string | null) =>
    Boolean(productId && products.some((p) => p.id === productId));

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-200">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-stone-950 flex items-center gap-2.5">
            <ShieldAlert className="w-6 h-6 text-orange-600 shrink-0" />
            <span>Commerce Risk Management</span>
          </h1>
          <p className="text-xs text-stone-500 mt-1">
            Review, prioritize, inspect before/after evidence, and track resolution for detected commerce risks.
          </p>
        </div>

        {isAuthenticated && !effectiveLockedEntitlement && (
          <button
            type="button"
            onClick={fetchRisks}
            disabled={loading}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-xs font-semibold text-stone-800 transition-colors disabled:opacity-50 min-h-[40px] cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        )}
      </div>

      {/* Unauthenticated Gate */}
      {!isAuthenticated ? (
        <div className="bg-white border border-stone-200 rounded-2xl p-10 sm:p-12 text-center shadow-xs space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-orange-50 border border-orange-200 flex items-center justify-center mx-auto text-orange-600">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <div className="space-y-1.5 max-w-md mx-auto">
            <h2 className="text-base font-bold text-stone-900">Sign In to Manage Commerce Risks</h2>
            <p className="text-xs text-stone-600 leading-relaxed">
              Risk detection records, before/after catalog evidence, and resolution workflows are isolated inside your authenticated workspace.
            </p>
          </div>
          <button
            type="button"
            onClick={() => openAuthModal('login')}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer"
          >
            <span>Sign In</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      ) : effectiveLockedEntitlement ? (
        <>
          <ReportPaywallBanner
            entitlement={effectiveLockedEntitlement}
            preliminarySummary={preliminarySummary}
            contextLabel="Commerce Risk Management issues, priority scores, and before/after evidence require an active paid subscription."
            onUpgrade={() => navigateTo('settings', 'subscription')}
          />
          <div className="bg-white border border-stone-200 rounded-2xl p-10 text-center shadow-xs">
            <ShieldAlert className="w-10 h-10 text-amber-500 mx-auto mb-3" />
            <h3 className="text-base font-bold text-stone-900">Risk Monitor Locked</h3>
            <p className="text-xs text-stone-500 mt-1 max-w-md mx-auto">
              Upgrade your workspace plan to inspect active risks, review change evidence, and manage status transitions.
            </p>
          </div>
        </>
      ) : (
        <>
          {/* D5. Risk Overview KPI Cards — Strictly from API summary */}
          <section aria-label="Risk Overview Summary" className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <button
              type="button"
              onClick={() => {
                setSeverityFilter('');
                setStatusFilter('');
                setOffset(0);
              }}
              className="text-left bg-white border border-stone-200 hover:border-stone-300 rounded-2xl p-4 shadow-xs transition-colors cursor-pointer"
            >
              <p className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">Total Active Risks</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-stone-950 mt-1.5" data-testid="kpi-total-active">
                {summary ? summary.totalActive : '—'}
              </p>
              <p className="text-[11px] text-stone-400 mt-1">All non-resolved issues</p>
            </button>

            <button
              type="button"
              onClick={() => {
                setSeverityFilter('critical');
                setStatusFilter('');
                setOffset(0);
              }}
              className={`text-left bg-white border rounded-2xl p-4 shadow-xs transition-colors cursor-pointer ${
                severityFilter === 'critical' ? 'border-rose-400 ring-1 ring-rose-200' : 'border-stone-200 hover:border-rose-300'
              }`}
            >
              <p className="text-[11px] font-semibold uppercase tracking-wider text-rose-700">Critical Risks</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-rose-700 mt-1.5" data-testid="kpi-critical">
                {summary ? summary.criticalActive : '—'}
              </p>
              <p className="text-[11px] text-stone-400 mt-1">Active critical severity</p>
            </button>

            <button
              type="button"
              onClick={() => {
                setSeverityFilter('high');
                setStatusFilter('');
                setOffset(0);
              }}
              className={`text-left bg-white border rounded-2xl p-4 shadow-xs transition-colors cursor-pointer ${
                severityFilter === 'high' ? 'border-orange-400 ring-1 ring-orange-200' : 'border-stone-200 hover:border-orange-300'
              }`}
            >
              <p className="text-[11px] font-semibold uppercase tracking-wider text-orange-700">High Risks</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-orange-700 mt-1.5" data-testid="kpi-high">
                {summary ? summary.highActive : '—'}
              </p>
              <p className="text-[11px] text-stone-400 mt-1">Active high severity</p>
            </button>

            <button
              type="button"
              onClick={() => {
                setSeverityFilter('medium');
                setStatusFilter('');
                setOffset(0);
              }}
              className={`text-left bg-white border rounded-2xl p-4 shadow-xs transition-colors cursor-pointer ${
                severityFilter === 'medium' ? 'border-amber-400 ring-1 ring-amber-200' : 'border-stone-200 hover:border-amber-300'
              }`}
            >
              <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-700">Medium Risks</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-amber-700 mt-1.5" data-testid="kpi-medium">
                {summary ? summary.mediumActive : '—'}
              </p>
              <p className="text-[11px] text-stone-400 mt-1">Active medium severity</p>
            </button>

            <button
              type="button"
              onClick={() => {
                setStatusFilter('resolved');
                setSeverityFilter('');
                setOffset(0);
              }}
              className={`text-left bg-white border rounded-2xl p-4 shadow-xs transition-colors cursor-pointer col-span-2 sm:col-span-1 ${
                statusFilter === 'resolved' ? 'border-emerald-400 ring-1 ring-emerald-200' : 'border-stone-200 hover:border-emerald-300'
              }`}
            >
              <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700">Resolved Risks</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1.5" data-testid="kpi-resolved">
                {summary ? summary.resolvedCount : '—'}
              </p>
              <p className="text-[11px] text-stone-400 mt-1">Verified resolved</p>
            </button>
          </section>

          {/* Filter & Sort Toolbar */}
          <section className="bg-white border border-stone-200 rounded-2xl p-4 shadow-xs space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-stone-900">
                <Filter className="w-3.5 h-3.5 text-orange-600" />
                <span>Filter &amp; Sort</span>
              </div>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={handleClearFilters}
                  className="text-xs font-medium text-orange-700 hover:text-orange-800 cursor-pointer"
                >
                  Clear filters
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
              <div>
                <label htmlFor="risk-filter-status" className="block text-[11px] font-medium text-stone-500 mb-1">
                  Status
                </label>
                <select
                  id="risk-filter-status"
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value as '' | RiskIssueStatus);
                    setOffset(0);
                  }}
                  className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-2 text-xs text-stone-800 focus:outline-none focus:ring-2 focus:ring-orange-500/30"
                >
                  <option value="">All statuses</option>
                  {RISK_ISSUE_STATUSES.map((st) => (
                    <option key={st} value={st}>
                      {formatRiskStatusLabel(st)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="risk-filter-severity" className="block text-[11px] font-medium text-stone-500 mb-1">
                  Severity
                </label>
                <select
                  id="risk-filter-severity"
                  value={severityFilter}
                  onChange={(e) => {
                    setSeverityFilter(e.target.value as '' | FindingSeverity);
                    setOffset(0);
                  }}
                  className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-2 text-xs text-stone-800 focus:outline-none focus:ring-2 focus:ring-orange-500/30"
                >
                  <option value="">All severities</option>
                  {RISK_ISSUE_SEVERITIES.map((sev) => (
                    <option key={sev} value={sev} className="capitalize">
                      {sev.charAt(0).toUpperCase() + sev.slice(1)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="risk-filter-type" className="block text-[11px] font-medium text-stone-500 mb-1">
                  Risk Type
                </label>
                <select
                  id="risk-filter-type"
                  value={typeFilter}
                  onChange={(e) => {
                    setTypeFilter(e.target.value as '' | RiskIssueType);
                    setOffset(0);
                  }}
                  className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-2 text-xs text-stone-800 focus:outline-none focus:ring-2 focus:ring-orange-500/30"
                >
                  <option value="">All risk types</option>
                  {RISK_ISSUE_TYPES.map((rt) => (
                    <option key={rt} value={rt}>
                      {formatRiskIssueTypeLabel(rt)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="risk-sort-by" className="block text-[11px] font-medium text-stone-500 mb-1">
                  Sort By
                </label>
                <div className="flex items-center gap-1.5">
                  <select
                    id="risk-sort-by"
                    value={sortBy}
                    onChange={(e) => {
                      setSortBy(e.target.value as SortField);
                      setOffset(0);
                    }}
                    className="flex-1 min-w-0 rounded-lg border border-stone-300 bg-white px-2.5 py-2 text-xs text-stone-800 focus:outline-none focus:ring-2 focus:ring-orange-500/30"
                  >
                    <option value="priority_score">Priority Score</option>
                    <option value="detected_at">Detected Time</option>
                    <option value="updated_at">Updated Time</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      setSortOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'));
                      setOffset(0);
                    }}
                    title={sortOrder === 'desc' ? 'Descending order' : 'Ascending order'}
                    aria-label={sortOrder === 'desc' ? 'Sort descending' : 'Sort ascending'}
                    className="p-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-stone-700 shrink-0 cursor-pointer"
                  >
                    {sortOrder === 'desc' ? <ArrowDown className="w-3.5 h-3.5" /> : <ArrowUp className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <form onSubmit={handleApplyProductFilter}>
                <label htmlFor="risk-filter-product" className="block text-[11px] font-medium text-stone-500 mb-1">
                  Product ID
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    id="risk-filter-product"
                    type="text"
                    value={productIdInput}
                    onChange={(e) => setProductIdInput(e.target.value)}
                    placeholder="Filter by product ID"
                    className="flex-1 min-w-0 rounded-lg border border-stone-300 bg-white px-2.5 py-2 text-xs text-stone-800 focus:outline-none focus:ring-2 focus:ring-orange-500/30"
                  />
                  <button
                    type="submit"
                    className="px-2.5 py-2 rounded-lg bg-stone-900 hover:bg-stone-800 text-white text-xs font-medium shrink-0 cursor-pointer"
                  >
                    Apply
                  </button>
                </div>
              </form>
            </div>
          </section>

          {/* Subtle schema notice regarding status model */}
          <div className="flex items-start gap-2 text-[11px] text-stone-500 px-1">
            <Info className="w-3.5 h-3.5 text-stone-400 shrink-0 mt-0.5" />
            <span>
              Priority Score is a deterministic triage ranking (0–100), not an estimated dollar loss. Status transitions strictly follow the verified database enum (Open, Acknowledged, In Progress, Verification Failed, Resolved, Reopened).
            </span>
          </div>

          {/* Error State */}
          {errorMessage && (
            <div className="bg-rose-50 border border-rose-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-rose-900" role="alert">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">Unable to load risk issues</p>
                  <p className="text-rose-800 mt-0.5">{errorMessage}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={fetchRisks}
                className="px-3 py-1.5 rounded-lg bg-white border border-rose-300 text-rose-800 font-semibold hover:bg-rose-100 shrink-0 cursor-pointer"
              >
                Retry
              </button>
            </div>
          )}

          {/* D6. Risk Issue Table / Mobile Card View */}
          <section className="bg-white border border-stone-200 rounded-2xl shadow-xs overflow-hidden">
            {loading ? (
              <div className="p-12 text-center space-y-2">
                <Loader2 className="w-6 h-6 text-orange-600 animate-spin mx-auto" />
                <p className="text-xs font-medium text-stone-600">Loading commerce risk issues...</p>
              </div>
            ) : items.length === 0 ? (
              <div className="p-12 text-center space-y-2" data-testid="risk-empty-state">
                <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto" />
                <h3 className="text-sm font-bold text-stone-900">
                  {hasActiveFilters ? 'No risk issues match your filters' : 'No commerce risks detected'}
                </h3>
                <p className="text-xs text-stone-500 max-w-md mx-auto">
                  {hasActiveFilters
                    ? 'Try clearing or adjusting your status, severity, risk type, or product filters.'
                    : 'Detected catalog price, inventory, availability, identifier, URL, and structured data risks will appear here automatically.'}
                </p>
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={handleClearFilters}
                    className="mt-2 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-xs font-semibold text-stone-800 cursor-pointer"
                  >
                    Clear Filters
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* Desktop Table */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left text-xs" data-testid="risk-issues-table">
                    <thead className="bg-stone-50 border-b border-stone-200 text-[11px] font-semibold uppercase tracking-wider text-stone-500">
                      <tr>
                        <th className="px-4 py-3">Severity</th>
                        <th className="px-4 py-3">Product</th>
                        <th className="px-4 py-3">Risk Type</th>
                        <th className="px-4 py-3">Priority Score</th>
                        <th className="px-4 py-3">Detected Time</th>
                        <th className="px-4 py-3">Status</th>
                        <th className="px-4 py-3 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {items.map((issue) => (
                        <tr
                          key={issue.id}
                          className="hover:bg-stone-50/80 transition-colors"
                          data-testid={`risk-row-${issue.id}`}
                        >
                          <td className="px-4 py-3.5 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-semibold uppercase tracking-wide ${getSeverityBadgeClass(
                                issue.severity
                              )}`}
                            >
                              {issue.severity}
                            </span>
                          </td>
                          <td className="px-4 py-3.5 max-w-[260px]">
                            <p className="font-semibold text-stone-900 truncate">
                              {issue.product?.title || issue.productId || 'Store-level Risk'}
                            </p>
                            <p className="text-[11px] text-stone-500 font-mono truncate mt-0.5">
                              {issue.productId || issue.storeId}
                              {issue.product?.sku ? ` · SKU ${issue.product.sku}` : ''}
                            </p>
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap">
                            <p className="font-medium text-stone-800">{formatRiskIssueTypeLabel(issue.issueType)}</p>
                            <p className="text-[11px] text-stone-400 truncate max-w-[200px]">{issue.priorityReason}</p>
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap">
                            <span className="font-mono font-bold tabular-nums text-stone-900">
                              {issue.priorityScore}
                            </span>
                            <span className="text-[11px] text-stone-400 font-mono"> / 100</span>
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap text-stone-600">
                            {formatDateTime(issue.detectedAt)}
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-semibold ${getStatusBadgeClass(
                                issue.status
                              )}`}
                            >
                              {formatRiskStatusLabel(issue.status)}
                            </span>
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap text-right">
                            <button
                              type="button"
                              onClick={() => handleOpenDetail(issue.id)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-xs font-semibold text-stone-800 cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5 text-stone-500" />
                              <span>Inspect</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Cards */}
                <div className="md:hidden divide-y divide-stone-100" data-testid="risk-issues-mobile-list">
                  {items.map((issue) => (
                    <div key={issue.id} className="p-4 space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded border text-[10px] font-semibold uppercase ${getSeverityBadgeClass(
                              issue.severity
                            )}`}
                          >
                            {issue.severity}
                          </span>
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded border text-[10px] font-semibold ${getStatusBadgeClass(
                              issue.status
                            )}`}
                          >
                            {formatRiskStatusLabel(issue.status)}
                          </span>
                        </div>
                        <span className="font-mono text-xs font-bold tabular-nums text-stone-900 shrink-0">
                          Score {issue.priorityScore}
                        </span>
                      </div>

                      <div>
                        <p className="text-xs font-bold text-stone-900">
                          {issue.product?.title || issue.productId || 'Store-level Risk'}
                        </p>
                        <p className="text-[11px] font-medium text-stone-600 mt-0.5">
                          {formatRiskIssueTypeLabel(issue.issueType)} · {issue.priorityReason}
                        </p>
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-1">
                        <span className="text-[11px] text-stone-500 flex items-center gap-1 min-w-0 truncate">
                          <Clock className="w-3 h-3 shrink-0" />
                          <span className="truncate">{formatDateTime(issue.detectedAt)}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => handleOpenDetail(issue.id)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 bg-white text-xs font-semibold text-stone-800 shrink-0 min-h-[36px] cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5 text-stone-500" />
                          <span>Inspect</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Pagination Bar */}
                <div className="px-4 py-3 border-t border-stone-200 bg-stone-50 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-stone-600">
                  <span className="font-mono tabular-nums">
                    Showing {rangeStart}–{rangeEnd} of {total}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={offset === 0 || loading}
                      onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 font-medium text-stone-700 disabled:opacity-40 cursor-pointer"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      <span>Previous</span>
                    </button>
                    <button
                      type="button"
                      disabled={!hasMore || loading}
                      onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 font-medium text-stone-700 disabled:opacity-40 cursor-pointer"
                    >
                      <span>Next</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </>
            )}
          </section>
        </>
      )}

      {/* D7 & D8. Risk Issue Detail & Status Management Modal */}
      {selectedIssueId && (
        <div
          className="fixed inset-0 z-50 bg-stone-900/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6"
          onClick={handleCloseDetail}
          role="dialog"
          aria-modal="true"
          aria-label="Risk Issue Details"
        >
          <div
            className="bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="px-5 py-4 border-b border-stone-200 flex items-start justify-between gap-3 bg-stone-50">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  {detail && (
                    <>
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-semibold uppercase ${getSeverityBadgeClass(
                          detail.issue.severity
                        )}`}
                      >
                        {detail.issue.severity}
                      </span>
                      <span
                        data-testid="detail-status-badge"
                        className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-semibold ${getStatusBadgeClass(
                          detail.issue.status
                        )}`}
                      >
                        {formatRiskStatusLabel(detail.issue.status)}
                      </span>
                      <span className="text-[11px] font-mono text-stone-500">
                        Priority {detail.issue.priorityScore}/100
                      </span>
                    </>
                  )}
                </div>
                <h2 className="text-base font-bold text-stone-950 truncate">
                  {detail ? formatRiskIssueTypeLabel(detail.issue.issueType) : 'Risk Issue Detail'}
                </h2>
                <p className="text-[11px] font-mono text-stone-500 truncate">
                  ID: {selectedIssueId}
                </p>
              </div>
              <button
                type="button"
                onClick={handleCloseDetail}
                aria-label="Close risk issue detail"
                className="p-2 rounded-lg text-stone-500 hover:bg-stone-200/70 hover:text-stone-900 shrink-0 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
              {detailLoading ? (
                <div className="py-12 text-center space-y-2">
                  <Loader2 className="w-6 h-6 text-orange-600 animate-spin mx-auto" />
                  <p className="text-stone-600">Loading hydrated evidence and history...</p>
                </div>
              ) : detailError ? (
                <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-semibold">Failed to load details</p>
                    <p className="mt-0.5">{detailError}</p>
                  </div>
                </div>
              ) : detail ? (
                <>
                  {/* Summary & Detection Reason */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div className="md:col-span-2 bg-stone-50 border border-stone-200 rounded-xl p-4 space-y-2">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-stone-500">
                        Why This Risk Was Detected
                      </p>
                      <p className="text-stone-900 font-medium leading-relaxed">
                        {detail.issue.priorityReason}
                      </p>
                      <p className="text-stone-600 leading-relaxed">
                        Detected {formatDateTime(detail.issue.detectedAt)} · Last seen {formatDateTime(detail.issue.lastSeenAt)}
                      </p>
                    </div>

                    <div className="bg-stone-50 border border-stone-200 rounded-xl p-4 space-y-2">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-stone-500">
                        Affected Product
                      </p>
                      <p className="font-bold text-stone-900">
                        {detail.product?.title || detail.issue.productId || 'Store-level'}
                      </p>
                      <p className="font-mono text-[11px] text-stone-500 break-all">
                        Product: {detail.issue.productId || '—'}
                      </p>
                      {detail.issue.variantId && (
                        <p className="font-mono text-[11px] text-stone-500 break-all">
                          Variant: {detail.issue.variantId}
                        </p>
                      )}
                      {detail.product?.sku && (
                        <p className="font-mono text-[11px] text-stone-500">
                          SKU: {detail.product.sku}
                        </p>
                      )}
                      <div className="pt-1 flex flex-wrap gap-2">
                        {canNavigateToProduct(detail.issue.productId) && (
                          <button
                            type="button"
                            onClick={() => {
                              const pid = detail.issue.productId!;
                              handleCloseDetail();
                              viewProductDetail(pid, 'risks');
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-stone-300 hover:bg-stone-100 font-semibold text-stone-800 cursor-pointer"
                          >
                            <Layers className="w-3 h-3 text-orange-600" />
                            <span>View Product</span>
                          </button>
                        )}
                        {isSafeHttpUrl(detail.product?.canonicalUrl) && (
                          <a
                            href={detail.product!.canonicalUrl!}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-stone-300 hover:bg-stone-100 font-semibold text-stone-700"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>Storefront</span>
                          </a>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Impact Honesty Note */}
                  <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 flex items-start gap-2 text-[11px] text-stone-600">
                    <Info className="w-3.5 h-3.5 text-stone-400 shrink-0 mt-0.5" />
                    <span>
                      Revenue/Conversion Impact Status:{' '}
                      <strong className="font-mono text-stone-800">
                        {detail.issue.financialImpact?.status || 'not_measured'}
                      </strong>
                      . No verified financial loss estimate is calculated without real traffic and conversion telemetry.
                    </span>
                  </div>

                  {/* Before / After Evidence */}
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <FileSearch className="w-4 h-4 text-orange-600" />
                      <h3 className="text-xs font-bold uppercase tracking-wider text-stone-800">
                        Before / After Evidence ({detail.beforeAfterEvidence.length})
                      </h3>
                    </div>

                    {detail.beforeAfterEvidence.length === 0 ? (
                      <div className="p-4 rounded-xl border border-stone-200 bg-stone-50 text-stone-500">
                        No linked change-event diff records were found for this risk issue. Refer to evidence references below.
                      </div>
                    ) : (
                      <div className="overflow-x-auto border border-stone-200 rounded-xl">
                        <table className="w-full text-left text-xs" data-testid="before-after-evidence-table">
                          <thead className="bg-stone-50 border-b border-stone-200 text-[11px] uppercase text-stone-500">
                            <tr>
                              <th className="px-3 py-2">Change / Field</th>
                              <th className="px-3 py-2">Before Value</th>
                              <th className="px-3 py-2">After Value</th>
                              <th className="px-3 py-2">Source / Refs</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-stone-100">
                            {detail.beforeAfterEvidence.map((ev: HydratedBeforeAfterEvidence) => (
                              <tr key={ev.changeEventId}>
                                <td className="px-3 py-2.5 align-top">
                                  <p className="font-semibold text-stone-900 font-mono">{ev.changeType}</p>
                                  {ev.fieldPath && (
                                    <p className="text-[11px] text-stone-500 font-mono mt-0.5">{ev.fieldPath}</p>
                                  )}
                                </td>
                                <td className="px-3 py-2.5 align-top font-mono text-rose-800 bg-rose-50/40 break-all">
                                  {formatJsonValue(ev.previousValue, ev.previousAvailability)}
                                </td>
                                <td className="px-3 py-2.5 align-top font-mono text-emerald-800 bg-emerald-50/40 break-all">
                                  {formatJsonValue(ev.currentValue, ev.currentAvailability)}
                                </td>
                                <td className="px-3 py-2.5 align-top text-[11px] text-stone-500 space-y-0.5">
                                  <p className="font-mono break-all">Evt: {ev.changeEventId}</p>
                                  {ev.previousSnapshotId && (
                                    <p className="font-mono break-all">Prev Snap: {ev.previousSnapshotId}</p>
                                  )}
                                  {ev.currentSnapshotId && (
                                    <p className="font-mono break-all">Curr Snap: {ev.currentSnapshotId}</p>
                                  )}
                                  <p>{formatDateTime(ev.detectedAt)}</p>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* Evidence References & Snapshots */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="border border-stone-200 rounded-xl p-4 space-y-2">
                      <h3 className="text-xs font-bold uppercase tracking-wider text-stone-800">
                        Evidence References ({detail.issue.evidenceReferences.length})
                      </h3>
                      {detail.issue.evidenceReferences.length === 0 ? (
                        <p className="text-stone-500">None recorded.</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {detail.issue.evidenceReferences.map((ref, idx) => (
                            <li
                              key={`${ref.referenceType}-${ref.referenceId}-${idx}`}
                              className="p-2 rounded-lg bg-stone-50 border border-stone-200 text-[11px]"
                            >
                              <span className="font-mono font-semibold text-stone-700">{ref.referenceType}</span>
                              <span className="mx-1.5 text-stone-400">·</span>
                              <span className="font-mono text-stone-900 break-all">{ref.referenceId}</span>
                              {ref.summary && <p className="text-stone-600 mt-0.5">{ref.summary}</p>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="border border-stone-200 rounded-xl p-4 space-y-2">
                      <h3 className="text-xs font-bold uppercase tracking-wider text-stone-800">
                        Snapshot References ({detail.snapshots.length})
                      </h3>
                      {detail.snapshots.length === 0 ? (
                        <p className="text-stone-500">No linked snapshots available.</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {detail.snapshots.map((snap) => (
                            <li
                              key={snap.id}
                              className="p-2 rounded-lg bg-stone-50 border border-stone-200 text-[11px] space-y-0.5"
                            >
                              <p className="font-mono font-semibold text-stone-900 break-all">{snap.id}</p>
                              <p className="text-stone-600">
                                {snap.source} · {formatDateTime(snap.capturedAt)}
                              </p>
                              <p className="font-mono text-stone-500">
                                Price:{' '}
                                {snap.snapshotData?.price === null || snap.snapshotData?.price === undefined
                                  ? '[unavailable]'
                                  : `${String(snap.snapshotData.price)} ${String(snap.snapshotData.currency || '')}`}{' '}
                                · Avail: {String(snap.snapshotData?.availability ?? 'unknown')}
                              </p>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>

                  {/* Recommendations */}
                  <div className="border border-stone-200 rounded-xl p-4 space-y-2">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-stone-800">
                      Recommended Next Steps (Read-Only Guidance)
                    </h3>
                    {detail.issue.recommendations.length === 0 ? (
                      <p className="text-stone-500">No automated recommendations attached.</p>
                    ) : (
                      <ul className="space-y-2">
                        {detail.issue.recommendations.map((rec, idx) => (
                          <li key={idx} className="p-3 rounded-lg bg-orange-50/40 border border-orange-200/70">
                            <p className="font-semibold text-stone-900">
                              {rec.stepOrder}. {rec.action}
                            </p>
                            <p className="text-stone-700 mt-0.5 leading-relaxed">{rec.rationale}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* Recovery Workflow History */}
                  <div className="border border-stone-200 rounded-xl p-4 space-y-2">
                    <div className="flex items-center gap-2">
                      <History className="w-4 h-4 text-stone-500" />
                      <h3 className="text-xs font-bold uppercase tracking-wider text-stone-800">
                        Status &amp; Audit History ({detail.recoveryHistory.length})
                      </h3>
                    </div>
                    {detail.recoveryHistory.length === 0 ? (
                      <p className="text-stone-500">No status changes have been recorded yet.</p>
                    ) : (
                      <ul className="space-y-2">
                        {detail.recoveryHistory.map((evt) => (
                          <li
                            key={evt.id}
                            className="p-2.5 rounded-lg bg-stone-50 border border-stone-200 flex flex-col gap-1 text-[11px]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-semibold text-stone-900">
                                {evt.previousStatus ? `${formatRiskStatusLabel(evt.previousStatus)} → ` : ''}
                                {formatRiskStatusLabel(evt.recoveryStatus)}
                              </span>
                              <span className="text-stone-500 font-mono">{formatDateTime(evt.createdAt)}</span>
                            </div>
                            {evt.note && <p className="text-stone-700">{evt.note}</p>}
                            {evt.verificationEvidence?.summary && (
                              <p className="text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-2 py-1">
                                Verification Evidence ({String(evt.verificationEvidence.verificationOutcome ?? 'not_run')}):{' '}
                                {String(evt.verificationEvidence.summary)}
                              </p>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* D8. Status Actions & Confirmation Form */}
                  <div className="border border-stone-200 rounded-xl p-4 bg-stone-50 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-xs font-bold uppercase tracking-wider text-stone-800">
                        Manage Risk Status
                      </h3>
                      <span className="text-[11px] text-stone-500">
                        Note: &ldquo;Dismissed&rdquo; is not available in the verified domain schema.
                      </span>
                    </div>

                    {!canMutate ? (
                      <p className="text-stone-600">
                        Your workspace role (<span className="font-mono font-semibold">{workspaceRole}</span>) has read-only access to risk issues.
                      </p>
                    ) : pendingTransition ? (
                      <form onSubmit={handleConfirmTransition} className="bg-white border border-stone-200 rounded-xl p-4 space-y-3" data-testid="status-transition-form">
                        <p className="font-bold text-stone-900">
                          Confirm transition to{' '}
                          <span className="text-orange-700">
                            {formatRiskStatusLabel(pendingTransition.targetStatus)}
                          </span>
                        </p>

                        {mutationError && (
                          <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-900 flex items-start gap-2" role="alert">
                            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                            <span>{mutationError}</span>
                          </div>
                        )}

                        {pendingTransition.targetStatus === 'resolved' && (
                          <>
                            <div>
                              <label htmlFor="resolve-evidence-summary" className="block text-[11px] font-semibold text-stone-700 mb-1">
                                Verification Evidence Summary (required)
                              </label>
                              <textarea
                                id="resolve-evidence-summary"
                                rows={3}
                                required
                                value={pendingTransition.verificationSummary}
                                onChange={(e) =>
                                  setPendingTransition((prev) =>
                                    prev ? { ...prev, verificationSummary: e.target.value } : null
                                  )
                                }
                                placeholder="Describe how the fix was verified (e.g., corrected variant price synced and verified on storefront)."
                                className="w-full rounded-lg border border-stone-300 px-3 py-2 text-xs text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/30"
                              />
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                              <div>
                                <label htmlFor="resolve-outcome" className="block text-[11px] font-medium text-stone-600 mb-1">
                                  Verification Outcome
                                </label>
                                <select
                                  id="resolve-outcome"
                                  value={pendingTransition.verificationOutcome}
                                  onChange={(e) =>
                                    setPendingTransition((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            verificationOutcome: e.target
                                              .value as RecoveryVerificationEvidence['verificationOutcome'],
                                          }
                                        : null
                                    )
                                  }
                                  className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-2 text-xs text-stone-800"
                                >
                                  <option value="verified_match">verified_match</option>
                                  <option value="still_mismatched">still_mismatched</option>
                                  <option value="page_unavailable">page_unavailable</option>
                                  <option value="verification_failed">verification_failed</option>
                                  <option value="not_run">not_run</option>
                                </select>
                              </div>
                              <div>
                                <label htmlFor="resolve-before-ref" className="block text-[11px] font-medium text-stone-600 mb-1">
                                  Before Evidence Ref
                                </label>
                                <input
                                  id="resolve-before-ref"
                                  type="text"
                                  value={pendingTransition.beforeEvidenceRef}
                                  onChange={(e) =>
                                    setPendingTransition((prev) =>
                                      prev ? { ...prev, beforeEvidenceRef: e.target.value } : null
                                    )
                                  }
                                  className="w-full rounded-lg border border-stone-300 px-2.5 py-2 text-xs font-mono text-stone-800"
                                />
                              </div>
                              <div>
                                <label htmlFor="resolve-after-ref" className="block text-[11px] font-medium text-stone-600 mb-1">
                                  After Evidence Ref
                                </label>
                                <input
                                  id="resolve-after-ref"
                                  type="text"
                                  value={pendingTransition.afterEvidenceRef}
                                  onChange={(e) =>
                                    setPendingTransition((prev) =>
                                      prev ? { ...prev, afterEvidenceRef: e.target.value } : null
                                    )
                                  }
                                  className="w-full rounded-lg border border-stone-300 px-2.5 py-2 text-xs font-mono text-stone-800"
                                />
                              </div>
                            </div>
                          </>
                        )}

                        <div>
                          <label htmlFor="transition-note" className="block text-[11px] font-medium text-stone-600 mb-1">
                            Operator Note (optional)
                          </label>
                          <input
                            id="transition-note"
                            type="text"
                            value={pendingTransition.note}
                            onChange={(e) =>
                              setPendingTransition((prev) =>
                                prev ? { ...prev, note: e.target.value } : null
                              )
                            }
                            placeholder="Add audit note for your team..."
                            className="w-full rounded-lg border border-stone-300 px-3 py-2 text-xs text-stone-900 focus:outline-none focus:ring-2 focus:ring-orange-500/30"
                          />
                        </div>

                        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                          <button
                            type="button"
                            disabled={mutationSubmitting}
                            onClick={() => {
                              setPendingTransition(null);
                              setMutationError(null);
                            }}
                            className="px-3.5 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-xs font-medium text-stone-700 disabled:opacity-50 cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={mutationSubmitting}
                            data-testid="confirm-status-transition-btn"
                            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border text-xs font-semibold disabled:opacity-50 cursor-pointer ${getTransitionButtonClass(
                              pendingTransition.targetStatus
                            )}`}
                          >
                            {mutationSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                            <span>Confirm {getTransitionButtonLabel(pendingTransition.targetStatus)}</span>
                          </button>
                        </div>
                      </form>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        {detail.allowedNextStatuses.map((nextStatus) => (
                          <button
                            key={nextStatus}
                            type="button"
                            data-testid={`action-status-${nextStatus}`}
                            onClick={() => handleStartTransition(nextStatus)}
                            className={`px-3.5 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${getTransitionButtonClass(
                              nextStatus
                            )}`}
                          >
                            {getTransitionButtonLabel(nextStatus)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
