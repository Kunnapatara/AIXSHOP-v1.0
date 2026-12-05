# AIXSHOP v1.0 — Retention Cleanup Scheduler & Cloud Run Deployment Design

- **Baseline Commit:** `1a4ada1d24eedc4cc01e02bdea0e71fd763c61d8`
- **Target Method:** `DatabaseRepository.purgeExpiredEphemeralRecords` (7 ephemeral categories, bounded `ctid` deletes, preserves active, unexpired, recently used within 7-day window, and committed guest-transfer records)
- **Production Manifest Policy:** Existing Production manifests (`deploy/cloudrun/service.yaml`, `deploy/cloudrun/migrate-job.yaml`, `deploy/cloudrun/status-job.yaml`) were **not modified**. No cloud resources were created or deployed.

---

## 1. Selected Scheduler Architecture & Rationale

AIXSHOP v1.0 implements a **dual-mode, Cloud Run-compatible** execution architecture:

1. **Primary Production / Cloud Run Mechanism — Standalone Cloud Run Job (`npm run retention:cleanup`):**
   - Entrypoint: `src/server/db/purgeExpiredRecords.ts` (registered as `"retention:cleanup": "tsx src/server/db/purgeExpiredRecords.ts"` in `package.json`).
   - Why this is required for Cloud Run:
     - `deploy/cloudrun/service.yaml` configures `minScale: "0"` and `maxScale: "10"`.
     - An in-memory `setInterval` inside `aixshop-web` cannot run reliably when scaled to zero, may terminate mid-interval during scale-down/restarts, and would wake up across multiple instances consuming web `pg.Pool` connections.
     - Running `npm run retention:cleanup` as an isolated **Cloud Run Job** (`taskCount: 1`, `maxRetries: 0`) triggered by **Google Cloud Scheduler** decouples retention sweeps from HTTP request serving, consumes `0` web pool slots, and aligns directly with `billing:recover` and `billing:retry-emails`.
2. **Secondary Single-Instance / Local Lifecycle Mechanism — Env-Guarded `server.ts` Scheduler:**
   - Implemented in `src/server/services/retentionService.ts` (`startRetentionCleanupScheduler`) and wired into `server.ts` behind `RETENTION_CLEANUP_ENABLED === 'true' && process.env.NODE_ENV !== 'test'`.
   - Remains **disabled by default** (`RETENTION_CLEANUP_ENABLED="false"` in `.env.example`) so multi-instance Cloud Run web services never rely on uncoordinated per-container timers.
   - When explicitly enabled on a single-instance host, uses `.unref()` timers and awaits active sweeps during `SIGTERM`/`SIGINT` graceful shutdown (`retentionCleanupHandle.stop()`) before closing the database pool.

---

## 2. Error Isolation, Concurrency Protection & Observability

Implemented in `src/server/services/retentionService.ts`:

- **Overlapping Execution Protection:**
  - **PostgreSQL (`PostgresRepository.tryWithRetentionCleanupLock`):** Acquires non-blocking session advisory lock `pg_try_advisory_lock(1095325779, 1380271182)` (`'AIXS'`, `'RETN'`) on a single checked-out `PoolClient`, executes all 7 bounded `DELETE` queries on that connection, and releases via `pg_advisory_unlock` in `finally`. If lock acquisition or release fails with uncertain session lock state, the client is destroyed (`client.release(true)`) so no leaked advisory lock returns to the pool. Contended executions immediately return `status: 'skipped_contended'`.
  - **Memory (`MemoryRepository.tryWithRetentionCleanupLock`):** Enforces a non-blocking instance mutex (`coordinationMode: 'memory_mutex'`).
  - **In-process scheduler (`startRetentionCleanupScheduler`):** Enforces an in-flight promise guard so overlapping timer ticks or `runOnce()` calls return `status: 'skipped_contended'` without invoking `purgeExpiredEphemeralRecords` concurrently.
- **Bounded Load:**
  - Default batch limit is `1000` rows per category per execution (clamped `1..10000` via `RETENTION_CLEANUP_BATCH_LIMIT` or `--limit=<n>`).
- **Error Isolation & Recovery:**
  - `executeRetentionCleanup` catches all repository/database failures, prevents API server crashes, records `status: 'failed'`, `deletedByCategory: null`, `totalDeleted: null`, and allows subsequent runs to recover cleanly (`consecutiveFailures` resets on next `'succeeded'` run).
