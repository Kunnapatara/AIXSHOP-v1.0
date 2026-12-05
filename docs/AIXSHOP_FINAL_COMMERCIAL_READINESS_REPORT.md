# AIXSHOP v1.0 — Final Commercial Readiness Report

- **Generated At:** 2026-12-05T07:00:00Z (`2026-12-04T23:00:00-08:00`)
- **Repository:** `https://github.com/Kunnapatara/AIXSHOP-v1.0`
- **Verified Baseline Commit:** `86ca3794c018fa4f200fae767092eaa2fd76e0aa` (CI Run #70: `47486306057` — All 4 jobs `success`)
- **Launch Progression Gate:** **Assemble (`VERIFIED`) → Connect (`BLOCKED`) → Verify (`BLOCKED`) → Staging Acceptance (`BLOCKED`) → Production Readiness (`BLOCKED`) → Sell (`BLOCKED`)**

> **Allowed Status Labels:** `VERIFIED` | `READY TO CONFIGURE` | `PENDING OWNER INPUT` | `NOT VERIFIED` | `BLOCKED` | `FAILED`

---

## 1. End-to-End Commercial Readiness Scorecard

| Gate / Workstream | Status | Evidence & Exact Blocker |
| :--- | :--- | :--- |
| **Application Code, Migrations `001`–`021` & CI Run #70** | `VERIFIED` | `219/219` files match GitHub `86ca3794c018fa4f200fae767092eaa2fd76e0aa`; CI Run #70 passed `Lint, Test, and Build`, `Live PostgreSQL Migrations & Multi-Connection Tests`, `Browser & Mobile E2E (Playwright Chromium)`, and `Docker Production Image Build & Runtime Verification`. Local `bun run lint` and `validate-cloudrun-manifests` passed (`0` errors). |
| **Staging Infrastructure & Manifest Preparation** | `READY TO CONFIGURE` / `PENDING OWNER INPUT` | Pre-change spec & GCP playbook ready in `docs/AIXSHOP_STAGING_INFRASTRUCTURE_REPORT.md`; blocked on `STAGING_PROJECT_ID`, Billing Account, Staging HTTPS domain, and explicit Staging Deployment Approval. |
| **Stage 1 — Shopify Dev Store Live Verification** | `BLOCKED` | Blocked on deployed Staging HTTPS URL + Partner App keys (`SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`) + Dev Store domain/token. |
| **Stage 2 — Stripe Test Mode Live Verification** | `BLOCKED` | Blocked on deployed Staging HTTPS URL + Stripe Test keys (`sk_test_...`, `whsec_...`, 3 Price IDs for `4900`/`14900`/`49900` cents) + 8 webhook event subscriptions. |
| **Stage 3 — Resend SMTP & Inbox Verification** | `BLOCKED` | Blocked on verified Staging sender domain (SPF/DKIM/DMARC), `smtp.resend.com` credentials, and real inbox header check (`SPF/DKIM/DMARC PASS`). |
| **Stage 4 — Guarded Staging E2E & Cleanup** | `BLOCKED` | Blocked on Stages 1–3 + Staging URL + explicit `PRODUCTION_HOSTS`/`PRODUCTION_APP_URL` denylist. |
| **Staging Backup & Scratch Restore Drill** | `BLOCKED` | Blocked on live Staging Cloud SQL instance, isolated Scratch DB, `pg_dump`/`psql` CLI, and Owner approval to fix `filename` -> `id` column reference on `scripts/ops/restore-verify-postgres.sh:76`. |
| **Staging Acceptance Gate (Section 11)** | `BLOCKED` | Cannot pass until all external stages, Scratch Restore Drill, and actual Staging telemetry/cost figures complete. |
| **Production Readiness & Release (Section 12)** | `BLOCKED` | **NOT APPROVED** — Requires Staging Acceptance + Stripe Thailand KYC/KYB & Live USD/THB verification + Production Cloud SQL tier decision + explicit Owner Release Approval. |

---

## 2. Exact Pending Owner Inputs Required to Proceed to Staging Execution

To unblock Staging provisioning and execute the live Staging launch sequence, Owner needs to provide:

1. **Explicit Staging Deployment Approval** (confirmation to create Staging GCP resources, update `deploy/cloudrun/*.yaml` for Staging with `maxScale: "1"` and `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING: "true"`, and deploy Staging). *(Production remains locked/unapproved.)*
2. **GCP Staging Project & Billing:**
   - Dedicated `STAGING_PROJECT_ID` + active GCP Billing Account ID linked to it (region `asia-southeast1`).
3. **Domains & URL Isolation:**
   - Staging HTTPS host/URL (Cloud Run `.run.app` first or custom `https://staging.<domain>`).
   - Authoritative Production hostname/URL (`PRODUCTION_HOSTS` / `PRODUCTION_APP_URL`) so Stage 4 fails closed against Production.
4. **Resend SMTP Account & Verified Sender Subdomain:**
   - Staging sender subdomain (e.g., `mail-staging.<domain>`) with SPF, DKIM, DMARC DNS records verified, Resend SMTP API key (`re_...`), and controlled `SMTP_TEST_RECIPIENT` inbox.
5. **Stripe Test Mode Credentials (`sk_test_...` ONLY):**
   - `STRIPE_PRICE_STARTER` ($49 / `4900` cents), `STRIPE_PRICE_GROWTH` ($149 / `14900` cents), `STRIPE_PRICE_ENTERPRISE` ($499 / `49900` cents), `STRIPE_SECRET_KEY`, and Test Webhook `STRIPE_WEBHOOK_SECRET` (`whsec_...`) subscribed to all 8 supported events.
6. **Shopify Partner App & Development Store:**
   - `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_DEV_STORE_DOMAIN`, and Dev Store offline token (`shpat_...`) after app install, plus multi-page product/variant/GTIN test fixtures.
7. **Restore Script Fix Approval (`scripts/ops/restore-verify-postgres.sh:76`):**
   - Approval to update `WHERE filename = ...` -> `WHERE id = ...` (matching `schema_migrations.id` in `src/server/db/migrate.ts:167`) before running the Staging Scratch Restore Drill.
8. **Deferred Production Decisions (For After Staging Acceptance):**
   - Exact Production `asia-southeast1` Cloud SQL tier choice (**Dedicated `1 vCPU / 3.84 GB` Zonal** vs **HA Regional** with 99.95% SLA) + exact `maxScale` (`4` on `3.84 GB` or higher tier for `maxScale > 4`).
   - Stripe Thailand Live account verification status (KYC/KYB, Live USD recurring billing, THB bank payout verification).

---

## 3. Deliverable Index Created in `docs/` (Zero Existing Files Overwritten)

1. `docs/AIXSHOP_FINAL_BASELINE_REPORT.md`
2. `docs/AIXSHOP_STAGING_INFRASTRUCTURE_REPORT.md`
3. `docs/AIXSHOP_STAGING_EXTERNAL_VERIFICATION_REPORT.md`
4. `docs/AIXSHOP_BACKUP_RESTORE_DRILL_REPORT.md`
5. `docs/AIXSHOP_PRODUCTION_READINESS_REPORT.md`
6. `docs/AIXSHOP_MONTHLY_COST_REPORT.md`
7. `docs/AIXSHOP_FINAL_COMMERCIAL_READINESS_REPORT.md`
