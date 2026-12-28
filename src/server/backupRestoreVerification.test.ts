import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  checkMigrationStatus,
  computeMigrationChecksum,
  getDefaultMigrationsDir,
  runMigrations,
} from './db/migrate';

const REPO_ROOT = path.resolve(process.cwd());
const BACKUP_SCRIPT = path.join(REPO_ROOT, 'scripts/ops/backup-postgres.sh');
const RESTORE_SCRIPT = path.join(REPO_ROOT, 'scripts/ops/restore-verify-postgres.sh');
const NODE_BIN_DIR = path.dirname(process.execPath);

function createExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

const MANIFEST_TABLES = [
  'users',
  'sessions',
  'email_verification_tokens',
  'password_reset_tokens',
  'workspaces',
  'workspace_memberships',
  'stores',
  'products',
  'variants',
  'offers',
  'evidence_documents',
  'findings',
  'action_items',
  'audit_runs',
  'audit_run_manifests',
  'audit_run_products',
  'audit_run_findings',
  'audit_run_evidence',
  'subscriptions',
  'billing_events',
  'billing_email_deliveries',
  'shopify_connections',
  'shopify_sync_runs',
  'shopify_webhook_events',
  'shopify_writeback_operations',
  'shopify_compliance_events',
  'product_provenance',
  'catalog_product_snapshots',
  'catalog_change_events',
  'storefront_verification_runs',
  'protection_risk_issues',
  'merchant_alerts',
  'alert_delivery_attempts',
  'recovery_workflow_events',
  'workspace_business_profiles',
  'store_knowledge_profiles',
  'product_intelligence_snapshots',
  'feed_platform_statuses',
  'domain_verification_challenges',
] as const;

function buildManifestJson(
  overrides: Record<string, number> = {},
  migrationCount = 24
): string {
  const tables: Record<string, number> = {};
  for (const tbl of MANIFEST_TABLES) {
    tables[tbl] = overrides[tbl] ?? 0;
  }
  return JSON.stringify({
    captured_at_utc: '2026-12-28T00:00:00Z',
    migration_count: migrationCount,
    tables,
  });
}

function createPgRestoreShim(
  binDir: string,
  options: {
    captureFile?: string;
    logCallsFile?: string;
    failOnListCode?: number;
    failOnRestoreCode?: number;
    passfileMarker?: string;
    requireMagic?: boolean;
  } = {}
): void {
  const {
    captureFile,
    logCallsFile,
    failOnListCode,
    failOnRestoreCode,
    passfileMarker,
    requireMagic = true,
  } = options;
  createExecutable(
    path.join(binDir, 'pg_restore'),
    `#!/usr/bin/env bash
set -euo pipefail
IS_LIST=0
DUMP_ARG=""
ARGS_OUT=""
for arg in "$@"; do
  ARGS_OUT+="\${arg}"$'\\n'
  if [ "$arg" = "--list" ]; then
    IS_LIST=1
  elif [[ "$arg" != -* ]]; then
    DUMP_ARG="$arg"
  fi
done
if [ -n "${passfileMarker ?? ''}" ]; then
  printf '%s' "\${PGPASSFILE:-}" > "${passfileMarker ?? ''}"
fi
if [ -n "${logCallsFile ?? ''}" ]; then
  if [ "$IS_LIST" -eq 1 ]; then
    printf 'list\\n' >> "${logCallsFile ?? ''}"
  else
    printf 'restore\\n' >> "${logCallsFile ?? ''}"
  fi
fi
if [ "$IS_LIST" -eq 1 ]; then
  if [ -n "${failOnListCode !== undefined ? String(failOnListCode) : ''}" ]; then
    echo "pg_restore: error: input file does not appear to be a valid archive" >&2
    exit ${failOnListCode ?? 1}
  fi
  if [ -z "$DUMP_ARG" ] || [ ! -s "$DUMP_ARG" ]; then
    echo "pg_restore: error: input file does not exist or is empty" >&2
    exit 1
  fi
  if [ "${requireMagic ? '1' : '0'}" = "1" ] && ! head -c 5 "$DUMP_ARG" | grep -q '^PGDMP$'; then
    echo "pg_restore: error: input file does not appear to be a valid archive" >&2
    exit 1
  fi
  printf '; Archive created for synthetic verification\\n; TOC Entries: 39\\n'
  exit 0
fi
if [ -n "${captureFile ?? ''}" ]; then
  MODE=""
  PGPASS_CONTENT=""
  if [ -n "\${PGPASSFILE:-}" ] && [ -f "\${PGPASSFILE:-}" ]; then
    MODE="$(stat -c '%a' "\${PGPASSFILE}" 2>/dev/null || stat -f '%Lp' "\${PGPASSFILE}")"
    PGPASS_CONTENT="$(cat "\${PGPASSFILE}")"
  fi
  printf 'ARGS:\\n%sEND_ARGS\\nPGPASSFILE=%s\\nMODE=%s\\nPGPASSWORD_SET=%s\\nSCRATCH_SET=%s\\nDBURL_SET=%s\\nCONTENT:%s\\n' \\
    "$ARGS_OUT" "\${PGPASSFILE:-}" "$MODE" "\${PGPASSWORD+yes}" "\${SCRATCH_DATABASE_URL+yes}" "\${DATABASE_URL+yes}" "$PGPASS_CONTENT" > "${captureFile ?? ''}"
fi
if [ -n "${failOnRestoreCode !== undefined ? String(failOnRestoreCode) : ''}" ]; then
  echo "pg_restore: error: simulated restore failure" >&2
  exit ${failOnRestoreCode ?? 1}
fi
exit 0
`
  );
}

