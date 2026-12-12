# AIXSHOP v1.0 — Shopify Production Deployment & Verification Checklist

This runbook defines the authoritative deployment, configuration, and verification procedure for connecting AIXSHOP v1.0 to live Shopify stores using official OAuth 2.0 and Admin GraphQL APIs.

---

## 1. Prerequisites, Existing Shopify App (`FeedGenius`) Policy & Readiness

> **IMPORTANT — Existing Shopify Partner App Policy (`FeedGenius`):**
> - A Shopify Partner App named **`FeedGenius`** already exists in the Partner account.
> - **Do NOT create a new Shopify Partner App by default.**
> - **Do NOT modify, rename, delete, rotate credentials for, or publish a new App Version of `FeedGenius`** without explicit operator review and approval.
> - **Do NOT assume `FeedGenius` can be reused directly for staging** until its existing installations, configuration, and active usage are verified.

### 1A. Safe Read-Only Evaluation Procedure for `FeedGenius`

Before linking `shopify.app.toml` or inserting Partner App credentials into staging:
1. Log in to the [Shopify Partner Dashboard](https://partners.shopify.com) and inspect the existing **`FeedGenius`** app **in read-only mode only**:
   - **Active Installs / Merchants**: Check whether any live/merchant stores currently have `FeedGenius` installed. If live stores depend on it, keep it untouched and request explicit operator approval before using a separate non-production dev/staging app.
   - **Existing App URL & Allowed Redirection URL(s)**: Record what `App URL`, `Allowed redirection URL(s)`, and GDPR compliance webhook URLs are currently bound.
   - **Existing Access Scopes & Distribution**: Inspect configured scopes, webhook subscriptions, and public/custom distribution status.
   - **Existing Theme App Extensions**: Check whether any Theme App Extension or App Embed already exists under `FeedGenius` so deploying `aixshop-structured-data` will not collide with or overwrite an existing extension.
2. Only after an operator approves which Shopify Partner App will serve staging:
   - Copy **Client ID** into server secret manager (`SHOPIFY_API_KEY`).
   - Copy **Client Secret** into server secret manager (`SHOPIFY_API_SECRET`). **Never commit Client Secrets or access tokens to the repository.**

### 1B. Settings Requiring a Real Staging HTTPS URL

Do **not** bind `shopify.app.toml` or enable Shopify OAuth in staging until a real deployed staging HTTPS origin (`<STAGING_HTTPS_URL>`) is provisioned. The following settings depend directly on that real staging URL:
- **Runtime environment variables**:
  - `APP_URL="<STAGING_HTTPS_URL>"`
  - `SHOPIFY_APP_URL="<STAGING_HTTPS_URL>"`
  - `SHOPIFY_REDIRECT_URI="<STAGING_HTTPS_URL>/api/shopify/callback"` (optional override; defaults to `{SHOPIFY_APP_URL}/api/shopify/callback`)
  - `SHOPIFY_WEBHOOK_URL="<STAGING_HTTPS_URL>/api/shopify/webhooks"` (optional override; defaults to `{SHOPIFY_APP_URL}/api/shopify/webhooks`)
- **`shopify.app.toml`** (currently keeps non-live placeholders `application_url = "https://example.com"` and `redirect_urls = []` until linked):
  - `application_url = "<STAGING_HTTPS_URL>"`
  - `[auth].redirect_urls = ["<STAGING_HTTPS_URL>/api/shopify/callback"]`
- **Shopify Partner Dashboard** (for the approved staging Partner App):
  - **App URL**: `<STAGING_HTTPS_URL>`
  - **Allowed redirection URL(s)**: `<STAGING_HTTPS_URL>/api/shopify/callback`
  - **GDPR Mandatory Compliance Webhook URLs**:
    - `<STAGING_HTTPS_URL>/api/shopify/webhooks/customers/data_request`
    - `<STAGING_HTTPS_URL>/api/shopify/webhooks/customers/redact`
    - `<STAGING_HTTPS_URL>/api/shopify/webhooks/shop/redact`

### 1C. Minimum Access Scopes & API Version Pinning

- **Phase 1 Storefront Structured Data & Read-Only Catalog Inspection**:
  - `[access_scopes].scopes = "read_products"` in `shopify.app.toml` and `SHOPIFY_SCOPES="read_products"` in runtime environment.
  - **Do NOT request `write_themes`** (AIXSHOP never edits merchant theme files).
  - **Do NOT request `write_products`** for Phase 1 storefront structured data.
- **API Version Pinning**:
  - Shopify releases quarterly Admin GraphQL API versions (`YYYY-01`, `YYYY-04`, `YYYY-07`, `YYYY-10`).
  - Pin `SHOPIFY_API_VERSION="2026-10"` (`[webhooks].api_version = "2026-10"` in `shopify.app.toml`).
  - Never use `unstable` or release candidates in staging/production.

### 1D. Phase 1 Theme App Extension (`aixshop-structured-data`) Deployment & Consent Model

- **Extension location**: `extensions/aixshop-structured-data/`
  - App Embed Liquid block: `extensions/aixshop-structured-data/blocks/product-schema.liquid` (`target: "head"`, `enabled_on.templates: ["product"]`, outputs `<script type="application/ld+json" id="aixshop-product-schema">`).
  - Block handle: `product-schema` (filename stem without `.liquid`).
- **Deep-Link Format (`activateAppId`)**:
  - Per Shopify's current App Embed deep-linking specification, AIXSHOP constructs:
    `https://<myshopifyDomain>/admin/themes/current/editor?context=apps&template=product&activateAppId={api_key}/{handle}`
  - `{api_key}` is sourced from `SHOPIFY_API_KEY` (the approved Partner App Client ID) and `{handle}` defaults to `product-schema`.
- **Separated Consents & Manual Merchant Control**:
  - **Consent A** (Shopify OAuth `read_products`): read-only Admin API access; does not modify storefront output.
  - **Consent B** (Storefront Schema opt-in): merchant reviews Schema Conflict Preflight and public field disclosures before approving Consent B.
  - **Consent C** (Product Feed distribution): remains locked inactive in Phase 1.
  - **Manual Activation / Removal**: Merchants toggle **AIXSHOP Product Structured Data** manually inside Shopify Theme Editor and click **Save**. Revoking Consent B inside AIXSHOP prevents future AIXSHOP-assisted checks, but merchants must also disable the App Embed and click **Save** in Shopify Theme Editor to remove storefront output.
- **Extension Deployment Prerequisite**:
  - Deploying the Theme App Extension requires **Shopify CLI** authenticated against the approved Partner App (`shopify app config link` followed by `shopify app deploy`) and manual activation on a Shopify Development Store.

---

## 2. Environment Variables (.env) Reference

Ensure the following variables are configured in production:

```bash
# Server & Environment
NODE_ENV="production"
PORT="3000"
APP_URL="https://your-domain.run.app"
ALLOWED_APP_ORIGINS=""
TRUST_PROXY="1"

# Database (PostgreSQL required in production)
DATABASE_URL="postgresql://user:password@cloudsql-or-pg-host:5432/aixshop_db?sslmode=require"
DATABASE_SSL="true"

# Token Encryption (MANDATORY AES-256-GCM 32-byte hex key)
# Generate via: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
SHOPIFY_TOKEN_ENCRYPTION_KEY="<64_character_hex_string>"

# Shopify Partner App Configuration
SHOPIFY_API_KEY="<your_shopify_client_id>"
SHOPIFY_API_SECRET="<your_shopify_client_secret>"
SHOPIFY_APP_URL="https://your-domain.run.app"
SHOPIFY_REDIRECT_URI="https://your-domain.run.app/api/shopify/callback"
SHOPIFY_WEBHOOK_URL="https://your-domain.run.app/api/shopify/webhooks"
SHOPIFY_SCOPES="read_products"
SHOPIFY_API_VERSION="2026-10"

# Billing Configuration (Stripe required in production)
BILLING_PROVIDER="stripe"
STRIPE_SECRET_KEY="sk_live_..."
STRIPE_WEBHOOK_SECRET="whsec_..."
STRIPE_PRICE_STARTER="price_starter_..."
STRIPE_PRICE_GROWTH="price_growth_..."
STRIPE_PRICE_ENTERPRISE="price_enterprise_..."

# Transactional Email / Account Verification, Password Reset & Billing Lifecycle SMTP (Optional in dev, required in production)
PASSWORD_RESET_TOKEN_TTL_MINUTES="30"
REQUIRE_EMAIL_VERIFICATION_FOR_BILLING="false"
SMTP_HOST="smtp.example.com"
SMTP_PORT="587"
SMTP_SECURE="false"
SMTP_STARTTLS="true"
SMTP_USER="<smtp_username>"
SMTP_PASS="<smtp_password>"
SMTP_FROM="AIXSHOP <noreply@your-domain.com>"
SUPPORT_EMAIL="support@your-domain.com"
SMTP_EHLO_DOMAIN="your-domain.com"
SMTP_REJECT_UNAUTHORIZED="true"

# Server-Owned GTIN Exemption Compliance Reviewer Secret (min 32 chars when reviewer API is enabled)
AIXSHOP_PLATFORM_REVIEWER_SECRET="<random_32+_character_secret>"
```

---

## 3. Database Schema Verification

Run migrations to ensure tables and composite referential integrity are in place:

```bash
npm run db:migrate
npm run db:status
# Opt-in audit backfill for pre-012 rows with NULL checksum (only after DBA verification):
npx tsx src/server/db/migrate.ts --backfill-legacy-checksums
```

To run the reproducible live multi-connection PostgreSQL integration tests:
```bash
DATABASE_URL="postgresql://user:pass@localhost:5432/aixshop_test" npm test
```

Expected schema elements:
- `shopify_connections`: Stores AES-256-GCM encrypted access and refresh tokens, scopes, and expiration timestamps per `workspace_id`.
- `shopify_sync_runs`: Tracks catalog sync runs, pagination cursors (`cursor_resumed`), discovered/imported counts, and quota enforcement.
- `shopify_webhook_events`: Idempotent delivery tracking with `UNIQUE(shop_domain, topic, event_id)`, `lease_owner`, `lease_expires_at`, and `attempt_count`.
- `stores`: Includes `catalog_version` for optimistic concurrency + transactional `pg_advisory_xact_lock` catalog mutations.
- `auth_rate_limits`: Shared distributed PostgreSQL auth rate-limit storage.
- `ai_visibility_imports` & `ai_visibility_metrics` & `ai_visibility_observation_history`: Content-hash deduplication, conflict detection, append-only version history, and `topic_presence` (`NULL` vs `''` distinction).
- `schema_migrations`: SHA-256 migration checksum verification (`checksum`, `checksum_verified_at`).
- `audit_runs(id, workspace_id)` and `audit_history_snapshots(id, workspace_id, audit_run_id)` composite foreign key integrity.
- `password_reset_tokens`: Single-use SHA-256 hashed password-recovery tokens with expiration and `consumed_at` timestamps (Migration `014`).
- `workspace_operation_leases`: DB-backed workspace concurrency leases (`shopify_sync`, `demo_migrate`, etc.) enforcing `409 OPERATION_IN_PROGRESS` across multi-instance pods (Migration `014`).
- `evidence_documents`, `evidence_review_audit_log`, & `shopify_product_provenance`: Server-controlled verification defaults (`status = 'pending'`, `verification_source`, `integrity_hash`), immutable review audit history, and synced Shopify `isGiftCard` provenance (Migration `015`).
- `stores` & `products`: Traceable `source_classification`, `source_origin`, `acquisition_method`, `website_url`, `shopify_connected`, and `shopify_shop_domain` fields separating general merchant websites from authenticated Shopify OAuth connections and removing unbacked synthetic `.myshopify.com` defaults (Migration `016`).
- `email_verification_tokens`, `users.email_verified_at`, `shopify_compliance_events`, & `shopify_webhook_events.next_retry_at`: Single-use SHA-256 account email verification ledger, idempotent Shopify GDPR compliance webhook ledger (`customers/data_request`, `customers/redact`, `shop/redact`), and exponential webhook retry backoff tracking (Migration `021`).

### Authentication, Commercial Model & SKU Quota Semantics

- **Cookie-Only Session Security**: Browser sessions use `HttpOnly`, `SameSite=Lax` cookies (`aixshop_session`) with `Origin`/`Referer` + `X-Requested-With` CSRF enforcement and automatic session rotation on `/login`, `/register`, and `/switch-workspace`.
- **Commercial Plan Boundaries**:
  - `Free Audit` ($0, `billingInterval: 'none'`): Non-recurring free workspace onboarding tier covering up to `2,500` SKUs (does not create recurring subscriptions, checkout sessions, or invoices; returns redacted catalog state and blocks audit runs, findings, severity counts, evidence trails, remediation mutations, historical inspection, AI discovery audits, and feed validation/exports with `403 REPORT_PAYMENT_REQUIRED` until an eligible paid subscription is verified).
  - `Starter` ($49/mo / 250 verified SKUs), `Growth` ($149/mo / 2,500 verified SKUs), `Enterprise` ($499/mo / Unlimited verified SKUs): Unlock full reporting and remediation strictly upon verified `active` or `trialing` subscription status.

---

## 4. Multi-Instance Concurrency & Token Refresh

AIXSHOP v1.0 implements a multi-instance distributed refresh lock:
- When running in a multi-pod or serverless environment (e.g. Cloud Run, Kubernetes), token refresh operations are serialized via `SELECT ... FOR UPDATE` on `shopify_connections` inside an atomic transaction.
- When worker A obtains the lock, it refreshes the token and rotates the refresh token.
- When worker B acquires the lock immediately afterward, it re-evaluates `token_expires_at` under the lock and skips calling the Shopify token endpoint, preventing single-use refresh token revocation and race conditions.

---

## 5. Catalog Synchronization & Resumability Runbook

1. **Full Catalog Synchronization**:
   - In Settings > Connectors > Shopify: Click **"Sync Full Catalog"**.
   - Admin GraphQL queries `products(first: 50)` with variant pagination (>100 variants per product handled safely).
   - If plan SKU limits are exceeded, import terminates honestly and flags `excludedByPlan` without silently corrupting data.

2. **Resumable Sync Execution**:
   - If a large sync hits pagination ceilings or is interrupted, the sync run is saved with status `partially_completed` and records `cursor_resumed`.
   - The UI displays an alert banner with the stored cursor.
   - Click **"Resume Sync"** (or invoke `POST /api/shopify/sync/resume`).
   - The sync picks up from `cursor_resumed` and seamlessly appends remaining products into the catalog without duplicating existing products.

---

## 6. Webhook Setup & Live Verification

AIXSHOP registers four workspace webhook subscriptions via Admin GraphQL:
1. `PRODUCTS_CREATE`
2. `PRODUCTS_UPDATE`
3. `PRODUCTS_DELETE`
4. `APP_UNINSTALLED`

And exposes mandatory Shopify App Store GDPR compliance webhook endpoints (HMAC-SHA256 verified over raw bytes, configured in Shopify Partner Dashboard):
1. `POST /api/shopify/webhooks/customers/data_request` (`customers/data_request`)
2. `POST /api/shopify/webhooks/customers/redact` (`customers/redact`)
3. `POST /api/shopify/webhooks/shop/redact` (`shop/redact`)

### Webhook Verification Workflow:
1. In Settings > Connectors > Shopify:
   - Click **"Register Webhooks"** (`POST /api/shopify/webhooks/register`) to register subscriptions.
   - Click **"Verify Live"** (`POST /api/shopify/webhooks/verify`) to query Shopify Admin GraphQL `webhookSubscriptions(first: 25)`.
2. Truth Boundary States:
   - **Active (`verified: true`)**: All 4 required topics are confirmed active on Shopify Admin API.
   - **Partially Registered**: Some topics are missing (e.g., if deleted in Partner Dashboard).
   - **Registered Unverified**: Webhook mutations succeeded locally, but live Admin query has not confirmed them.
   - **Not Configured / Inactive**: Shopify is disconnected or subscriptions were not registered.
3. Out-of-Order Delivery Protection:
   - Webhook payloads include `updated_at`. If an older webhook delivery arrives after a newer update has already been applied, AIXSHOP discards the stale delivery and logs an informational warning.

---

## 7. Verification Truth Boundary & Test Gate

This table strictly separates **Code & Local Automated Checks**, **GitHub Actions CI Checks**, and **External Live Shopify Dev Store Validation**:

| Layer / Check | Scope & Environment | Verification Method | Status |
|:---|:---|:---|:---|
| **Local TypeScript Check** | Repo-wide static typing | `npm run lint` (`tsc --noEmit`) | **PASS (Local)** |
| **Local Vite Bundle Build** | Frontend production bundle | `npm run build` (`vite build`) | **PASS (Local)** |
| **Local Unit & Mocked Integration Suite** | Liquid block evaluation (`Product` / `ProductGroup`), preflight, consent A/B/C isolation, Theme Editor URL validation, SSRF guards, MemoryRepository routes | `npm test` | **PASS (Local — mocked Shopify/MemoryRepository; live Postgres skipped without `DATABASE_URL`)** |
| **GitHub Actions CI (`Run #85`, commit `d3ca607e...`)** | Typecheck, unit/integration suite, PostgreSQL 16 integration, Playwright UI tests, Docker container smoke build | `.github/workflows/ci.yml` (`4/4` jobs passed) | **PASS (CI — no live Shopify store)** |
| **Shopify OAuth & Env Readiness** | Real staging HTTPS URL + approved Partner App (`SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_TOKEN_ENCRYPTION_KEY`) | `npm run config:check` / `npm run verify:config` | **NOT READY (BLOCKED)** — requires real staging HTTPS URL and Partner App credentials |
| **Live Shopify Dev Store & Theme Editor Validation** | Partner App linking (`shopify app config link`), `shopify app deploy`, live OAuth install, manual App Embed activation/save, live `<script id="aixshop-product-schema">` verification, and removal confirmation on a real Dev Store | Shopify CLI + Dev Store Admin & Theme Editor | **NOT RUN (BLOCKED)** — requires Shopify CLI, real staging URL, evaluated Partner App credentials, and Development Store |
| **Live PostgreSQL Production DB** | Cloud SQL instance (Migrations `001..021`) | `DATABASE_URL` provisioned + `npm run db:status` | **BLOCKED — AWAITING ENVIRONMENT CREDENTIALS** |

---

## 8. Staging Deployment, Operations & Rollback Runbook

### Pre-Deployment Preflight Gate
1. Run `npm run config:check -- --strict` in the target Staging/Production environment to verify without logging secret values that `DATABASE_URL`, `APP_URL`, `SHOPIFY_TOKEN_ENCRYPTION_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `SHOPIFY_*` URLs, `TRUST_PROXY`, and `AUTH_RATE_LIMIT_FAILURE_MODE` are valid.
2. Execute forward-only PostgreSQL migrations (`001..021`) before shifting traffic:
   ```bash
   npm run db:migrate
   npm run db:status
   ```
3. Build client bundle (`npm run build`) and start the server (`npm start`, Express on `PORT=3000`).

### Reverse Proxy, TLS, Cookie & CORS Rules
- **HTTPS Termination & Proxy**: Set `TRUST_PROXY="1"` behind Cloud Run / managed load balancers (never bare `"true"` in production). All public traffic (`APP_URL`, `SHOPIFY_APP_URL`, `ALLOWED_APP_ORIGINS`) must terminate TLS (`https://`).
- **Session Cookies**: `aixshop_session` is issued `HttpOnly`, `SameSite=Lax`, and `Secure` (`NODE_ENV=production`). Browser API clients remain cookie-only without `Authorization: Bearer` tokens or hardcoded credentials.
- **CSRF & Origin Validation**: State-changing endpoints enforce `Origin` / `Referer` matching trusted origins (`APP_URL` + `ALLOWED_APP_ORIGINS`) plus `X-Requested-With: XMLHttpRequest`, except webhook ingress routes (`/api/billing/webhook`, `/api/shopify/webhooks`, `/api/shopify/webhooks/customers/*`, `/api/shopify/webhooks/shop/redact`) which require cryptographic HMAC signatures over raw request bytes.
- **Referrer Privacy**: All server responses include `Referrer-Policy: no-referrer` so password-reset and email-verification URL fragments (`/#reset_token=...`, `/#verify_email_token=...`) never leak via outbound links.

### Health & Readiness Probes
- **Liveness**: `GET /api/health/live` -> `200 OK` (Node event loop responsive).
- **Readiness**: `GET /api/health/ready` -> `200 OK` only when PostgreSQL connectivity passes, migrations `001..021` schema checks pass, and `validateProductionConfig().valid` is `true` in production (`503` otherwise).

### Safe Rollback Procedure
1. Migrations `001..021` are strictly **forward-only** (additive columns/tables and constraint hardening). Never drop tables, delete `schema_migrations` entries, or reset databases on rollback.
2. To roll back an application release cleanly:
   - Shift load balancer / Cloud Run revision traffic back to the prior known-good container digest while preserving the forward-migrated database schema.
   - Do **not** replay modified SQL migration files; `npm run db:status` verifies SHA-256 checksums and fails closed on drift.
   - If webhook deliveries backed up during an incident, inspect and replay retryable events cleanly using `npm run billing:recover` or `POST /api/shopify/webhooks/recover`.

