# AIXSHOP v1.0 — Offline Commercial Readiness Report (No Real ENV / API)

- **Generated At:** 2026-12-05
- **Repository:** `https://github.com/Kunnapatara/AIXSHOP-v1.0` (`main`)
- **Expected Baseline Commit:** `e425307fc2fd996db11bc2a6d551521b5b62be6a`
- **Verified Remote GitHub `HEAD` (`git ls-remote`):** `e425307fc2fd996db11bc2a6d551521b5b62be6a` (matches Baseline 100%)
- **Workspace `.git` Limitation:** The local workspace `/app/applet` has **no `.git` directory**. Therefore `git status`, `git diff`, and local branch/commit history cannot be verified from `.git` metadata and are not claimed as clean or committed.
- **Staging Remediation Continuity:** Verified present and preserved intact without overwriting: `docs/STAGING_REMEDIATION_REPORT.md`, `deploy/cloudrun/staging-service.yaml`, `deploy/cloudrun/staging-migrate-job.yaml`, `deploy/cloudrun/staging-status-job.yaml`, and the `schema_migrations.id` column correction in `scripts/ops/restore-verify-postgres.sh`.

---

## 1. Scope & Zero-Loss Integrity Statement

- **Additive & Surgical Only:** Zero files deleted, zero Git resets/reverts/rewrites, zero dependency additions (`package.json` untouched), zero database schema/migration SQL alterations (`001`–`021` untouched), zero Production or Staging Cloud Run manifest edits (`deploy/cloudrun/*.yaml` untouched), zero pricing/credit/business-rule changes, and zero unrelated UI edits.
- **No Real Secrets / External Accounts:** Zero real API keys, Stripe secrets, SMTP credentials, Shopify tokens, or cloud resources were used or provisioned.

---

## 2. Files Modified & Added

### Modified Files (Targeted Bug/Gap Fixes Only)

| File | Change Summary | Reason |
| :--- | :--- | :--- |
| `scripts/ops/restore-verify-postgres.sh` | Added a PostgreSQL `DO $$ ... END $$;` assertion block inside `psql -v ON_ERROR_STOP=1` checking `COUNT(*) >= 21` and `EXISTS (... '021_email_verification_and_compliance_events.sql')` with `RAISE EXCEPTION`. | Previously, `SELECT id FROM schema_migrations WHERE id = '...'` returned 0 rows with exit code `0`, allowing restores missing migration `021` to silently pass. |
| `src/server/services/emailService.ts` | Guarded `recordDevOutbox(email, 'custom_transport')` behind `if (res.delivered)` in `sendTransactionalEmail`. | Failed custom transport deliveries (`{ delivered: false }`) were previously still pushed into `devOutbox`. |
| `src/server/db/repository.ts` | Added `ExpiredEphemeralCleanupResult` interface and `purgeExpiredEphemeralRecords(options?)` method contract to `DatabaseRepository`. | Adds standardized retention cleanup contract without changing DB schema or migrations. |
| `src/server/db/memoryRepository.ts` | Implemented `purgeExpiredEphemeralRecords` covering expired `sessions`, expired/old-used `passwordResetTokens` & `emailVerificationTokens`, expired `shopifyOAuthStates`, expired `workspaceOperationLeases`, expired `rateLimits`, and expired pending/expired `guestTransferAuthorizations`. | Ensures expired ephemeral records can be deterministically purged while preserving active records, committed transfers, and sibling tenants. |
| `src/server/db/postgresRepository.ts` | Implemented bounded `ctid`-limited `purgeExpiredEphemeralRecords` SQL cleanup across all 7 ephemeral tables using existing columns (`expires_at`, `used_at`, `lease_expires_at`, `reset_at`, `status`). | Parity implementation for PostgreSQL without modifying any schema or migration files. |

### Added Files

| File | Purpose |
| :--- | :--- |
| `src/server/backupRestoreVerification.test.ts` | Automated Domain C test harness verifying `backup-postgres.sh`, `restore-verify-postgres.sh` (production safety refusals, exit codes, corrupted `.sha256` rejection, simulated missing migration `021` failure, happy-path bash shims), and `migrate.ts` (`001`–`021` file sequence, pending/missing-file/checksum-tamper detection). |
| `src/server/offlineCommercialReadiness.test.ts` | Automated offline verification suite covering remaining edge cases across Domains **A** (cross-tenant HTTP IDOR matrix, reviewer/diagnostics isolation, background worker workspace filtering), **B** (`deleteAccountAndOwnedWorkspaces` full multi-table cascade & sibling preservation, `purgeExpiredEphemeralRecords` retention & idempotency, catalog re-import integrity), **D** (Stripe non-SDK `t=...,v1=...` fallback signature verification, >300s timestamp replay rejection, body tampering rejection, idempotent replay, `charge.refunded`/`past_due`/`Free Audit`/expired-period HTTP redaction), and **E** (expired verification token, resend `429` rate limit, failed custom transport & real TCP failing SMTP socket, AES-256-GCM encryption/tamper rejection, OAuth CSRF/replay, webhook HMAC, GDPR `shop/redact` sibling isolation). |
| `docs/OFFLINE_COMMERCIAL_READINESS_REPORT.md` | This report. |

