import type {
  CatalogChangeEventRecord,
  ProductSnapshotRecord,
  ProtectionJsonValue,
  RecoveryVerificationEvidence,
  RecoveryWorkflowEventRecord,
  RiskIssueRecord,
  RiskIssueStatus,
  StorefrontVerificationRunRecord,
} from '../../domain/protection';
import {
  canTransitionRiskIssueStatus,
  getAllowedNextRiskStatuses,
  mapRiskStatusToRecoveryStage,
  ProtectionStoreError,
} from '../../domain/protection';
import type { DatabaseRepository } from '../db/repository';
import type {
  ProtectionRepository,
  RiskIssueListQueryOptions,
  RiskIssueSummaryCounts,
} from '../db/protectionRepository';

export interface RiskProductSummary {
  id: string;
  title: string;
  status: string;
  brand: string;
  sku: string | null;
  variantTitle: string | null;
  canonicalUrl: string | null;
}

export interface RiskIssueListItem extends RiskIssueRecord {
  product: RiskProductSummary | null;
  allowedNextStatuses: RiskIssueStatus[];
}

export interface HydratedBeforeAfterEvidence {
  changeEventId: string;
  changeType: string;
  fieldPath: string | null;
  previousValue: ProtectionJsonValue;
  currentValue: ProtectionJsonValue;
  previousAvailability: string;
  currentAvailability: string;
  source: string;
  sourceEventRef: string | null;
  previousSnapshotId: string | null;
  currentSnapshotId: string | null;
  detectedAt: string;
}

export interface RiskIssueDetailResponse {
  issue: RiskIssueRecord;
  product: RiskProductSummary | null;
  allowedNextStatuses: RiskIssueStatus[];
  beforeAfterEvidence: HydratedBeforeAfterEvidence[];
  changeEvents: CatalogChangeEventRecord[];
  snapshots: ProductSnapshotRecord[];
  verificationRuns: StorefrontVerificationRunRecord[];
  recoveryHistory: RecoveryWorkflowEventRecord[];
}

export interface RiskIssueListResponse {
  items: RiskIssueListItem[];
  total: number;
  limit: number;
  offset: number;
  summary: RiskIssueSummaryCounts;
}

function emptySummary(): RiskIssueSummaryCounts {
  return {
    totalActive: 0,
    criticalActive: 0,
    highActive: 0,
    mediumActive: 0,
    lowActive: 0,
    resolvedCount: 0,
    openCount: 0,
    acknowledgedCount: 0,
    inProgressCount: 0,
    verificationFailedCount: 0,
    reopenedCount: 0,
    totalCount: 0,
  };
}

function sanitizeNote(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 1000);
}

function sanitizeCanonicalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

async function loadWorkspaceProductMap(
  repo: DatabaseRepository,
  workspaceId: string
): Promise<Map<string, { title: string; status: string; brand: string; variants: Map<string, { sku: string | null; title: string | null }>; canonicalUrl: string | null }>> {
  const map = new Map<
    string,
    {
      title: string;
      status: string;
      brand: string;
      variants: Map<string, { sku: string | null; title: string | null }>;
      canonicalUrl: string | null;
    }
  >();

  try {
    const catalog = await repo.loadWorkspaceCatalog(workspaceId);
    for (const p of catalog?.products ?? []) {
      const variantMap = new Map<string, { sku: string | null; title: string | null }>();
      for (const v of p.variants ?? []) {
        variantMap.set(v.id, {
          sku: v.sku || null,
          title: v.title || null,
        });
      }
      const attrs = p.attributes && typeof p.attributes === 'object' ? p.attributes : {};
      map.set(p.id, {
        title: p.title,
        status: p.status,
        brand: p.brand || '',
        variants: variantMap,
        canonicalUrl: sanitizeCanonicalUrl(attrs.canonicalProductUrl),
      });
    }
  } catch {
    // Non-fatal: risk issues still remain inspectable by productId/variantId
  }

  return map;
}

