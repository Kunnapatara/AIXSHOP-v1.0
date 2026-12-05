# AIXSHOP v1.0 — Staging Infrastructure & Manifest Preparation Report

- **Generated At:** 2026-12-05T06:58:00Z (`2026-12-04T22:58:00-08:00`)
- **Target Region:** `asia-southeast1` (Singapore — Owner Locked)
- **Target Architecture:** Dedicated Staging GCP Project + Cloud SQL PostgreSQL 16 (`db-f1-micro`, Stopped-by-Default) + Cloud Run Auth Proxy Unix Socket (`DATABASE_SSL="false"`) + `minScale: "0"`, `maxScale: "1"`

> **Allowed Status Labels:** `VERIFIED` | `READY TO CONFIGURE` | `PENDING OWNER INPUT` | `NOT VERIFIED` | `BLOCKED` | `FAILED`

---

## 1. Staging Infrastructure Readiness Summary

| Component | Status | Notes / Exact Blocker |
| :--- | :--- | :--- |
| **Cloud Run YAML Templates & Validator** | `VERIFIED` | `deploy/cloudrun/service.yaml`, `migrate-job.yaml`, `status-job.yaml`, and `README.md` passed `bun scripts/verify/validate-cloudrun-manifests.ts` (`4/4` valid, `0` errors, `8` `key: latest` warnings) and `10/10` unit tests. |
| **Dedicated Staging GCP Project & Billing** | `PENDING OWNER INPUT` | Owner must supply `STAGING_PROJECT_ID` and attach Billing Account ID (`gcloud` not present in sandbox). |
| **Staging HTTPS Domain / Hostname Allowlist** | `PENDING OWNER INPUT` | Owner must provide Staging Cloud Run `.run.app` or custom HTTPS subdomain (`APP_URL` / `STAGING_BASE_URL` / `STAGING_ALLOWED_HOSTS`) plus explicit Production denylist (`PRODUCTION_HOSTS` / `PRODUCTION_APP_URL`). |
| **Staging Cloud SQL PostgreSQL 16 (`db-f1-micro`)** | `BLOCKED` | Blocked on `STAGING_PROJECT_ID`, Billing link, and explicit Owner Staging Deployment Approval. |
| **Artifact Registry Immutable Image (`@sha256:...`)** | `BLOCKED` | Blocked on `STAGING_PROJECT_ID` and external Docker build/push (`docker` CLI absent in sandbox). |
| **Secret Manager Secrets & Version Pinning** | `BLOCKED` | Blocked on `STAGING_PROJECT_ID`, Cloud SQL password, Stripe Test Mode keys, Resend SMTP credentials, and 32-byte `SHOPIFY_TOKEN_ENCRYPTION_KEY`. |
| **Least-Privilege Service Accounts (`aixshop-runtime`, `aixshop-migrator`)** | `READY TO CONFIGURE` | Exact IAM commands prepared below; blocked on `STAGING_PROJECT_ID`. |

---

## 2. Pre-Change Specification for Manifest Edits (Section 7 Compliance)

> **Important:** Per Section 7, `deploy/cloudrun/service.yaml`, `deploy/cloudrun/migrate-job.yaml`, and `deploy/cloudrun/status-job.yaml` have **NOT been modified** because real Staging values (`STAGING_PROJECT_ID`, `CLOUD_SQL_INSTANCE`, `IMAGE_DIGEST`, pinned secret versions, Staging URL, Stripe Test Price IDs, SMTP host/sender) and explicit Owner approval are pending. Below is the exact required change plan for review before any edit occurs:

### File 1: `deploy/cloudrun/service.yaml`
1. **Exact Filename:** `deploy/cloudrun/service.yaml` (or dedicated staging override rendered from it so Production templates remain untouched)
2. **Exact Changes Needed When Staging Values Are Approved:**
   - Line `8`: `cloud.googleapis.com/location: asia-southeast1`
   - Line `17`: `autoscaling.knative.dev/maxScale: "1"` (Owner decision for `db-f1-micro` Staging; currently `"10"`)
   - Line `21`: Uncomment & set `run.googleapis.com/cloudsql-instances: <STAGING_PROJECT_ID>:asia-southeast1:<STAGING_SQL_INSTANCE>`
   - Line `25`: `serviceAccountName: aixshop-runtime@<STAGING_PROJECT_ID>.iam.gserviceaccount.com`
   - Line `29`: `image: asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop/aixshop@sha256:<VERIFIED_IMMUTABLE_DIGEST>`
   - Lines `66-69`: Set `APP_URL` to verified Staging HTTPS URL; set `ALLOWED_APP_ORIGINS` if custom origins apply
   - Lines `82-87`: Set `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_ENTERPRISE` (Test Mode `price_...`)
   - Lines `88-103`: Set `SMTP_HOST: "smtp.resend.com"`, `SMTP_PORT: "587"`, `SMTP_SECURE: "false"`, `SMTP_STARTTLS: "true"`, `SMTP_FROM`, `SUPPORT_EMAIL`, `SMTP_EHLO_DOMAIN`
   - **Add Missing Required Env (after line `107`):**
     ```yaml
     - name: REQUIRE_EMAIL_VERIFICATION_FOR_BILLING
       value: "true"
     ```
   - Lines `111-116` & `162-171`: Uncomment Shopify non-secret env + `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET` Secret refs if Shopify Staging Dev Store verification is enabled on the deployed service
   - Lines `130, 135, 140, 145, 150, 155` (and `166, 171`): Replace `key: latest` with explicit numeric Secret Manager versions (e.g., `"1"`).
3. **Evidence Requiring the Change:**
   - `src/server/routes/billingRoutes.ts:87` requires `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING === 'true'` to enforce email verification before Stripe checkout (currently absent in `service.yaml`).
   - `src/server/db/index.ts:93,129` (`pool.max = 10`) vs `db-f1-micro` (`default max_connections = 25`, ~20 usable) makes `maxScale: "10"` unsafe and requires `maxScale: "1"` for Staging.
   - `scripts/verify/validate-cloudrun-manifests.ts:150-154,185-193` emits warnings for `key: latest` and requires exact `@sha256:` digest parity.
4. **Expected Impact:** Aligns Cloud Run service with Staging `db-f1-micro` connection limits, enforces verified email before billing, activates Cloud SQL Unix Socket proxy, and pins immutable artifact & secret versions.
5. **Regression Risk:** Low — no application runtime code, migration, or dependency changes; if `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING="true"` is enabled without working SMTP, users cannot verify emails to reach checkout (mitigated by verifying Resend SMTP in Stage 3).
6. **Verification Test:** Run `bun scripts/verify/validate-cloudrun-manifests.ts` (`0` errors, `0` `latest` warnings on pinned secrets), deploy with `--no-traffic`, curl `/api/health/live` and `/api/health/ready` (`HTTP 200`), and run `npm run verify:staging-e2e`.

### File 2 & File 3: `deploy/cloudrun/migrate-job.yaml` and `deploy/cloudrun/status-job.yaml`
1. **Exact Filenames:** `deploy/cloudrun/migrate-job.yaml`, `deploy/cloudrun/status-job.yaml`
2. **Exact Changes Needed When Staging Values Are Approved:**
   - Line `8`: `cloud.googleapis.com/location: asia-southeast1`
   - Line `20`: Uncomment & set `run.googleapis.com/cloudsql-instances: <STAGING_PROJECT_ID>:asia-southeast1:<STAGING_SQL_INSTANCE>`
   - Line `24`: `serviceAccountName: aixshop-migrator@<STAGING_PROJECT_ID>.iam.gserviceaccount.com`
   - Line `28`: `image: asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop/aixshop@sha256:<VERIFIED_IMMUTABLE_DIGEST>` (exact parity with `service.yaml`)
   - Line `48`: Replace `key: latest` with the exact numeric version of `aixshop-database-url`.
3. **Evidence Requiring the Change:** `validate-cloudrun-manifests.ts:230-240,480-491` requires matching immutable `@sha256:` digests across service and jobs and Unix socket annotation with `DATABASE_SSL="false"`.
4. **Expected Impact:** Allows `aixshop-db-status` and `aixshop-db-migrate` to connect securely to Staging Cloud SQL PostgreSQL 16 via `aixshop-migrator` with least-privilege access (`aixshop-database-url` only).
5. **Regression Risk:** Low — `maxRetries: 0`, `taskCount: 1`, and advisory locks prevent concurrent migration races.
6. **Verification Test:** `bun scripts/verify/validate-cloudrun-manifests.ts` followed by `gcloud run jobs execute aixshop-db-status --region=asia-southeast1 --wait` -> `npm run db:migrate` -> `db:status` (`Pending: 0`, `IntegrityVerified: true`).

---

## 3. Ready-to-Execute Staging GCP Provisioning Playbook (After Owner Input & Approval)

