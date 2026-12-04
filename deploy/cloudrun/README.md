# AIXSHOP v1.0 — Google Cloud Run Deployment & Migration Job Guide

This directory provides deployment templates for running AIXSHOP v1.0 on **Google Cloud Run** using the single container image built from the repository root `Dockerfile`.

- `service.yaml` — Cloud Run Service (`aixshop-web`) serving the Express API + Vite SPA production build.
- `status-job.yaml` — Cloud Run Job (`aixshop-db-status`) executing `npm run db:status` (read-only migration & checksum inspection).
- `migrate-job.yaml` — Cloud Run Job (`aixshop-db-migrate`) executing `npm run db:migrate` (advisory-locked, transactional migrations `001`–`021`).

> **Zero Auto-Migration Guarantee:** `server.ts` never runs database migrations at startup. In `NODE_ENV=production`, `server.ts` verifies PostgreSQL connectivity and runs a read-only `checkSchemaReadiness()` check, failing closed if migrations are pending.

---

## 1. Immutable Image Digest Policy (Required for Release Parity)

Replace all `REPLACE_WITH_*`, `PROJECT_ID`, `REGION`, `CLOUD_SQL_INSTANCE`, and `IMAGE_DIGEST` placeholders before applying manifests. **Never commit real credentials or `.env` files.**

All three manifests (`service.yaml`, `migrate-job.yaml`, and `status-job.yaml`) must reference the **exact same immutable Artifact Registry digest**:

```text
REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop@sha256:IMAGE_DIGEST
```

- **Prohibited for Final Releases:** Never deploy `:latest` or mutable branch/environment tags as the final release reference in `service.yaml`, `migrate-job.yaml`, or `status-job.yaml`. Mutable tags can drift between migration job execution, service rollout, and rollback.
- **How to Obtain the Immutable Digest from Artifact Registry:**
  ```bash
  # 1. Build and push with a build-specific tag (e.g., git commit SHA)
  docker build -t REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop:BUILD_TAG .
  docker push REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop:BUILD_TAG

  # 2. Retrieve the canonical sha256 digest from Artifact Registry
  gcloud artifacts docker images describe \
    REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop:BUILD_TAG \
    --format='value(image_summary.digest)'
  ```
  Substitute the returned 64-hex digest (without repeating `sha256:`) into `IMAGE_DIGEST` across all three manifests (`@sha256:IMAGE_DIGEST`).
- **How to Verify Digest Parity Across Service and Jobs:**
  ```bash
  gcloud run services describe aixshop-web --region=REGION \
    --format='value(spec.template.spec.containers[0].image)'
  gcloud run jobs describe aixshop-db-migrate --region=REGION \
    --format='value(spec.template.template.spec.containers[0].image)'
  gcloud run jobs describe aixshop-db-status --region=REGION \
    --format='value(spec.template.template.spec.containers[0].image)'
  ```
  All three outputs must match the exact same `@sha256:...` digest.

---

## 2. Cloud SQL Connectivity Architecture (Unix Socket vs. TCP SSL)

**Unix Socket mode and TCP SSL mode are separate connection architectures and must NEVER be mixed.**

### Mode A (Target Architecture): Cloud Run + Cloud SQL Auth Proxy Unix Socket

All three Cloud Run manifests (`service.yaml`, `migrate-job.yaml`, `status-job.yaml`) default to this architecture:

1. **Enable the Cloud SQL instance annotation** in `service.yaml`, `migrate-job.yaml`, and `status-job.yaml`:
   ```yaml
   run.googleapis.com/cloudsql-instances: PROJECT_ID:REGION:CLOUD_SQL_INSTANCE
   ```
2. **Keep `DATABASE_SSL: "false"`** in all three manifests.
   - Cloud SQL Auth Proxy already encrypts traffic over an IAM-authenticated TLS tunnel between Cloud Run and Cloud SQL.
   - If `DATABASE_SSL="true"` is set while connecting over a Unix socket (`/cloudsql/.../.s.PGSQL.5432`), `node-postgres` (`pg`) sends a PostgreSQL `SSLRequest` over the local socket, which fails because the Unix socket proxy does not terminate PostgreSQL wire-level TLS.