function buildProductSummary(
  productMap: Awaited<ReturnType<typeof loadWorkspaceProductMap>>,
  productId: string | null,
  variantId: string | null
): RiskProductSummary | null {
  if (!productId) return null;
  const found = productMap.get(productId);
  if (!found) return null;
  const variant = variantId ? found.variants.get(variantId) : undefined;
  return {
    id: productId,
    title: found.title,
    status: found.status,
    brand: found.brand,
    sku: variant?.sku ?? null,
    variantTitle: variant?.title ?? null,
    canonicalUrl: found.canonicalUrl,
  };
}

function sortAndPaginateFallback(
  allIssues: RiskIssueRecord[],
  options: RiskIssueListQueryOptions
): { items: RiskIssueRecord[]; total: number; summary: RiskIssueSummaryCounts } {
  const summary = emptySummary();
  for (const r of allIssues) {
    summary.totalCount += 1;
    if (r.status === 'resolved') {
      summary.resolvedCount += 1;
    } else {
      summary.totalActive += 1;
      if (r.severity === 'critical') summary.criticalActive += 1;
      else if (r.severity === 'high') summary.highActive += 1;
      else if (r.severity === 'medium') summary.mediumActive += 1;
      else if (r.severity === 'low') summary.lowActive += 1;
    }
    if (r.status === 'open') summary.openCount += 1;
    else if (r.status === 'acknowledged') summary.acknowledgedCount += 1;
    else if (r.status === 'in_progress') summary.inProgressCount += 1;
    else if (r.status === 'verification_failed') summary.verificationFailedCount += 1;
    else if (r.status === 'reopened') summary.reopenedCount += 1;
  }

  const filtered = allIssues.filter((r) => {
    if (options.storeId && r.storeId !== options.storeId) return false;
    if (options.productId !== undefined && r.productId !== options.productId) return false;
    if (options.variantId !== undefined && r.variantId !== options.variantId) return false;
    if (options.issueType && r.issueType !== options.issueType) return false;
    if (options.severity && r.severity !== options.severity) return false;
    if (options.status && r.status !== options.status) return false;
    return true;
  });

  const dir = options.sortOrder === 'asc' ? 1 : -1;
  const sortBy = options.sortBy ?? 'priority_score';
  filtered.sort((a, b) => {
    const diff =
      sortBy === 'priority_score'
        ? a.priorityScore - b.priorityScore
        : sortBy === 'updated_at'
        ? new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime()
        : new Date(a.detectedAt).getTime() - new Date(b.detectedAt).getTime();
    if (diff !== 0) return diff * dir;
    return new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime();
  });

  const limit = options.limit ?? 25;
  const offset = options.offset ?? 0;
  return {
    items: filtered.slice(offset, offset + limit),
    total: filtered.length,
    summary,
  };
}

export async function listManagedRiskIssues(
  repo: DatabaseRepository,
  workspaceId: string,
  options: RiskIssueListQueryOptions
): Promise<RiskIssueListResponse> {
  const protection: ProtectionRepository | undefined = repo.protection;
  const limit = options.limit ?? 25;
  const offset = options.offset ?? 0;
  if (!protection) {
    return {
      items: [],
      total: 0,
      limit,
      offset,
      summary: emptySummary(),
    };
  }

  const [listRes, productMap] = await Promise.all([
    typeof protection.queryRiskIssues === 'function'
      ? protection.queryRiskIssues(workspaceId, options)
      : protection
          .getRiskIssues(workspaceId, { limit: 500, offset: 0 })
          .then((all) => sortAndPaginateFallback(all, options)),
    loadWorkspaceProductMap(repo, workspaceId),
  ]);

  const items: RiskIssueListItem[] = listRes.items.map((issue) => ({
    ...issue,
    product: buildProductSummary(productMap, issue.productId, issue.variantId),
    allowedNextStatuses: [...getAllowedNextRiskStatuses(issue.status)],
  }));

  return {
    items,
    total: listRes.total,
    limit,
    offset,
    summary: listRes.summary,
  };
}

