# AIXSHOP v1.0 — Google Cloud Run Deployment & Migration Job Guide

This directory provides deployment templates for running AIXSHOP v1.0 on **Google Cloud Run** using the single container image built from the repository root `Dockerfile`.

- `service.yaml` — Cloud Run Service (`aixshop-web`) serving the Express API + Vite SPA production build.
- `status-job.yaml` — Cloud Run Job (`aixshop-db-status`) executing `npm run db:status` (read-only migration & checksum inspection).
- `migrate-job.yaml` — Cloud Run Job (`aixshop-db-migrate`) executing `npm run db:migrate` (advisory-locked, transactional migrations `001`–`021`).

> **Zero Auto-Migration Guarantee:** `server.ts` never runs database migrations at startup. In `NODE_ENV=production`, `server.ts` verifies PostgreSQL connectivity and runs a read-only `checkSchemaReadiness()` check, failing closed if migrations are pending.

---

## 1. Environment Variables: General Configuration vs. Secrets

Replace all `REPLACE_WITH_*`, `PROJECT_ID`, `REGION`, and `IMAGE_TAG` placeholders before applying manifests. **Never commit real credentials or `.env` files.**

### A. Non-Secret Configuration Variables

| Variable | Required in Prod | Description / Example |
| :--- | :--- | :--- |
| `NODE_ENV` | Yes | Must be `"production"`. |
| `APP_URL` | Yes | Public HTTPS base URL of this Cloud Run service or custom domain (no `localhost`, no `MY_APP_URL`). |
| `ALLOWED_APP_ORIGINS` | Optional | Comma-separated additional trusted HTTPS redirect origins. |
| `TRUST_PROXY` | Yes | `"1"` for Cloud Run single reverse-proxy hop (never `"true"` in production). |
| `AUTH_RATE_LIMIT_FAILURE_MODE` | Recommended | `"fail_closed"` (default in production). |
| `DATABASE_SSL` / `DATABASE_SSL_REJECT_UNAUTHORIZED` | Recommended | `"true"` / `"true"` for TLS verification (set `PGSSLROOTCERT` or `SQL_CA_CERT` if using custom CA). |
| `BILLING_PROVIDER` | Yes | `"stripe"` (`"sandbox"` is prohibited in production). |
| `STRIPE_PRICE_STARTER` | Yes | Stripe Price ID for Starter ($49/mo). |
| `STRIPE_PRICE_GROWTH` | Yes | Stripe Price ID for Growth ($149/mo). |
| `STRIPE_PRICE_ENTERPRISE` | Yes | Stripe Price ID for Enterprise ($499/mo). |
| `SHOPIFY_APP_URL` | If Shopify enabled | Public HTTPS URL for Shopify OAuth/webhooks (defaults to `APP_URL`). |
| `SHOPIFY_SCOPES` | If Shopify enabled | `"read_products"` (or explicit merchant-approved scopes). |
| `SHOPIFY_API_VERSION` | If Shopify enabled | `"2026-10"`. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_STARTTLS`, `SMTP_REJECT_UNAUTHORIZED` | Yes | Outbound SMTP relay host/port/TLS settings. |
| `SMTP_FROM`, `SUPPORT_EMAIL`, `SMTP_EHLO_DOMAIN` | Yes | Non-`.local`, non-`example.com` sender/support addresses and public EHLO FQDN. |
| `BILLING_RECOVERY_ENABLED`, `BILLING_EMAIL_RETRY_ENABLED` | Optional | Keep `"false"` in Cloud Run Service; run `npm run billing:recover` / `npm run billing:retry-emails` via scheduled Cloud Run Jobs if needed. |

> Note: Cloud Run automatically injects `PORT` matching `containerPort: 8080`. Do not declare `PORT` inside `service.yaml` `env`.

### B. Secret Manager Secrets (`valueFrom.secretKeyRef`)

#### Required in `NODE_ENV=production` (enabled by default in `service.yaml`)

Validated unconditionally at server startup by `validateProductionConfig()` (`src/server/config/productionConfig.ts`):

| Secret Manager Name | Env Var | Status | Notes |
| :--- | :--- | :--- | :--- |
| `aixshop-database-url` | `DATABASE_URL` | **Required** | PostgreSQL connection string (`postgresql://user:pass@host:5432/db`) with explicit DB user. |
| `aixshop-shopify-token-encryption-key` | `SHOPIFY_TOKEN_ENCRYPTION_KEY` | **Required** | 32-byte AES-256-GCM key (64-char hex, 44-char base64, or 32 raw bytes); checked unconditionally in production even if Shopify OAuth is disabled. |
| `aixshop-stripe-secret-key` | `STRIPE_SECRET_KEY` | **Required** | Stripe API secret (`sk_test_...` for staging, `sk_live_...` for production). |
| `aixshop-stripe-webhook-secret` | `STRIPE_WEBHOOK_SECRET` | **Required** | Stripe webhook signing secret (`whsec_...`). |
| `aixshop-smtp-user` | `SMTP_USER` | **Required** | SMTP authentication username (required by `validateSmtpConfig({ isProd: true })`). |
| `aixshop-smtp-pass` | `SMTP_PASS` | **Required** | SMTP authentication password (required by `validateSmtpConfig({ isProd: true })`). |