function createPsqlShim(
  binDir: string,
  options: {
    captureFile?: string;
    capturedSqlPath?: string;
    logCallsFile?: string;
    manifestJson?: string;
    passfileMarker?: string;
    exitCode?: number;
  } = {}
): void {
  const {
    captureFile,
    capturedSqlPath,
    logCallsFile,
    manifestJson = buildManifestJson(),
    passfileMarker,
    exitCode,
  } = options;
  createExecutable(
    path.join(binDir, 'psql'),
    `#!/usr/bin/env bash
set -euo pipefail
SQL_INPUT="$(cat)"
if [ -n "${passfileMarker ?? ''}" ]; then
  printf '%s' "\${PGPASSFILE:-}" > "${passfileMarker ?? ''}"
fi
if [ -n "${logCallsFile ?? ''}" ]; then
  printf 'psql\\n' >> "${logCallsFile ?? ''}"
fi
if [ -n "${capturedSqlPath ?? ''}" ]; then
  printf '%s\\n' "$SQL_INPUT" >> "${capturedSqlPath ?? ''}"
fi
if [ -n "${captureFile ?? ''}" ]; then
  ARGS_OUT=""
  for arg in "$@"; do ARGS_OUT+="\${arg}"$'\\n'; done
  MODE=""
  PGPASS_CONTENT=""
  if [ -n "\${PGPASSFILE:-}" ] && [ -f "\${PGPASSFILE:-}" ]; then
    MODE="$(stat -c '%a' "\${PGPASSFILE}" 2>/dev/null || stat -f '%Lp' "\${PGPASSFILE}")"
    PGPASS_CONTENT="$(cat "\${PGPASSFILE}")"
  fi
  printf 'ARGS:\\n%sEND_ARGS\\nPGPASSFILE=%s\\nMODE=%s\\nPGPASSWORD_SET=%s\\nSCRATCH_SET=%s\\nDBURL_SET=%s\\nCONTENT:%s\\n' \\
    "$ARGS_OUT" "\${PGPASSFILE:-}" "$MODE" "\${PGPASSWORD+yes}" "\${SCRATCH_DATABASE_URL+yes}" "\${DATABASE_URL+yes}" "$PGPASS_CONTENT" > "${captureFile ?? ''}"
fi
if [ -n "${exitCode !== undefined ? String(exitCode) : ''}" ]; then
  exit ${exitCode ?? 1}
fi
if [ "\${SIMULATE_MISSING_022:-false}" = "true" ]; then
  if printf '%s' "$SQL_INPUT" | grep -q 'RAISE EXCEPTION'; then
    echo "ERROR: Restore verification failed: expected >= 24 migrations including 022_ai_commerce_intelligence_and_domain_verification.sql, 023, 024" >&2
    exit 3
  fi
fi
if printf '%s' "$SQL_INPUT" | grep -q 'json_build_object'; then
  printf '%s\\n' '${manifestJson.replace(/'/g, "'\\''")}'
fi
exit 0
`
  );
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
      const callLog = path.join(tmpDir, 'backup_calls.log');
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
      createPgRestoreShim(binDir, { logCallsFile: callLog, requireMagic: true });
      createPsqlShim(binDir, {
        logCallsFile: callLog,
        manifestJson: buildManifestJson({ users: 1, workspaces: 1 }),
      });

      const secret = 's3cr3tManifestLeakToken99';
      const res = spawnSync('bash', [BACKUP_SCRIPT, outDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          DATABASE_URL: `postgresql://user:${secret}@localhost:5432/aixshop_test`,
        },
        encoding: 'utf8',
      });

      assert.equal(res.status, 0, res.stderr);
      const files = fs.readdirSync(outDir);
      const dumpFile = files.find((f) => f.endsWith('.dump'));
      const shaFile = files.find((f) => f.endsWith('.dump.sha256'));
      const manifestFile = files.find((f) => f.endsWith('.dump.manifest.json'));
      assert.ok(dumpFile, 'Expected .dump artifact to be created');
      assert.ok(shaFile, 'Expected .dump.sha256 checksum sidecar to be created');
      assert.ok(manifestFile, 'Expected .dump.manifest.json sidecar to be created');
      const shaLine = fs.readFileSync(path.join(outDir, shaFile!), 'utf8');
      assert.match(shaLine, /^[a-f0-9]{64}\s+/);
      const manifestText = fs.readFileSync(path.join(outDir, manifestFile!), 'utf8');
      assert.equal(manifestText.includes(secret), false, 'Manifest must never contain credentials');
      assert.equal(res.stdout.includes(secret), false, 'Stdout must never contain credentials');
      assert.equal(res.stderr.includes(secret), false, 'Stderr must never contain credentials');
      const parsedManifest = JSON.parse(manifestText);
      assert.equal(parsedManifest.migration_count, 24);
      assert.equal(Object.keys(parsedManifest.tables).length, MANIFEST_TABLES.length);
      assert.deepEqual(
        fs.readFileSync(callLog, 'utf8').trim().split('\n'),
        ['list', 'psql'],
        'backup-postgres.sh must run pg_restore --list and psql manifest capture when tools are present'
      );

      // Corrupt archive written by pg_dump must fail non-zero at pg_restore --list
      const corruptOutDir = path.join(tmpDir, 'corrupt_backups');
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
printf 'NOT_A_REAL_PG_DUMP\\n' > "$FILE_ARG"
`
      );
      const corruptRes = spawnSync('bash', [BACKUP_SCRIPT, corruptOutDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/aixshop_test',
        },
        encoding: 'utf8',
      });
      assert.notEqual(corruptRes.status, 0, 'backup-postgres.sh must fail when pg_restore --list rejects archive');
      assert.match(corruptRes.stderr, /not appear to be a valid archive/);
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

    test('restore-verify-postgres.sh fails non-zero when pg_restore fails or when migration 022 assertion rejects missing migrations', () => {
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir);

      const dumpPath = path.join(tmpDir, 'valid.dump');
      fs.writeFileSync(dumpPath, 'PGDMP_VALID_SYNTHETIC_ARCHIVE');
      const shaOut = spawnSync('sha256sum', [dumpPath], { encoding: 'utf8' });
      assert.equal(shaOut.status, 0);
      fs.writeFileSync(`${dumpPath}.sha256`, shaOut.stdout);

      // Case A1: Corrupt archive is rejected by pg_restore --list before restore or psql
      const corruptDumpPath = path.join(tmpDir, 'corrupt.dump');
      fs.writeFileSync(corruptDumpPath, 'NOT_A_VALID_ARCHIVE');
      const corruptSha = spawnSync('sha256sum', [corruptDumpPath], { encoding: 'utf8' });
      fs.writeFileSync(`${corruptDumpPath}.sha256`, corruptSha.stdout);
      const corruptCallLog = path.join(tmpDir, 'corrupt_calls.log');
      createPgRestoreShim(binDir, { logCallsFile: corruptCallLog, requireMagic: true });
      createPsqlShim(binDir, { logCallsFile: corruptCallLog });

      const failList = spawnSync('bash', [RESTORE_SCRIPT, corruptDumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
        },
        encoding: 'utf8',
      });
      assert.notEqual(failList.status, 0);
      assert.match(failList.stderr, /not appear to be a valid archive/);
      assert.equal(failList.stdout.includes('PASSED'), false);
      assert.deepEqual(fs.readFileSync(corruptCallLog, 'utf8').trim().split('\n'), ['list']);

      // Case A2: Valid archive passes --list, then pg_restore fails on restore invocation (psql must never run)
      const restoreFailLog = path.join(tmpDir, 'restore_fail_calls.log');
      createPgRestoreShim(binDir, {
        logCallsFile: restoreFailLog,
        failOnRestoreCode: 1,
        requireMagic: true,
      });
      createPsqlShim(binDir, { logCallsFile: restoreFailLog });

      const failRestore = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
        },
        encoding: 'utf8',
      });
      assert.notEqual(failRestore.status, 0);
      assert.match(failRestore.stderr, /simulated restore failure/);
      assert.equal(failRestore.stdout.includes('PASSED'), false);
      assert.deepEqual(fs.readFileSync(restoreFailLog, 'utf8').trim().split('\n'), ['list', 'restore']);

      // Case B: pg_restore succeeds, psql shim enforces the piped DO $$ migration 022/023/024 guard on simulated incomplete schema_migrations
      const capturedSqlPath = path.join(tmpDir, 'captured_sql.sql');
      const fullManifest = buildManifestJson({ users: 1, workspaces: 1, protection_risk_issues: 2 }, 24);
      createPgRestoreShim(binDir, { requireMagic: true });
      createPsqlShim(binDir, { capturedSqlPath, manifestJson: fullManifest });

      const missingMig = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
          SIMULATE_MISSING_022: 'true',
        },
        encoding: 'utf8',
      });
      assert.equal(missingMig.status, 3);
      assert.match(missingMig.stderr, /022_ai_commerce_intelligence_and_domain_verification\.sql/);

      // Case C: Scratch drill succeeds when all checks pass and verifies SQL contains DO $$ assertion & full 39-table parity check
      fs.writeFileSync(`${dumpPath}.manifest.json`, fullManifest);
      const okRes = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:${NODE_BIN_DIR}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
          SIMULATE_MISSING_022: 'false',
        },
        encoding: 'utf8',
      });
      assert.equal(okRes.status, 0, okRes.stderr);
      assert.match(okRes.stdout, /Source-vs-restored count parity: EXACT MATCH/);
      assert.match(okRes.stdout, /Scratch restore verification PASSED/);
      const sentSql = fs.readFileSync(capturedSqlPath, 'utf8');
      assert.match(sentSql, /v_migration_count < v_min_migrations OR NOT v_has_022 OR NOT v_has_023 OR NOT v_has_024/);
      assert.match(sentSql, /022_ai_commerce_intelligence_and_domain_verification\.sql/);
      assert.match(sentSql, /023_commerce_protection_foundation\.sql/);
      assert.match(sentSql, /024_protection_composite_fk_delete_semantics\.sql/);
      assert.match(sentSql, /Orphan protection_risk_issues detected/);

      // Case D: Manifest count mismatch fails non-zero
      fs.writeFileSync(
        `${dumpPath}.manifest.json`,
        buildManifestJson({ users: 1, workspaces: 1, protection_risk_issues: 99 }, 24)
      );
      const mismatchRes = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:${NODE_BIN_DIR}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
          SIMULATE_MISSING_022: 'false',
        },
        encoding: 'utf8',
      });
      assert.notEqual(mismatchRes.status, 0);
      assert.match(mismatchRes.stderr, /Restored table count mismatch/);
      assert.equal(mismatchRes.stdout.includes('PASSED'), false);

      // Case E: Missing table key in source manifest fails closed (never treated as N/A pass)
      const incompleteSource = JSON.parse(fullManifest);
      delete incompleteSource.tables.protection_risk_issues;
      fs.writeFileSync(`${dumpPath}.manifest.json`, JSON.stringify(incompleteSource));
      const missingKeyRes = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:${NODE_BIN_DIR}:/usr/bin:/bin`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
          SIMULATE_MISSING_022: 'false',
        },
        encoding: 'utf8',
      });
      assert.notEqual(missingKeyRes.status, 0);
      assert.match(missingKeyRes.stderr, /Restored table count mismatch/);
      assert.equal(missingKeyRes.stdout.includes('PASSED'), false);

      // Case F: Companion .manifest.json present without node on PATH must fail closed (never silently skip parity)
      fs.writeFileSync(`${dumpPath}.manifest.json`, fullManifest);
      const coreutilsOnlyDir = path.join(tmpDir, 'coreutils-only');
      fs.mkdirSync(coreutilsOnlyDir);
      for (const tool of [
        'bash',
        'sh',
        'cat',
        'chmod',
        'cp',
        'rm',
        'touch',
        'head',
        'grep',
        'stat',
        'mktemp',
        'date',
        'find',
        'wc',
        'tr',
        'cut',
        'sha256sum',
      ]) {
        const found = spawnSync('which', [tool], { encoding: 'utf8' });
        if (found.status === 0 && found.stdout.trim()) {
          fs.symlinkSync(found.stdout.trim(), path.join(coreutilsOnlyDir, tool));
        }
      }
      const noNodeRes = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:${coreutilsOnlyDir}`,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:p@localhost:5432/aixshop_scratch_test',
          SIMULATE_MISSING_022: 'false',
        },
        encoding: 'utf8',
      });
      assert.notEqual(noNodeRes.status, 0);
      assert.match(noNodeRes.stderr, /node is required to verify source-vs-restored manifest parity/);
      assert.equal(noNodeRes.stdout.includes('PASSED'), false);
    });

    test('backup-postgres.sh passes sanitized URI without password to pg_dump, creates 0600 PGPASSFILE without PGPASSWORD, and deletes PGPASSFILE after success', () => {
      const binDir = path.join(tmpDir, 'bin');
      const outDir = path.join(tmpDir, 'backups');
      const captureFile = path.join(tmpDir, 'pg_dump_capture.json');
      fs.mkdirSync(binDir);

      createExecutable(
        path.join(binDir, 'pg_dump'),
        `#!/usr/bin/env bash
