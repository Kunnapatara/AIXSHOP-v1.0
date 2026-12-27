import crypto from 'node:crypto';
import type { Product } from '../../types';
import type { TrustedGtinVerificationContext } from '../../domain/audit/categoryApplicability';
import type { NormalizeProductOptions } from '../../domain/protection/changeDetection';
import type { CatalogChangeEventRecord } from '../../domain/protection/changeEventTypes';
import {
  detectCriticalProductDataRisks,
  detectRisksFromChangeEvents,
  toCreateRiskIssueInput,
  type DetectedRiskCandidate,
  type RiskDetectionThresholds,
  type RiskSyncContext,
} from '../../domain/protection/riskDetection';
import type { RiskIssueRecord } from '../../domain/protection/riskTypes';
import type { ProtectionDataSource } from '../../domain/protection/types';
import type { DatabaseRepository } from '../db/repository';
import type { ProtectionRepository } from '../db/protectionRepository';

export interface RiskDetectionRunSummary {
  status: 'completed' | 'partial_failure' | 'skipped_unavailable';
  candidatesDetected: number;
  issuesCreated: number;
  issuesDeduplicated: number;
  failedCount: number;
  errors: Array<{ ruleCode: string; productId: string; message: string }>;
  createdIssueIds: string[];
}

export interface PersistRiskCandidatesParams {
  protection: ProtectionRepository;
  workspaceId: string;
  storeId: string;
  candidates: DetectedRiskCandidate[];
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function emptySummary(
  status: RiskDetectionRunSummary['status'] = 'completed'
): RiskDetectionRunSummary {
  return {
    status,
    candidatesDetected: 0,
    issuesCreated: 0,
    issuesDeduplicated: 0,
    failedCount: 0,
    errors: [],
    createdIssueIds: [],
  };
}

function mergeSummaries(a: RiskDetectionRunSummary, b: RiskDetectionRunSummary): RiskDetectionRunSummary {
  const failedCount = a.failedCount + b.failedCount;
  const status: RiskDetectionRunSummary['status'] =
    a.status === 'skipped_unavailable' && b.status === 'skipped_unavailable'
      ? 'skipped_unavailable'
      : failedCount > 0
      ? 'partial_failure'
      : 'completed';
  return {
    status,
    candidatesDetected: a.candidatesDetected + b.candidatesDetected,
    issuesCreated: a.issuesCreated + b.issuesCreated,
    issuesDeduplicated: a.issuesDeduplicated + b.issuesDeduplicated,
    failedCount,
    errors: [...a.errors, ...b.errors],
    createdIssueIds: [...a.createdIssueIds, ...b.createdIssueIds],
  };
}

export async function resolveRiskStoreId(
  protection: ProtectionRepository,
  workspaceId: string
): Promise<string> {
  if (typeof protection.resolveStoreId === 'function') {
    const resolved = await protection.resolveStoreId(workspaceId);
    if (resolved) return resolved;
  }
  return `store_${workspaceId}`;
}

/**
 * Persists detected risk candidates using ProtectionRepository.createRiskIssue.
 * Never throws on individual persistence errors so upstream webhook/sync workflows remain safe.
 */
export async function persistDetectedRiskCandidates(
  params: PersistRiskCandidatesParams
): Promise<RiskDetectionRunSummary> {
  const summary = emptySummary('completed');
  summary.candidatesDetected = params.candidates.length;

  for (const candidate of params.candidates) {
    try {
      const input = toCreateRiskIssueInput(params.workspaceId, params.storeId, candidate);
      const res = await params.protection.createRiskIssue(input);
      if (res.duplicate) {
        summary.issuesDeduplicated++;
      } else {
        summary.issuesCreated++;
        summary.createdIssueIds.push(res.issue.id);
      }
    } catch (err: any) {
      const message = err?.message || 'Unexpected risk issue persistence error';
      summary.failedCount++;
      summary.errors.push({
        ruleCode: candidate.ruleCode,
        productId: candidate.productId,
        message,
      });
      console.warn(
        `[AIXSHOP Risk Detection] Failed to persist risk issue rule=${candidate.ruleCode} workspace=${params.workspaceId} product=${candidate.productId}: ${message}`
      );
    }
  }

  summary.status = summary.failedCount > 0 ? 'partial_failure' : 'completed';
  return summary;
}

/**
 * Evaluates and persists C1/C2/C3 risks from committed CatalogChangeEventRecords.
 * Safe and idempotent across retries and duplicate webhook/sync events.
 */
export async function evaluateAndPersistRisksForChangeEvents(params: {
  repo: DatabaseRepository;
  workspaceId: string;
  storeId?: string;
  events: CatalogChangeEventRecord[];
  syncContext?: RiskSyncContext;
  thresholds?: Partial<RiskDetectionThresholds>;
}): Promise<RiskDetectionRunSummary> {
  const protection = params.repo.protection;
  if (!protection) return emptySummary('skipped_unavailable');
  if (!params.events || params.events.length === 0) return emptySummary('completed');

  try {
    const storeId = params.storeId || (await resolveRiskStoreId(protection, params.workspaceId));
    const candidates = detectRisksFromChangeEvents({
      workspaceId: params.workspaceId,
      storeId,
      events: params.events,
      syncContext: params.syncContext,
      thresholds: params.thresholds,
      hashFn: sha256Hex,
    });
    return await persistDetectedRiskCandidates({
      protection,
      workspaceId: params.workspaceId,
      storeId,
      candidates,
    });
  } catch (err: any) {
    const message = err?.message || 'Unexpected risk detection error';
    console.warn(
      `[AIXSHOP Risk Detection] Change-event risk evaluation failed for workspace=${params.workspaceId}: ${message}`
    );
    return {
      status: 'partial_failure',
      candidatesDetected: 0,
      issuesCreated: 0,
      issuesDeduplicated: 0,
      failedCount: 1,
      errors: [{ ruleCode: 'RISK_ENGINE_ERROR', productId: params.events[0]?.productId || 'unknown', message }],
      createdIssueIds: [],
    };
  }
}

/**
 * Evaluates and persists C4 critical product data risks for a committed Product record,
 * honoring Category Applicability Rules for GTIN.
 */
export async function evaluateAndPersistRisksForProductData(params: {
  repo: DatabaseRepository;
  workspaceId: string;
  storeId?: string;
  product: Product;
  snapshotId?: string | null;
  source?: ProtectionDataSource;
  sourceEventRef?: string | null;
  observedAt?: string | null;
  normalizeOptions?: NormalizeProductOptions;
  trustedGtinContext?: TrustedGtinVerificationContext;
  thresholds?: Partial<RiskDetectionThresholds>;
  excludeRulesForVariant?: ReadonlySet<string>;
}): Promise<RiskDetectionRunSummary> {
  const protection = params.repo.protection;
  if (!protection) return emptySummary('skipped_unavailable');

  try {
    const storeId = params.storeId || (await resolveRiskStoreId(protection, params.workspaceId));
    let candidates = detectCriticalProductDataRisks({
      workspaceId: params.workspaceId,
      storeId,
      product: params.product,
      snapshotId: params.snapshotId,
      source: params.source,
      sourceEventRef: params.sourceEventRef,
      observedAt: params.observedAt,
      normalizeOptions: params.normalizeOptions,
      trustedGtinContext: params.trustedGtinContext,
      thresholds: params.thresholds,
      hashFn: sha256Hex,
    });

    if (params.excludeRulesForVariant && params.excludeRulesForVariant.size > 0) {
      candidates = candidates.filter(
        (c) => !params.excludeRulesForVariant!.has(`${c.variantId || '__product__'}:${c.ruleCode}`)
      );
    }

    return await persistDetectedRiskCandidates({
      protection,
      workspaceId: params.workspaceId,
      storeId,
      candidates,
    });
  } catch (err: any) {
    const message = err?.message || 'Unexpected product data risk evaluation error';
    console.warn(
      `[AIXSHOP Risk Detection] Product-data risk evaluation failed for workspace=${params.workspaceId} product=${params.product.id}: ${message}`
    );
    return {
      status: 'partial_failure',
      candidatesDetected: 0,
      issuesCreated: 0,
      issuesDeduplicated: 0,
      failedCount: 1,
      errors: [{ ruleCode: 'RISK_ENGINE_ERROR', productId: params.product.id, message }],
      createdIssueIds: [],
    };
  }
}

/**
 * Combined post-commit Commerce Risk Detection runner for a committed product observation
 * and its persisted Catalog Change Events. Never throws into callers.
 */
export async function detectAndPersistCatalogRisks(params: {
  repo: DatabaseRepository;
  workspaceId: string;
  storeId?: string;
  product: Product;
  snapshotId?: string | null;
  committedEvents: CatalogChangeEventRecord[];
  source: ProtectionDataSource;
  sourceEventRef?: string | null;
  observedAt?: string | null;
  syncContext?: RiskSyncContext;
  normalizeOptions?: NormalizeProductOptions;
  trustedGtinContext?: TrustedGtinVerificationContext;
  thresholds?: Partial<RiskDetectionThresholds>;
}): Promise<RiskDetectionRunSummary> {
  const protection = params.repo.protection;
  if (!protection) return emptySummary('skipped_unavailable');

  try {
    const storeId = params.storeId || (await resolveRiskStoreId(protection, params.workspaceId));

    // Evaluate event-driven risks (C1/C2/C3)
    const eventCandidates = detectRisksFromChangeEvents({
      workspaceId: params.workspaceId,
      storeId,
      events: params.committedEvents,
      syncContext: params.syncContext,
      thresholds: params.thresholds,
      hashFn: sha256Hex,
    });

    // Avoid duplicating GTIN_INVALID_FORMAT in the same run if a gtin_changed event already captured it
    const coveredInvalidGtinVariants = new Set<string>();
    for (const c of eventCandidates) {
      if (c.ruleCode === 'GTIN_CHANGED_INVALID' || c.ruleCode === 'GTIN_INVALID_FORMAT') {
        coveredInvalidGtinVariants.add(`${c.variantId || '__product__'}:GTIN_INVALID_FORMAT`);
      }
    }

    const eventSummary = await persistDetectedRiskCandidates({
      protection,
      workspaceId: params.workspaceId,
      storeId,
      candidates: eventCandidates,
    });

    const dataSummary = await evaluateAndPersistRisksForProductData({
      repo: params.repo,
      workspaceId: params.workspaceId,
      storeId,
      product: params.product,
      snapshotId: params.snapshotId,
      source: params.source,
      sourceEventRef: params.sourceEventRef,
      observedAt: params.observedAt,
      normalizeOptions: params.normalizeOptions,
      trustedGtinContext: params.trustedGtinContext,
      thresholds: params.thresholds,
      excludeRulesForVariant: coveredInvalidGtinVariants,
    });

    return mergeSummaries(eventSummary, dataSummary);
  } catch (err: any) {
    const message = err?.message || 'Unexpected combined risk detection error';
    console.warn(
      `[AIXSHOP Risk Detection] Combined evaluation failed for workspace=${params.workspaceId} product=${params.product.id}: ${message}`
    );
    return {
      status: 'partial_failure',
      candidatesDetected: 0,
      issuesCreated: 0,
      issuesDeduplicated: 0,
      failedCount: 1,
      errors: [{ ruleCode: 'RISK_ENGINE_ERROR', productId: params.product.id, message }],
      createdIssueIds: [],
    };
  }
}

/**
 * Convenience helper to query workspace-scoped Risk Issues safely.
 */
export async function listWorkspaceRiskIssues(
  repo: DatabaseRepository,
  workspaceId: string,
  options?: Parameters<ProtectionRepository['getRiskIssues']>[1]
): Promise<RiskIssueRecord[]> {
  if (!repo.protection) return [];
  return repo.protection.getRiskIssues(workspaceId, options);
}
