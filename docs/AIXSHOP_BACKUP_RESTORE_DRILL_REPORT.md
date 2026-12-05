# AIXSHOP v1.0 — Backup & Restore Drill Report

- **Generated At:** 2026-12-05T06:58:00Z (`2026-12-04T22:58:00-08:00`)
- **Runbook Reference:** `docs/DATABASE_BACKUP_AND_RESTORE_RUNBOOK.md`
- **Operational Scripts Audited:** `scripts/ops/backup-postgres.sh`, `scripts/ops/restore-verify-postgres.sh`

> **Allowed Status Labels:** `VERIFIED` | `READY TO CONFIGURE` | `PENDING OWNER INPUT` | `NOT VERIFIED` | `BLOCKED` | `FAILED`

---

## 1. Readiness & Execution Status

| Item | Status | Evidence / Technical Detail |
| :--- | :--- | :--- |
| **Backup & Scratch Restore Runbook** | `VERIFIED` | `docs/DATABASE_BACKUP_AND_RESTORE_RUNBOOK.md` inspected (`99` lines): defines automated snapshot retention, 7–14 day WAL/PITR window, `<= 5 min` RPO, `<= 45 min` RTO, and non-destructive scratch-only restore procedure. |
| **Logical Backup Helper (`scripts/ops/backup-postgres.sh`)** | `VERIFIED` | Inspected (`44` lines): executes non-blocking `pg_dump --format=custom --no-owner --no-privileges`, generates `.sha256` checksum, never prints credentials. |
| **Scratch Restore Script (`scripts/ops/restore-verify-postgres.sh`)** | `NOT VERIFIED` *(Actionable Bug Found)* | Inspected (`88` lines): safety guards (`CONFIRM_SCRATCH_RESTORE=true`, `NODE_ENV !== production`, production hostname/dbname rejection, `.sha256` verification) are intact, **HOWEVER Line `76` queries `WHERE filename = '021_email_verification_and_compliance_events.sql'` whereas `src/server/db/migrate.ts:167` defines the column as `id` (`id VARCHAR(255) PRIMARY KEY`).** |
| **Live Staging Backup & Scratch DB Restore Drill** | `BLOCKED` | Blocked by: (1) no Staging Cloud SQL PostgreSQL instance provisioned yet, (2) no isolated Scratch PostgreSQL database target, and (3) `pg_dump`, `pg_restore`, and `psql` are absent in `/app/applet`. |

---

## 2. Actionable Pre-Drill Defect Found (Requires Owner Approval Before Script Edit)

- **File:** `scripts/ops/restore-verify-postgres.sh`
- **Line:** `76`
- **Current SQL:**
  ```sql
  SELECT filename FROM schema_migrations WHERE filename = '021_email_verification_and_compliance_events.sql';
  ```
- **Evidence from `src/server/db/migrate.ts:165-172`:**
  ```sql
  CREATE TABLE IF NOT EXISTS schema_migrations (
    id VARCHAR(255) PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    checksum VARCHAR(64),
    checksum_verified_at TIMESTAMPTZ
  );
  ```
- **Impact When Executed with `psql -v ON_ERROR_STOP=1`:** Line `76` will fail with `ERROR: column "filename" does not exist` during the first real Scratch Restore Drill unless fixed to `SELECT id FROM schema_migrations WHERE id = '021_email_verification_and_compliance_events.sql';` (or overridden/checked via `npm run db:status`).
- **Status:** Preserved untouched in this pass per Section 0 protection rules; queued for Owner approval before executing Section 10 Staging Backup & Restore Drill.

---

## 3. Staging Backup & Scratch Restore Drill Execution Procedure (Section 10)

Once Staging Cloud SQL (`asia-southeast1`) is provisioned, populated with migrations `001`–`021`, and approved:

1. **Configure Cloud SQL Automated Backups:** Enable 14-day automated daily backups on Staging (`--retained-backups-count=14`). *(PITR can remain off on Staging to control cost while required ON for Production.)*
2. **Create On-Demand Cloud SQL Backup + Logical Dump:**
   ```bash
   gcloud sql backups create --instance="<STAGING_SQL_INSTANCE>"
   DATABASE_URL="<STAGING_READ_OR_PROXY_URL>" ./scripts/ops/backup-postgres.sh ./tmp_backups
   ```
3. **Verify Dump & SHA-256:** Record `.dump` byte size and verify `sha256sum -c <dump>.sha256`.
4. **Restore ONLY into Isolated Scratch DB:**
   - Provision a temporary Scratch database (`aixshop_scratch_restore` on an isolated scratch instance or local Postgres container).
   - **Never** set `SCRATCH_DATABASE_URL` equal to Staging or Production.
   - Start a timer to record **Actual Restore Duration (seconds/minutes)** for RTO calibration.
   ```bash
   CONFIRM_SCRATCH_RESTORE="true" \
   SCRATCH_DATABASE_URL="postgresql://user:pass@<SCRATCH_HOST>:5432/aixshop_scratch_restore" \
     ./scripts/ops/restore-verify-postgres.sh ./tmp_backups/aixshop_backup_<STAMP>.dump
   ```
5. **Run `npm run db:status` Against Scratch DB:**
   ```bash
   DATABASE_URL="postgresql://user:pass@<SCRATCH_HOST>:5432/aixshop_scratch_restore" \
   DATABASE_SSL="false" \
     npm run db:status
   ```
   Confirm exit code `0`, `Total: 21, Applied: 21, Pending: 0, IntegrityVerified: true`.
6. **Verify Critical Tables & Record Evidence:** Confirm existence & expected row counts across `users`, `workspaces`, `stores`, `subscriptions`, `billing_events`, `billing_email_deliveries`, `email_verification_tokens`, `shopify_connections`, `shopify_compliance_events`, and `schema_migrations`, then delete temporary scratch DB and dump files securely.
