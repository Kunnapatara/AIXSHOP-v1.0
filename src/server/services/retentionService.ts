import crypto from 'node:crypto';
import { DatabaseRepository, ExpiredEphemeralCleanupResult } from '../db/repository';
import {
  defaultOpsAlertService,
  OpsAlertService,
  redactMonitoringText,
  structuredLog,
  StructuredLogLevel,
} from './monitoringService';

export const DEFAULT_RETENTION_CLEANUP_POLICY = {
  intervalMs: 3_600_000, // 1 hour
  limit: 1000,
} as const;

export const MIN_ENV_RETENTION_INTERVAL_MS = 5_000;
export const MIN_PROGRAMMATIC_RETENTION_INTERVAL_MS = 20;
export const MAX_RETENTION_BATCH_LIMIT = 10_000;

export interface RetentionCleanupPolicy {
  intervalMs: number;
  limit: number;
  usedTokenRetentionMs?: number;
}

export function resolveRetentionCleanupPolicy(
  overrides: Partial<RetentionCleanupPolicy> = {}
): RetentionCleanupPolicy {
  const rawInterval =
    overrides.intervalMs ??
    Number.parseInt(
      process.env.RETENTION_CLEANUP_INTERVAL_MS || String(DEFAULT_RETENTION_CLEANUP_POLICY.intervalMs),
      10
    );
  const intervalMs =
    Number.isFinite(rawInterval) && rawInterval >= MIN_ENV_RETENTION_INTERVAL_MS
      ? rawInterval
      : DEFAULT_RETENTION_CLEANUP_POLICY.intervalMs;

  const rawLimit =
    overrides.limit ??
    Number.parseInt(
      process.env.RETENTION_CLEANUP_BATCH_LIMIT || String(DEFAULT_RETENTION_CLEANUP_POLICY.limit),
      10
    );
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(rawLimit, MAX_RETENTION_BATCH_LIMIT))
    : DEFAULT_RETENTION_CLEANUP_POLICY.limit;

  let usedTokenRetentionMs = overrides.usedTokenRetentionMs;
  if (usedTokenRetentionMs === undefined && process.env.RETENTION_CLEANUP_USED_TOKEN_RETENTION_MS !== undefined) {
    const parsedUsed = Number.parseInt(process.env.RETENTION_CLEANUP_USED_TOKEN_RETENTION_MS, 10);
    if (Number.isFinite(parsedUsed) && parsedUsed >= 0) {
      usedTokenRetentionMs = parsedUsed;
    }
  }

  return {
    intervalMs,
    limit,
    ...(usedTokenRetentionMs !== undefined ? { usedTokenRetentionMs } : {}),
  };
}

export function sanitizeRetentionErrorMessage(err: unknown): string {
  const redacted = redactMonitoringText(err);
  if (!redacted) {
    return 'Unknown retention cleanup error';
  }
  return redacted.replace(/(postgres(?:ql)?:\/\/)([^:@/\s]+)@/gi, '$1***@');
}

export type RetentionCleanupTrigger = 'scheduler' | 'cli' | 'manual';
export type RetentionCleanupStatus = 'succeeded' | 'failed' | 'skipped_contended' | 'skipped_stopped';
export type RetentionCleanupCoordinationMode = 'postgres_advisory_lock' | 'memory_mutex' | 'in_process_only';

export interface RetentionCleanupCategoryTotals {
  expiredSessionsDeleted: number;
  expiredPasswordResetTokensDeleted: number;
  expiredEmailVerificationTokensDeleted: number;
  expiredShopifyOAuthStatesDeleted: number;
  expiredWorkspaceLeasesDeleted: number;
  expiredRateLimitsDeleted: number;
  expiredPendingGuestTransfersDeleted: number;
}

export interface RetentionCleanupRunReport {
  runId: string;
  trigger: RetentionCleanupTrigger;
  status: RetentionCleanupStatus;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  coordinationMode: RetentionCleanupCoordinationMode;
  lockAcquired: boolean;
  deletedByCategory: RetentionCleanupCategoryTotals | null;
  totalDeleted: number | null;
  error?: string;
}

export interface ExecuteRetentionCleanupOptions {
  trigger?: RetentionCleanupTrigger;
  now?: Date;
  limit?: number;
  usedTokenRetentionMs?: number;
  logSink?: (line: string, level: StructuredLogLevel) => void;
  onReport?: (report: RetentionCleanupRunReport) => void;
  onError?: (errorMessage: string, report: RetentionCleanupRunReport) => void;
  opsAlertService?: OpsAlertService | null;
}

