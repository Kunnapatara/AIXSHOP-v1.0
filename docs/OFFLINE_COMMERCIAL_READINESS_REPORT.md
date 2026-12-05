# AIXSHOP v1.0 — Offline Commercial Readiness Report (No Real ENV / API)

- **Generated At:** 2026-12-05
- **Repository:** `https://github.com/Kunnapatara/AIXSHOP-v1.0` (`main`)
- **Verified Remote GitHub `HEAD` (`git ls-remote`):** `23ac592464d5fcaaf9d47b4fd728101ec590b896` (`feat: implement ephemeral record cleanup`)
- **Workspace `.git` Limitation:** The local workspace `/app/applet` has **no `.git` directory**. Local `git status`, `git diff`, and local commit ancestry cannot be inspected from `.git` metadata and are **not** claimed as clean or committed. Before local audit edits on this pass, all `233 / 233` tracked blobs in GitHub tree `23ac592464d5fcaaf9d47b4fd728101ec590b896` matched `/app/applet` byte-for-byte via `git hash-object`.
- **GitHub Actions CI Status on `23ac592464d5fcaaf9d47b4fd728101ec590b896`:** Run `#47513834304` completed with conclusion `success` across all 4 jobs (`Lint, Test, and Build`, `Live PostgreSQL Migrations & Multi-Connection Tests`, `Browser & Mobile E2E (Playwright Chromium)`, and `Docker Production Image Build & Runtime Verification`). **Local edits added after `23ac592464d5fcaaf9d47b4fd728101ec590b896` (Live PG Retention Test 22, Staging Cloud Run manifest validator extension, and this report update) have NOT yet been pushed to GitHub CI.**

---

## 1. Status Classification Key

Each capability below uses one explicit, non-overlapping status label:

- **Verified:** Code, contract, or static syntax/config behavior proven directly by real execution without external secrets or mocks.
- **Implemented but Not Scheduled:** Method/code exists and enforces rules when called, but has **zero automatic caller** in any runtime scheduler, request lifecycle, or Cloud Run job.
- **Tested with Mock:** Exercised locally using `MemoryRepository`, mock `pg.Pool`, fake HTTP/SMTP/Stripe harnesses, or temporary CLI shims.
- **Tested with Real PostgreSQL:** Exercised against an actual PostgreSQL 16 instance (in GitHub Actions CI or local DB when `DATABASE_URL` is configured).
- **Not Verified:** Test or check exists or is required, but has not yet executed in the target environment (e.g., new live-PG retention test awaiting push to CI, or staging deployment).
- **Blocked by External Configuration:** Requires real external credentials, third-party accounts, client binaries (`pg_dump`/`pg_restore`/`psql`), or cloud projects not present offline.

---

## 2. Retention Cleanup Invocation & Scope (`purgeExpiredEphemeralRecords`)

### Current Invocation Audit

- **Contract & Implementations:**
  - `src/server/db/repository.ts`: `ExpiredEphemeralCleanupResult` and `purgeExpiredEphemeralRecords`
  - `src/server/db/memoryRepository.ts`: in-memory implementation across all 7 ephemeral collections
  - `src/server/db/postgresRepository.ts`: bounded `ctid`-limited PostgreSQL `DELETE` queries across all 7 tables
- **Automatic Caller Status:** **`Implemented but Not Scheduled`**
  - Inspected `server.ts`, `src/server/app.ts`, `src/server/services/*`, `src/server/routes/*`, `src/server/billing/*`, `package.json`, `deploy/cloudrun/*`, and `.github/workflows/*`.
  - No scheduler (`server.ts` only runs optional env-guarded `billingRecoveryTimer` and `startBillingEmailRetryScheduler`), HTTP lifecycle hook, CLI entrypoint, or Cloud Run Job currently invokes `purgeExpiredEphemeralRecords`.
  - Because no automatic caller is wired yet, there is also **no scheduled-runner error-isolation wrapper** in production runtime (`PostgresRepository.purgeExpiredEphemeralRecords` throws on SQL failure, so any future caller must execute outside main request paths inside an isolated `try/catch`).

