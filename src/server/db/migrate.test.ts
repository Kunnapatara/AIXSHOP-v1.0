import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool, PoolConfig } from 'pg';
import {
  runMigrations,
  checkMigrationStatus,
  computeMigrationChecksum,
  getDefaultMigrationsDir,
  sanitizeDiagnosticMessage,
} from './migrate';
import { getPostgresPoolConfig } from './index';

interface TrackedClientRecord {
  id: number;
  queries: string[];
  releaseCalls: Array<boolean | Error | undefined>;
  normalReleaseCount: number;
  destroyCount: number;
  wasReturnedToPool: boolean;
}

function createFailureInjectablePool(options: {
  connectHandler?: (attempt: number) => Promise<{
    rejectUnlock?: boolean;
    unlockFalse?: boolean;
    failOnSql?: (sql: string) => Error | null;
    throwOnRelease?: Error;
    alreadyApplied?: string[];
  }>;
  rejectUnlock?: boolean;
  unlockFalse?: boolean;
  failOnSql?: (sql: string, clientId: number) => Error | null;
  throwOnRelease?: Error;
  alreadyApplied?: Array<{ id: string; checksum: string | null }>;
} = {}) {
  let nextClientId = 1;
  let connectCount = 0;
  let endCalled = 0;
  const idleQueue: any[] = [];
  const clientRecords: TrackedClientRecord[] = [];
  const appliedStore = new Map<string, string | null>(
    (options.alreadyApplied || []).map(r => [r.id, r.checksum])
  );

  const pool = {
    connect: async () => {
      connectCount += 1;
      if (idleQueue.length > 0) {
        return idleQueue.shift();
      }

      const behavior = options.connectHandler ? await options.connectHandler(connectCount) : {};
      const clientId = nextClientId++;
      const record: TrackedClientRecord = {
        id: clientId,
        queries: [],
        releaseCalls: [],
        normalReleaseCount: 0,
        destroyCount: 0,
        wasReturnedToPool: false,
      };
      clientRecords.push(record);

      let finalized = false;

      const client = {
        query: async (sql: string, params?: any[]) => {
          const trimmed = sql.trim();
          record.queries.push(trimmed);

          if (trimmed.includes('SELECT pg_advisory_unlock')) {
            if (behavior.rejectUnlock ?? options.rejectUnlock) {
              throw new Error('pg_advisory_unlock RPC failed: socket closed');
            }
            if (behavior.unlockFalse ?? options.unlockFalse) {
              return { rows: [{ pg_advisory_unlock: false }] };
            }
            return { rows: [{ pg_advisory_unlock: true }] };
          }

          if (behavior.failOnSql) {
            const err = behavior.failOnSql(trimmed);
            if (err) throw err;
          }
          if (options.failOnSql) {
            const err = options.failOnSql(trimmed, clientId);
            if (err) throw err;
          }

          if (trimmed.includes('SELECT id, checksum FROM schema_migrations')) {
            return {
              rows: Array.from(appliedStore.entries()).map(([id, checksum]) => ({ id, checksum })),
            };
          }
          if (trimmed.startsWith('INSERT INTO schema_migrations')) {
            if (params && params[0]) {
              appliedStore.set(String(params[0]), params[1] ? String(params[1]) : null);
            }
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release: (destroyOrErr?: boolean | Error) => {
          record.releaseCalls.push(destroyOrErr);
          if (finalized) {
            throw new Error(`Double release detected on client #${clientId}`);
          }
          finalized = true;

          const shouldDestroy = destroyOrErr === true || destroyOrErr instanceof Error;
          if (shouldDestroy) {
            record.destroyCount += 1;
          } else {
            record.normalReleaseCount += 1;
            record.wasReturnedToPool = true;
            idleQueue.push(client);
          }

          const relErr = behavior.throwOnRelease ?? options.throwOnRelease;
          if (relErr) {
            throw relErr;
          }
        },
      };

      return client;
    },
    end: async () => {
      endCalled += 1;
    },
  };

  return {
    pool: pool as unknown as Pool,
    clientRecords,
    idleQueue,
    getConnectCount: () => connectCount,
    getEndCalled: () => endCalled,
    getAppliedIds: () => Array.from(appliedStore.keys()),
  };
}

describe('Migration Runner Connection Safety & Poisoned Client Cleanup', () => {
  let tempDirs: string[] = [];

  function createTempMigrations(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aixshop-migrate-test-'));
    tempDirs.push(dir);
    for (const [name, sql] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), sql, 'utf-8');
    }
    return dir;
  }

  beforeEach(() => {
    tempDirs = [];
  });

  afterEach(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('1. Successful migration: advisory lock & unlock succeed, client released normally (not destroyed)', async () => {
    const dir = createTempMigrations({
      '001_init.sql': 'CREATE TABLE test_items (id TEXT PRIMARY KEY);',
    });
    const rig = createFailureInjectablePool();

    const result = await runMigrations(rig.pool, { migrationsDir: dir });

    assert.deepEqual(result.applied, ['001_init.sql']);
    assert.equal(rig.clientRecords.length, 1);
    const c = rig.clientRecords[0];
    assert.equal(c.normalReleaseCount, 1);
    assert.equal(c.destroyCount, 0);
    assert.equal(c.wasReturnedToPool, true);
    assert.ok(c.queries.some(q => q.includes('SELECT pg_advisory_lock')));
    assert.ok(c.queries.some(q => q.includes('BEGIN')));
    assert.ok(c.queries.some(q => q.includes('COMMIT')));
    assert.ok(c.queries.some(q => q.includes('SELECT pg_advisory_unlock')));
    assert.equal(rig.getEndCalled(), 0);
  });

  test('2. Migration execution failure with successful ROLLBACK & unlock: propagates error and releases safely', async () => {
    const dir = createTempMigrations({
      '001_fail.sql': 'CREATE TABLE bad_syntax (id TEXT);',
    });
    const rig = createFailureInjectablePool({
      failOnSql: (sql) => {
        if (sql.includes('CREATE TABLE bad_syntax')) {
          return new Error('relation "bad_syntax" syntax error');
        }
        return null;
      },
    });

    await assert.rejects(
      () => runMigrations(rig.pool, { migrationsDir: dir }),
      (err: any) => {
        assert.match(err.message, /bad_syntax/);
        assert.equal(err.cleanupErrors, undefined);
        return true;
      }
    );

    const c = rig.clientRecords[0];
    assert.ok(c.queries.some(q => q === 'ROLLBACK'));
    assert.ok(c.queries.some(q => q.includes('SELECT pg_advisory_unlock')));
    assert.equal(c.normalReleaseCount, 1, 'Cleanly rolled back & unlocked client is safe to return');
    assert.equal(c.destroyCount, 0);
  });

  test('3. Migration execution failure with ROLLBACK failure: destroys poisoned client and preserves primary + rollback error', async () => {
    const dir = createTempMigrations({
      '001_fail.sql': 'CREATE TABLE t_broken (id TEXT);',
    });
    const rig = createFailureInjectablePool({
      failOnSql: (sql) => {
        if (sql.includes('CREATE TABLE t_broken')) {
          return new Error('Primary SQL error: invalid constraint');
        }
        if (sql === 'ROLLBACK') {
          return new Error('ROLLBACK failed: connection reset by peer');
        }
        return null;
      },
    });

    await assert.rejects(
      () => runMigrations(rig.pool, { migrationsDir: dir }),
      (err: any) => {
        assert.match(err.message, /Primary SQL error: invalid constraint/);
        assert.ok(err.rollbackError instanceof Error);
        assert.match(err.rollbackError.message, /ROLLBACK failed/);
        assert.ok(Array.isArray(err.cleanupErrors));
        assert.equal(err.cleanupErrors[0].phase, 'rollback');
        return true;
      }
    );

    const c = rig.clientRecords[0];
    assert.equal(c.normalReleaseCount, 0, 'Must NEVER normally release client after ROLLBACK failure');
    assert.equal(c.destroyCount, 1, 'Must destroy client via release(true)');
    assert.equal(c.wasReturnedToPool, false);
  });

  test('3b. BEGIN transaction failure: destroys poisoned client instead of returning uncertain connection', async () => {
    const dir = createTempMigrations({
      '001_begin_fail.sql': 'CREATE TABLE t_ok (id TEXT);',
    });
    const rig = createFailureInjectablePool({
      failOnSql: (sql) => (sql === 'BEGIN' ? new Error('BEGIN aborted: server shutting down') : null),
    });

    await assert.rejects(
      () => runMigrations(rig.pool, { migrationsDir: dir }),
      (err: any) => {
        assert.match(err.message, /BEGIN aborted/);
        return true;
      }
    );

    const c = rig.clientRecords[0];
    assert.equal(c.normalReleaseCount, 0);
    assert.equal(c.destroyCount, 1);
  });

  test('4. Advisory-lock acquisition query failure: destroys client, does not attempt unlock, propagates original error', async () => {
    const dir = createTempMigrations({
      '001_init.sql': 'CREATE TABLE t_ok (id TEXT);',
    });
    const rig = createFailureInjectablePool({
      failOnSql: (sql) =>
        sql.includes('SELECT pg_advisory_lock')
          ? new Error('pg_advisory_lock timeout: lock state uncertain')
          : null,
    });

    await assert.rejects(
      () => runMigrations(rig.pool, { migrationsDir: dir }),
      (err: any) => {
        assert.match(err.message, /pg_advisory_lock timeout/);
        return true;
      }
    );

    const c = rig.clientRecords[0];
    assert.ok(!c.queries.some(q => q.includes('SELECT pg_advisory_unlock')));
    assert.equal(c.normalReleaseCount, 0, 'Must destroy client when lock acquisition fails with uncertain lock state');
    assert.equal(c.destroyCount, 1);
  });

  test('5. Advisory-unlock query failure (thrown error and false return): destroys poisoned client cleanly', async () => {
    const dir = createTempMigrations({
      '001_init.sql': 'CREATE TABLE t_ok (id TEXT);',
    });

    // 5a: pg_advisory_unlock rejects
    const rigThrow = createFailureInjectablePool({ rejectUnlock: true });
    const res1 = await runMigrations(rigThrow.pool, { migrationsDir: dir });
    assert.deepEqual(res1.applied, ['001_init.sql']);
    assert.equal(rigThrow.clientRecords[0].normalReleaseCount, 0);
    assert.equal(rigThrow.clientRecords[0].destroyCount, 1);

    // 5b: pg_advisory_unlock returns false
    const rigFalse = createFailureInjectablePool({ unlockFalse: true });
    const res2 = await runMigrations(rigFalse.pool, { migrationsDir: dir });
    assert.deepEqual(res2.applied, ['001_init.sql']);
    assert.equal(rigFalse.clientRecords[0].normalReleaseCount, 0);
    assert.equal(rigFalse.clientRecords[0].destroyCount, 1);
  });

  test('6. Migration failure followed by unlock failure: keeps primary error, records unlock diagnostic, destroys client once', async () => {
    const dir = createTempMigrations({
      '001_fail.sql': 'CREATE TABLE t_broken (id TEXT);',
    });
    const rig = createFailureInjectablePool({
      rejectUnlock: true,
      failOnSql: (sql) =>
        sql.includes('CREATE TABLE t_broken')
          ? new Error('Primary migration failure: column type mismatch')
          : null,
    });

    await assert.rejects(
      () => runMigrations(rig.pool, { migrationsDir: dir }),
      (err: any) => {
        assert.match(err.message, /Primary migration failure: column type mismatch/);
        assert.ok(err.unlockError instanceof Error);
        assert.match(err.unlockError.message, /pg_advisory_unlock RPC failed/);
        assert.ok(Array.isArray(err.cleanupErrors));
        assert.equal(err.cleanupErrors.some((e: any) => e.phase === 'unlock'), true);
        return true;
      }
    );

    const c = rig.clientRecords[0];
    assert.equal(c.normalReleaseCount, 0);
    assert.equal(c.destroyCount, 1);
    assert.equal(c.releaseCalls.length, 1);
  });

  test('7. Connection cleanup idempotency: rollback fail + unlock fail + release throws still calls destroy exactly once and preserves primary error', async () => {
    const dir = createTempMigrations({
      '001_fail.sql': 'CREATE TABLE t_multi_fail (id TEXT);',
    });
    const rig = createFailureInjectablePool({
      rejectUnlock: true,
      throwOnRelease: new Error('Secondary client.release error'),
      failOnSql: (sql) => {
        if (sql.includes('CREATE TABLE t_multi_fail')) {
          return new Error('Primary DDL failure');
        }
        if (sql === 'ROLLBACK') {
          return new Error('Rollback connection dropped');
        }
        return null;
      },
    });

    await assert.rejects(
      () => runMigrations(rig.pool, { migrationsDir: dir }),
      (err: any) => {
        assert.equal(err.message, 'Primary DDL failure');
        assert.equal(err.cleanupErrors.length, 3);
        assert.deepEqual(
          err.cleanupErrors.map((e: any) => e.phase),
          ['rollback', 'unlock', 'release']
        );
        return true;
      }
    );

    const c = rig.clientRecords[0];
    assert.equal(c.releaseCalls.length, 1, 'release() must be called at most once');
    assert.equal(c.destroyCount, 1);
    assert.equal(c.normalReleaseCount, 0);
  });

  test('8. Pool/client acquisition failure: zero client unlock/release/destroy calls and internal pool still ends cleanly', async () => {
    const dir = createTempMigrations({
      '001_init.sql': 'CREATE TABLE t_ok (id TEXT);',
    });
    const acquireErr = new Error('Pool exhausted: connect timeout');
    const rig = createFailureInjectablePool({
      connectHandler: async () => {
        throw acquireErr;
      },
    });

    await assert.rejects(
      () => runMigrations(rig.pool, { migrationsDir: dir }),
      (err: any) => {
        assert.equal(err.message, 'Pool exhausted: connect timeout');
        return true;
      }
    );

    assert.equal(rig.clientRecords.length, 0);
    assert.equal(rig.getEndCalled(), 0, 'Caller-provided pool must not be closed by runner');

    // Internal pool when no customPool provided
    const origUrl = process.env.DATABASE_URL;
    const origConnect = Pool.prototype.connect;
    const origEnd = Pool.prototype.end;
    let internalEndCalls = 0;

    process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/testdb';
    Pool.prototype.connect = async function () {
      throw new Error('ECONNREFUSED acquiring pool client');
    };
    Pool.prototype.end = async function () {
      internalEndCalls += 1;
    };

    try {
      await assert.rejects(
        () => runMigrations(undefined, { migrationsDir: dir }),
        (err: any) => {
          assert.match(err.message, /ECONNREFUSED acquiring pool client/);
          return true;
        }
      );
      assert.equal(internalEndCalls, 1);
    } finally {
      Pool.prototype.connect = origConnect;
      Pool.prototype.end = origEnd;
      if (origUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = origUrl;
    }
  });

  test('9. Normal sequential migrations: runs 001 -> 002 -> 003 in alphabetical order inside separate transactions', async () => {
    const dir = createTempMigrations({
      '003_third.sql': 'CREATE TABLE step_three (id INT);',
      '001_first.sql': 'CREATE TABLE step_one (id INT);',
      '002_second.sql': 'CREATE TABLE step_two (id INT);',
      'README.txt': 'ignore non-sql file',
    });
    const rig = createFailureInjectablePool();

    const result = await runMigrations(rig.pool, { migrationsDir: dir });

    assert.deepEqual(result.applied, ['001_first.sql', '002_second.sql', '003_third.sql']);
    assert.equal(result.totalMigrations, 3);

    const c = rig.clientRecords[0];
    const executionOrder = c.queries.filter(
      q => q.includes('CREATE TABLE step_') || q === 'BEGIN' || q === 'COMMIT'
    );
    assert.deepEqual(executionOrder, [
      'BEGIN',
      'CREATE TABLE step_one (id INT);',
      'COMMIT',
      'BEGIN',
      'CREATE TABLE step_two (id INT);',
      'COMMIT',
      'BEGIN',
      'CREATE TABLE step_three (id INT);',
      'COMMIT',
    ]);
    assert.equal(c.normalReleaseCount, 1);
    assert.equal(c.destroyCount, 0);
  });

  test('10. Repeated execution after failed run: poisoned client #1 is destroyed & never reused; run #2 uses fresh healthy client #2', async () => {
    const dir = createTempMigrations({
      '001_first.sql': 'CREATE TABLE step_one (id INT);',
      '002_second.sql': 'CREATE TABLE step_two (id INT);',
    });

    const rig = createFailureInjectablePool({
      connectHandler: async (attempt) => {
        if (attempt === 1) {
          return {
            failOnSql: (sql) => {
              if (sql.includes('CREATE TABLE step_two')) {
                return new Error('Temporary failure on step_two');
              }
              if (sql === 'ROLLBACK') {
                return new Error('Connection #1 corrupted during rollback');
              }
              return null;
            },
          };
        }
        return {};
      },
    });

    // Run 1 applies 001_first.sql, then poisons Client #1 on 002_second.sql + ROLLBACK failure
    await assert.rejects(
      () => runMigrations(rig.pool, { migrationsDir: dir }),
      (err: any) => {
        assert.match(err.message, /Temporary failure on step_two/);
        return true;
      }
    );

    assert.equal(rig.clientRecords.length, 1);
    assert.equal(rig.clientRecords[0].destroyCount, 1);
    assert.equal(rig.clientRecords[0].normalReleaseCount, 0);
    assert.equal(rig.idleQueue.length, 0, 'Poisoned client #1 must NOT be in idle pool');

    // Run 2 acquires fresh Client #2 (never poisoned Client #1) and applies remaining 002_second.sql cleanly
    const run2 = await runMigrations(rig.pool, { migrationsDir: dir });
    assert.deepEqual(run2.alreadyApplied, ['001_first.sql']);
    assert.deepEqual(run2.applied, ['002_second.sql']);

    assert.equal(rig.clientRecords.length, 2);
    assert.equal(rig.clientRecords[1].normalReleaseCount, 1);
    assert.equal(rig.clientRecords[1].destroyCount, 0);
    assert.equal(rig.idleQueue.length, 1);
  });

  test('11. checkMigrationStatus() destroys client on mid-query failure and releases cleanly on success', async () => {
    const dir = createTempMigrations({
      '001_init.sql': 'CREATE TABLE step_one (id INT);',
    });

    const failingRig = createFailureInjectablePool({
      failOnSql: (sql) =>
        sql.includes('information_schema.tables')
          ? new Error('Catalog metadata query error')
          : null,
    });

    await assert.rejects(
      () => checkMigrationStatus(failingRig.pool, { migrationsDir: dir }),
      (err: any) => {
        assert.match(err.message, /Catalog metadata query error/);
        return true;
      }
    );
    assert.equal(failingRig.clientRecords[0].normalReleaseCount, 0);
    assert.equal(failingRig.clientRecords[0].destroyCount, 1);

    const healthyRig = createFailureInjectablePool();
    const status = await checkMigrationStatus(healthyRig.pool, { migrationsDir: dir });
    assert.equal(status.pendingCount, 1);
    assert.equal(healthyRig.clientRecords[0].normalReleaseCount, 1);
    assert.equal(healthyRig.clientRecords[0].destroyCount, 0);
    assert.equal(status.diagnostics?.cleanupSucceeded, true);
    assert.equal(status.diagnostics?.connectionCleanup, 'released');
  });

  test('12. Task F: Successful migration + unlock failure exposes structured post-commit diagnostics without false rollback', async () => {
    const dir = createTempMigrations({
      '001_init.sql': 'CREATE TABLE t_unlock_diag (id INT);',
    });

    const rigThrow = createFailureInjectablePool({ rejectUnlock: true });
    const res1 = await runMigrations(rigThrow.pool, { migrationsDir: dir });
    assert.deepEqual(res1.applied, ['001_init.sql']);
    assert.equal(res1.diagnostics?.migrationExecution, 'succeeded');
    assert.equal(res1.diagnostics?.transactionCommit, 'committed');
    assert.equal(res1.diagnostics?.advisoryLock, 'release_failed');
    assert.equal(res1.diagnostics?.connectionCleanup, 'destroyed');
    assert.equal(res1.diagnostics?.poolShutdown, 'caller_managed');
    assert.equal(res1.diagnostics?.cleanupSucceeded, false);
    assert.equal(res1.diagnostics?.cleanupErrors[0]?.phase, 'unlock');

    const rigFalse = createFailureInjectablePool({ unlockFalse: true });
    const res2 = await runMigrations(rigFalse.pool, { migrationsDir: dir });
    assert.equal(res2.diagnostics?.migrationExecution, 'succeeded');
    assert.equal(res2.diagnostics?.advisoryLock, 'release_failed');
    assert.equal(res2.diagnostics?.connectionCleanup, 'destroyed');
    assert.equal(res2.diagnostics?.cleanupSucceeded, false);
    assert.equal(res2.diagnostics?.cleanupErrors[0]?.phase, 'unlock');
  });

  test('13. Task F: client.release() failure after commit records release diagnostic and redacts credentials', async () => {
    const dir = createTempMigrations({
      '001_init.sql': 'CREATE TABLE t_release_diag (id INT);',
    });
    const rig = createFailureInjectablePool({
      throwOnRelease: new Error('release failed on postgresql://dbadmin:SuperSecretPass99@10.0.0.5:5432/prod password=rawsecret'),
    });

    const res = await runMigrations(rig.pool, { migrationsDir: dir });
    assert.deepEqual(res.applied, ['001_init.sql']);
    assert.equal(res.diagnostics?.migrationExecution, 'succeeded');
    assert.equal(res.diagnostics?.transactionCommit, 'committed');
    assert.equal(res.diagnostics?.connectionCleanup, 'release_failed');
    assert.equal(res.diagnostics?.cleanupSucceeded, false);
    assert.equal(res.diagnostics?.cleanupErrors.length, 1);
    assert.equal(res.diagnostics?.cleanupErrors[0].phase, 'release');
    assert.match(res.diagnostics?.cleanupErrors[0].message || '', /postgresql:\/\/\*\*\*@10\.0\.0\.5:5432\/prod/);
    assert.doesNotMatch(res.diagnostics?.cleanupErrors[0].message || '', /SuperSecretPass99|rawsecret/);
  });

  test('14. Task F: Internal pool.end() failure records pool_end diagnostic cleanly and redacts connection URL credentials', async () => {
    const dir = createTempMigrations({
      '001_init.sql': 'CREATE TABLE t_pool_end_diag (id INT);',
    });
    const origUrl = process.env.DATABASE_URL;
    const origConnect = Pool.prototype.connect;
    const origEnd = Pool.prototype.end;
    const origErr = console.error;
    const logged: string[] = [];
    console.error = (...args: any[]) => logged.push(args.map(String).join(' '));

    process.env.DATABASE_URL = 'postgresql://miguser:SecretPw123@127.0.0.1:5432/testdb';
    Pool.prototype.connect = async function () {
      return {
        query: async (sql: string) => {
          if (sql.includes('SELECT id, checksum FROM schema_migrations')) return { rows: [] };
          if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      } as any;
    };
    Pool.prototype.end = async function () {
      throw new Error('pool.end socket hangup postgresql://miguser:SecretPw123@127.0.0.1:5432/testdb');
    };

    try {
      const res = await runMigrations(undefined, { migrationsDir: dir });
      assert.equal(res.diagnostics?.migrationExecution, 'succeeded');
      assert.equal(res.diagnostics?.transactionCommit, 'committed');
      assert.equal(res.diagnostics?.poolShutdown, 'close_failed');
      assert.equal(res.diagnostics?.cleanupSucceeded, false);
      assert.equal(res.diagnostics?.cleanupErrors[0]?.phase, 'pool_end');
      assert.doesNotMatch(res.diagnostics?.cleanupErrors[0]?.message || '', /SecretPw123/);
      assert.doesNotMatch(logged.join('\n'), /SecretPw123/);
    } finally {
      console.error = origErr;
      Pool.prototype.connect = origConnect;
      Pool.prototype.end = origEnd;
      if (origUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = origUrl;
    }
  });

  test('15. Task F: Multiple sequential cleanup failures (rollback + unlock + release + pool_end) and checkMigrationStatus() cleanup diagnostics', async () => {
    const dir = createTempMigrations({
      '001_fail.sql': 'CREATE TABLE t_all_fail (id INT);',
    });
    const origUrl = process.env.DATABASE_URL;
    const origConnect = Pool.prototype.connect;
    const origEnd = Pool.prototype.end;

    process.env.DATABASE_URL = 'postgresql://u:s3cr3t@127.0.0.1:5432/testdb';
    Pool.prototype.connect = async function () {
      return {
        query: async (sql: string) => {
          if (sql.includes('SELECT id, checksum FROM schema_migrations')) return { rows: [] };
          if (sql.includes('CREATE TABLE t_all_fail')) throw new Error('Primary failure on DDL');
          if (sql === 'ROLLBACK') throw new Error('Rollback error password=leak_rb');
          if (sql.includes('pg_advisory_unlock')) throw new Error('Unlock error postgres://user:leak_ul@host/db');
          return { rows: [], rowCount: 0 };
        },
        release: () => {
          throw new Error('Release error token=leak_rel');
        },
      } as any;
    };
    Pool.prototype.end = async function () {
      throw new Error('Pool end error postgresql://user:leak_end@host/db');
    };

    try {
      await assert.rejects(
        () => runMigrations(undefined, { migrationsDir: dir }),
        (err: any) => {
          assert.equal(err.message, 'Primary failure on DDL');
          assert.deepEqual(
            err.cleanupErrors.map((e: any) => e.phase),
            ['rollback', 'unlock', 'release', 'pool_end']
          );
          assert.equal(err.migrationDiagnostics.migrationExecution, 'failed');
          assert.equal(err.migrationDiagnostics.transactionCommit, 'rollback_failed');
          assert.equal(err.migrationDiagnostics.advisoryLock, 'release_failed');
          assert.equal(err.migrationDiagnostics.connectionCleanup, 'release_failed');
          assert.equal(err.migrationDiagnostics.poolShutdown, 'close_failed');
          assert.equal(err.migrationDiagnostics.cleanupSucceeded, false);
          const joined = err.migrationDiagnostics.cleanupErrors.map((e: any) => e.message).join('\n');
          assert.doesNotMatch(joined, /leak_rb|leak_ul|leak_rel|leak_end/);
          return true;
        }
      );

      // checkMigrationStatus cleanup failure diagnostics
      const badStatusPool = createFailureInjectablePool({
        throwOnRelease: new Error('Status release fail password=leak_st'),
      });
      const st = await checkMigrationStatus(badStatusPool.pool, { migrationsDir: dir });
      assert.equal(st.diagnostics?.cleanupSucceeded, false);
      assert.equal(st.diagnostics?.connectionCleanup, 'release_failed');
      assert.doesNotMatch(st.diagnostics?.cleanupErrors[0]?.message || '', /leak_st/);
    } finally {
      Pool.prototype.connect = origConnect;
      Pool.prototype.end = origEnd;
      if (origUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = origUrl;
    }
  });
});

describe('Migration 020 Populated Shopify Provenance Backfill (Live PostgreSQL)', () => {
  const hasLivePg = Boolean(process.env.DATABASE_URL || process.env.SQL_HOST || process.env.PGHOST);
  const skipReason = hasLivePg
    ? false
    : 'Live PostgreSQL environment (DATABASE_URL / SQL_HOST / PGHOST) is not configured';

  function copyMigrationSubset(targetDir: string, maxPrefix: number): string[] {
    const sourceDir = getDefaultMigrationsDir();
    const files = fs
      .readdirSync(sourceDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .filter((f) => {
        const num = parseInt(f.slice(0, 3), 10);
        return !Number.isNaN(num) && num >= 1 && num <= maxPrefix;
      });
    for (const file of files) {
      fs.copyFileSync(path.join(sourceDir, file), path.join(targetDir, file));
    }
    return files;
  }

  const MIG020_DB_PREFIX = 'aixshop_mig020_test_';

  function buildTempDbName(tag: string): string {
    const safeTag = tag.toLowerCase().replace(/[^a-z0-9]/g, '');
    const candidate = `${MIG020_DB_PREFIX}${safeTag}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    if (!/^aixshop_mig020_test_[a-z0-9_]+$/.test(candidate) || candidate.length > 63) {
      throw new Error(`Invalid temporary PostgreSQL database identifier: ${candidate}`);
    }
    return candidate;
  }

  function buildDatabasePoolConfig(baseConfig: PoolConfig, targetDbName: string): PoolConfig {
    if (baseConfig.connectionString) {
      const parsed = new URL(baseConfig.connectionString);
      parsed.pathname = `/${targetDbName}`;
      return {
        ...baseConfig,
        connectionString: parsed.toString(),
      };
    }
    return {
      ...baseConfig,
      database: targetDbName,
    };
  }

  async function withIsolatedTempDatabase(
    tag: string,
    fn: (ctx: { dbName: string; originalDbName: string; isolatedPool: Pool }) => Promise<void>
  ): Promise<void> {
    const pgConfig = getPostgresPoolConfig();
    assert.ok(pgConfig, 'Live PostgreSQL pool configuration must be available');

    const dbName = buildTempDbName(tag);
    const adminPool = new Pool(pgConfig);
    let isolatedPool: Pool | null = null;
    let dbCreated = false;
    let originalDbName = '';
    let testFailed = false;

    try {
      const origRes = await adminPool.query<{ db: string }>('SELECT current_database() AS db');
      originalDbName = origRes.rows[0]?.db || '';
      assert.ok(originalDbName, 'Administrative connection must resolve current_database()');
      assert.notEqual(dbName, originalDbName, 'Temporary database name must differ from original database');

      await adminPool.query(`CREATE DATABASE "${dbName}"`);
      dbCreated = true;

      isolatedPool = new Pool(buildDatabasePoolConfig(pgConfig, dbName));
      const dbCheck = await isolatedPool.query<{ db: string }>('SELECT current_database() AS db');
      assert.equal(
        dbCheck.rows[0]?.db,
        dbName,
        'Isolated test pool must execute strictly inside its disposable temporary database'
      );
      console.log(`[Migration 020 Live PG] Using isolated database="${dbName}" (preserved="${originalDbName}")`);

      await fn({ dbName, originalDbName, isolatedPool });
    } catch (err) {
      testFailed = true;
      throw err;
    } finally {
      const cleanupErrors: string[] = [];

      if (isolatedPool) {
        try {
          await isolatedPool.end();
        } catch (endErr) {
          cleanupErrors.push(`isolatedPool.end: ${sanitizeDiagnosticMessage(endErr)}`);
        }
      }

      if (dbCreated) {
        assert.ok(
          dbName.startsWith(MIG020_DB_PREFIX) && dbName !== originalDbName,
          'Refusing to drop non-temporary database'
        );
        try {
          const verRes = await adminPool.query<{ ver: string }>('SHOW server_version_num');
          const serverVersionNum = parseInt(verRes.rows[0]?.ver || '0', 10);
          if (serverVersionNum >= 130000) {
            await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
          } else {
            await adminPool.query(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
              [dbName]
            );
            await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
          }
          const postCheck = await adminPool.query<{ db: string }>('SELECT current_database() AS db');
          assert.equal(
            postCheck.rows[0]?.db,
            originalDbName,
            `Original database "${originalDbName}" must remain intact after cleanup`
          );
          console.log(`[Migration 020 Live PG] Cleaned up "${dbName}"; "${originalDbName}" verified intact`);
        } catch (dropErr) {
          cleanupErrors.push(`dropDatabase(${dbName}): ${sanitizeDiagnosticMessage(dropErr)}`);
        }
      }

      try {
        await adminPool.end();
      } catch (adminEndErr) {
        cleanupErrors.push(`adminPool.end: ${sanitizeDiagnosticMessage(adminEndErr)}`);
      }

      if (cleanupErrors.length > 0) {
        const msg = `[Migration 020 Live Test Cleanup Failure] ${cleanupErrors.join('; ')}`;
        console.error(msg);
        if (!testFailed) {
          throw new Error(msg);
        }
      }
    }
  }

  test(
    '16. Populated Shopify provenance backfill via Migration 020 preserves all records, exemptions, metadata, conflict rows, checksums, and idempotency',
    { skip: skipReason },
    async () => {
      const tempMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aixshop-mig020-live-'));

      try {
        await withIsolatedTempDatabase('backfill', async ({ isolatedPool }) => {
        // 1. Apply Migrations 001–019 in isolated temporary database (before 020 exists)
        const files019 = copyMigrationSubset(tempMigDir, 19);
        assert.equal(files019.length, 19, 'Expected exactly 19 pre-020 migration files');
        const preRun = await runMigrations(isolatedPool, { migrationsDir: tempMigDir });
        assert.equal(preRun.applied.length, 19);

        // 2. Seed two distinct workspaces + representative populated Shopify provenance records
        const wsA = 'ws_mig020_alpha';
        const wsB = 'ws_mig020_beta';
        await isolatedPool.query(
          `INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)`,
          [wsA, 'Alpha Shopify Store', 'alpha-mig020', wsB, 'Beta Shopify Store', 'beta-mig020']
        );

        const tsNormal = '2026-11-15T10:00:00.000Z';
        const tsGift = '2026-11-16T11:15:00.000Z';
        const tsConflict = '2026-11-17T12:30:00.000Z';
        const tsBeta1 = '2026-11-18T08:45:00.000Z';
        const tsBetaGift = '2026-11-19T09:05:00.000Z';

        await isolatedPool.query(
          `INSERT INTO shopify_product_provenance (
            workspace_id, product_id, shop_domain, shopify_product_id, shopify_gid,
            is_gift_card, source_type, shopify_updated_at, verified_at, created_at, updated_at
          ) VALUES
            ($1, 'prod_normal',   'alpha.myshopify.com', '1001', 'gid://shopify/Product/1001', FALSE, 'shopify_graphql_admin_api', '2026-11-15T10:00:00Z', $3, $3, $3),
            ($1, 'prod_gift',     'alpha.myshopify.com', '1002', 'gid://shopify/Product/1002', TRUE,  'shopify_webhook',           NULL,                   $4, $4, $4),
            ($1, 'prod_conflict', 'alpha.myshopify.com', '1003', 'gid://shopify/Product/1003', TRUE,  'shopify_graphql_admin_api', '2026-11-17T12:30:00Z', $5, $5, $5),
            ($2, 'prod_b_1',      'beta.myshopify.com',  '2001', 'gid://shopify/Product/2001', FALSE, 'shopify_graphql_admin_api', '2026-11-18T08:45:00Z', $6, $6, $6),
            ($2, 'prod_b_gift',   'beta.myshopify.com',  '2002', 'gid://shopify/Product/2002', TRUE,  'shopify_webhook',           NULL,                   $7, $7, $7)`,
          [wsA, wsB, tsNormal, tsGift, tsConflict, tsBeta1, tsBetaGift]
        );

        // Pre-create product_provenance with a conflicting destination row to verify ON CONFLICT (workspace_id, product_id) DO NOTHING
        await isolatedPool.query(`
          CREATE TABLE IF NOT EXISTS product_provenance (
            workspace_id VARCHAR(64) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            product_id VARCHAR(64) NOT NULL,
            platform VARCHAR(64) NOT NULL,
            source_classification VARCHAR(64) NOT NULL,
            external_product_id VARCHAR(255),
            external_updated_at VARCHAR(64),
            is_gift_card BOOLEAN NOT NULL DEFAULT FALSE,
            is_virtual BOOLEAN NOT NULL DEFAULT FALSE,
            is_downloadable BOOLEAN NOT NULL DEFAULT FALSE,
            gtin_exempt BOOLEAN NOT NULL DEFAULT FALSE,
            gtin_exempt_reason TEXT,
            metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (workspace_id, product_id)
          )
        `);
        await isolatedPool.query(
          `INSERT INTO product_provenance (
            workspace_id, product_id, platform, source_classification,
            external_product_id, external_updated_at, is_gift_card, is_virtual,
            is_downloadable, gtin_exempt, gtin_exempt_reason, metadata_json,
            verified_at, created_at, updated_at
          ) VALUES (
            $1, 'prod_conflict', 'woocommerce', 'woocommerce_api',
            'wc_sentinel_99', '2026-11-01T00:00:00Z', FALSE, TRUE,
            TRUE, TRUE, 'Pre-existing Sentinel', '{"sentinel":true}'::jsonb,
            '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z'
          )`,
          [wsA]
        );

        // 3. Stage Migration 020 and execute through real runMigrations()
        const files020 = copyMigrationSubset(tempMigDir, 20);
        assert.ok(files020.includes('020_platform_neutral_provenance.sql'));
        const sql020 = fs.readFileSync(path.join(tempMigDir, '020_platform_neutral_provenance.sql'), 'utf8');
        const expectedChecksum020 = computeMigrationChecksum(sql020);

        const run20 = await runMigrations(isolatedPool, { migrationsDir: tempMigDir });
        assert.deepEqual(run20.applied, ['020_platform_neutral_provenance.sql']);
        assert.equal(run20.alreadyApplied.length, 19);

        // 4. Verify source shopify_product_provenance remains intact
        const srcCountRes = await isolatedPool.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM shopify_product_provenance'
        );
        assert.equal(Number(srcCountRes.rows[0].cnt), 5, 'Source shopify_product_provenance must stay untouched');

        // 5. Verify destination product_provenance contents, mappings, conflict protection, and workspace isolation
        const destRes = await isolatedPool.query<{
          workspace_id: string;
          product_id: string;
          platform: string;
          source_classification: string;
          external_product_id: string | null;
          external_updated_at: string | null;
          is_gift_card: boolean;
          is_virtual: boolean;
          is_downloadable: boolean;
          gtin_exempt: boolean;
          gtin_exempt_reason: string | null;
          metadata_json: Record<string, any>;
          verified_at: Date;
          created_at: Date;
          updated_at: Date;
        }>('SELECT * FROM product_provenance ORDER BY workspace_id ASC, product_id ASC');

        assert.equal(destRes.rows.length, 5, 'Expected 4 backfilled rows + 1 preserved conflict row');
        const byKey = new Map(destRes.rows.map((r) => [`${r.workspace_id}:${r.product_id}`, r]));

        // Normal non-exempt product in wsA
        const rowNormal = byKey.get(`${wsA}:prod_normal`)!;
        assert.ok(rowNormal);
        assert.equal(rowNormal.platform, 'shopify');
        assert.equal(rowNormal.source_classification, 'shopify_oauth');
        assert.equal(rowNormal.external_product_id, '1001');
        assert.equal(rowNormal.external_updated_at, '2026-11-15T10:00:00Z');
        assert.equal(rowNormal.is_gift_card, false);
        assert.equal(rowNormal.is_virtual, false);
        assert.equal(rowNormal.is_downloadable, false);
        assert.equal(rowNormal.gtin_exempt, false);
        assert.equal(rowNormal.gtin_exempt_reason, null);
        assert.deepEqual(rowNormal.metadata_json, {
          shopDomain: 'alpha.myshopify.com',
          shopifyGid: 'gid://shopify/Product/1001',
          sourceType: 'shopify_graphql_admin_api',
        });
        assert.equal(rowNormal.verified_at.toISOString(), tsNormal);
        assert.equal(rowNormal.created_at.toISOString(), tsNormal);
        assert.equal(rowNormal.updated_at.toISOString(), tsNormal);

        // GTIN-exempt gift card in wsA with NULL shopify_updated_at & webhook sourceType
        const rowGift = byKey.get(`${wsA}:prod_gift`)!;
        assert.ok(rowGift);
        assert.equal(rowGift.platform, 'shopify');
        assert.equal(rowGift.source_classification, 'shopify_oauth');
        assert.equal(rowGift.external_product_id, '1002');
        assert.equal(rowGift.external_updated_at, null);
        assert.equal(rowGift.is_gift_card, true);
        assert.equal(rowGift.is_virtual, false);
        assert.equal(rowGift.is_downloadable, false);
        assert.equal(rowGift.gtin_exempt, true);
        assert.equal(rowGift.gtin_exempt_reason, 'Shopify Admin Gift Card');
        assert.deepEqual(rowGift.metadata_json, {
          shopDomain: 'alpha.myshopify.com',
          shopifyGid: 'gid://shopify/Product/1002',
          sourceType: 'shopify_webhook',
        });
        assert.equal(rowGift.verified_at.toISOString(), tsGift);

        // Conflicting destination row must NOT be overwritten (ON CONFLICT DO NOTHING)
        const rowConflict = byKey.get(`${wsA}:prod_conflict`)!;
        assert.ok(rowConflict);
        assert.equal(rowConflict.platform, 'woocommerce');
        assert.equal(rowConflict.source_classification, 'woocommerce_api');
        assert.equal(rowConflict.external_product_id, 'wc_sentinel_99');
        assert.equal(rowConflict.is_virtual, true);
        assert.equal(rowConflict.is_downloadable, true);
        assert.equal(rowConflict.gtin_exempt, true);
        assert.equal(rowConflict.gtin_exempt_reason, 'Pre-existing Sentinel');
        assert.deepEqual(rowConflict.metadata_json, { sentinel: true });

        // Workspace B isolation and parity
        const wsBRows = destRes.rows.filter((r) => r.workspace_id === wsB);
        assert.equal(wsBRows.length, 2);
        const rowBeta1 = byKey.get(`${wsB}:prod_b_1`)!;
        assert.equal(rowBeta1.external_product_id, '2001');
        assert.equal(rowBeta1.gtin_exempt, false);
        assert.equal(rowBeta1.metadata_json.shopDomain, 'beta.myshopify.com');
        const rowBetaGift = byKey.get(`${wsB}:prod_b_gift`)!;
        assert.equal(rowBetaGift.external_product_id, '2002');
        assert.equal(rowBetaGift.gtin_exempt, true);
        assert.equal(rowBetaGift.gtin_exempt_reason, 'Shopify Admin Gift Card');
        assert.equal(rowBetaGift.metadata_json.sourceType, 'shopify_webhook');

        // 6. Verify schema_migrations checksum + repeated run idempotency + checkMigrationStatus
        const migRowRes = await isolatedPool.query<{ id: string; checksum: string; checksum_verified_at: Date | null }>(
          'SELECT id, checksum, checksum_verified_at FROM schema_migrations WHERE id = $1',
          ['020_platform_neutral_provenance.sql']
        );
        assert.equal(migRowRes.rows.length, 1);
        assert.equal(migRowRes.rows[0].checksum, expectedChecksum020);
        assert.ok(migRowRes.rows[0].checksum_verified_at instanceof Date);

        const repeatRun = await runMigrations(isolatedPool, { migrationsDir: tempMigDir });
        assert.deepEqual(repeatRun.applied, [], 'Second runMigrations must be idempotent');
        assert.equal(repeatRun.alreadyApplied.length, 20);
        assert.ok(repeatRun.verifiedChecksums.includes('020_platform_neutral_provenance.sql'));

        const countAfterRepeat = await isolatedPool.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM product_provenance'
        );
        assert.equal(Number(countAfterRepeat.rows[0].cnt), 5, 'Idempotent re-run must not duplicate rows');

        const status = await checkMigrationStatus(isolatedPool, { migrationsDir: tempMigDir });
        assert.equal(status.isUpToDate, true);
        assert.equal(status.integrityVerified, true);
        assert.deepEqual(status.pendingMigrations, []);
        assert.deepEqual(status.checksumMismatches, []);
        assert.equal(status.appliedCount, 20);
        });
      } finally {
        fs.rmSync(tempMigDir, { recursive: true, force: true });
      }
    }
  );

  test(
    '17. Migration 020 failure rollback in isolated PostgreSQL schema leaves no partial DDL or schema_migrations entry',
    { skip: skipReason },
    async () => {
      const tempMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aixshop-mig020-rb-'));

      try {
        await withIsolatedTempDatabase('rollback', async ({ isolatedPool }) => {
        copyMigrationSubset(tempMigDir, 19);
        await runMigrations(isolatedPool, { migrationsDir: tempMigDir });

        await isolatedPool.query(
          `INSERT INTO workspaces (id, name, slug) VALUES ('ws_rb', 'Rollback Shop', 'rb-shop')`
        );
        await isolatedPool.query(
          `INSERT INTO shopify_product_provenance (
            workspace_id, product_id, shop_domain, shopify_product_id, shopify_gid, is_gift_card, source_type
          ) VALUES ('ws_rb', 'prod_rb', 'rb.myshopify.com', '3001', 'gid://shopify/Product/3001', TRUE, 'shopify_graphql_admin_api')`
        );

        const real020 = fs.readFileSync(
          path.join(getDefaultMigrationsDir(), '020_platform_neutral_provenance.sql'),
          'utf8'
        );
        fs.writeFileSync(
          path.join(tempMigDir, '020_platform_neutral_provenance.sql'),
          `${real020}\n-- Deliberate post-backfill failure to verify transactional DDL/DML rollback\nINSERT INTO missing_rollback_sentinel_table VALUES (1);\n`,
          'utf8'
        );

        await assert.rejects(
          () => runMigrations(isolatedPool, { migrationsDir: tempMigDir }),
          (err: any) => {
            assert.match(err.message, /missing_rollback_sentinel_table/);
            assert.equal(err.migrationDiagnostics?.transactionCommit, 'rolled_back');
            return true;
          }
        );

        const tableExistsRes = await isolatedPool.query<{ exists: boolean }>(`
          SELECT EXISTS (
            SELECT FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_name = 'product_provenance'
          ) AS "exists"
        `);
        assert.equal(tableExistsRes.rows[0]?.exists, false, 'PostgreSQL rollback must revert product_provenance DDL');

        const migRecordRes = await isolatedPool.query(
          `SELECT id FROM schema_migrations WHERE id = '020_platform_neutral_provenance.sql'`
        );
        assert.equal(migRecordRes.rows.length, 0, 'Failed migration 020 must not be recorded in schema_migrations');
        });
      } finally {
        fs.rmSync(tempMigDir, { recursive: true, force: true });
      }
    }
  );
});