---

## 3. Domain Verification Matrix (A–E)

| Domain | Verification Item | Status | Evidence & Test Coverage |
| :--- | :--- | :--- | :--- |
| **A. Tenant Isolation & Security** | Workspace scoping on HTTP reads/writes & cross-tenant IDOR defense | **VERIFIED** | `offlineCommercialReadiness.test.ts` (Tenant B HTTP `404`/`403` across actions approve/dismiss/recheck, audit snapshot/compare, guest-transfer authorize/commit override) + `security.test.ts` + `phase1CommercialReadiness.test.ts`. |
| **A. Tenant Isolation & Security** | Admin / diagnostics & platform reviewer separation from workspace owners | **VERIFIED** | `offlineCommercialReadiness.test.ts` (`/api/health/diagnostics` denies normal user bearer `403`, allows `x-aixshop-ops-token`; `/api/catalog/evidence/:id/review` denies owner self-review `403`, requires service reviewer credential). |
| **A. Tenant Isolation & Security** | Background recovery job isolation (`recoverFailedShopifyWebhooks`, `retryFailedBillingEmails`, `recoverPendingWebhookEvents`) | **VERIFIED** | `offlineCommercialReadiness.test.ts` + `billing.test.ts` + `billingEmail.test.ts`. |
| **B. Retention, Deletion & Integrity** | Retention cleanup for expired sessions, reset/verify tokens, OAuth states, workspace leases, rate limits, expired guest transfers | **VERIFIED** | `purgeExpiredEphemeralRecords` added & verified in `offlineCommercialReadiness.test.ts` (MemoryRepository execution) + `PostgresRepository` SQL implementation (live PG execution blocked). |
| **B. Retention, Deletion & Integrity** | Account & sole-owned workspace deletion (`deleteAccountAndOwnedWorkspaces`) without orphans + shared workspace & sibling preservation + idempotency | **VERIFIED** | `offlineCommercialReadiness.test.ts` (verifies multi-table cascade, session invalidation, shared workspace preservation, sibling tenant intact, idempotent re-run). |
| **B. Retention, Deletion & Integrity** | Repeated catalog import integrity (no duplicate SKUs or orphaned findings) | **VERIFIED** | `offlineCommercialReadiness.test.ts` (`POST /api/catalog/import` replay skips duplicate deterministically). |
| **B. Retention, Deletion & Integrity** | PostgreSQL FK `ON DELETE CASCADE` & `purgeExpiredEphemeralRecords` execution against live PostgreSQL instance | **BLOCKED BY EXTERNAL CONFIGURATION** | PostgreSQL server & `TEST_DATABASE_URL` absent in sandbox; DDL verified across migrations `001`–`021` (`ON DELETE CASCADE` FKs & indexes present), runtime PG execution awaits DB connection. |
| **C. Backup & Restore Verification** | Shell script safety refusals, exit codes (`0`/`1`/`2`), corrupted `.sha256` rejection, missing migration `021` `DO $$` SQL failure assertion | **VERIFIED (Offline CLI/Shim)** | `backupRestoreVerification.test.ts` executes real `scripts/ops/backup-postgres.sh` & `scripts/ops/restore-verify-postgres.sh` using temp shims + `bash -n` exit `0`. |
| **C. Backup & Restore Verification** | Migration `001`–`021` sequential continuity, missing SQL file detection & SHA-256 checksum mismatch rejection (`migrate.ts`) | **VERIFIED (Mock Pool Harness)** | `backupRestoreVerification.test.ts` exercises `getDefaultMigrationsDir`, `checkMigrationStatus`, and `runMigrations`. |
| **C. Backup & Restore Verification** | Real PostgreSQL `pg_dump` & scratch DB `pg_restore` drill | **BLOCKED BY EXTERNAL CONFIGURATION** | `pg_dump`, `pg_restore`, `psql`, and scratch PostgreSQL instance are not installed/provisioned in this sandbox. Cannot claim live restore drill executed. |
| **D. Stripe & Billing (Offline)** | Webhook signature verification (SDK-less `t=...,v1=...` HMAC, tampered JSON body `400`, >300s timestamp replay `400`, missing header `400`, zero mutations on failure) | **VERIFIED** | `offlineCommercialReadiness.test.ts` (`StripeBillingProvider` over HTTP `POST /api/billing/webhook` raw `Buffer`). |
| **D. Stripe & Billing (Offline)** | Webhook idempotency, state transitions (`active`, `trialing`, `past_due`, `canceled`, `incomplete`, `expired`), `charge.refunded`, unpaid fail-closed redaction across catalog/audit/discovery/feed/billing | **VERIFIED** | `offlineCommercialReadiness.test.ts` + `phase1CommercialReadiness.test.ts` + `billing.test.ts` + `entitlements.test.ts`. |
| **D. Stripe & Billing (Offline)** | Live Stripe API Checkout/Portal/Price ID check | **BLOCKED BY EXTERNAL CONFIGURATION** | Requires live/test `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and configured `STRIPE_PRICE_*` against Stripe API. |
| **E. Email (Offline)** | Verification gate (`REQUIRE_EMAIL_VERIFICATION_FOR_BILLING=true`), token expiry `400`, single-use & resend invalidation, resend `429` rate limit | **VERIFIED** | `offlineCommercialReadiness.test.ts` + `phase1CommercialReadiness.test.ts`. |
| **E. Email (Offline)** | Custom transport `{ delivered: false }` & local TCP failing SMTP socket (`550 5.1.1`) never mark delivered/verified and keep `devOutbox` empty | **VERIFIED** | `offlineCommercialReadiness.test.ts` + `stripeAndSmtpReadiness.test.ts` + `billingEmail.test.ts`. |
| **E. Email (Offline)** | Real external SMTP relay TLS authentication & inbox delivery | **BLOCKED BY EXTERNAL CONFIGURATION** | Requires `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` and live SMTP provider. |
| **E. Shopify (Offline)** | OAuth `state` CSRF & single-use replay rejection, array-param HMAC, AES-256-GCM encryption + wrong-key/tamper rejection, webhook HMAC & idempotency, `app/uninstalled`/disconnect revocation, GDPR `customers/data_request`/`customers/redact`/`shop/redact` + sibling isolation | **VERIFIED** | `offlineCommercialReadiness.test.ts` + `phase1CommercialReadiness.test.ts` + `shopify.test.ts`. |
| **E. Shopify (Offline)** | Live Shopify OAuth token exchange & Admin GraphQL sync | **BLOCKED BY EXTERNAL CONFIGURATION** | Requires Shopify Partner app `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, and a real development store. |