### Coverage Breakdown Across All 7 Ephemeral Types

| Ephemeral Record Type | Retention / Preservation Rules | MemoryRepository | PostgresRepository (Mock Pool) | Live PostgreSQL CI (`23ac5924`) | Live PostgreSQL Test 22 (Added Post-`23ac5924`) | Overall Readiness |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Sessions (`sessions`) | Delete `expires_at <= now`; preserve active sessions across tenants | **Tested with Mock** | **Tested with Mock** | **Not Verified** | **Not Verified** *(local `SKIPPED`; runs on next CI push)* | **Implemented but Not Scheduled** |
| Password Reset Tokens (`password_reset_tokens`) | Delete expired or `used_at <= now - 7d`; preserve unexpired unused & recently used | **Tested with Mock** | **Tested with Mock** | **Not Verified** | **Not Verified** *(local `SKIPPED`; runs on next CI push)* | **Implemented but Not Scheduled** |
| Email Verification Tokens (`email_verification_tokens`) | Delete expired or `used_at <= now - 7d`; preserve unexpired unused & recently used | **Tested with Mock** | **Tested with Mock** | **Not Verified** | **Not Verified** *(local `SKIPPED`; runs on next CI push)* | **Implemented but Not Scheduled** |
| Shopify OAuth States (`shopify_oauth_states`) | Delete `expires_at <= now`; preserve active OAuth nonces | **Tested with Mock** | **Tested with Mock** | **Not Verified** | **Not Verified** *(local `SKIPPED`; runs on next CI push)* | **Implemented but Not Scheduled** |
| Workspace Operation Leases (`workspace_operation_leases`) | Delete `lease_expires_at <= now`; preserve active leases | **Tested with Mock** | **Tested with Mock** | **Not Verified** | **Not Verified** *(local `SKIPPED`; runs on next CI push)* | **Implemented but Not Scheduled** |
| Auth Rate Limits (`auth_rate_limits`) | Delete `reset_at <= now`; preserve active windows | **Tested with Mock** | **Tested with Mock** | **Not Verified** | **Not Verified** *(local `SKIPPED`; runs on next CI push)* | **Implemented but Not Scheduled** |
| Pending / Expired Guest Transfers (`guest_transfer_authorizations`) | Delete `status IN ('pending','expired') AND expires_at <= now`; preserve `committed` & unexpired `pending` | **Tested with Mock** | **Tested with Mock** | **Not Verified** | **Not Verified** *(local `SKIPPED`; runs on next CI push)* | **Implemented but Not Scheduled** |

---

## 3. Domain Verification Matrix (A–E) & Staging Remediation