function extractCategoryTotals(res: ExpiredEphemeralCleanupResult): RetentionCleanupCategoryTotals {
  return {
    expiredSessionsDeleted: res.expiredSessionsDeleted,
    expiredPasswordResetTokensDeleted: res.expiredPasswordResetTokensDeleted,
    expiredEmailVerificationTokensDeleted: res.expiredEmailVerificationTokensDeleted,
    expiredShopifyOAuthStatesDeleted: res.expiredShopifyOAuthStatesDeleted,
    expiredWorkspaceLeasesDeleted: res.expiredWorkspaceLeasesDeleted,
    expiredRateLimitsDeleted: res.expiredRateLimitsDeleted,
    expiredPendingGuestTransfersDeleted: res.expiredPendingGuestTransfersDeleted,
  };
}

function defaultCoordinationModeForRepo(repo: DatabaseRepository): RetentionCleanupCoordinationMode {
  return repo.getBackendType() === 'memory' ? 'memory_mutex' : 'in_process_only';
}

export async function executeRetentionCleanup(
  repo: DatabaseRepository,
  options: ExecuteRetentionCleanupOptions = {}
): Promise<RetentionCleanupRunReport> {
  const trigger: RetentionCleanupTrigger = options.trigger ?? 'manual';
  const runId = `ret_${crypto.randomBytes(6).toString('hex')}`;
  const startNs = process.hrtime.bigint();
  const startedAt = new Date().toISOString();
  const limit =
    options.limit !== undefined
      ? Math.max(1, Math.min(options.limit, MAX_RETENTION_BATCH_LIMIT))
      : DEFAULT_RETENTION_CLEANUP_POLICY.limit;

  structuredLog(
    'info',
    'retention_cleanup_started',
    {
      runId,
      trigger,
      backend: repo.getBackendType(),
      limit,
      startedAt,
    },
    options.logSink
  );

  try {
    const runPurge = () =>
      repo.purgeExpiredEphemeralRecords({
        ...(options.now ? { now: options.now } : {}),
        ...(options.usedTokenRetentionMs !== undefined
          ? { usedTokenRetentionMs: options.usedTokenRetentionMs }
          : {}),
        limit,
      });

    const lockOutcome =
      typeof repo.tryWithRetentionCleanupLock === 'function'
        ? await repo.tryWithRetentionCleanupLock(runPurge)
        : {
            acquired: true,
            coordinationMode: defaultCoordinationModeForRepo(repo),
            result: await runPurge(),
          };

    const completedAt = new Date().toISOString();
    const durationMs = Math.round((Number(process.hrtime.bigint() - startNs) / 1_000_000) * 100) / 100;

    if (!lockOutcome.acquired || !lockOutcome.result) {
      const skippedReport: RetentionCleanupRunReport = {
        runId,
        trigger,
        status: 'skipped_contended',
        startedAt,
        completedAt,
        durationMs,
        coordinationMode: lockOutcome.coordinationMode,
        lockAcquired: false,
        deletedByCategory: null,
        totalDeleted: null,
      };
      structuredLog(
        'info',
        'retention_cleanup_skipped_contended',
        {
          runId,
          trigger,
          status: skippedReport.status,
          coordinationMode: skippedReport.coordinationMode,
          startedAt,
          completedAt,
          durationMs,
        },
        options.logSink
      );
      options.onReport?.(skippedReport);
      return skippedReport;
    }

    const deletedByCategory = extractCategoryTotals(lockOutcome.result);
    const report: RetentionCleanupRunReport = {
      runId,
      trigger,
      status: 'succeeded',
      startedAt,
      completedAt,
      durationMs,
      coordinationMode: lockOutcome.coordinationMode,
      lockAcquired: true,
      deletedByCategory,
      totalDeleted: lockOutcome.result.totalDeleted,
    };

    structuredLog(
      'info',
      'retention_cleanup_completed',
      {
        runId,
        trigger,
        status: report.status,
        coordinationMode: report.coordinationMode,
        startedAt,
        completedAt,
        durationMs,
        totalDeleted: report.totalDeleted,
        deletedByCategory,
      },
      options.logSink
    );
    options.onReport?.(report);
    return report;
  } catch (err) {
    const completedAt = new Date().toISOString();
    const durationMs = Math.round((Number(process.hrtime.bigint() - startNs) / 1_000_000) * 100) / 100;
    const safeError = sanitizeRetentionErrorMessage(err);
    const failedReport: RetentionCleanupRunReport = {
      runId,
      trigger,
      status: 'failed',
      startedAt,
      completedAt,
      durationMs,
      coordinationMode: defaultCoordinationModeForRepo(repo),
      lockAcquired: false,
      deletedByCategory: null,
      totalDeleted: null,
      error: safeError,
    };

    structuredLog(
      'error',
      'retention_cleanup_failed',
      {
        runId,
        trigger,
        status: failedReport.status,
        startedAt,
        completedAt,
        durationMs,
        error: safeError,
      },
      options.logSink
    );

    options.onError?.(safeError, failedReport);
    options.onReport?.(failedReport);

    const alertService =
      options.opsAlertService !== undefined
        ? options.opsAlertService
        : process.env.NODE_ENV !== 'test'
        ? defaultOpsAlertService
        : null;
    if (alertService) {
      void alertService
        .sendAlert({
          severity: 'error',
          alertKey: 'retention_cleanup_failed',
          title: 'AIXSHOP Ephemeral Retention Cleanup Failed',
          summary: safeError,
          details: {
            runId,
            trigger,
            durationMs,
            backend: repo.getBackendType(),
          },
        })
        .catch(() => {});
    }

    return failedReport;
  }
}