---

## 4. Exact Verification Commands & Observed Results

| Command | Exit Code | Observed Result |
| :--- | :--- | :--- |
| `git ls-remote https://github.com/Kunnapatara/AIXSHOP-v1.0.git HEAD` | `0` | `e425307fc2fd996db11bc2a6d551521b5b62be6a	HEAD` |
| `bash -n scripts/ops/backup-postgres.sh scripts/ops/restore-verify-postgres.sh` | `0` | Valid Bash syntax (`0` errors) |
| `npm run lint` (`tsc --noEmit`) | `0` | Clean TypeScript typecheck across client & server (`0` errors) |
| `npm run test:unit` | `0` | Unit suites passed |
| `npm run test:contracts` | `0` | `40` tests across `11` suites (`40` pass, `0` fail) |
| `npm run build` (`vite build`) | `0` | `1697` modules built cleanly into `dist/` |
| `npx tsx --test src/server/backupRestoreVerification.test.ts src/server/offlineCommercialReadiness.test.ts` | `0` | `18` tests across `8` suites (`18` pass, `0` fail) |
| `npm test` | `0` | `753` tests across `166` suites (`744` pass, `0` fail, `9` skipped live-PG tests due to absent `DATABASE_URL`) |

---

## 5. Items Remaining `BLOCKED BY EXTERNAL CONFIGURATION`

1. **PostgreSQL Live Database & Scratch Restore Drill:** Executing `src/server/db/migrate.ts`, `PostgresRepository.purgeExpiredEphemeralRecords` / `deleteAccountAndOwnedWorkspaces` against PostgreSQL 15/16, running the `9` skipped PG integration tests, and executing real `pg_dump`/`pg_restore`/`psql` against a scratch DB require an active PostgreSQL instance (`DATABASE_URL` / `SCRATCH_DATABASE_URL`) and client binaries.
2. **Stripe Live/Sandbox External API Verification:** Validating `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_ENTERPRISE` against Stripe's API (`verifyStripeConfiguredPrices`) and live Checkout/Portal sessions requires Stripe keys and webhook forwarding.
3. **External SMTP Relay Verification:** Verifying external TLS/AUTH handshake (`verifySmtpConnection`) and real email delivery requires real `SMTP_*` provider configuration.
4. **Shopify Partner App & Dev Store Verification:** Live OAuth token exchange, Admin GraphQL catalog sync, webhook registration/verification, and GDPR webhook end-to-end delivery require a configured Shopify Partner App and store.