| Domain / Area | Verification Item | Status | Evidence & Environment Note |
| :--- | :--- | :--- | :--- |
| **A. Tenant Isolation & Security** | Workspace scoping on HTTP reads/writes, IDOR rejection, reviewer/ops credential separation, background worker isolation | **Tested with Mock** / **Verified** | `offlineCommercialReadiness.test.ts`, `security.test.ts`, `phase1CommercialReadiness.test.ts`, `billing.test.ts`, `billingEmail.test.ts` (HTTP + `MemoryRepository`). |
| **B. Retention, Deletion & Integrity** | `deleteAccountAndOwnedWorkspaces` cascade, shared-workspace & sibling-tenant preservation, idempotent catalog import | **Tested with Mock** | `offlineCommercialReadiness.test.ts` (`MemoryRepository` + Express). Live PG delete-cascade drill not yet exercised separately. |
| **B. Retention, Deletion & Integrity** | `purgeExpiredEphemeralRecords` automatic scheduling | **Implemented but Not Scheduled** | Method implemented on both repositories; **no automatic scheduler/job caller exists**. |
| **B. Retention, Deletion & Integrity** | `purgeExpiredEphemeralRecords` execution against real PostgreSQL 16 | **Not Verified** | Test 22 added in `src/server/postgresEntitlements.test.ts` (skips locally without `DATABASE_URL`; executes in CI `Live PostgreSQL Migrations & Multi-Connection Tests` after next push). |
| **C. Backup & Restore Verification** | Script safety refusals, `.sha256` corruption rejection, Migration `021` `DO $$` `RAISE EXCEPTION` failure exit non-zero | **Tested with Mock** / **Verified** (Syntax & Shims) | `bash -n` exit `0` + `backupRestoreVerification.test.ts` using executable `pg_dump`/`pg_restore`/`psql` temp shims & mock migration pools. |
| **C. Backup & Restore Verification** | Real `pg_dump` backup & scratch `pg_restore` drill | **Blocked by External Configuration** | `pg_dump`, `pg_restore`, `psql`, and scratch Cloud SQL/PG database absent in sandbox. **Passing GitHub Actions PG CI does NOT prove live Backup/Restore.** |
| **D. Stripe & Billing (Offline)** | SDK-less `t=...,v1=...` HMAC check, replay/tamper rejection, billing states & fail-closed redaction | **Tested with Mock** | `offlineCommercialReadiness.test.ts`, `phase1CommercialReadiness.test.ts`, `billing.test.ts`, `entitlements.test.ts`. |
| **D. Stripe & Billing (Live)** | Live Stripe API Price IDs, Checkout Session, Billing Portal, live webhook delivery | **Blocked by External Configuration** | Requires live/test `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_PRICE_*`. |
| **E. Email & Shopify (Offline)** | Verification token expiry/reuse/`429` rate limit, failed custom transport & TCP socket fail-closed, AES-256-GCM, OAuth CSRF, webhook HMAC, GDPR `shop/redact` | **Tested with Mock** | `offlineCommercialReadiness.test.ts`, `stripeAndSmtpReadiness.test.ts`, `billingEmail.test.ts`, `shopify.test.ts`. |
| **E. Email & Shopify (Live)** | Real SMTP relay TLS/AUTH inbox delivery; live Shopify Partner App OAuth & GraphQL sync | **Blocked by External Configuration** | Requires real `SMTP_*` relay + SPF/DKIM/DMARC and real Shopify Partner App + Dev Store. |
| **Staging Cloud Run Manifests** | `staging-service.yaml`, `staging-migrate-job.yaml`, `staging-status-job.yaml` static YAML, Cloud SQL annotations (`run.googleapis.com/cloudsql-instances` placeholder), `DATABASE_SSL="false"`, pinned secret policy (zero `key: latest`), `@sha256:` parity, Production isolation | **Verified** (Static Validator) | Covered by `validateStagingCloudRunManifests` in `scripts/verify/validate-cloudrun-manifests.ts` & `validate-cloudrun-manifests.test.ts` (extended after `23ac5924...`). Live Staging deploy remains **Blocked by External Configuration** (missing `STAGING_PROJECT_ID`, `STAGING_CLOUD_SQL_INSTANCE`, digest, and pinned numeric Secret Manager versions). |
| **Real PostgreSQL Schema & Transactions** | Migrations `001`–`021` + Migration `020` backfill/rollback + multi-connection SKU quota lock + Shopify atomic webhook/provenance | **Tested with Real PostgreSQL** (GitHub Actions CI `23ac5924`) | Passed in CI Run `#47513834304` (`Live PostgreSQL Migrations & Multi-Connection Tests`). **Skipped locally** due to absent `DATABASE_URL`. |

---

## 4. Separated Test Results: Local Sandbox vs. GitHub Actions CI

### A. Local Offline Sandbox Results (Current Workspace — No `DATABASE_URL`, No PG Client Binaries)

All commands below were executed directly in `/app/applet` after the post-`23ac5924` test and validator additions:

| Command | Exit Code | Exact Local Result | Live PG Status Locally |
| :--- | :--- | :--- | :--- |
| `bash -n scripts/ops/backup-postgres.sh scripts/ops/restore-verify-postgres.sh` | `0` | Valid Bash syntax | N/A |
| `bun scripts/verify/validate-cloudrun-manifests.ts` | `0` | `7 / 7` files passed (`service.yaml`, `migrate-job.yaml`, `status-job.yaml`, `README.md`, `staging-service.yaml`, `staging-migrate-job.yaml`, `staging-status-job.yaml`), `0` errors (`8` warnings on pre-existing Prod `key: latest`) | N/A |
| `bun test scripts/verify/validate-cloudrun-manifests.test.ts` | `0` | `12 pass, 0 fail` across `1` file | N/A |
| `npx tsx --test src/server/offlineCommercialReadiness.test.ts src/server/backupRestoreVerification.test.ts` | `0` | `18 pass, 0 fail` across `8` suites | Mock / Temp Shims only |
| `npm run lint` (`tsc --noEmit`) | `0` | Clean TypeScript check (`0` errors) | N/A |
| `npm run build` (`vite build`) | `0` | `1697` modules built cleanly into `dist/` | N/A |
| `npm run test:contracts` | `0` | `40 pass, 0 fail, 0 skipped` (`40` tests across `11` suites) | Mock only |
| `npm run test:postgres` | `0` | `44 pass, 0 fail, 8 skipped` (`52` tests across `7` suites; mock PG SQL tests pass, live PG tests skipped locally) | **Skipped locally** |
| `npm test` (`tsx --test "src/**/*.test.ts"`) | `0` | `745 pass, 0 fail, 10 skipped` (`755` tests across `166` suites; live-PG tests including new Test 22 skipped locally without `DATABASE_URL`) | **Skipped locally** |

### B. GitHub Actions CI Results (`23ac592464d5fcaaf9d47b4fd728101ec590b896` ONLY)

- **CI Run `#47513834304` (`23ac592464d5fcaaf9d47b4fd728101ec590b896`):**
  - `Lint, Test, and Build`: `success`
  - `Live PostgreSQL Migrations & Multi-Connection Tests` (`postgres:16-alpine` service, `DATABASE_URL` configured, `bun run db:migrate`, `bun run db:status`, `bun run test`, `bun run lint`, `bun run build`): `success`
  - `Browser & Mobile E2E (Playwright Chromium)`: `success`
  - `Docker Production Image Build & Runtime Verification`: `success`
- **Important Boundary:** Run `#47513834304` evaluated commit `23ac592464d5fcaaf9d47b4fd728101ec590b896`, which did **not** yet include Test 22 (`purgeExpiredEphemeralRecords` live PostgreSQL integration test) or `validateStagingCloudRunManifests`. Those additions will execute in GitHub Actions once committed and pushed. Passing CI does **not** verify live backup/restore drills, live Stripe, live SMTP, live Shopify Dev Store, or live Staging deployment.

---

## 5. Remaining Work Before Accepting Real Paying Customers

1. **Schedule Retention Cleanup:** Wire an approved automatic caller (e.g., Cloud Run scheduled Job or controlled lifecycle runner with isolated error handling) so `purgeExpiredEphemeralRecords` moves from `Implemented but Not Scheduled` to active scheduled operation, and run CI to pass Test 22 on live PostgreSQL 16.
2. **Execute Real PostgreSQL Backup & Scratch Restore Drill:** Provision PG client tools and run `scripts/ops/backup-postgres.sh` + `scripts/ops/restore-verify-postgres.sh` against an isolated scratch PostgreSQL instance (verifying Migration `021` on a real restored dump).
3. **Provision & Smoke-Test Isolated Staging Environment:** Supply real `STAGING_PROJECT_ID`, `STAGING_CLOUD_SQL_INSTANCE`, uncomment `run.googleapis.com/cloudsql-instances`, build/pin immutable `@sha256:` image digest, pin numeric Secret Manager versions, configure Staging SMTP + SPF/DKIM/DMARC, test real email verification + Stripe Test Mode Checkout/Webhooks, and optionally test Shopify Partner Dev Store OAuth/Webhooks/GDPR.
4. **Production Cutover Readiness:** Pin numeric Secret Manager versions across `deploy/cloudrun/service.yaml`, `migrate-job.yaml`, and `status-job.yaml` (eliminating `key: latest` warnings), validate Cloud SQL instance sizing (`max_connections` & load testing), configure Live Stripe keys/prices/webhooks, and confirm monitoring/alerting.