export async function getManagedRiskIssueDetail(
  repo: DatabaseRepository,
  workspaceId: string,
  issueId: string
): Promise<RiskIssueDetailResponse | null> {
  const protection = repo.protection;
  if (!protection) return null;

  const issue = await protection.getRiskIssueById(workspaceId, issueId);
  if (!issue || issue.workspaceId !== workspaceId) {
    return null;
  }

  const changeEventIds = new Set<string>();
  const snapshotIds = new Set<string>();
  const verificationRunIds = new Set<string>();

  for (const ref of issue.evidenceReferences) {
    if (!ref?.referenceId) continue;
    if (ref.referenceType === 'change_event') changeEventIds.add(ref.referenceId);
    else if (ref.referenceType === 'snapshot') snapshotIds.add(ref.referenceId);
    else if (ref.referenceType === 'verification_run') verificationRunIds.add(ref.referenceId);
  }

  const [productMap, productChangeEvents, productSnapshots, recoveryHistory, verificationRunsRaw] =
    await Promise.all([
      loadWorkspaceProductMap(repo, workspaceId),
      issue.productId && changeEventIds.size > 0
        ? protection.getChangeEvents(workspaceId, {
            storeId: issue.storeId,
            productId: issue.productId,
            limit: 100,
          })
        : Promise.resolve([]),
      issue.productId
        ? protection.getSnapshots(workspaceId, {
            storeId: issue.storeId,
            productId: issue.productId,
            limit: 100,
          })
        : Promise.resolve([]),
      protection.getRecoveryHistory(workspaceId, {
        issueId: issue.id,
        limit: 50,
      }),
      Promise.all(
        Array.from(verificationRunIds).map((runId) =>
          protection.getVerificationRunById(workspaceId, runId)
        )
      ),
    ]);

  // Strictly match referenced IDs belonging to the authenticated workspace
  const changeEvents = productChangeEvents.filter(
    (evt) => evt.workspaceId === workspaceId && changeEventIds.has(evt.eventId)
  );
  for (const evt of changeEvents) {
    if (evt.previousSnapshotId) snapshotIds.add(evt.previousSnapshotId);
    if (evt.currentSnapshotId) snapshotIds.add(evt.currentSnapshotId);
  }

  const snapshots = productSnapshots.filter(
    (snap) => snap.workspaceId === workspaceId && snapshotIds.has(snap.id)
  );

  const verificationRuns = verificationRunsRaw.filter(
    (run): run is StorefrontVerificationRunRecord =>
      Boolean(run && run.workspaceId === workspaceId)
  );

  const beforeAfterEvidence: HydratedBeforeAfterEvidence[] = changeEvents.map((evt) => ({
    changeEventId: evt.eventId,
    changeType: evt.changeType,
    fieldPath: evt.fieldPath,
    previousValue: evt.previousValue,
    currentValue: evt.currentValue,
    previousAvailability: evt.previousAvailability,
    currentAvailability: evt.currentAvailability,
    source: evt.source,
    sourceEventRef: evt.sourceEventRef,
    previousSnapshotId: evt.previousSnapshotId,
    currentSnapshotId: evt.currentSnapshotId,
    detectedAt: evt.detectedAt,
  }));

  return {
    issue,
    product: buildProductSummary(productMap, issue.productId, issue.variantId),
    allowedNextStatuses: [...getAllowedNextRiskStatuses(issue.status)],
    beforeAfterEvidence,
    changeEvents,
    snapshots,
    verificationRuns,
    recoveryHistory: recoveryHistory.filter((h) => h.workspaceId === workspaceId),
  };
}

export interface TransitionRiskIssueStatusParams {
  repo: DatabaseRepository;
  workspaceId: string;
  actorUserId: string;
  issueId: string;
  targetStatus: RiskIssueStatus;
  expectedStatus?: RiskIssueStatus;
  note?: string | null;
  verificationEvidence?: {
    verificationRunId?: string | null;
    summary?: string | null;
    verificationOutcome?: RecoveryVerificationEvidence['verificationOutcome'];
    beforeEvidenceRef?: string | null;
    afterEvidenceRef?: string | null;
  } | null;
}

export interface TransitionRiskIssueStatusResult {
  issue: RiskIssueRecord;
  recoveryEvent: RecoveryWorkflowEventRecord;
  allowedNextStatuses: RiskIssueStatus[];
}