3. **Required `DATABASE_URL` format (Node.js `new URL()` compatibility):**
   - `src/server/db/index.ts` parses `DATABASE_URL` with Node.js's standard WHATWG `new URL(databaseUrl)`. An empty host URI such as `postgresql://USER:PASSWORD@/DB_NAME?host=/cloudsql/...` throws `TypeError: Invalid URL`.
   - Use a non-empty placeholder host (`localhost`) together with the `?host=` query parameter:
     ```text
     postgresql://USER:PASSWORD@localhost/DB_NAME?host=/cloudsql/PROJECT_ID:REGION:CLOUD_SQL_INSTANCE
     ```
   - `pg-connection-string` and `pg` prioritize `?host=/cloudsql/...` over `@localhost` and connect directly to the Cloud SQL Auth Proxy Unix domain socket (`isDomainSocket: true`).
   - **Alternative discrete variables (also supported by `src/server/db/index.ts` when `DATABASE_URL` is omitted):** set `SQL_HOST=/cloudsql/PROJECT_ID:REGION:CLOUD_SQL_INSTANCE`, `SQL_USER`, `SQL_PASSWORD`, and `SQL_DB_NAME` with `DATABASE_SSL="false"`.

### Mode B (Alternative): Direct TCP SSL (Private IP / VPC Egress without Auth Proxy)

Only use this mode if connecting directly to a Cloud SQL IP address over TCP without `run.googleapis.com/cloudsql-instances`:

- Remove/keep commented `run.googleapis.com/cloudsql-instances`.
- Set `DATABASE_SSL="true"` and `DATABASE_SSL_REJECT_UNAUTHORIZED="true"` (never disable certificate verification in production TCP mode).
- Use a standard TCP `DATABASE_URL`: `postgresql://USER:PASSWORD@CLOUD_SQL_IP:5432/DB_NAME`.
- Provide the Cloud SQL instance's Server CA certificate (`server-ca.pem`) via `SQL_CA_CERT` (PEM string) or `PGSSLROOTCERT` (mounted file path), both supported by `src/server/db/index.ts`.

---

## 3. Environment Variables: General Configuration vs. Secrets

### A. Non-Secret Configuration Variables

| Variable | Required in Prod | Description / Example |
| :--- | :--- | :--- |
| `NODE_ENV` | Yes | Must be `"production"`. |
| `APP_URL` | Yes | Public HTTPS base URL of this Cloud Run service or custom domain (no `localhost`, no `MY_APP_URL`). |
| `ALLOWED_APP_ORIGINS` | Optional | Comma-separated additional trusted HTTPS redirect origins. |
| `TRUST_PROXY` | Yes | `"1"` for Cloud Run single reverse-proxy hop (never `"true"` in production). |
| `AUTH_RATE_LIMIT_FAILURE_MODE` | Recommended | `"fail_closed"` (default in production). |
| `DATABASE_SSL` | Yes | `"false"` for Cloud SQL Auth Proxy Unix Socket mode (target); `"true"` only for direct TCP SSL with `SQL_CA_CERT`/`PGSSLROOTCERT`. |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | Conditional | `"true"` (required for TCP SSL mode; dormant when `DATABASE_SSL="false"`). |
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

| Secret Manager Name | Env Var | Status | Service Account Access | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `aixshop-database-url` | `DATABASE_URL` | **Required** | `aixshop-runtime` + `aixshop-migrator` | Unix Socket URI with `@localhost` host and `?host=/cloudsql/...`, or TCP URI if using Mode B. |
| `aixshop-shopify-token-encryption-key` | `SHOPIFY_TOKEN_ENCRYPTION_KEY` | **Required** | `aixshop-runtime` only | 32-byte AES-256-GCM key (64-char hex, 44-char base64, or 32 raw bytes); checked unconditionally in production even if Shopify OAuth is disabled. |
| `aixshop-stripe-secret-key` | `STRIPE_SECRET_KEY` | **Required** | `aixshop-runtime` only | Stripe API secret (`sk_test_...` for staging, `sk_live_...` for production). |
| `aixshop-stripe-webhook-secret` | `STRIPE_WEBHOOK_SECRET` | **Required** | `aixshop-runtime` only | Stripe webhook signing secret (`whsec_...`). |
| `aixshop-smtp-user` | `SMTP_USER` | **Required** | `aixshop-runtime` only | SMTP authentication username (required by `validateSmtpConfig({ isProd: true })`). |
| `aixshop-smtp-pass` | `SMTP_PASS` | **Required** | `aixshop-runtime` only | SMTP authentication password (required by `validateSmtpConfig({ isProd: true })`). |

