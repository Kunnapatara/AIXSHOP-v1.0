import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Pool } from 'pg';
import { createApp } from './app';
import { MemoryRepository } from './db/memoryRepository';
import { PostgresRepository } from './db/postgresRepository';
import {
  executeRetentionCleanup,
  resolveRetentionCleanupPolicy,
  RetentionCleanupRunReport,
  sanitizeRetentionErrorMessage,
  startRetentionCleanupScheduler,
} from './services/retentionService';
import {
  parseRetentionCleanupCliArgs,
  resolveRetentionCleanupCliExitCode,
} from './db/purgeExpiredRecords';
import { hashSessionToken } from './security/tokens';
import type { StructuredLogLevel } from './services/monitoringService';

describe('AIXSHOP v1.0 — Retention Cleanup Scheduler & Coordination Suite', () => {
  test('1 & 2. Scheduler invokes purgeExpiredEphemeralRecords on interval/runOnce and records execution results and category totals', async () => {
    const repo = new MemoryRepository(false);
    const tenant = await repo.registerUser({
      user: {
        id: 'u_ret_sched_1',
        email: 'sched1@example.com',
        passwordHash: 'hash',
        fullName: 'Sched One',
      },
      workspace: {
        id: 'ws_ret_sched_1',
        name: 'Sched Workspace 1',
        slug: 'sched-ws-1',
      },
      session: {
        id: 'sess_active_1',
        sessionTokenHash: hashSessionToken('active_tok_1'),
        userId: 'u_ret_sched_1',
        activeWorkspaceId: 'ws_ret_sched_1',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    });

    const pastIso = new Date(Date.now() - 60_000).toISOString();
    await repo.createSession({
      id: 'sess_expired_1',
      sessionTokenHash: hashSessionToken('expired_tok_1'),
      userId: tenant.user.id,
      activeWorkspaceId: tenant.workspace.id,
      expiresAt: pastIso,
    });
    await repo.createPasswordResetToken({
      id: 'prt_expired_1',
      userId: tenant.user.id,
      tokenHash: 'prt_exp_hash_1',
      expiresAt: pastIso,
    });
    await repo.saveShopifyOAuthState({
      id: 'oauth_expired_1',
      workspaceId: tenant.workspace.id,
      shopDomain: 'expired.myshopify.com',
      expiresAt: pastIso,
    });

    const logs: Array<{ level: StructuredLogLevel; parsed: Record<string, any> }> = [];
    const reports: RetentionCleanupRunReport[] = [];

    const scheduler = startRetentionCleanupScheduler(repo, {
      intervalMs: 25,
      limit: 500,
      logSink: (line, level) => {
        logs.push({ level, parsed: JSON.parse(line) });
      },
      onReport: (r) => reports.push(r),
    });

    try {
      // Wait for at least one automatic timer-driven tick
      const deadline = Date.now() + 2000;
      while (reports.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.ok(reports.length >= 1, 'Interval scheduler must automatically execute cleanup');
      const first = reports[0];
      assert.equal(first.status, 'succeeded');
      assert.equal(first.trigger, 'scheduler');
      assert.equal(first.lockAcquired, true);
      assert.equal(first.coordinationMode, 'memory_mutex');
      assert.ok(Date.parse(first.startedAt) > 0);
      assert.ok(Date.parse(first.completedAt) >= Date.parse(first.startedAt));
      assert.ok(first.durationMs >= 0);
      assert.ok(first.deletedByCategory);
      assert.equal(first.deletedByCategory?.expiredSessionsDeleted, 1);
      assert.equal(first.deletedByCategory?.expiredPasswordResetTokensDeleted, 1);
      assert.equal(first.deletedByCategory?.expiredShopifyOAuthStatesDeleted, 1);
      assert.equal(first.totalDeleted, 3);

      // Active session preserved
      assert.ok(await repo.getSessionByTokenHash(hashSessionToken('active_tok_1')));
      assert.equal(await repo.getSessionByTokenHash(hashSessionToken('expired_tok_1')), null);

      // Structured start and completion logs recorded
      assert.ok(logs.some((l) => l.parsed.event === 'retention_cleanup_started'));
      const completedLog = logs.find((l) => l.parsed.event === 'retention_cleanup_completed');
      assert.ok(completedLog);
      assert.equal(completedLog.parsed.totalDeleted, 3);
      assert.equal(completedLog.parsed.status, 'succeeded');
    } finally {
      await scheduler.stop();
    }
  });

  test('3 & 4. Database failure is isolated without terminating server, logs sanitized errors without secrets/PII, and recovers on subsequent execution', async () => {
    const baseRepo = new MemoryRepository(false);
    let shouldFail = true;

    // Spy/fault-injecting repository wrapping MemoryRepository
    const faultRepo = Object.create(baseRepo) as MemoryRepository;
    faultRepo.purgeExpiredEphemeralRecords = async (opts) => {
      if (shouldFail) {
        throw new Error(
          'connection failed for postgresql://dbadmin:SuperSecretPass99@pg.internal:5432/aixshop user=alice@example.com token=secret_abc_123'
        );
      }
      return MemoryRepository.prototype.purgeExpiredEphemeralRecords.call(baseRepo, opts);
    };

    const app = createApp(faultRepo);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const logs: Array<{ level: StructuredLogLevel; line: string; parsed: Record<string, any> }> = [];
    const capturedErrors: string[] = [];

    const scheduler = startRetentionCleanupScheduler(faultRepo, {
      intervalMs: 60_000,
      logSink: (line, level) => {
        logs.push({ level, line, parsed: JSON.parse(line) });
      },
      onError: (msg) => capturedErrors.push(msg),
    });

    try {
      // Seed one expired session in baseRepo so recovery run proves real cleanup
      await baseRepo.createSession({
        id: 'sess_recover_1',
        sessionTokenHash: hashSessionToken('recover_tok_1'),
        userId: 'u_rec_1',
        activeWorkspaceId: 'ws_rec_1',
        expiresAt: new Date(Date.now() - 30_000).toISOString(),
      });

      // Run 1: DB failure
      const failedReport = await scheduler.runOnce();
      assert.equal(failedReport.status, 'failed');
      assert.equal(failedReport.deletedByCategory, null);
      assert.equal(failedReport.totalDeleted, null);
      assert.ok(failedReport.error);
      assert.equal(capturedErrors.length, 1);

      // Must NEVER expose credentials, connection password, raw email, or tokens
      const combinedLogs = logs.map((l) => l.line).join('\n');
      assert.doesNotMatch(combinedLogs, /SuperSecretPass99/);
      assert.doesNotMatch(combinedLogs, /dbadmin:SuperSecretPass99/);
      assert.doesNotMatch(combinedLogs, /alice@example\.com/);
      assert.doesNotMatch(combinedLogs, /secret_abc_123/);
      assert.match(failedReport.error!, /postgresql:\/\/\*\*\*:\*\*\*@pg\.internal/);

      const errorLog = logs.find((l) => l.parsed.event === 'retention_cleanup_failed');
      assert.ok(errorLog);
      assert.equal(errorLog.level, 'error');
      assert.equal(errorLog.parsed.status, 'failed');

      const stateAfterFailure = scheduler.getState();
      assert.equal(stateAfterFailure.totalRuns, 1);
      assert.equal(stateAfterFailure.totalFailed, 1);
      assert.equal(stateAfterFailure.totalSucceeded, 0);
      assert.equal(stateAfterFailure.consecutiveFailures, 1);

      // Main Express API server remains completely healthy despite cleanup failure
      const healthRes = await fetch(`${baseUrl}/api/health/live`);
      assert.equal(healthRes.status, 200);

      // Run 2: DB recovers -> subsequent execution succeeds and resets consecutiveFailures
      shouldFail = false;
      const recoveredReport = await scheduler.runOnce();
      assert.equal(recoveredReport.status, 'succeeded');
      assert.equal(recoveredReport.totalDeleted, 1);
      assert.equal(recoveredReport.deletedByCategory?.expiredSessionsDeleted, 1);

      const stateAfterRecovery = scheduler.getState();
      assert.equal(stateAfterRecovery.totalRuns, 2);
      assert.equal(stateAfterRecovery.totalFailed, 1);
      assert.equal(stateAfterRecovery.totalSucceeded, 1);
      assert.equal(stateAfterRecovery.consecutiveFailures, 0);
      assert.equal(await baseRepo.getSessionByTokenHash(hashSessionToken('recover_tok_1')), null);
    } finally {
      await scheduler.stop();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  test('5a. Overlapping in-process scheduler runs and concurrent MemoryRepository cleanups are prevented cleanly', async () => {
    const repo = new MemoryRepository(false);
    let purgeCalls = 0;
    let releaseFirstRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    });

    const origPurge = repo.purgeExpiredEphemeralRecords.bind(repo);
    repo.purgeExpiredEphemeralRecords = async (opts) => {
      purgeCalls += 1;
      await gate;
      return origPurge(opts);
    };

    const logs: string[] = [];
    const scheduler = startRetentionCleanupScheduler(repo, {
      intervalMs: 60_000,
      logSink: (line) => logs.push(line),
    });

    try {
      // Overlapping scheduler.runOnce() calls
      const p1 = scheduler.runOnce();
      const p2 = scheduler.runOnce();
      // Independent direct executeRetentionCleanup against the same MemoryRepository while p1 holds memory_mutex
      const p3 = executeRetentionCleanup(repo, {
        trigger: 'manual',
        logSink: (line) => logs.push(line),
      });

      // Give p1 a microtask to enter purgeExpiredEphemeralRecords
      await new Promise((r) => setTimeout(r, 15));
      releaseFirstRun();

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.equal(r1.status, 'succeeded');
      assert.equal(r2.status, 'skipped_contended');
      assert.equal(r3.status, 'skipped_contended');
      assert.equal(r3.coordinationMode, 'memory_mutex');
      assert.equal(purgeCalls, 1, 'purgeExpiredEphemeralRecords must only run once during overlap');
    } finally {
      await scheduler.stop();
    }
  });

  test('5b. PostgresRepository.tryWithRetentionCleanupLock prevents overlapping execution via pg_try_advisory_lock and destroys poisoned connections on uncertain lock error', async () => {
    // Case A: Lock contention (locked = false) -> skips cleanup and releases client immediately
    {
      let released = false;
      let destroyed = false;
      const queries: string[] = [];
      const mockClient = {
        query: async (sql: string) => {
          queries.push(sql);
          if (sql.includes('pg_try_advisory_lock')) {
            return { rows: [{ locked: false }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release: (destroy?: boolean) => {
          released = true;
          if (destroy) destroyed = true;
        },
      };
      const mockPool = {
        connect: async () => mockClient,
        query: async () => {
          throw new Error('pool.query must not be called when lock is contended');
        },
      };
      const pgRepo = new PostgresRepository(mockPool as unknown as Pool);
      const report = await executeRetentionCleanup(pgRepo, {
        trigger: 'cli',
        logSink: () => {},
      });

      assert.equal(report.status, 'skipped_contended');
      assert.equal(report.lockAcquired, false);
      assert.equal(report.coordinationMode, 'postgres_advisory_lock');
      assert.equal(released, true);
      assert.equal(destroyed, false);
      assert.equal(queries.length, 1);
      assert.match(queries[0], /pg_try_advisory_lock/);
    }

    // Case B: Lock acquired (locked = true) -> executes all 7 deletes on locked client, unlocks, and releases cleanly
    {
      let released = false;
      let destroyed = false;
      const queries: string[] = [];
      const mockClient = {
        query: async (sql: string) => {
          queries.push(sql);
          if (sql.includes('pg_try_advisory_lock')) {
            return { rows: [{ locked: true }], rowCount: 1 };
          }
          if (sql.includes('pg_advisory_unlock')) {
            return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
          }
          return { rows: [], rowCount: 2 };
        },
        release: (destroy?: boolean) => {
          released = true;
          if (destroy) destroyed = true;
        },
      };
      const mockPool = {
        connect: async () => mockClient,
      };
      const pgRepo = new PostgresRepository(mockPool as unknown as Pool);
      const report = await executeRetentionCleanup(pgRepo, {
        trigger: 'cli',
        limit: 250,
        logSink: () => {},
      });

      assert.equal(report.status, 'succeeded');
      assert.equal(report.lockAcquired, true);
      assert.equal(report.coordinationMode, 'postgres_advisory_lock');
      assert.equal(report.totalDeleted, 14);
      assert.equal(released, true);
      assert.equal(destroyed, false);
      assert.match(queries[0], /pg_try_advisory_lock/);
      assert.match(queries[queries.length - 1], /pg_advisory_unlock/);
      assert.equal(queries.filter((q) => q.includes('DELETE FROM')).length, 7);
    }

    // Case C: Uncertain pg_try_advisory_lock failure -> destroys client via release(true) and isolates failure
    {
      let released = false;
      let destroyed = false;
      const mockClient = {
        query: async () => {
          throw new Error('socket timeout during pg_try_advisory_lock postgresql://u:pw@db:5432/app');
        },
        release: (destroy?: boolean) => {
          released = true;
          if (destroy) destroyed = true;
        },
      };
      const mockPool = {
        connect: async () => mockClient,
      };
      const pgRepo = new PostgresRepository(mockPool as unknown as Pool);
      const report = await executeRetentionCleanup(pgRepo, {
        trigger: 'scheduler',
        logSink: () => {},
      });

      assert.equal(report.status, 'failed');
      assert.equal(released, true);
      assert.equal(destroyed, true, 'Uncertain advisory lock state must destroy pooled client');
      assert.doesNotMatch(report.error || '', /u:pw@/);
    }
  });

  test('6. Shutdown cleanly stops timers, awaits active in-flight work, and prevents subsequent executions', async () => {
    const repo = new MemoryRepository(false);
    let resolveInFlight!: () => void;
    let inFlightFinished = false;
    let purgeInvocations = 0;

    const origPurge = repo.purgeExpiredEphemeralRecords.bind(repo);
    repo.purgeExpiredEphemeralRecords = async (opts) => {
      purgeInvocations += 1;
      await new Promise<void>((resolve) => {
        resolveInFlight = resolve;
      });
      const res = await origPurge(opts);
      inFlightFinished = true;
      return res;
    };

    const scheduler = startRetentionCleanupScheduler(repo, {
      intervalMs: 25,
      logSink: () => {},
    });

    const activeRun = scheduler.runOnce();
    await new Promise((r) => setTimeout(r, 15));

    let stopResolved = false;
    const stopPromise = scheduler.stop().then(() => {
      stopResolved = true;
    });

    // stop() must wait for active in-flight work to finish cleanly before resolving
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(stopResolved, false);
    assert.equal(scheduler.getState().running, false);

    resolveInFlight();
    const report = await activeRun;
    await stopPromise;

    assert.equal(stopResolved, true);
    assert.equal(inFlightFinished, true);
    assert.equal(report.status, 'succeeded');

    // No further ticks or manual runOnce execute after stop()
    await new Promise((r) => setTimeout(r, 60));
    const postStop = await scheduler.runOnce();
    assert.equal(postStop.status, 'skipped_stopped');
    assert.equal(purgeInvocations, 1);
  });

  test('7. MemoryRepository compatibility with full Express app and multi-tenant active/committed record preservation', async () => {
    const repo = new MemoryRepository(false);
    const app = createApp(repo);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({
          email: 'mem_compat@example.com',
          password: 'securePassword123',
          fullName: 'Memory Compat',
          workspaceName: 'Memory Compat Store',
        }),
      });
      assert.equal(regRes.status, 201);
      const regData = (await regRes.json()) as any;
      const cookieHeader = regRes.headers.get('set-cookie') || '';
      const tokenMatch = cookieHeader.match(/aixshop_session=([^;]+)/);
      assert.ok(tokenMatch?.[1]);

      const pastIso = new Date(Date.now() - 60_000).toISOString();
      await repo.createSession({
        id: 'sess_stale_mem',
        sessionTokenHash: hashSessionToken('stale_mem_tok'),
        userId: regData.user.id,
        activeWorkspaceId: regData.workspace.id,
        expiresAt: pastIso,
      });
      await repo.createGuestTransferAuthorization({
        id: 'gta_committed_mem',
        workspaceId: regData.workspace.id,
        userId: regData.user.id,
        tokenHash: 'hash_gta_comm_mem',
        idempotencyKey: 'k_comm_mem',
        payloadSha256: 'sha_comm_mem',
        conflictStrategy: 'skip_existing',
        status: 'committed',
        expiresAt: pastIso,
        committedAt: pastIso,
        createdAt: pastIso,
        updatedAt: pastIso,
      });

      const scheduler = startRetentionCleanupScheduler(repo, {
        intervalMs: 60_000,
        logSink: () => {},
      });
      try {
        const res = await scheduler.runOnce();
        assert.equal(res.status, 'succeeded');
        assert.equal(res.deletedByCategory?.expiredSessionsDeleted, 1);
        assert.equal(res.deletedByCategory?.expiredPendingGuestTransfersDeleted, 0);

        // Active HTTP session and committed guest transfer remain intact
        const meRes = await fetch(`${baseUrl}/api/auth/me`, {
          headers: { Authorization: `Bearer ${tokenMatch[1]}` },
        });
        assert.equal(meRes.status, 200);
        assert.ok(await repo.getGuestTransferAuthorizationByTokenHash('hash_gta_comm_mem'));
      } finally {
        await scheduler.stop();
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  test('8. CLI runner, policy resolution, error sanitization, and server.ts lifecycle wiring contracts', () => {
    // CLI flag parsing & exit codes
    assert.deepEqual(parseRetentionCleanupCliArgs(['--limit=250', '--used-token-retention-ms=86400000']), {
      limit: 250,
      usedTokenRetentionMs: 86400000,
    });
    assert.equal(
      resolveRetentionCleanupCliExitCode({
        runId: 'ret_1',
        trigger: 'cli',
        status: 'succeeded',
        startedAt: '2026-12-05T00:00:00.000Z',
        completedAt: '2026-12-05T00:00:00.010Z',
        durationMs: 10,
        coordinationMode: 'postgres_advisory_lock',
        lockAcquired: true,
        deletedByCategory: null,
        totalDeleted: 0,
      }),
      0
    );
    assert.equal(
      resolveRetentionCleanupCliExitCode({
        runId: 'ret_2',
        trigger: 'cli',
        status: 'skipped_contended',
        startedAt: '2026-12-05T00:00:00.000Z',
        completedAt: '2026-12-05T00:00:00.001Z',
        durationMs: 1,
        coordinationMode: 'postgres_advisory_lock',
        lockAcquired: false,
        deletedByCategory: null,
        totalDeleted: null,
      }),
      0
    );
    assert.equal(
      resolveRetentionCleanupCliExitCode({
        runId: 'ret_3',
        trigger: 'cli',
        status: 'failed',
        startedAt: '2026-12-05T00:00:00.000Z',
        completedAt: '2026-12-05T00:00:00.001Z',
        durationMs: 1,
        coordinationMode: 'in_process_only',
        lockAcquired: false,
        deletedByCategory: null,
        totalDeleted: null,
        error: 'DB error',
      }),
      1
    );

    // Sanitizer masks credentials without password and with password
    assert.doesNotMatch(
      sanitizeRetentionErrorMessage(new Error('failed postgres://readonly@db.internal:5432/app')),
      /readonly@db/
    );
    assert.deepEqual(resolveRetentionCleanupPolicy({ intervalMs: 1000, limit: 50000 }), {
      intervalMs: 3_600_000,
      limit: 10_000,
    });

    // CLI fail-closed in production without DB and clean exit 0 in development
    const cliPath = path.join(process.cwd(), 'src/server/db/purgeExpiredRecords.ts');
    const tsxBin = path.join(process.cwd(), 'node_modules/.bin/tsx');
    const cleanEnv = {
      ...process.env,
      DATABASE_URL: '',
      SQL_HOST: '',
      PGHOST: '',
    };

    const prodProc = spawnSync(tsxBin, [cliPath, '--limit=100'], {
      env: { ...cleanEnv, NODE_ENV: 'production' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(prodProc.status, 1, `Production CLI without DB must exit 1 (stderr: ${prodProc.stderr})`);
    assert.match(prodProc.stderr, /requires durable PostgreSQL database configuration/i);

    const devProc = spawnSync(tsxBin, [cliPath, '--limit=100'], {
      env: { ...cleanEnv, NODE_ENV: 'development' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(devProc.status, 0, `Development CLI must exit 0 (stderr: ${devProc.stderr})`);
    assert.match(devProc.stdout, /retention_cleanup_completed/);

    // Verify server.ts lifecycle guard and .env.example documentation
    const serverTxt = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    assert.match(serverTxt, /process\.env\.RETENTION_CLEANUP_ENABLED === 'true' && process\.env\.NODE_ENV !== 'test'/);
    assert.match(serverTxt, /retentionCleanupHandle\.stop\(\)/);
    const envExampleTxt = fs.readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');
    assert.match(envExampleTxt, /RETENTION_CLEANUP_ENABLED="false"/);
  });
});
