import { Router, Request, Response } from 'express';
import {
  isValidFindingSeverity,
  isValidRiskIssueStatus,
  isValidRiskIssueType,
  ProtectionStoreError,
  RISK_ISSUE_SEVERITIES,
  RISK_ISSUE_STATUSES,
  RISK_ISSUE_TYPES,
  type RiskIssueStatus,
} from '../../domain/protection';
import { DatabaseRepository } from '../db/repository';
import type {
  RiskIssueListQueryOptions,
  RiskIssueSortField,
  RiskIssueSortOrder,
} from '../db/protectionRepository';
import {
  createAuthMiddleware,
  createWorkspaceRateLimiter,
  requireRole,
} from '../middleware/auth';
import { resolveReportEntitlement } from '../services/entitlementService';
import { AuthRequest } from '../types';
import {
  getManagedRiskIssueDetail,
  listManagedRiskIssues,
  transitionManagedRiskIssueStatus,
} from '../protection/riskManagementService';

const VALID_SORT_FIELDS = new Set<RiskIssueSortField>([
  'priority_score',
  'detected_at',
  'updated_at',
]);

const VALID_SORT_ORDERS = new Set<RiskIssueSortOrder>(['asc', 'desc']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasClientTenantOverride(req: Request): boolean {
  const query = req.query || {};
  const body = isPlainObject(req.body) ? req.body : {};
  const tenantKeys = ['workspaceId', 'workspace_id', 'tenantId', 'tenant_id'];

  for (const key of tenantKeys) {
    if (query[key] !== undefined || Object.prototype.hasOwnProperty.call(body, key)) {
      return true;
    }
  }
  if (req.headers['x-workspace-id'] !== undefined || req.headers['x-tenant-id'] !== undefined) {
    return true;
  }
  return false;
}

function parseStrictNonNegativeInt(raw: unknown, fieldName: string): { ok: true; value: number } | { ok: false; error: string } {
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    return { ok: false, error: `${fieldName} must be a non-negative integer.` };
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < 0) {
    return { ok: false, error: `${fieldName} must be a valid non-negative integer.` };
  }
  return { ok: true, value: num };
}

function parseOptionalIsoDate(raw: unknown, fieldName: string): { ok: true; value?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true };
  }
  const str = String(raw).trim();
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, error: `${fieldName} must be a valid ISO-8601 timestamp.` };
  }
  return { ok: true, value: parsed.toISOString() };
}