set -euo pipefail
MODE="$(stat -c '%a' "\${PGPASSFILE:-}" 2>/dev/null || stat -f '%Lp' "\${PGPASSFILE:-}")"
PGPASS_CONTENT="$(cat "\${PGPASSFILE:-}")"
FILE_ARG=""
ARGS_OUT=""
for arg in "$@"; do
  ARGS_OUT+="\${arg}"$'\\n'
  case "$arg" in
    --file=*) FILE_ARG="\${arg#--file=}" ;;
  esac
done
printf 'ARGS:\\n%sEND_ARGS\\nPGPASSFILE=%s\\nMODE=%s\\nPGPASSWORD_SET=%s\\nPGDATABASE_URL_SET=%s\\nCONTENT:%s\\n' \\
  "$ARGS_OUT" "\${PGPASSFILE:-}" "$MODE" "\${PGPASSWORD+yes}" "\${DATABASE_URL+yes}" "$PGPASS_CONTENT" > "${captureFile}"
printf 'PGDMP_OK\\n' > "$FILE_ARG"
`
      );
      const backupPsqlCapture = path.join(tmpDir, 'backup_psql_capture.txt');
      createPgRestoreShim(binDir, { requireMagic: true });
      createPsqlShim(binDir, { captureFile: backupPsqlCapture });

      const secret = 's3cr3tBackupPass99';
      const res = spawnSync('bash', [BACKUP_SCRIPT, outDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          DATABASE_URL: `postgresql://backup_user:${secret}@127.0.0.1:5433/aixshop_test?sslmode=require`,
        },
        encoding: 'utf8',
      });

      assert.equal(res.status, 0, res.stderr);
      const captured = fs.readFileSync(captureFile, 'utf8');
      assert.match(captured, /postgresql:\/\/backup_user@127\.0\.0\.1:5433\/aixshop_test\?sslmode=require/);
      assert.equal(captured.includes(secret), true, 'Expected password inside captured PGPASSFILE content');
      const argsSection = captured.split('END_ARGS')[0];
      assert.equal(argsSection.includes(secret), false, 'Password must NEVER appear in pg_dump argv');
      assert.match(captured, /MODE=600\n/);
      assert.match(captured, /PGPASSWORD_SET=\n/);
      assert.match(captured, /PGDATABASE_URL_SET=\n/);
      assert.match(captured, /CONTENT:127\.0\.0\.1:5433:aixshop_test:backup_user:s3cr3tBackupPass99\n/);

      const psqlCap = fs.readFileSync(backupPsqlCapture, 'utf8');
      assert.equal(psqlCap.split('END_ARGS')[0].includes(secret), false, 'Password must NEVER appear in backup psql argv');
      assert.match(psqlCap, /MODE=600\n/);
      assert.match(psqlCap, /PGPASSWORD_SET=\n/);
      assert.match(psqlCap, /DBURL_SET=\n/);

      // Ensure zero secrets in stdout/stderr and zero leftover pgpass files
      assert.equal(res.stdout.includes(secret), false);
      assert.equal(res.stderr.includes(secret), false);
      const leftovers = fs.readdirSync(tmpDir).filter((f) => f.startsWith('aixshop_pgpass.'));
      assert.deepEqual(leftovers, [], 'Temp PGPASSFILE must be deleted after backup completes');
    });

    test('restore-verify-postgres.sh passes sanitized URI without password to both pg_restore and psql, uses 0600 PGPASSFILE, and cleans up on exit', () => {
      const binDir = path.join(tmpDir, 'bin');
      const captureRestore = path.join(tmpDir, 'pg_restore_capture.txt');
      const capturePsql = path.join(tmpDir, 'psql_capture.txt');
      const callLog = path.join(tmpDir, 'restore_calls.log');
      fs.mkdirSync(binDir);

      const dumpPath = path.join(tmpDir, 'backup.dump');
      fs.writeFileSync(dumpPath, 'PGDMP_SYNTHETIC_ARCHIVE');
      const shaOut = spawnSync('sha256sum', [dumpPath], { encoding: 'utf8' });
      assert.equal(shaOut.status, 0);
      fs.writeFileSync(`${dumpPath}.sha256`, shaOut.stdout);

      createPgRestoreShim(binDir, {
        captureFile: captureRestore,
        logCallsFile: callLog,
        requireMagic: true,
      });
      createPsqlShim(binDir, {
        captureFile: capturePsql,
        logCallsFile: callLog,
      });

      const secret = 'ScratchOnlySecret42';
      const res = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:${NODE_BIN_DIR}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          CONFIRM_SCRATCH_RESTORE: 'true',
          DATABASE_URL: 'postgresql://app:other_secret@prod-db.internal:5432/aixshop_prod',
          SCRATCH_DATABASE_URL: `postgresql://restore_user:${secret}@127.0.0.1:5433/aixshop_scratch_verify?sslmode=verify-full`,
        },
        encoding: 'utf8',
      });

      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(
        fs.readFileSync(callLog, 'utf8').trim().split('\n'),
        ['list', 'restore', 'psql', 'psql']
      );
      for (const file of [captureRestore, capturePsql]) {
        const cap = fs.readFileSync(file, 'utf8');
        const argsSection = cap.split('END_ARGS')[0];
        assert.equal(argsSection.includes(secret), false, `Password leaked in CLI args (${file})`);
        assert.match(argsSection, /postgresql:\/\/restore_user@127\.0\.0\.1:5433\/aixshop_scratch_verify\?sslmode=verify-full/);
        assert.match(cap, /MODE=600\n/);
        assert.match(cap, /PGPASSWORD_SET=\n/);
        assert.match(cap, /SCRATCH_SET=\n/);
        assert.match(cap, /DBURL_SET=\n/);
        assert.match(cap, /CONTENT:127\.0\.0\.1:5433:aixshop_scratch_verify:restore_user:ScratchOnlySecret42\n/);
      }

      assert.equal(res.stdout.includes(secret), false);
      assert.equal(res.stderr.includes(secret), false);
      const leftovers = fs.readdirSync(tmpDir).filter((f) => f.startsWith('aixshop_pgpass.'));
      assert.deepEqual(leftovers, [], 'Temp PGPASSFILE must be deleted after restore completes');
    });

    test('temporary PGPASSFILE is always removed on error (pg_dump fail, sha256 fail, pg_restore fail, psql fail) and SIGTERM', async () => {
      const binDir = path.join(tmpDir, 'bin');
      const outDir = path.join(tmpDir, 'backups');
      fs.mkdirSync(binDir);

      // 1. pg_dump failure removes temp PGPASSFILE
      const seenPassfileMarker = path.join(tmpDir, 'seen_pgpass_path');
      createExecutable(
        path.join(binDir, 'pg_dump'),
        `#!/usr/bin/env bash
printf '%s' "\${PGPASSFILE:-}" > "${seenPassfileMarker}"
exit 4
`
      );
      const failDump = spawnSync('bash', [BACKUP_SCRIPT, outDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          DATABASE_URL: 'postgresql://u:FailSecret1@localhost:5432/aixshop_test',
        },
        encoding: 'utf8',
      });
      assert.equal(failDump.status, 4);
      const createdInBackup = fs.readFileSync(seenPassfileMarker, 'utf8');
      assert.ok(createdInBackup.includes('aixshop_pgpass.'));
      assert.equal(fs.existsSync(createdInBackup), false, 'Temp PGPASSFILE must be removed on pg_dump failure');
      assert.equal(failDump.stderr.includes('FailSecret1'), false);

      // Prepare valid dump + bad/good sha256 for restore tests
      const dumpPath = path.join(tmpDir, 'err.dump');
      fs.writeFileSync(dumpPath, 'PGDMP_ERR_TEST_BYTES');
      const badSha = `${dumpPath}.sha256`;
      fs.writeFileSync(badSha, `${'0'.repeat(64)}  ${dumpPath}\n`);

      // 2. Corrupted .sha256 leaves zero PGPASSFILEs
      createPgRestoreShim(binDir, { requireMagic: true });
      createPsqlShim(binDir);
      const failSha = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:FailSecret2@localhost:5432/aixshop_scratch',
        },
        encoding: 'utf8',
      });
      assert.notEqual(failSha.status, 0);
      assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.startsWith('aixshop_pgpass.')), []);

      // Fix checksum for pg_restore & psql error tests
      const shaOut = spawnSync('sha256sum', [dumpPath], { encoding: 'utf8' });
      fs.writeFileSync(badSha, shaOut.stdout);

      // 3a. pg_restore --list failure cleans up PGPASSFILE
      const seenRestoreListPassfile = path.join(tmpDir, 'seen_restore_list_pgpass');
      createPgRestoreShim(binDir, {
        passfileMarker: seenRestoreListPassfile,
        failOnListCode: 5,
      });
      const failRestoreList = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:FailSecret3@localhost:5432/aixshop_scratch',
        },
        encoding: 'utf8',
      });
      assert.equal(failRestoreList.status, 5);
      const createdInListFail = fs.readFileSync(seenRestoreListPassfile, 'utf8');
      assert.ok(createdInListFail.includes('aixshop_pgpass.'));
      assert.equal(fs.existsSync(createdInListFail), false);
      assert.equal(failRestoreList.stderr.includes('FailSecret3'), false);

      // 3b. pg_restore restore invocation failure (after --list passes) cleans up PGPASSFILE
      const seenRestorePassfile = path.join(tmpDir, 'seen_restore_pgpass');
      createPgRestoreShim(binDir, {
        passfileMarker: seenRestorePassfile,
        failOnRestoreCode: 7,
        requireMagic: true,
      });
      const failRestore = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:FailSecret3b@localhost:5432/aixshop_scratch',
        },
        encoding: 'utf8',
      });
      assert.equal(failRestore.status, 7);
      const createdInRestoreFail = fs.readFileSync(seenRestorePassfile, 'utf8');
      assert.ok(createdInRestoreFail.includes('aixshop_pgpass.'));
      assert.equal(fs.existsSync(createdInRestoreFail), false);
      assert.equal(failRestore.stderr.includes('FailSecret3b'), false);

      // 4. psql failure cleans up PGPASSFILE
      createPgRestoreShim(binDir, { requireMagic: true });
      const seenPsqlPassfile = path.join(tmpDir, 'seen_psql_pgpass');
      createPsqlShim(binDir, { passfileMarker: seenPsqlPassfile, exitCode: 6 });
      const failPsql = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          CONFIRM_SCRATCH_RESTORE: 'true',
          SCRATCH_DATABASE_URL: 'postgresql://u:FailSecret4@localhost:5432/aixshop_scratch',
        },
        encoding: 'utf8',
      });
      assert.equal(failPsql.status, 6);
      const createdInPsqlFail = fs.readFileSync(seenPsqlPassfile, 'utf8');
      assert.ok(createdInPsqlFail.includes('aixshop_pgpass.'));
      assert.equal(fs.existsSync(createdInPsqlFail), false);
      assert.equal(failPsql.stderr.includes('FailSecret4'), false);

      // 5. SIGTERM during long-running pg_dump triggers trap cleanup
      const startedMarker = path.join(tmpDir, 'sigterm_started');
      const sigtermPassfile = path.join(tmpDir, 'sigterm_pgpass_path');
      createExecutable(
        path.join(binDir, 'pg_dump'),
        `#!/usr/bin/env bash
printf '%s' "\${PGPASSFILE:-}" > "${sigtermPassfile}"
touch "${startedMarker}"
sleep 10
`
      );
      const child = spawn('bash', [BACKUP_SCRIPT, outDir], {
        detached: true,
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          DATABASE_URL: 'postgresql://u:TermSecret5@localhost:5432/aixshop_test',
        },
      });
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setInterval(() => {
          if (fs.existsSync(startedMarker) && child.pid) {
            clearInterval(timer);
            process.kill(-child.pid, 'SIGTERM');
          }
        }, 20);
        child.on('error', (err) => {
          clearInterval(timer);
          reject(err);
        });
        child.on('exit', (code) => {
          clearInterval(timer);
          resolve(code);
        });
      });
      assert.notEqual(exitCode, 0);
      const termPath = fs.readFileSync(sigtermPassfile, 'utf8');
      assert.ok(termPath.includes('aixshop_pgpass.'));
      assert.equal(fs.existsSync(termPath), false, 'Temp PGPASSFILE must be removed on SIGTERM');
    });

    test('URL-encoded credentials and special characters (:, \\, @, $, quotes, space, %s) are decoded and escaped accurately in PGPASSFILE without leaking', () => {
      const binDir = path.join(tmpDir, 'bin');
      const outDir = path.join(tmpDir, 'backups');
      const captureFile = path.join(tmpDir, 'special_capture.txt');
      const capturedPgpass = path.join(tmpDir, 'special_pgpass.txt');
      fs.mkdirSync(binDir);

      createExecutable(
        path.join(binDir, 'pg_dump'),
        `#!/usr/bin/env bash
set -euo pipefail
FILE_ARG=""
ARGS_OUT=""
for arg in "$@"; do
  ARGS_OUT+="\${arg}"$'\\n'
  case "$arg" in
    --file=*) FILE_ARG="\${arg#--file=}" ;;
  esac
done
cp "\${PGPASSFILE:-}" "${capturedPgpass}"
printf 'ARGS:%sEND_ARGS\\n' "$ARGS_OUT" > "${captureFile}"
printf 'PGDMP_SPECIAL_OK\\n' > "$FILE_ARG"
`
      );
      createPgRestoreShim(binDir, { requireMagic: true });
      createPsqlShim(binDir);

      // Decoded username: app@user
      // Decoded password: p@ss:w/ord%123# \$'"%s +end
      // Expected .pgpass escaped password (backslash -> \\, colon -> \:): p@ss\:w/ord%123# \\$'"%s +end
      const encodedUser = 'app%40user';
      const encodedPass = 'p%40ss%3Aw%2Ford%25123%23%20%5C%24%27%22%25s%20+end';
      const res = spawnSync('bash', [BACKUP_SCRIPT, outDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          USER: 'SHOULD_NOT_EXPAND',
          DATABASE_URL: `postgres://${encodedUser}:${encodedPass}@db.internal:5432/aixshop_test`,
        },
        encoding: 'utf8',
      });

      assert.equal(res.status, 0, res.stderr);
      const cap = fs.readFileSync(captureFile, 'utf8');
      const argsPart = cap.split('END_ARGS')[0];
      const pgpassPart = fs.readFileSync(capturedPgpass, 'utf8');

      assert.match(argsPart, /postgres:\/\/app%40user@db\.internal:5432\/aixshop_test/);
      assert.equal(argsPart.includes(encodedPass), false);
      assert.equal(argsPart.includes('p@ss'), false);
      assert.equal(pgpassPart, 'db.internal:5432:aixshop_test:app@user:p@ss\\:w/ord%123# \\\\$\'"%s +end\n');
    });

    test('SSL parameters, Cloud SQL Unix socket paths, IPv6 hosts, and ?password= query credentials are handled safely', () => {
      const binDir = path.join(tmpDir, 'bin');
      const outDir = path.join(tmpDir, 'backups');
      const captureFile = path.join(tmpDir, 'conn_capture.txt');
      const capturedPgpass = path.join(tmpDir, 'conn_pgpass.txt');
      fs.mkdirSync(binDir);

      createExecutable(
        path.join(binDir, 'pg_dump'),
        `#!/usr/bin/env bash
set -euo pipefail
FILE_ARG=""
ARGS_OUT=""
for arg in "$@"; do
  ARGS_OUT+="\${arg}"$'\\n'
  case "$arg" in
    --file=*) FILE_ARG="\${arg#--file=}" ;;
  esac
done
cp "\${PGPASSFILE:-}" "${capturedPgpass}"
printf 'ARGS:%sEND_ARGS\\nPGSSLMODE=%s\\nPGSSLROOTCERT=%s\\n' \\
  "$ARGS_OUT" "\${PGSSLMODE:-}" "\${PGSSLROOTCERT:-}" > "${captureFile}"
printf 'PGDMP_CONN_OK\\n' > "$FILE_ARG"
`
      );
      createPgRestoreShim(binDir, { requireMagic: true });
      createPsqlShim(binDir);

      // Case 1: Cloud SQL Unix socket + SSL query & env vars
      const cloudSqlRes = spawnSync('bash', [BACKUP_SCRIPT, outDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          PGSSLMODE: 'verify-full',
          PGSSLROOTCERT: '/tmp/custom-ca.pem',
          DATABASE_URL:
            'postgresql://aixshop_app:Sock%3APass%5C1@localhost/aixshop_staging?host=/cloudsql/myproj:asia-southeast1:inst1&sslmode=verify-full&sslrootcert=/etc/ssl/ca.pem',
        },
        encoding: 'utf8',
      });
      assert.equal(cloudSqlRes.status, 0, cloudSqlRes.stderr);
      const cap1 = fs.readFileSync(captureFile, 'utf8');
      assert.match(
        cap1.split('END_ARGS')[0],
        /postgresql:\/\/aixshop_app@localhost\/aixshop_staging\?host=\/cloudsql\/myproj:asia-southeast1:inst1&sslmode=verify-full&sslrootcert=\/etc\/ssl\/ca\.pem/
      );
      assert.match(cap1, /PGSSLMODE=verify-full\n/);
      assert.match(cap1, /PGSSLROOTCERT=\/tmp\/custom-ca\.pem\n/);
      const pgpass1 = fs.readFileSync(capturedPgpass, 'utf8');
      assert.equal(
        pgpass1,
        '/cloudsql/myproj\\:asia-southeast1\\:inst1:5432:aixshop_staging:aixshop_app:Sock\\:Pass\\\\1\n' +
          'localhost:5432:aixshop_staging:aixshop_app:Sock\\:Pass\\\\1\n'
      );

      // Case 2: IPv6 host + ?password= query param stripped from sanitized URI
      const ipv6Res = spawnSync('bash', [BACKUP_SCRIPT, outDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          DATABASE_URL: 'postgresql://postgres@[::1]:5434/aixshop_test?sslmode=require&password=Query%3ASecret',
        },
        encoding: 'utf8',
      });
      assert.equal(ipv6Res.status, 0, ipv6Res.stderr);
      const cap2 = fs.readFileSync(captureFile, 'utf8');
      assert.match(cap2.split('END_ARGS')[0], /postgresql:\/\/postgres@\[::1\]:5434\/aixshop_test\?sslmode=require/);
      assert.equal(cap2.split('END_ARGS')[0].includes('Query'), false);
      const pgpass2 = fs.readFileSync(capturedPgpass, 'utf8');
      assert.equal(pgpass2, '\\:\\:1:5434:aixshop_test:postgres:Query\\:Secret\n');
    });

    test('unsupported or unsafe connection URI formats fail closed without calling pg_dump/pg_restore or leaking secrets', () => {
      const binDir = path.join(tmpDir, 'bin');
      const invokedMarker = path.join(tmpDir, 'should_not_run');
      fs.mkdirSync(binDir);
      createExecutable(path.join(binDir, 'pg_dump'), `#!/usr/bin/env bash\ntouch "${invokedMarker}"\nexit 0\n`);
      createExecutable(path.join(binDir, 'pg_restore'), `#!/usr/bin/env bash\ntouch "${invokedMarker}"\nexit 0\n`);
      createExecutable(path.join(binDir, 'psql'), `#!/usr/bin/env bash\ntouch "${invokedMarker}"\nexit 0\n`);

      const dumpPath = path.join(tmpDir, 'safe.dump');
      fs.writeFileSync(dumpPath, 'bytes');
      const shaOut = spawnSync('sha256sum', [dumpPath], { encoding: 'utf8' });
      fs.writeFileSync(`${dumpPath}.sha256`, shaOut.stdout);

      const unsafeInputs = [
        'mysql://u:LEAK_SECRET_99@localhost/aixshop_scratch',
        'host=localhost dbname=aixshop_scratch user=u password=LEAK_SECRET_99',
        'postgresql://u:LEAK_SECRET_99%0A@localhost/aixshop_scratch',
        'postgresql://u:LEAK_SECRET_99%ZZ@localhost/aixshop_scratch',
        'postgresql://u:LEAK_SECRET_99#frag@localhost/aixshop_scratch',
        'postgresql://u:LEAK_SECRET_99@localhost/aixshop_scratch?password=LEAK_SECRET_99',
        'postgresql://:LEAK_SECRET_99@localhost/aixshop_scratch',
        'postgresql://u:LEAK_SECRET_99@localhost:notaport/aixshop_scratch',
        'postgresql://u:LEAK_SECRET_99@localhost/aixshop_scratch?passfile=/tmp/other',
      ];

      for (const badUrl of unsafeInputs) {
        const bRes = spawnSync('bash', [BACKUP_SCRIPT, tmpDir], {
          env: {
            PATH: `${binDir}:/usr/bin:/bin`,
            TMPDIR: tmpDir,
            DATABASE_URL: badUrl,
          },
          encoding: 'utf8',
        });
        assert.notEqual(bRes.status, 0, `backup-postgres.sh should reject malformed URI: ${badUrl}`);
        assert.equal(bRes.stdout.includes('LEAK_SECRET_99'), false);
        assert.equal(bRes.stderr.includes('LEAK_SECRET_99'), false);

        const rRes = spawnSync('bash', [RESTORE_SCRIPT, dumpPath], {
          env: {
            PATH: `${binDir}:/usr/bin:/bin`,
            TMPDIR: tmpDir,
            CONFIRM_SCRATCH_RESTORE: 'true',
            SCRATCH_DATABASE_URL: badUrl,
          },
          encoding: 'utf8',
        });
        assert.notEqual(rRes.status, 0, `restore-verify-postgres.sh should reject malformed URI: ${badUrl}`);
        assert.equal(rRes.stdout.includes('LEAK_SECRET_99'), false);
        assert.equal(rRes.stderr.includes('LEAK_SECRET_99'), false);
      }

      assert.equal(fs.existsSync(invokedMarker), false, 'PG tools must NEVER execute on malformed URIs');
      assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.startsWith('aixshop_pgpass.')), []);
    });

    test('passwordless URI preserves caller PGPASSFILE without creating temporary password file', () => {
      const binDir = path.join(tmpDir, 'bin');
      const outDir = path.join(tmpDir, 'backups');
      const callerPgpass = path.join(tmpDir, 'caller.pgpass');
      const captureFile = path.join(tmpDir, 'nopass_capture.txt');
      fs.mkdirSync(binDir);
      fs.writeFileSync(callerPgpass, 'localhost:5432:aixshop_test:u:ext\n', { mode: 0o600 });

      createExecutable(
        path.join(binDir, 'pg_dump'),
        `#!/usr/bin/env bash
set -euo pipefail
FILE_ARG=""
ARGS_OUT=""
for arg in "$@"; do
  ARGS_OUT+="\${arg}"$'\\n'
  case "$arg" in
    --file=*) FILE_ARG="\${arg#--file=}" ;;
  esac
done
printf 'ARGS:%sEND_ARGS\\nPGPASSFILE=%s\\n' "$ARGS_OUT" "\${PGPASSFILE:-}" > "${captureFile}"
printf 'PGDMP_NOPASS_OK\\n' > "$FILE_ARG"
`
      );
      createPgRestoreShim(binDir, { requireMagic: true });
      createPsqlShim(binDir);

      const res = spawnSync('bash', [BACKUP_SCRIPT, outDir], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmpDir,
          PGPASSFILE: callerPgpass,
          DATABASE_URL: 'postgresql://u@localhost:5432/aixshop_test?sslmode=disable',
        },
        encoding: 'utf8',
      });

      assert.equal(res.status, 0, res.stderr);
      const cap = fs.readFileSync(captureFile, 'utf8');
      assert.match(cap, /postgresql:\/\/u@localhost:5432\/aixshop_test\?sslmode=disable/);
      assert.match(cap, new RegExp(`PGPASSFILE=${callerPgpass.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`));
      assert.equal(fs.existsSync(callerPgpass), true, 'Caller PGPASSFILE must NOT be deleted');
      assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.startsWith('aixshop_pgpass.')), []);
    });
  });

  describe('2. Offline migration compatibility & integrity verification (migrate.ts)', () => {
    test('default migrations directory contains sequential 001..022 SQL files', () => {
      const migrationsDir = getDefaultMigrationsDir();
      const files = fs
        .readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort();

      assert.ok(files.length >= 22, `Expected >= 22 migrations, found ${files.length}`);
      assert.ok(files[0].startsWith('001_'));
      assert.ok(files.includes('021_email_verification_and_compliance_events.sql'));
      assert.ok(files.includes('022_ai_commerce_intelligence_and_domain_verification.sql'));
      for (let i = 0; i < 22; i++) {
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