#### Optional / Conditional (commented out by default in `service.yaml`)

Not required to boot `server.ts`; uncomment the corresponding entries in `service.yaml` only when enabling that feature and after creating the Secret Manager secret:

| Secret Manager Name | Env Var | Status | Service Account Access | Condition / Notes |
| :--- | :--- | :--- | :--- | :--- |
| `aixshop-shopify-api-key` | `SHOPIFY_API_KEY` | **Conditional (Optional)** | `aixshop-runtime` only | Required (paired with `SHOPIFY_API_SECRET` and valid HTTPS `SHOPIFY_APP_URL` or `APP_URL`) **only when Shopify OAuth 2.0 & Webhook integration is enabled**. |
| `aixshop-shopify-api-secret` | `SHOPIFY_API_SECRET` | **Conditional (Optional)** | `aixshop-runtime` only | Required (paired with `SHOPIFY_API_KEY`) **only when Shopify OAuth 2.0 & Webhook integration is enabled**. |
| `aixshop-ops-diagnostics-secret` | `AIXSHOP_OPS_DIAGNOSTICS_SECRET` | **Optional** | `aixshop-runtime` only | >=32-char operator secret for `GET /api/health/diagnostics` via `X-AIXSHOP-Ops-Token` or `Bearer` header (platform operator sessions/reviewer auth still work without it). |
| `aixshop-platform-reviewer-secret` | `AIXSHOP_PLATFORM_REVIEWER_SECRET` | **Optional** | `aixshop-runtime` only | >=32-char shared service secret for `POST /api/catalog/evidence/:evidenceId/review`. |
| `aixshop-gemini-api-key` | `GEMINI_API_KEY` | **Optional** | `aixshop-runtime` only | Reserved for Gemini AI features if invoked; not checked at startup. |

---

## 4. IAM & Secret Manager Least-Privilege Matrix

Use dedicated, non-privileged service accounts for runtime vs. database migrations. **Never** grant `roles/owner`, `roles/editor`, project-wide `roles/secretmanager.secretAccessor`, `roles/cloudsql.admin`, or create JSON Service Account keys.

| Principal | Manifests | Cloud SQL Role | Secret Manager Access (Per-Secret Binding Only) | Explicitly Prohibited |
| :--- | :--- | :--- | :--- | :--- |
| `aixshop-runtime@PROJECT_ID.iam.gserviceaccount.com` | `service.yaml` (`aixshop-web`) | `roles/cloudsql.client` | `roles/secretmanager.secretAccessor` on **only** the 6 Required secrets (plus Conditional/Optional secrets if enabled in `service.yaml`) | `Owner`, `Editor`, `cloudsql.admin`, project-wide `secretmanager.secretAccessor`, JSON keys |
| `aixshop-migrator@PROJECT_ID.iam.gserviceaccount.com` | `migrate-job.yaml` (`aixshop-db-migrate`), `status-job.yaml` (`aixshop-db-status`) | `roles/cloudsql.client` | `roles/secretmanager.secretAccessor` on **`aixshop-database-url` ONLY** | Access to Stripe/SMTP/Shopify/Encryption/Reviewer secrets, `Owner`, `Editor`, `cloudsql.admin`, JSON keys |

Example least-privilege per-secret binding pattern:

```bash
# Runtime Cloud SQL client role
gcloud projects add-iam-policy-binding PROJECT_ID \
  --member="serviceAccount:aixshop-runtime@PROJECT_ID.iam.gserviceaccount.com" \
  --role="roles/cloudsql.client"

# Migrator Cloud SQL client role
gcloud projects add-iam-policy-binding PROJECT_ID \
  --member="serviceAccount:aixshop-migrator@PROJECT_ID.iam.gserviceaccount.com" \
  --role="roles/cloudsql.client"

# Per-secret accessor binding example (repeat only for secrets required by that SA)
gcloud secrets add-iam-policy-binding aixshop-database-url \
  --member="serviceAccount:aixshop-migrator@PROJECT_ID.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"
```