export function createProtectionRoutes(repo: DatabaseRepository): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(repo);

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const riskReadLimiter = createWorkspaceRateLimiter(
    {
      keyPrefix: 'protection_risks_read',
      maxAttempts: 60,
      windowMs: 60_000,
      message: 'Too many risk management read requests. Please retry shortly.',
    },
    repo
  );

  const riskWriteLimiter = createWorkspaceRateLimiter(
    {
      keyPrefix: 'protection_risks_write',
      maxAttempts: 30,
      windowMs: 60_000,
      message: 'Too many risk status updates. Please retry shortly.',
    },
    repo
  );

  async function requirePaidProtectionEntitlement(
    workspaceId: string,
    res: Response
  ): Promise<ReturnType<typeof resolveReportEntitlement> | null> {
    const [store, subscription] = await Promise.all([
      repo.getStoreByWorkspace(workspaceId),
      repo.getSubscriptionByWorkspace(workspaceId),
    ]);
    const reportEntitlement = resolveReportEntitlement(store, subscription);
    if (!reportEntitlement.hasFullReportAccess) {
      res.status(403).json({
        error: reportEntitlement.reasonMessage,
        code: 'REPORT_PAYMENT_REQUIRED',
        reportEntitlement,
      });
      return null;
    }
    return reportEntitlement;
  }

  function rejectTenantOverrideIfPresent(req: Request, res: Response): boolean {
    if (hasClientTenantOverride(req)) {
      res.status(400).json({
        error: 'Client-supplied workspace or tenant identifiers are not permitted. Tenant context is derived from your authenticated session.',
        code: 'CLIENT_TENANT_OVERRIDE_FORBIDDEN',
      });
      return true;
    }
    return false;
  }

  function handleProtectionError(res: Response, err: unknown, fallbackMessage: string) {
    if (err instanceof ProtectionStoreError) {
      return res.status(err.statusCode).json({
        error: err.message,
        code: err.code,
      });
    }
    console.error('[AIXSHOP Protection Risk API Error]:', err);
    return res.status(500).json({
      error: fallbackMessage,
      code: 'PROTECTION_API_ERROR',
    });
  }

  // GET /api/protection/risks — Paginated, filterable, sortable list + KPI summary counts
  router.get('/risks', requireAuth, riskReadLimiter, async (req: AuthRequest, res: Response) => {
    try {
      if (rejectTenantOverrideIfPresent(req, res)) return;
      const workspaceId = req.workspace!.id;

      const reportEntitlement = await requirePaidProtectionEntitlement(workspaceId, res);
      if (!reportEntitlement) return;

      const options: RiskIssueListQueryOptions = {};

      // Validate limit (1..100)
      if (req.query.limit !== undefined) {
        const parsed = parseStrictNonNegativeInt(req.query.limit, 'limit');
        if (!parsed.ok || parsed.value < 1 || parsed.value > 100) {
          return res.status(400).json({
            error: 'limit must be an integer between 1 and 100.',
            code: 'INVALID_PAGINATION',
          });
        }
        options.limit = parsed.value;
      } else {
        options.limit = 25;
      }

      // Validate offset (>= 0)
      if (req.query.offset !== undefined) {
        const parsed = parseStrictNonNegativeInt(req.query.offset, 'offset');
        if (!parsed.ok || parsed.value > 100_000) {
          return res.status(400).json({
            error: 'offset must be a non-negative integer.',
            code: 'INVALID_PAGINATION',
          });
        }
        options.offset = parsed.value;
      } else {
        options.offset = 0;
      }

      // Validate filters strictly against domain enums
      if (req.query.status !== undefined && String(req.query.status).trim() !== '') {
        const status = String(req.query.status).trim();
        if (!isValidRiskIssueStatus(status)) {
          return res.status(400).json({
            error: `Invalid status "${status}". Allowed values: ${RISK_ISSUE_STATUSES.join(', ')}.`,
            code: 'INVALID_RISK_STATUS',
          });
        }
        options.status = status;
      }

      if (req.query.severity !== undefined && String(req.query.severity).trim() !== '') {
        const severity = String(req.query.severity).trim();
        if (!isValidFindingSeverity(severity)) {
          return res.status(400).json({
            error: `Invalid severity "${severity}". Allowed values: ${RISK_ISSUE_SEVERITIES.join(', ')}.`,
            code: 'INVALID_RISK_SEVERITY',
          });
        }
        options.severity = severity;
      }

      if (req.query.issueType !== undefined && String(req.query.issueType).trim() !== '') {
        const issueType = String(req.query.issueType).trim();
        if (!isValidRiskIssueType(issueType)) {
          return res.status(400).json({
            error: `Invalid issueType "${issueType}". Allowed values: ${RISK_ISSUE_TYPES.join(', ')}.`,
            code: 'INVALID_RISK_TYPE',
          });
        }
        options.issueType = issueType;
      }

      if (req.query.productId !== undefined && String(req.query.productId).trim() !== '') {
        const productId = String(req.query.productId).trim();
        if (productId.length > 128) {
          return res.status(400).json({
            error: 'productId exceeds maximum allowed length.',
            code: 'INVALID_FILTER',
          });
        }
        options.productId = productId;
      }

      // Validate sorting
      if (req.query.sortBy !== undefined && String(req.query.sortBy).trim() !== '') {
        const sortBy = String(req.query.sortBy).trim() as RiskIssueSortField;
        if (!VALID_SORT_FIELDS.has(sortBy)) {
          return res.status(400).json({
            error: `Invalid sortBy "${sortBy}". Allowed values: priority_score, detected_at, updated_at.`,
            code: 'INVALID_SORT',
          });
        }
        options.sortBy = sortBy;
      } else {
        options.sortBy = 'priority_score';
      }

      if (req.query.sortOrder !== undefined && String(req.query.sortOrder).trim() !== '') {
        const sortOrder = String(req.query.sortOrder).trim().toLowerCase() as RiskIssueSortOrder;
        if (!VALID_SORT_ORDERS.has(sortOrder)) {
          return res.status(400).json({
            error: `Invalid sortOrder "${sortOrder}". Allowed values: asc, desc.`,
            code: 'INVALID_SORT',
          });
        }
        options.sortOrder = sortOrder;
      } else {
        options.sortOrder = 'desc';
      }

      const sinceRes = parseOptionalIsoDate(req.query.since, 'since');
      if (!sinceRes.ok) {
        return res.status(400).json({ error: sinceRes.error, code: 'INVALID_FILTER' });
      }
      if (sinceRes.value) options.since = sinceRes.value;

      const untilRes = parseOptionalIsoDate(req.query.until, 'until');
      if (!untilRes.ok) {
        return res.status(400).json({ error: untilRes.error, code: 'INVALID_FILTER' });
      }
      if (untilRes.value) options.until = untilRes.value;

      const result = await listManagedRiskIssues(repo, workspaceId, options);

      return res.status(200).json({
        success: true,
        workspaceId,
        items: result.items,
        total: result.total,
        limit: result.limit,
        offset: result.offset,
        hasMore: result.offset + result.items.length < result.total,
        summary: result.summary,
        reportEntitlement,
      });
    } catch (err) {
      return handleProtectionError(res, err, 'Failed to list risk issues.');
    }
  });

  // GET /api/protection/risks/:id — Full risk detail with hydrated Before/After evidence
  router.get('/risks/:id', requireAuth, riskReadLimiter, async (req: AuthRequest, res: Response) => {
    try {
      if (rejectTenantOverrideIfPresent(req, res)) return;
      const workspaceId = req.workspace!.id;

      const reportEntitlement = await requirePaidProtectionEntitlement(workspaceId, res);
      if (!reportEntitlement) return;

      const issueId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
      if (!issueId || issueId.length > 128) {
        return res.status(400).json({
          error: 'A valid risk issue ID is required.',
          code: 'INVALID_RISK_ID',
        });
      }

      const detail = await getManagedRiskIssueDetail(repo, workspaceId, issueId);
      if (!detail) {
        return res.status(404).json({
          error: 'Risk issue not found or does not belong to your workspace.',
          code: 'RISK_ISSUE_NOT_FOUND',
        });
      }

      return res.status(200).json({
        success: true,
        workspaceId,
        ...detail,
        reportEntitlement,
      });
    } catch (err) {
      return handleProtectionError(res, err, 'Failed to retrieve risk issue detail.');
    }
  });

  async function handleStatusMutation(
    req: AuthRequest,
    res: Response,
    forcedTargetStatus?: RiskIssueStatus
  ) {
    try {
      if (rejectTenantOverrideIfPresent(req, res)) return;
      const workspaceId = req.workspace!.id;
      const actorUserId = req.user!.id;

      const reportEntitlement = await requirePaidProtectionEntitlement(workspaceId, res);
      if (!reportEntitlement) return;

      const issueId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
      if (!issueId || issueId.length > 128) {
        return res.status(400).json({
          error: 'A valid risk issue ID is required.',
          code: 'INVALID_RISK_ID',
        });
      }

      if (req.body !== undefined && req.body !== null && !isPlainObject(req.body)) {
        return res.status(400).json({
          error: 'Request body must be a JSON object.',
          code: 'INVALID_REQUEST_BODY',
        });
      }
      const body = isPlainObject(req.body) ? req.body : {};
      const targetStatusRaw = forcedTargetStatus ?? body.status;
      if (!isValidRiskIssueStatus(targetStatusRaw)) {
        return res.status(400).json({
          error: `Invalid status "${String(targetStatusRaw ?? '')}". Allowed values: ${RISK_ISSUE_STATUSES.join(', ')}.`,
          code: 'INVALID_RISK_STATUS',
        });
      }

      let expectedStatus: RiskIssueStatus | undefined;
      if (body.expectedStatus !== undefined && body.expectedStatus !== null) {
        if (!isValidRiskIssueStatus(body.expectedStatus)) {
          return res.status(400).json({
            error: `Invalid expectedStatus "${String(body.expectedStatus)}". Allowed values: ${RISK_ISSUE_STATUSES.join(', ')}.`,
            code: 'INVALID_EXPECTED_STATUS',
          });
        }
        expectedStatus = body.expectedStatus;
      }

      const rawEvidence = isPlainObject(body.verificationEvidence)
        ? body.verificationEvidence
        : null;

      const updated = await transitionManagedRiskIssueStatus({
        repo,
        workspaceId,
        actorUserId,
        issueId,
        targetStatus: targetStatusRaw,
        expectedStatus,
        note: typeof body.note === 'string' ? body.note : null,
        verificationEvidence: rawEvidence
          ? {
              verificationRunId:
                typeof rawEvidence.verificationRunId === 'string'
                  ? rawEvidence.verificationRunId
                  : null,
              summary: typeof rawEvidence.summary === 'string' ? rawEvidence.summary : null,
              verificationOutcome:
                typeof rawEvidence.verificationOutcome === 'string'
                  ? (rawEvidence.verificationOutcome as any)
                  : undefined,
              beforeEvidenceRef:
                typeof rawEvidence.beforeEvidenceRef === 'string'
                  ? rawEvidence.beforeEvidenceRef
                  : null,
              afterEvidenceRef:
                typeof rawEvidence.afterEvidenceRef === 'string'
                  ? rawEvidence.afterEvidenceRef
                  : null,
            }
          : null,
      });

      return res.status(200).json({
        success: true,
        workspaceId,
        issue: updated.issue,
        recoveryEvent: updated.recoveryEvent,
        allowedNextStatuses: updated.allowedNextStatuses,
        reportEntitlement,
      });
    } catch (err) {
      return handleProtectionError(res, err, 'Failed to update risk issue status.');
    }
  }

  // PATCH /api/protection/risks/:id/status — Validated status transition matching domain enum
  router.patch(
    '/risks/:id/status',
    requireAuth,
    requireRole(['owner', 'admin', 'member']),
    riskWriteLimiter,
    (req: AuthRequest, res: Response) => handleStatusMutation(req, res)
  );

  // POST /api/protection/risks/:id/acknowledge — Convenience endpoint for acknowledging a risk issue
  router.post(
    '/risks/:id/acknowledge',
    requireAuth,
    requireRole(['owner', 'admin', 'member']),
    riskWriteLimiter,
    (req: AuthRequest, res: Response) => handleStatusMutation(req, res, 'acknowledged')
  );

  // POST /api/protection/risks/:id/resolve — Convenience endpoint requiring verification evidence
  router.post(
    '/risks/:id/resolve',
    requireAuth,
    requireRole(['owner', 'admin', 'member']),
    riskWriteLimiter,
    (req: AuthRequest, res: Response) => handleStatusMutation(req, res, 'resolved')
  );

  return router;
}