- **Sanitized Structured Observability:**
  - Emits JSON structured logs (`retention_cleanup_started`, `retention_cleanup_completed`, `retention_cleanup_skipped_contended`, `retention_cleanup_failed`) with `runId`, `trigger`, `startedAt`, `completedAt`, `durationMs`, `coordinationMode`, `totalDeleted`, and per-category counts.
  - All error messages pass through `sanitizeRetentionErrorMessage` (`redactMonitoringText` + credential stripping) so database connection strings, passwords, tokens, and email addresses are masked.

---

## 3. Recommended Cloud Run Job & Cloud Scheduler Configuration (NOT ACTIVE / NOT DEPLOYED)

> **Status:** Recommendation only. No Cloud Run Job or Cloud Scheduler trigger is currently active or deployed.

### A. Recommended Cloud Run Job Specification (`aixshop-retention-cleanup`)

Use the exact same immutable Artifact Registry digest (`@sha256:IMAGE_DIGEST`) as `aixshop-web` and the Cloud SQL Auth Proxy Unix Socket architecture (`DATABASE_SSL: "false"`):

- **Kind / API:** `run.googleapis.com/v1` `Job`
- **Metadata Name:** `aixshop-retention-cleanup`
- **Task / Retry Policy:** `taskCount: 1`, `maxRetries: 0`, `timeoutSeconds: 300`
- **Resources:** `cpu: "500m"`, `memory: "256Mi"`
- **Container Command:** `command: ["npm"]`, `args: ["run", "retention:cleanup"]`
- **Cloud SQL Annotation:** `run.googleapis.com/cloudsql-instances: PROJECT_ID:REGION:CLOUD_SQL_INSTANCE`
- **Execution Environment:** `run.googleapis.com/execution-environment: gen2`
- **Service Account:** `aixshop-retention@PROJECT_ID.iam.gserviceaccount.com`
- **Environment Variables (Non-Secret):**
  - `NODE_ENV: "production"`
  - `DATABASE_SSL: "false"`
  - `DATABASE_SSL_REJECT_UNAUTHORIZED: "true"`
  - `RETENTION_CLEANUP_BATCH_LIMIT: "1000"`
- **Secret Manager Reference (Pinned Numeric Version Required in Production):**
  - `DATABASE_URL` -> `secretKeyRef: { name: "aixshop-database-url", key: "<PINNED_NUMERIC_VERSION>" }`

### B. Recommended Cloud Scheduler Configuration (Recommendation Only)

- **Recommended Frequency:** `0 * * * *` (hourly, `Etc/UTC`) — or `0 */6 * * *` (every 6 hours) for low-traffic environments.
- **Target:** Cloud Run Jobs v2 execution endpoint for `aixshop-retention-cleanup` (`POST https://REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/PROJECT_ID/jobs/aixshop-retention-cleanup:run`).
- **Authentication:** OAuth token using dedicated scheduler invoker service account.
- **Attempt Deadline:** `320s` (slightly above job `timeoutSeconds: 300`, with `maxRetryAttempts: 0` so the next scheduled hourly run handles retries cleanly).

### C. Least-Privilege IAM Requirements

| Principal | Required Roles | Prohibited Permissions |
| :--- | :--- | :--- |
| `aixshop-retention@PROJECT_ID.iam.gserviceaccount.com` (Cloud Run Job runtime) | `roles/cloudsql.client` on `PROJECT_ID`; `roles/secretmanager.secretAccessor` **only** on `aixshop-database-url` | `roles/owner`, `roles/editor`, `roles/cloudsql.admin`, project-wide `secretmanager.secretAccessor`, access to Stripe/SMTP/Shopify/Encryption/Reviewer secrets |
| `aixshop-scheduler@PROJECT_ID.iam.gserviceaccount.com` (Cloud Scheduler OAuth caller) | `roles/run.invoker` scoped **only** to Cloud Run Job `aixshop-retention-cleanup` | Project-wide `roles/run.admin`, Secret Manager access, Cloud SQL access |

---

## 4. Remaining External Configuration Before Production Use

1. Push changes and verify GitHub Actions CI passes all 4 jobs (including live PostgreSQL Test 22 and new Test 24).
2. Obtain explicit approval to add a Cloud Run Job manifest (`deploy/cloudrun/retention-job.yaml`) or provision `aixshop-retention-cleanup` + `Cloud Scheduler` in GCP.
3. Provision dedicated least-privilege service accounts (`aixshop-retention`, `aixshop-scheduler`), pin numeric Secret Manager version for `aixshop-database-url`, and verify a manual Cloud Run Job execution (`gcloud run jobs execute aixshop-retention-cleanup --wait`) before enabling the Cloud Scheduler cron trigger.