> **Status:** `READY TO CONFIGURE` (Commands prepared; execution is `BLOCKED` awaiting `STAGING_PROJECT_ID`, Billing Account ID, and Owner Staging Approval).

### Step A — Enable Minimum Required APIs (`STAGING_PROJECT_ID` Only)
```bash
gcloud config set project "<STAGING_PROJECT_ID>"
gcloud services enable \
  run.googleapis.com \
  sqladmin.googleapis.com \
  secretmanager.googleapis.com \
  artifactregistry.googleapis.com
```

### Step B — Least-Privilege Service Accounts (Zero JSON Keys)
```bash
gcloud iam service-accounts create aixshop-runtime \
  --display-name="AIXSHOP Staging Runtime SA"
gcloud iam service-accounts create aixshop-migrator \
  --display-name="AIXSHOP Staging Migrator SA"

gcloud projects add-iam-policy-binding "<STAGING_PROJECT_ID>" \
  --member="serviceAccount:aixshop-runtime@<STAGING_PROJECT_ID>.iam.gserviceaccount.com" \
  --role="roles/cloudsql.client"
gcloud projects add-iam-policy-binding "<STAGING_PROJECT_ID>" \
  --member="serviceAccount:aixshop-migrator@<STAGING_PROJECT_ID>.iam.gserviceaccount.com" \
  --role="roles/cloudsql.client"
```

### Step C — Artifact Registry & Staging Cloud SQL (`db-f1-micro`, PostgreSQL 16)
```bash
gcloud artifacts repositories create aixshop \
  --repository-format=docker \
  --location=asia-southeast1

gcloud sql instances create "<STAGING_SQL_INSTANCE>" \
  --database-version=POSTGRES_16 \
  --tier=db-f1-micro \
  --region=asia-southeast1 \
  --storage-type=SSD \
  --storage-size=10GB \
  --storage-auto-increase \
  --backup-start-time=19:00 \
  --retained-backups-count=14

gcloud sql databases create aixshop_staging --instance="<STAGING_SQL_INSTANCE>"
gcloud sql users create aixshop_app --instance="<STAGING_SQL_INSTANCE>" --password="<STRONG_RANDOM_PASSWORD>"
```
*Note: Stop instance immediately after testing sessions (`gcloud sql instances patch "<STAGING_SQL_INSTANCE>" --activation-policy=NEVER`), and start (`ALWAYS`) only during verification runs.*

### Step D — Secret Manager & Per-Secret IAM Bindings
Required Staging Secrets (`aixshop-runtime` gets accessor on 6 required + optional Shopify secrets; `aixshop-migrator` gets accessor **ONLY** on `aixshop-database-url`):
- `aixshop-database-url` -> `postgresql://aixshop_app:<PASSWORD>@localhost/aixshop_staging?host=/cloudsql/<STAGING_PROJECT_ID>:asia-southeast1:<STAGING_SQL_INSTANCE>`
- `aixshop-shopify-token-encryption-key` -> 64-char hex (`openssl rand -hex 32`)
- `aixshop-stripe-secret-key` -> `sk_test_...` (NEVER `sk_live_...`)
- `aixshop-stripe-webhook-secret` -> `whsec_...` (Staging endpoint signing secret)
- `aixshop-smtp-user` -> `resend`
- `aixshop-smtp-pass` -> Resend API key (`re_...`)
- Conditional (for Shopify Staging E2E): `aixshop-shopify-api-key`, `aixshop-shopify-api-secret`

*(Never pass `--data` inline in committed scripts; feed securely via stdin and record only numeric version IDs `"1"`, `"2"`, etc.)*

### Step E — Immutable Image Build, Digest Capture, Migrations & Canary Verification
```bash
docker build -t "asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop/aixshop:staging-86ca379" .
docker push "asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop/aixshop:staging-86ca379"

DIGEST=$(gcloud artifacts docker images describe \
  "asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop/aixshop:staging-86ca379" \
  --format='value(image_summary.digest)')
```
Replace `@sha256:IMAGE_DIGEST` in all 3 manifests with `@${DIGEST}`, execute `aixshop-db-status` -> `aixshop-db-migrate` -> `aixshop-db-status` (`Total: 21, Applied: 21, Pending: 0, IntegrityVerified: true`), deploy `aixshop-web` with `maxScale=1`, `minScale=0`, `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING=true`, and verify `/api/health/live` & `/api/health/ready` (`HTTP 200`).