#### Optional / Conditional (commented out by default in `service.yaml`)

Not required to boot `server.ts`; uncomment the corresponding entries in `service.yaml` only when enabling that feature and after creating the Secret Manager secret:

| Secret Manager Name | Env Var | Status | Condition / Notes |
| :--- | :--- | :--- | :--- |
| `aixshop-shopify-api-key` | `SHOPIFY_API_KEY` | **Conditional (Optional)** | Required (paired with `SHOPIFY_API_SECRET` and valid HTTPS `SHOPIFY_APP_URL` or `APP_URL`) **only when Shopify OAuth 2.0 & Webhook integration is enabled**. |
| `aixshop-shopify-api-secret` | `SHOPIFY_API_SECRET` | **Conditional (Optional)** | Required (paired with `SHOPIFY_API_KEY`) **only when Shopify OAuth 2.0 & Webhook integration is enabled**. |
| `aixshop-ops-diagnostics-secret` | `AIXSHOP_OPS_DIAGNOSTICS_SECRET` | **Optional** | >=32-char operator secret for `GET /api/health/diagnostics` via `X-AIXSHOP-Ops-Token` or `Bearer` header (platform operator sessions/reviewer auth still work without it). |
| `aixshop-platform-reviewer-secret` | `AIXSHOP_PLATFORM_REVIEWER_SECRET` | **Optional** | >=32-char shared service secret for `POST /api/catalog/evidence/:evidenceId/review`. |
| `aixshop-gemini-api-key` | `GEMINI_API_KEY` | **Optional** | Reserved for Gemini AI features if invoked; not checked at startup. |

---

## 2. Recommended Cloud Run Deployment & Migration Sequence

Always run status inspection and migrations **before** rolling out a new `aixshop-web` revision that depends on new schema changes:

1. **Build & Push Container Image** (to Artifact Registry):
   ```bash
   docker build -t REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop:IMAGE_TAG .
   docker push REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop:IMAGE_TAG
   ```
2. **Pre-Migration Status Check (Read-Only)**:
   ```bash
   gcloud run jobs replace deploy/cloudrun/status-job.yaml --region=REGION
   gcloud run jobs execute aixshop-db-status --region=REGION --wait
   ```
   - Exit code `0`: schema and SHA-256 checksums are already up to date.
   - Exit code `2`: pending migrations detected (expected before applying new migrations).
   - Exit code `1`: connectivity, configuration, or checksum integrity error (stop and investigate).
3. **Execute Database Migrations**:
   ```bash
   gcloud run jobs replace deploy/cloudrun/migrate-job.yaml --region=REGION
   gcloud run jobs execute aixshop-db-migrate --region=REGION --wait
   ```
   - Acquires PostgreSQL advisory lock `(1095325779, 1296656210)`, applies pending `.sql` files transactionally, and records SHA-256 checksums.
4. **Post-Migration Verification**:
   ```bash
   gcloud run jobs execute aixshop-db-status --region=REGION --wait
   ```
   - Must exit `0` (`IntegrityVerified: true`, `Pending: 0`).
5. **Deploy Cloud Run Service**:
   ```bash
   gcloud run services replace deploy/cloudrun/service.yaml --region=REGION
   ```
6. **Verify Service Health Endpoints**:
   ```bash
   curl -fsS https://YOUR_SERVICE_URL/api/health/live
   curl -fsS https://YOUR_SERVICE_URL/api/health/ready
   ```