---

## 5. Secret Version Policy

The template manifests currently specify `key: latest` as a portable placeholder. Before production release, follow these rules:

- **Why `latest` Causes Release Nondeterminism:**
  - If a secret's `latest` version is updated out-of-band, newly scaled Cloud Run instances read the new secret while warm instances still hold the previous value in memory (configuration skew).
  - If a malformed secret version is added as `latest`, cold starts and new revisions fail `/api/health/ready`, and rolling back a Cloud Run revision does **not** roll back `latest` secret values.
- **Pin Explicit Numeric Versions in Production:** Replace `key: latest` with the approved numeric secret version (e.g., `key: "1"`) in `service.yaml`, `migrate-job.yaml`, and `status-job.yaml`.
- **Safe Secret Update Procedure:**
  1. Add a new secret version (`gcloud secrets versions add ...`) without deleting the prior version.
  2. Verify the new version in staging or a `--no-traffic` revision by pinning the new numeric version in the manifest.
  3. Shift traffic only after `/api/health/ready` passes.
  4. Disable/destroy old secret versions only after no active or rollback-target revisions reference them.
- **Secret Rollback:** Revert `secretKeyRef.key` to the previously approved numeric version (and redeploy/re-route traffic to the prior healthy revision). Keep the previous numeric version enabled in Secret Manager during the rollback window.
- **Service & Job Credential Compatibility:** Ensure `aixshop-database-url` in `service.yaml`, `migrate-job.yaml`, and `status-job.yaml` points to the same Cloud SQL database and compatible credentials (if distinct DB roles are used later, both must resolve the same schema and permissions).

---

## 6. Cloud SQL Connection Pool & Scaling Capacity

`src/server/db/index.ts` configures `pg.Pool` with `max: 10` connections per container instance (`connectionTimeoutMillis: 10000`).

```text
Maximum Web Connections = maxScale × pool.max = 10 × 10 = 100 connections
```

When sizing your Cloud SQL PostgreSQL instance `max_connections`, account for **all** concurrent consumers:

| Connection Consumer | Max Connections | Notes |
| :--- | :--- | :--- |
| Cloud Run Web Service (`aixshop-web`) | `100` | `maxScale: 10` × `pool.max: 10` |
| Migration / Status Jobs (`taskCount: 1`) | `1–2` | `aixshop-db-migrate` or `aixshop-db-status` |
| Scheduled Operational Jobs (if enabled) | `1–2` | `npm run billing:recover`, `npm run billing:retry-emails` |
| Cloud SQL Reserved / Superuser Slots | `~5–15` | Cloud SQL system, replication, monitoring/admin overhead |
| Safety Buffer (20%+) | `~20–30` | Headroom during rolling deployments / revision overlap |

