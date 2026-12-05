import { getDatabaseRepository } from './index';
import {
  executeRetentionCleanup,
  MAX_RETENTION_BATCH_LIMIT,
  resolveRetentionCleanupPolicy,
  RetentionCleanupRunReport,
  sanitizeRetentionErrorMessage,
} from '../services/retentionService';

export interface RetentionCleanupCliOptions {
  limit?: number;
  usedTokenRetentionMs?: number;
}

export function parseRetentionCleanupCliArgs(argv: string[]): RetentionCleanupCliOptions {
  const options: RetentionCleanupCliOptions = {};
  for (const arg of argv) {
    if (arg.startsWith('--limit=')) {
      const parsed = Number.parseInt(arg.slice('--limit='.length), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        options.limit = Math.min(parsed, MAX_RETENTION_BATCH_LIMIT);
      }
    } else if (arg.startsWith('--used-token-retention-ms=')) {
      const parsed = Number.parseInt(arg.slice('--used-token-retention-ms='.length), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        options.usedTokenRetentionMs = parsed;
      }
    }
  }
  return options;
}

export function resolveRetentionCleanupCliExitCode(report: RetentionCleanupRunReport): 0 | 1 {
  if (report.status === 'succeeded' || report.status === 'skipped_contended') {
    return 0;
  }
  return 1;
}

export async function runRetentionCleanupCli(
  argv: string[] = process.argv.slice(2)
): Promise<RetentionCleanupRunReport> {
  const cliOpts = parseRetentionCleanupCliArgs(argv);
  const policy = resolveRetentionCleanupPolicy({
    ...(cliOpts.limit !== undefined ? { limit: cliOpts.limit } : {}),
    ...(cliOpts.usedTokenRetentionMs !== undefined
      ? { usedTokenRetentionMs: cliOpts.usedTokenRetentionMs }
      : {}),
  });

  const repo = getDatabaseRepository();
  try {
    return await executeRetentionCleanup(repo, {
      trigger: 'cli',
      limit: policy.limit,
      ...(policy.usedTokenRetentionMs !== undefined
        ? { usedTokenRetentionMs: policy.usedTokenRetentionMs }
        : {}),
    });
  } finally {
    if (repo.close) {
      await repo.close().catch(() => {});
    }
  }
}

const isDirectExecution = (() => {
  if (typeof process === 'undefined' || !Array.isArray(process.argv) || !process.argv[1]) {
    return false;
  }
  const normalizedArg = process.argv[1].replace(/\\/g, '/');
  return (
    normalizedArg.endsWith('/db/purgeExpiredRecords.ts') ||
    normalizedArg.endsWith('/db/purgeExpiredRecords.js')
  );
})();

if (isDirectExecution) {
  runRetentionCleanupCli(process.argv.slice(2))
    .then((report) => {
      process.exit(resolveRetentionCleanupCliExitCode(report));
    })
    .catch((err) => {
      console.error('[AIXSHOP Retention Cleanup CLI] Failed:', sanitizeRetentionErrorMessage(err));
      process.exit(1);
    });
}