export async function transitionManagedRiskIssueStatus(
  params: TransitionRiskIssueStatusParams
): Promise<TransitionRiskIssueStatusResult> {
  const protection = params.repo.protection;
  if (!protection) {
    throw new ProtectionStoreError(
      'RECORD_NOT_FOUND',
      'Commerce Protection storage is unavailable in this environment.',
      503
    );
  }

  const existing = await protection.getRiskIssueById(params.workspaceId, params.issueId);
  if (!existing || existing.workspaceId !== params.workspaceId) {
    throw new ProtectionStoreError(
      'RECORD_NOT_FOUND',
      `Risk issue "${params.issueId}" not found in workspace.`,
      404
    );
  }

  if (params.expectedStatus !== undefined && existing.status !== params.expectedStatus) {
    throw new ProtectionStoreError(
      'INVALID_RECOVERY_TRANSITION',
      `Risk issue status has already changed (expected "${params.expectedStatus}", current "${existing.status}"). Refresh and try again.`,
      409
    );
  }

  if (!canTransitionRiskIssueStatus(existing.status, params.targetStatus)) {
    throw new ProtectionStoreError(
      'INVALID_RECOVERY_TRANSITION',
      `Cannot transition risk issue from "${existing.status}" to "${params.targetStatus}". Allowed transitions: ${getAllowedNextRiskStatuses(existing.status).join(', ') || 'none'}.`,
      409
    );
  }

  const note = sanitizeNote(params.note);
  let resolvedEvidence: RecoveryVerificationEvidence | null = null;
  let verifiedRunId: string | null = null;
  const nowIso = new Date().toISOString();

  if (params.targetStatus === 'resolved') {
    const rawEv = params.verificationEvidence;
    const summary = sanitizeNote(rawEv?.summary);
    const outcome = rawEv?.verificationOutcome ?? 'verified_match';
    if (!summary) {
      throw new ProtectionStoreError(
        'RECOVERY_EVIDENCE_REQUIRED',
        'Resolving a risk issue requires a non-empty verification evidence summary.',
        400
      );
    }

    if (rawEv?.verificationRunId) {
      const run = await protection.getVerificationRunById(
        params.workspaceId,
        rawEv.verificationRunId.trim()
      );
      if (!run || run.workspaceId !== params.workspaceId) {
        throw new ProtectionStoreError(
          'TENANT_ISOLATION_VIOLATION',
          'Referenced verificationRunId was not found in the active workspace.',
          400
        );
      }
      verifiedRunId = run.id;
    }

    const allowedOutcomes = new Set<RecoveryVerificationEvidence['verificationOutcome']>([
      'verified_match',
      'still_mismatched',
      'page_unavailable',
      'verification_failed',
      'not_run',
    ]);
    if (!allowedOutcomes.has(outcome)) {
      throw new ProtectionStoreError(
        'RECOVERY_EVIDENCE_REQUIRED',
        `Invalid verificationOutcome "${String(outcome)}".`,
        400
      );
    }

    resolvedEvidence = {
      verificationRunId: verifiedRunId,
      beforeEvidenceRef: sanitizeNote(rawEv?.beforeEvidenceRef),
      afterEvidenceRef: sanitizeNote(rawEv?.afterEvidenceRef),
      verifiedAt: nowIso,
      verificationOutcome: outcome,
      summary,
    };
  }

  // Atomic conditional update enforces concurrent status safety on PostgreSQL and MemoryStore
  const updatedIssue = await protection.updateRiskIssueStatus(
    params.workspaceId,
    existing.id,
    params.targetStatus,
    {
      expectedStatus: existing.status,
      hasVerificationEvidence: params.targetStatus === 'resolved' ? Boolean(resolvedEvidence) : undefined,
      resolvedAt: params.targetStatus === 'resolved' ? nowIso : null,
    }
  );

  const stage = mapRiskStatusToRecoveryStage(params.targetStatus);
  const recoveryRes = await protection.createRecoveryEvent({
    workspaceId: params.workspaceId,
    storeId: existing.storeId,
    issueId: existing.id,
    previousStatus: existing.status,
    recoveryStatus: params.targetStatus,
    stage,
    actorUserId: params.actorUserId,
    actorType: 'merchant',
    verificationRunId: verifiedRunId,
    verificationEvidence: resolvedEvidence,
    note,
    resolvedAt: params.targetStatus === 'resolved' ? nowIso : null,
  });

  return {
    issue: updatedIssue,
    recoveryEvent: recoveryRes.event,
    allowedNextStatuses: [...getAllowedNextRiskStatuses(updatedIssue.status)],
  };
}