- **Action Required Before Launch:** Verify `max_connections` on your selected Cloud SQL tier. Small tiers (e.g., `db-f1-micro` with default `max_connections=25`, `db-g1-small` with `max_connections=50`) **cannot** support `maxScale=10` × `pool.max=10`. Either select a Cloud SQL tier with sufficient `max_connections` (e.g., `>= 150`) or lower `autoscaling.knative.dev/maxScale` in `service.yaml` to fit your instance limit.
- **Unverified Runtime Sizing:** `memory: "512Mi"` and `containerConcurrency: 80` in `service.yaml` have **not** yet passed load testing (only single-container smoke verification ran in CI Run #67). Validate memory/latency under realistic concurrent load (especially `/api/catalog` payloads up to 5 MB) in staging before production traffic cutover.

---

## 7. Canary Deployment & Rollback Runbook

Always execute migrations and verification gates **before** routing production traffic to a new revision.

### A. Standard Canary Release Sequence

1. **Verify Immutable Image Digest Parity:**
   Ensure `service.yaml`, `migrate-job.yaml`, and `status-job.yaml` all reference the exact same `@sha256:IMAGE_DIGEST`.
2. **Pre-Migration Status Check (Read-Only):**
   ```bash
   gcloud run jobs replace deploy/cloudrun/status-job.yaml --region=REGION
   gcloud run jobs execute aixshop-db-status --region=REGION --wait
   ```
   - Exit `0`: schema and SHA-256 checksums already up to date.
   - Exit `2`: pending migrations detected (expected before applying new migrations).
   - Exit `1`: connectivity, configuration, or checksum integrity error (stop and investigate).
3. **Execute Database Migrations:**
   ```bash
   gcloud run jobs replace deploy/cloudrun/migrate-job.yaml --region=REGION
   gcloud run jobs execute aixshop-db-migrate --region=REGION --wait
   ```
   - Acquires PostgreSQL advisory lock `(1095325779, 1296656210)`, applies pending `.sql` files transactionally, and records SHA-256 checksums.
4. **Post-Migration Verification:**
   ```bash
   gcloud run jobs execute aixshop-db-status --region=REGION --wait
   ```
   - Must exit `0` (`IntegrityVerified: true`, `Pending: 0`).
5. **Deploy New Cloud Run Revision with Zero Traffic (`--no-traffic`):**
   - For **initial service creation** (when no live traffic exists yet):
     ```bash
     gcloud run services replace deploy/cloudrun/service.yaml --region=REGION
     ```
   - For **zero-traffic canary rollout on an existing service** (keep live traffic pinned to the prior healthy revision while verifying the new digest; note that `gcloud run services replace` without `spec.traffic` routes traffic to the new revision once ready):
     ```bash
     gcloud run deploy aixshop-web \
       --image=REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop@sha256:IMAGE_DIGEST \
       --region=REGION \
       --no-traffic \
       --tag=canary
     ```
6. **Verify Startup, Readiness & Controlled Smoke Tests:**
   Check the tagged canary URL (`https://canary---YOUR_SERVICE_URL`) before exposing production users:
   ```bash
   curl -fsS https://canary---YOUR_SERVICE_URL/api/health/live
   curl -fsS https://canary---YOUR_SERVICE_URL/api/health/ready
   curl -fsS https://canary---YOUR_SERVICE_URL/api/billing/plans
   ```
7. **Shift Traffic After Verification:**
   ```bash
   # Gradual canary split (e.g. 10% -> 100%) or direct promotion after smoke checks
   gcloud run services update-traffic aixshop-web \
     --region=REGION \
     --to-revisions=NEW_REVISION=10,PREVIOUS_REVISION=90

   # Promote to 100% once metrics and logs are healthy
   gcloud run services update-traffic aixshop-web \
     --region=REGION \
     --to-revisions=NEW_REVISION=100
   ```

### B. Revision Traffic Rollback vs. Database Recovery

**Cloud Run Revision Traffic Rollback and Database Recovery are completely separate operations:**

1. **Application / Traffic Rollback (Instant):**
   If the new revision fails health checks or exhibits runtime regressions, immediately shift 100% traffic back to the prior healthy revision:
   ```bash
   gcloud run services update-traffic aixshop-web \
     --region=REGION \
     --to-revisions=PREVIOUS_HEALTHY_REVISION=100
   ```
   - **Important:** Cloud Run traffic rollback **does NOT reverse database migrations**.
   - AIXSHOP v1.0 uses **forward-only** migrations (`001`–`021`) with SHA-256 checksum enforcement; there are no automatic down-migrations.
   - **Backward-Compatibility Rule:** Never introduce breaking schema changes (e.g., dropping/renaming active columns or adding `NOT NULL` columns without defaults) in a release while an older revision may still serve traffic or serve as a rollback target.
2. **Database Recovery (Cloud SQL Automated Backups & PITR):**
   - If a database-level recovery is ever required due to data corruption or a non-backward-compatible change, restore via **Google Cloud SQL Automated Backups / Point-in-Time Recovery (PITR)** to a **new isolated Cloud SQL instance** following `docs/DATABASE_BACKUP_AND_RESTORE_RUNBOOK.md`. Never overwrite the primary in place before capturing forensic logs.