export interface RetentionCleanupSchedulerOptions
  extends Omit<ExecuteRetentionCleanupOptions, 'trigger'> {
  intervalMs?: number;
  runOnStart?: boolean;
}

export interface RetentionCleanupSchedulerState {
  running: boolean;
  inFlight: boolean;
  intervalMs: number;
  limit: number;
  totalRuns: number;
  totalSucceeded: number;
  totalFailed: number;
  totalSkippedContended: number;
  consecutiveFailures: number;
  lastRun: RetentionCleanupRunReport | null;
}

export interface RetentionCleanupSchedulerHandle {
  stop: () => Promise<void>;
  runOnce: (overrides?: { now?: Date }) => Promise<RetentionCleanupRunReport>;
  getState: () => RetentionCleanupSchedulerState;
}

export function startRetentionCleanupScheduler(
  repo: DatabaseRepository,
  options: RetentionCleanupSchedulerOptions = {}
): RetentionCleanupSchedulerHandle {
  const policy = resolveRetentionCleanupPolicy({
    limit: options.limit,
    usedTokenRetentionMs: options.usedTokenRetentionMs,
  });

  const rawInterval = options.intervalMs ?? policy.intervalMs;
  const intervalMs =
    Number.isFinite(rawInterval) && rawInterval >= MIN_PROGRAMMATIC_RETENTION_INTERVAL_MS
      ? rawInterval
      : DEFAULT_RETENTION_CLEANUP_POLICY.intervalMs;

  let stopped = false;
  let inFlightPromise: Promise<RetentionCleanupRunReport> | null = null;
  let totalRuns = 0;
  let totalSucceeded = 0;
  let totalFailed = 0;
  let totalSkippedContended = 0;
  let consecutiveFailures = 0;
  let lastRun: RetentionCleanupRunReport | null = null;

  const runOnce = async (overrides: { now?: Date } = {}): Promise<RetentionCleanupRunReport> => {
    const nowIso = new Date().toISOString();
    if (stopped) {
      return {
        runId: `ret_${crypto.randomBytes(6).toString('hex')}`,
        trigger: 'scheduler',
        status: 'skipped_stopped',
        startedAt: nowIso,
        completedAt: nowIso,
        durationMs: 0,
        coordinationMode: defaultCoordinationModeForRepo(repo),
        lockAcquired: false,
        deletedByCategory: null,
        totalDeleted: null,
      };
    }

    if (inFlightPromise !== null) {
      const skippedReport: RetentionCleanupRunReport = {
        runId: `ret_${crypto.randomBytes(6).toString('hex')}`,
        trigger: 'scheduler',
        status: 'skipped_contended',
        startedAt: nowIso,
        completedAt: nowIso,
        durationMs: 0,
        coordinationMode: 'in_process_only',
        lockAcquired: false,
        deletedByCategory: null,
        totalDeleted: null,
      };
      totalSkippedContended += 1;
      structuredLog(
        'info',
        'retention_cleanup_skipped_contended',
        {
          runId: skippedReport.runId,
          trigger: 'scheduler',
          status: 'skipped_contended',
          coordinationMode: 'in_process_only',
          startedAt: nowIso,
          completedAt: nowIso,
          durationMs: 0,
        },
        options.logSink
      );
      options.onReport?.(skippedReport);
      return skippedReport;
    }

    const activeRun = (async () => {
      try {
        const report = await executeRetentionCleanup(repo, {
          ...options,
          ...(overrides.now ? { now: overrides.now } : {}),
          limit: policy.limit,
          usedTokenRetentionMs: policy.usedTokenRetentionMs,
          trigger: 'scheduler',
        });

        lastRun = report;
        totalRuns += 1;
        if (report.status === 'succeeded') {
          totalSucceeded += 1;
          consecutiveFailures = 0;
        } else if (report.status === 'failed') {
          totalFailed += 1;
          consecutiveFailures += 1;
        } else if (report.status === 'skipped_contended') {
          totalSkippedContended += 1;
        }

        return report;
      } finally {
        inFlightPromise = null;
      }
    })();

    inFlightPromise = activeRun;
    return activeRun;
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  if (options.runOnStart) {
    void runOnce();
  }

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (inFlightPromise) {
        await inFlightPromise.catch(() => {});
      }
    },
    runOnce,
    getState: () => ({
      running: !stopped,
      inFlight: inFlightPromise !== null,
      intervalMs,
      limit: policy.limit,
      totalRuns,
      totalSucceeded,
      totalFailed,
      totalSkippedContended,
      consecutiveFailures,
      lastRun,
    }),
  };
}
