import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  checkMigrationStatus,
  computeMigrationChecksum,
  getDefaultMigrationsDir,
  runMigrations,
} from './db/migrate';

const REPO_ROOT = path.resolve(process.cwd());
const BACKUP_SCRIPT = path.join(REPO_ROOT, 'scripts/ops/backup-postgres.sh');
const RESTORE_SCRIPT = path.join(REPO_ROOT, 'scripts/ops/restore-verify-postgres.sh');

function createExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function createFakePool(handlers: {
  query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number }>;
}) {
  let released = false;
  let endCalled = false;
  const client = {
    query: handlers.query,
    release: () => {
      released = true;
    },
  };
  return {
    pool: {
      connect: async () => client,
      end: async () => {
        endCalled = true;
      },
    } as any,
    getState: () => ({ released, endCalled }),
  };
}

describe('Domain C: Offline Backup, Scratch Restore & Migration Verification Harness', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aixshop-c-harness-'));
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('1. backup-postgres.sh & restore-verify-postgres.sh safety and exit codes', () => {
    test('backup-postgres.sh fails with exit 2 (BLOCKED) when pg_dump binary is absent', () => {
      const emptyBin = path.join(tmpDir, 'empty-bin');
      fs.mkdirSync(emptyBin);
      const res = spawnSync('bash', [BACKUP_SCRIPT, tmpDir], {
        env: {
          PATH: `${emptyBin}:/usr/bin:/bin`,
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/aixshop_test',
        },
        encoding: 'utf8',
      });

      // Only strictly assert exit 2 when pg_dump is not in /usr/bin:/bin either (offline sandbox check)
      const hasSystemPgDump =
        fs.existsSync('/usr/bin/pg_dump') || fs.existsSync('/bin/pg_dump');
      if (!hasSystemPgDump) {
        assert.equal(res.status, 2);
        assert.match(res.stderr, /BLOCKED/);
      } else {
        assert.ok(res.status !== null);
      }
    });

    test('backup-postgres.sh fails with exit 1 when DATABASE_URL is missing even with pg_dump on PATH', () => {
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir);
      createExecutable(path.join(binDir, 'pg_dump'), '#!/usr/bin/env bash\nexit 0\n');

      const res = spawnSync('bash', [BACKUP_SCRIPT, tmpDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
        },
        encoding: 'utf8',
      });

      assert.equal(res.status, 1);
      assert.match(res.stderr, /DATABASE_URL must be set/);
    });

    test('backup-postgres.sh creates custom .dump artifact and matching .sha256 sidecar using shim', () => {
      const binDir = path.join(tmpDir, 'bin');
      const outDir = path.join(tmpDir, 'backups');
      fs.mkdirSync(binDir);
      createExecutable(
        path.join(binDir, 'pg_dump'),
        `#!/usr/bin/env bash
set -euo pipefail
FILE_ARG=""
for arg in "$@"; do
  case "$arg" in
    --file=*) FILE_ARG="\${arg#--file=}" ;;
  esac
done
printf 'PGDMP_SYNTHETIC_ARCHIVE_FOR_HASH_TEST\\n' > "$FILE_ARG"
`
      );

      const res = spawnSync('bash', [BACKUP_SCRIPT, outDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/aixshop_test',
        },
        encoding: 'utf8',
      });

      assert.equal(res.status, 0, res.stderr);
      const files = fs.readdirSync(outDir);
      const dumpFile = files.find((f) => f.endsWith('.dump'));
      const shaFile = files.find((f) => f.endsWith('.dump.sha256'));
      assert.ok(dumpFile, 'Expected .dump artifact to be created');
      assert.ok(shaFile, 'Expected .dump.sha256 checksum sidecar to be created');
      const shaLine = fs.readFileSync(path.join(outDir, shaFile!), 'utf8');
      assert.match(shaLine, /^[a-f0-9]{64}\s+/);
    });

    test('restore-verify-postgres.sh enforces production safety refusals before invoking pg_restore/psql', () => {
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir);
      const markerFile = path.join(tmpDir, 'invoked.marker');
      createExecutable(
        path.join(binDir, 'pg_restore'),
        `#!/usr/bin/env bash\ntouch "${markerFile}"\nexit 0\n`
      );
      createExecutable(
        path.join(binDir, 'psql'),
        `#!/usr/bin/env bash\ntouch "${markerFile}"\nexit 0\n`
      );

      const dumpPath = path.join(tmpDir, 'sample.dump');
      fs.writeFileSync(dumpPath, 'synthetic dump content');

      const baseEnv = {
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      // Missing dump argument
      const noArg = spawnSync('bash', [RESTORE_SCRIPT], { env: baseEnv, encoding: 'utf8' });
      assert.equal(noArg.status, 1);

      // NODE_ENV=production refusal
      const prodEnv = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          ...baseEnv,
          NODE_ENV: 'production',
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch',
        },
        encoding: 'utf8',
      });
      assert.equal(prodEnv.status, 1);
      assert.match(prodEnv.stderr, /NODE_ENV=production/);

      // Missing CONFIRM_SCRATCH_RESTORE
      const noConfirm = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          ...baseEnv,
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch',
        },
        encoding: 'utf8',
      });
      assert.equal(noConfirm.status, 1);
      assert.match(noConfirm.stderr, /CONFIRM_SCRATCH_RESTORE=true/);

      // SCRATCH_DATABASE_URL equals DATABASE_URL
      const sameUrl = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          ...baseEnv,
          CONFIRM_SCRATCH_RESTORE: 'true',
          DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch',
        },
        encoding: 'utf8',
      });
      assert.equal(sameUrl.status, 1);
      assert.match(sameUrl.stderr, /must NOT equal DATABASE_URL/);

      // Production-like keyword in SCRATCH_DATABASE_URL
      const prodKeyword = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          ...baseEnv,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_production_scratch',
        },
        encoding: 'utf8',
      });
      assert.equal(prodKeyword.status, 1);
      assert.match(prodKeyword.stderr, /production\/live database/);

      // Non-scratch database name
      const nonScratch = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          ...baseEnv,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_analytics',
        },
        encoding: 'utf8',
      });
      assert.equal(nonScratch.status, 1);
      assert.match(nonScratch.stderr, /must include scratch, restore_verify, drill, or test/);

      assert.equal(
        fs.existsSync(markerFile),
        false,
        'pg_restore/psql must never be invoked when safety checks fail'
      );
    });

    test('restore-verify-postgres.sh fails non-zero on corrupted .sha256 checksum artifact', () => {
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir);
      const restoreMarker = path.join(tmpDir, 'pg_restore_called');
      createExecutable(
        path.join(binDir, 'pg_restore'),
        `#!/usr/bin/env bash\ntouch "${restoreMarker}"\nexit 0\n`
      );
      createExecutable(path.join(binDir, 'psql'), '#!/usr/bin/env bash\nexit 0\n');

      const dumpPath = path.join(tmpDir, 'backup.dump');
      fs.writeFileSync(dumpPath, 'valid backup payload bytes');
      fs.writeFileSync(
        `${dumpPath}.sha256`,
        `0000000000000000000000000000000000000000000000000000000000000000  ${dumpPath}\n`
      );

      const res = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
        },
        encoding: 'utf8',
      });

      assert.notEqual(res.status, 0);
      assert.equal(
        fs.existsSync(restoreMarker),
        false,
        'pg_restore must NOT run if SHA-256 verification fails'
      );
    });

    test('restore-verify-postgres.sh fails non-zero when pg_restore fails or when migration 021 assertion rejects missing migrations', () => {
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir);

      const dumpPath = path.join(tmpDir, 'valid.dump');
      fs.writeFileSync(dumpPath, 'valid backup payload bytes');
      const shaOut = spawnSync('sha256sum', [dumpPath], { encoding: 'utf8' });
      assert.equal(shaOut.status, 0);
      fs.writeFileSync(`${dumpPath}.sha256`, shaOut.stdout);

      // Case A: pg_restore fails
      createExecutable(
        path.join(binDir, 'pg_restore'),
        '#!/usr/bin/env bash\necho "pg_restore error: corrupt archive" >&2\nexit 1\n'
      );
      createExecutable(path.join(binDir, 'psql'), '#!/usr/bin/env bash\nexit 0\n');

      const failRestore = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
        },
        encoding: 'utf8',
      });
      assert.notEqual(failRestore.status, 0);

      // Case B: pg_restore succeeds, psql shim enforces the piped DO $$ migration 021 guard on simulated incomplete schema_migrations
      createExecutable(path.join(binDir, 'pg_restore'), '#!/usr/bin/env bash\nexit 0\n');
      const capturedSqlPath = path.join(tmpDir, 'captured_sql.sql');
      createExecutable(
        path.join(binDir, 'psql'),
        `#!/usr/bin/env bash
set -euo pipefail
SQL_INPUT="$(cat)"
printf '%s' "$SQL_INPUT" > "${capturedSqlPath}"
if [ "\${SIMULATE_MISSING_021:-false}" = "true" ]; then
  if printf '%s' "$SQL_INPUT" | grep -q 'RAISE EXCEPTION'; then
    echo "ERROR: Restore verification failed: expected >= 21 migrations including 021_email_verification_and_compliance_events.sql" >&2
    exit 3
  fi
fi
exit 0
`
      );

      const missingMig = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
          SIMULATE_MISSING_021: 'true',
        },
        encoding: 'utf8',
      });
      assert.equal(missingMig.status, 3);
      assert.match(missingMig.stderr, /021_email_verification_and_compliance_events\.sql/);

      // Case C: Scratch drill succeeds when all checks pass and verifies SQL contains DO $$ assertion
      const okRes = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
          SIMULATE_MISSING_021: 'false',
        },
        encoding: 'utf8',
      });
      assert.equal(okRes.status, 0, okRes.stderr);
      assert.match(okRes.stdout, /Scratch restore verification PASSED/);
      const sentSql = fs.readFileSync(capturedSqlPath, 'utf8');
      assert.match(sentSql, /v_migration_count < 21 OR NOT v_has_latest/);
      assert.match(sentSql, /021_email_verification_and_compliance_events\.sql/);
    });
  });

  describe('2. Offline migration compatibility & integrity verification (migrate.ts)', () => {
    test('default migrations directory contains sequential 001..021 SQL files', () => {
      const migrationsDir = getDefaultMigrationsDir();
      const files = fs
        .readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort();

      assert.ok(files.length >= 21, `Expected >= 21 migrations, found ${files.length}`);
      assert.ok(files[0].startsWith('001_'));
      assert.ok(files.includes('021_email_verification_and_compliance_events.sql'));
      for (let i = 0; i < 21; i++) {
        const prefix = String(i + 1).padStart(3, '0') + '_';
        assert.ok(
          files[i].startsWith(prefix),
          `Expected migration ${i + 1} to start with ${prefix}, got ${files[i]}`
        );
      }
    });

    test('checkMigrationStatus detects pending migrations, missing SQL files, and checksum mismatches', async () => {
      const customMigDir = path.join(tmpDir, 'migrations');
      fs.mkdirSync(customMigDir);
      const sql1 = 'CREATE TABLE test_a (id INT PRIMARY KEY);\n';
      const sql2 = 'CREATE TABLE test_b (id INT PRIMARY KEY);\n';
      fs.writeFileSync(path.join(customMigDir, '001_first.sql'), sql1);
      fs.writeFileSync(path.join(customMigDir, '002_second.sql'), sql2);

      // Scenario 1: 001 applied cleanly, 002 pending
      const pendingMock = createFakePool({
        query: async (sql: string) => {
          if (sql.includes('information_schema.tables')) return { rows: [{ exists: true }] };
          if (sql.includes('information_schema.columns')) return { rows: [{ column_name: 'checksum' }] };
          if (sql.includes('FROM schema_migrations')) {
            return {
              rows: [{ id: '001_first.sql', checksum: computeMigrationChecksum(sql1) }],
            };
          }
          return { rows: [] };
        },
      });
      const pendingStatus = await checkMigrationStatus(pendingMock.pool, {
        migrationsDir: customMigDir,
      });
      assert.equal(pendingStatus.isUpToDate, false);
      assert.deepEqual(pendingStatus.pendingMigrations, ['002_second.sql']);
      assert.equal(pendingStatus.integrityVerified, true);

      // Scenario 2: missing applied file on disk
      const missingFileMock = createFakePool({
        query: async (sql: string) => {
          if (sql.includes('information_schema.tables')) return { rows: [{ exists: true }] };
          if (sql.includes('information_schema.columns')) return { rows: [{ column_name: 'checksum' }] };
          if (sql.includes('FROM schema_migrations')) {
            return {
              rows: [
                { id: '001_first.sql', checksum: computeMigrationChecksum(sql1) },
                { id: '002_second.sql', checksum: computeMigrationChecksum(sql2) },
                { id: '003_vanished.sql', checksum: 'deadbeef' },
              ],
            };
          }
          return { rows: [] };
        },
      });
      const missingStatus = await checkMigrationStatus(missingFileMock.pool, {
        migrationsDir: customMigDir,
      });
      assert.equal(missingStatus.isUpToDate, false);
      assert.equal(missingStatus.integrityVerified, false);
      assert.deepEqual(missingStatus.missingMigrationFiles, ['003_vanished.sql']);

      // Scenario 3: checksum tampering mismatch
      const checksumTamperMock = createFakePool({
        query: async (sql: string) => {
          if (sql.includes('information_schema.tables')) return { rows: [{ exists: true }] };
          if (sql.includes('information_schema.columns')) return { rows: [{ column_name: 'checksum' }] };
          if (sql.includes('FROM schema_migrations')) {
            return {
              rows: [
                { id: '001_first.sql', checksum: '0'.repeat(64) },
                { id: '002_second.sql', checksum: computeMigrationChecksum(sql2) },
              ],
            };
          }
          return { rows: [] };
        },
      });
      const tamperStatus = await checkMigrationStatus(checksumTamperMock.pool, {
        migrationsDir: customMigDir,
      });
      assert.equal(tamperStatus.isUpToDate, false);
      assert.equal(tamperStatus.integrityVerified, false);
      assert.equal(tamperStatus.checksumMismatches.length, 1);
      assert.equal(tamperStatus.checksumMismatches[0].id, '001_first.sql');

      // Scenario 4: runMigrations refuses to run when checksum mismatches or files are missing
      await assert.rejects(
        () =>
          runMigrations(
            createFakePool({
              query: async (sql: string) => {
                if (sql.includes('SELECT id, checksum FROM schema_migrations')) {
                  return {
                    rows: [{ id: '001_first.sql', checksum: '1'.repeat(64) }],
                  };
                }
                return { rows: [{ pg_advisory_unlock: true }] };
              },
            }).pool,
            { migrationsDir: customMigDir }
          ),
        /Checksum mismatch/
      );
    });
  });
});
