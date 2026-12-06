# AIXSHOP v1.0 — Retention Cleanup Scheduler & Cloud Run Deployment Design

- **Baseline Commit:** `f560c21c6e763a21c11cfddc43b5673e12786129` (pushed to GitHub; GitHub Actions Run #76 passed `4/4` jobs)
- **Target Method:** `DatabaseRepository.purgeExpiredEphemeralRecords` (7 ephemeral categories, bounded `ctid` deletes, preserves active, unexpired, recently used within 7-day window, and committed guest-transfer records)
- **GCP Provisioning & Deployment Status:** GCP Staging has **not** been provisioned and GCP Staging has **not** been deployed. Production Cloud Run / Cloud Scheduler resources are also **not** active or deployed. Existing Production manifests (`deploy/cloudrun/service.yaml`, `deploy/cloudrun/migrate-job.yaml`, `deploy/cloudrun/status-job.yaml`) were **not modified**. No cloud resources have been created.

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

## 3. Recommended Production Cloud Run Job & Cloud Scheduler Configuration (NOT ACTIVE / NOT DEPLOYED)

> **Environment Scope & Status:** This section defines the **Production** reference architecture (distinct from the **Staging** architecture and `aixshop-staging-*` resources documented in Sections 5 and 6). No Production or Staging Cloud Run Job or Cloud Scheduler trigger has been provisioned, created, or deployed.

### A. Recommended Production Cloud Run Job Specification (`aixshop-retention-cleanup`)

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

## 4. Verified CI Status & Remaining External Configuration Before Provisioning

1. **GitHub CI Verified:** Baseline commit `f560c21c6e763a21c11cfddc43b5673e12786129` is pushed to GitHub and GitHub Actions Run #76 passed all `4/4` jobs.
2. **Staging (Not Provisioned / Not Deployed):** Obtain explicit Owner approval to provision `aixshop-staging-retention-cleanup` + Cloud Scheduler in an isolated Staging GCP project using `deploy/cloudrun/staging-retention-job.yaml` after substituting verified Staging values. Provision dedicated least-privilege Staging service accounts (`aixshop-staging-retention`, `aixshop-staging-scheduler`), pin a numeric Secret Manager version for `aixshop-staging-database-url`, and verify a manual Cloud Run Job execution (`gcloud run jobs execute aixshop-staging-retention-cleanup --region=asia-southeast1 --wait`) before enabling the Staging Cloud Scheduler cron trigger.
3. **Production (Separate / Not Provisioned / Not Deployed):** Production remains separate from Staging and requires explicit approval, Production service accounts (`aixshop-retention`, `aixshop-scheduler`), a Production Cloud Run Job (`aixshop-retention-cleanup`), and a pinned numeric Secret Manager version for `aixshop-database-url` before any Production rollout.

---

## 5. Staging Architecture & End-to-End Component Coordination (Template Only — Not Provisioned / Not Deployed)

The Staging deployment template is defined in `deploy/cloudrun/staging-retention-job.yaml` (no Staging GCP resources have been created or deployed yet):

- **Staging Cloud Run Job:** `aixshop-staging-retention-cleanup` (`asia-southeast1`, `taskCount: 1`, `parallelism: 1`, `maxRetries: 0`, `timeoutSeconds: 300`, `cpu: "500m"`, `memory: "256Mi"`).
- **Execution Command:** `npm run retention:cleanup` (`src/server/db/purgeExpiredRecords.ts`), packaged in the shared `Dockerfile` runtime image alongside `aixshop-staging-web`, `aixshop-staging-db-migrate`, and `aixshop-staging-db-status`.
- **Staging Runtime Service Account & Secret Isolation:** Uses `aixshop-staging-retention` (`aixshop-staging-retention@STAGING_PROJECT_ID.iam.gserviceaccount.com`) with `roles/secretmanager.secretAccessor` granted **only** on `aixshop-staging-database-url` (explicit numeric version replacing `REPLACE_WITH_PINNED_SECRET_VERSION`).
- **Staging Scheduler Invoker Service Account:** Uses `aixshop-staging-scheduler` (`aixshop-staging-scheduler@STAGING_PROJECT_ID.iam.gserviceaccount.com`) with `roles/run.invoker` scoped **only** to `aixshop-staging-retention-cleanup`.

### How the Four Staging Components Coordinate (Target Design)

1. **Cloud Scheduler (`0 * * * *` UTC):** Fires an OAuth-authenticated HTTPS `:run` request against Cloud Run Job `aixshop-staging-retention-cleanup` using `aixshop-staging-scheduler` (`roles/run.invoker` scoped solely to that job).
2. **Cloud Run Job (`aixshop-staging-retention-cleanup`):** Starts a single container (`taskCount: 1`, `parallelism: 1`, `maxRetries: 0`) attached to the Staging Cloud SQL instance via Cloud SQL Auth Proxy Unix Socket (`DATABASE_SSL="false"`).
3. **Cloud SQL (`db-f1-micro`, PostgreSQL 16):** Hosts `aixshop_staging`. Because `aixshop-staging-web` runs with `RETENTION_CLEANUP_ENABLED="false"`, background cleanup consumes `0` web `pg.Pool` slots and does not run inside request-serving containers.
4. **PostgreSQL Advisory Lock (`pg_try_advisory_lock(1095325779, 1380271182)`):** Acquired on a single checked-out `PoolClient` before executing the 7 bounded `DELETE` batches (`limit: 1000`). If a manual CLI execution and a scheduled Cloud Run Job overlap, the contender immediately skips (`status: 'skipped_contended'`, exit `0`) without blocking or colliding.

---

## 6. Stopped-by-Default Cloud SQL Operational Safety Design

Because Staging uses a **Stopped-by-Default** cost-control policy (`--activation-policy=NEVER` outside active verification windows), leaving an hourly Cloud Scheduler trigger active while Cloud SQL is stopped would produce ~730 unnecessary failed Cloud Run Job executions per month, noisy `retention_cleanup_failed` error logs, and false operational alerts.

### Mandatory Operational Rules

1. **Never Run Hourly Scheduler While Staging Cloud SQL Is Stopped:** Cloud Scheduler **must** be paused whenever the Staging Cloud SQL instance is stopped.
2. **Pause Scheduler BEFORE Stopping Cloud SQL:**
   ```bash
   # Step 1: Pause hourly retention scheduler first
   gcloud scheduler jobs pause aixshop-staging-retention-cron \
     --project="<STAGING_PROJECT_ID>" \
     --location="asia-southeast1"

   # Step 2 (READ-ONLY): Confirm state == PAUSED before touching Cloud SQL
   gcloud scheduler jobs describe aixshop-staging-retention-cron \
     --project="<STAGING_PROJECT_ID>" \
     --location="asia-southeast1" \
     --format="value(state)"

   # Step 3: Stop Staging Cloud SQL
   gcloud sql instances patch "<STAGING_CLOUD_SQL_INSTANCE>" \
     --project="<STAGING_PROJECT_ID>" \
     --activation-policy=NEVER
   ```
3. **Health Check & Readiness Verification BEFORE Resuming Scheduler:**
   ```bash
   # Step 1: Start Staging Cloud SQL
   gcloud sql instances patch "<STAGING_CLOUD_SQL_INSTANCE>" \
     --project="<STAGING_PROJECT_ID>" \
     --activation-policy=ALWAYS

   # Step 2 (READ-ONLY): Wait until Cloud SQL state == RUNNABLE
   gcloud sql instances describe "<STAGING_CLOUD_SQL_INSTANCE>" \
     --project="<STAGING_PROJECT_ID>" \
     --format="value(state)"

   # Step 3 (READ-ONLY): Verify DB readiness via Web readiness endpoint or Status Job
   curl -fsS "https://<STAGING_HOSTNAME>/api/health/ready"
   # Or run: gcloud run jobs execute aixshop-staging-db-status --region=asia-southeast1 --wait

   # Step 4: Resume hourly retention scheduler ONLY after readiness passes
   gcloud scheduler jobs resume aixshop-staging-retention-cron \
     --project="<STAGING_PROJECT_ID>" \
     --location="asia-southeast1"
   ```
4. **Pre-Cleanup Health Check Contract:**
   - Operationally, Staging Cloud SQL `RUNNABLE` state plus `/api/health/ready` (or `aixshop-staging-db-status`) **must** pass before resuming the scheduler or launching a manual cleanup run.
   - Inside the CI-verified runtime (`purgeExpiredRecords.ts` + `retentionService.ts`, preserved unchanged), `getDatabaseRepository()` and `PostgresRepository.tryWithRetentionCleanupLock()` fail immediately if PostgreSQL is unreachable.
5. **Never Convert Database Failures to Success:**
   - When Cloud SQL is unreachable (`ECONNREFUSED`, socket missing, timeout), `executeRetentionCleanup` returns `status: 'failed'` and `purgeExpiredRecords.ts` exits with code `1`. Database failures must **never** be masked as `'succeeded'` or exit code `0`.
   - Only `status: 'succeeded'` and `status: 'skipped_contended'` return exit code `0`.
6. **Separating Scheduler Execution Failure vs. Retention Cleanup Result:**
   - **Cloud Scheduler Layer Failure:** HTTP `401`/`403` IAM error, missing job target, or Cloud Scheduler API call failure — no container runs; inspect Cloud Scheduler `status` / `lastAttemptTime`.
   - **Cloud Run Job Execution Failure:** Container exits non-zero (`1`); inspect Cloud Run Job execution conditions and container `retention_cleanup_failed` structured JSON log (`error`, `runId`, `durationMs`).
   - **Application Cleanup Result:** Container exits `0`; inspect structured JSON event:
     - `retention_cleanup_completed` -> `status: "succeeded"`, `totalDeleted`, `deletedByCategory`
     - `retention_cleanup_skipped_contended` -> `status: "skipped_contended"`, `lockAcquired: false`
7. **Inspecting Execution History & Structured Logs (`READ-ONLY`):**
   ```bash
   # Cloud Scheduler state & last attempt status
   gcloud scheduler jobs describe aixshop-staging-retention-cron \
     --project="<STAGING_PROJECT_ID>" \
     --location="asia-southeast1"

   # Cloud Run Job execution history
   gcloud run jobs executions list \
     --job="aixshop-staging-retention-cleanup" \
     --project="<STAGING_PROJECT_ID>" \
     --region="asia-southeast1" \
     --limit=20

   # Retention cleanup structured JSON logs
   gcloud logging read \
     'resource.type="cloud_run_job" AND resource.labels.job_name="aixshop-staging-retention-cleanup" AND jsonPayload.event=~"retention_cleanup_.*"' \
     --project="<STAGING_PROJECT_ID>" \
     --limit=50 \
     --format="table(timestamp,severity,jsonPayload.event,jsonPayload.status,jsonPayload.totalDeleted,jsonPayload.durationMs,jsonPayload.error)"
   ```

### Optional Future Enhancement: Automatic Start/Stop Lifecycle (`DESIGN ONLY — NOT IMPLEMENTED`)

If Staging later requires automated start/stop windows without manual `gcloud` commands, use an explicit Cloud Workflows / Scheduler orchestration design (out of scope for current Staging preparation; **not implemented**):
- **Morning Verification Start:** Cloud Scheduler triggers Cloud Workflow -> `sql.instances.patch(ALWAYS)` -> poll `sql.instances.get` until `RUNNABLE` -> `GET /api/health/ready` -> `scheduler.jobs.resume(aixshop-staging-retention-cron)`.
- **Evening Idle Stop:** Cloud Scheduler triggers Cloud Workflow -> `scheduler.jobs.pause(aixshop-staging-retention-cron)` -> wait for any active `aixshop-staging-retention-cleanup` execution to finish -> `sql.instances.patch(NEVER)`.

