# AIXSHOP v1.0 — GCP Staging Provisioning Checklist

- **Baseline Commit:** `f560c21c6e763a21c11cfddc43b5673e12786129` (pushed to GitHub; GitHub Actions Run #76 passed `4/4` jobs)
- **Target Region:** `asia-southeast1` (Singapore)
- **Provisioning & Deployment Status:** **NOT PROVISIONED / NOT DEPLOYED** — GCP Staging has **not** been provisioned and GCP Staging has **not** been deployed. Template ready only; do **not** run any `CREATE/UPDATE` commands without explicit Owner approval, real Staging GCP Project/Billing inputs, and verified non-production values. Never use Production secrets, Production service accounts, or `:latest` aliases in Staging.

> **Command Classification Convention:** Every step explicitly separates **`READ-ONLY`** verification commands from **`CREATE / UPDATE`** mutating commands. Always replace `<PLACEHOLDER>` tokens with Staging-only values; never pass plaintext secrets via command-line arguments in committed files or shell history (`--data-file=-` reads from stdin).

---

## Step 1 — Verify GCP Project and Billing

### `READ-ONLY` Verification Commands
```bash
gcloud projects describe "<STAGING_PROJECT_ID>" \
  --format="table(projectId,projectNumber,lifecycleState)"

gcloud billing projects describe "<STAGING_PROJECT_ID>" \
  --format="table(projectId,billingAccountName,billingEnabled)"
```

### `CREATE / UPDATE` Commands (If Project or Billing Link Is Missing)
```bash
# Optional: create dedicated isolated Staging project (must be separate from Production)
gcloud projects create "<STAGING_PROJECT_ID>" \
  --name="AIXSHOP Staging"

gcloud billing projects link "<STAGING_PROJECT_ID>" \
  --billing-account="<BILLING_ACCOUNT_ID>"
```

- **Expected Result:** `lifecycleState: ACTIVE` and `billingEnabled: True`, dedicated solely to Staging (`<STAGING_PROJECT_ID>` != Production project).
- **Post-Step Verification:** Re-run both `READ-ONLY` `describe` commands and confirm `billingEnabled=True`.

---

## Step 2 — Set Budget and Billing Alerts

### `READ-ONLY` Inspection
```bash
gcloud billing budgets list \
  --billing-account="<BILLING_ACCOUNT_ID>" \
  --filter="budgetFilter.projects:projects/<STAGING_PROJECT_NUMBER>"
```

### `CREATE / UPDATE` Budget Alert ($30–$50 USD Target)
```bash
# Configure a monthly $35 USD budget on Staging with 50%, 80%, 100% alert thresholds
gcloud billing budgets create \
  --billing-account="<BILLING_ACCOUNT_ID>" \
  --display-name="aixshop-staging-monthly-budget" \
  --budget-amount=35USD \
  --filter-projects="projects/<STAGING_PROJECT_NUMBER>" \
  --threshold-rule=percent=0.5 \
  --threshold-rule=percent=0.8 \
  --threshold-rule=percent=1.0
```

- **Expected Result:** Budget created for `<STAGING_PROJECT_NUMBER>` with email/PubSub alerts at 50% ($17.50), 80% ($28.00), and 100% ($35.00), keeping Staging safely within the `$30–$50 USD/month` target.
- **Post-Step Verification:** Run `gcloud billing budgets list` (`READ-ONLY`) and confirm the budget rule appears with `35USD`.

---

## Step 3 — Enable Required APIs

### `READ-ONLY` Check Currently Enabled APIs
```bash
gcloud services list --enabled \
  --project="<STAGING_PROJECT_ID>" \
  --format="table(config.name,state)"
```

### `CREATE / UPDATE` Enable Required Staging APIs
```bash
gcloud services enable \
  run.googleapis.com \
  sqladmin.googleapis.com \
  secretmanager.googleapis.com \
  artifactregistry.googleapis.com \
  cloudscheduler.googleapis.com \
  logging.googleapis.com \
  monitoring.googleapis.com \
  --project="<STAGING_PROJECT_ID>"
```

- **Expected Result:** All 7 required APIs report `ENABLED` with zero extra broad cloud APIs enabled unnecessarily.
- **Post-Step Verification:** Re-run `gcloud services list --enabled` (`READ-ONLY`) and verify all 7 API names appear.

---

## Step 4 — Create Artifact Registry Repository

### `READ-ONLY` Check Existing Repositories
```bash
gcloud artifacts repositories list \
  --project="<STAGING_PROJECT_ID>" \
  --location="asia-southeast1"
```

### `CREATE / UPDATE` Create Docker Repository
```bash
gcloud artifacts repositories create aixshop \
  --project="<STAGING_PROJECT_ID>" \
  --repository-format=docker \
  --location="asia-southeast1" \
  --description="AIXSHOP Staging immutable container images"
```

- **Expected Result:** Repository `asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop` exists in `asia-southeast1`.
- **Post-Step Verification:** Run `gcloud artifacts repositories describe aixshop --project="<STAGING_PROJECT_ID>" --location="asia-southeast1"` (`READ-ONLY`).

---

## Step 5 — Build and Verify Immutable Container Image Digest

### `CREATE / UPDATE` Build & Push Tagged Image (Never Use `:latest`)
```bash
gcloud auth configure-docker asia-southeast1-docker.pkg.dev --quiet

docker build \
  --file Dockerfile \
  --tag "asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop/aixshop:staging-68dfd24" \
  .

docker push "asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop/aixshop:staging-68dfd24"
```

### `READ-ONLY` Retrieve & Verify Immutable `@sha256:` Digest
```bash
gcloud artifacts docker images describe \
  "asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop/aixshop:staging-68dfd24" \
  --format="value(image_summary.digest)"
```

- **Expected Result:** Outputs a canonical `sha256:<64-hex-chars>` digest. Record only the 64-hex digest as `<STAGING_IMAGE_DIGEST>` to apply identically across all 4 Staging manifests (`staging-service.yaml`, `staging-migrate-job.yaml`, `staging-status-job.yaml`, `staging-retention-job.yaml`).
- **Post-Step Verification:** Confirm `gcloud artifacts docker images list asia-southeast1-docker.pkg.dev/<STAGING_PROJECT_ID>/aixshop/aixshop --include-tags` (`READ-ONLY`) shows the exact `@sha256:<STAGING_IMAGE_DIGEST>`.

---

## Step 6 — Create Staging Cloud SQL

### `READ-ONLY` Check Existing Instances
```bash
gcloud sql instances list --project="<STAGING_PROJECT_ID>"
```

### `CREATE / UPDATE` Create Shared-Core Staging Instance (`db-f1-micro`, PostgreSQL 16)
```bash
gcloud sql instances create "<STAGING_CLOUD_SQL_INSTANCE>" \
  --project="<STAGING_PROJECT_ID>" \
  --database-version=POSTGRES_16 \
  --tier=db-f1-micro \
  --region=asia-southeast1 \
  --storage-type=SSD \
  --storage-size=10GB \
  --storage-auto-increase \
  --backup-start-time=19:00 \
  --retained-backups-count=14 \
  --no-enable-point-in-time-recovery

gcloud sql databases create aixshop_staging \
  --project="<STAGING_PROJECT_ID>" \
  --instance="<STAGING_CLOUD_SQL_INSTANCE>"

# Enter strong random password interactively or via secure prompt (avoid shell history)
gcloud sql users create aixshop_app \
  --project="<STAGING_PROJECT_ID>" \
  --instance="<STAGING_CLOUD_SQL_INSTANCE>" \
  --prompt-for-password
```

- **Expected Result:** PostgreSQL 16 `db-f1-micro` instance in `asia-southeast1` with `state: RUNNABLE`, 14-day automated backups, PITR disabled for Staging cost control, database `aixshop_staging`, and dedicated app user `aixshop_app`.
- **Post-Step Verification (`READ-ONLY`):**
  ```bash
  gcloud sql instances describe "<STAGING_CLOUD_SQL_INSTANCE>" \
    --project="<STAGING_PROJECT_ID>" \
    --format="table(name,region,databaseVersion,settings.tier,state,connectionName)"
  ```

---

## Step 7 — Create Staging Secret Manager Secrets

*(Never pass secret payloads inline on CLI flags in scripts; read via stdin `--data-file=-`.)*

### `READ-ONLY` List Existing Secrets
```bash
gcloud secrets list --project="<STAGING_PROJECT_ID>"
```

### `CREATE / UPDATE` Create Staging-Only Secrets & Initial Versions
```bash
for SECRET_NAME in \
  aixshop-staging-database-url \
  aixshop-staging-shopify-token-encryption-key \
  aixshop-staging-stripe-secret-key \
  aixshop-staging-stripe-webhook-secret \
  aixshop-staging-smtp-user \
  aixshop-staging-smtp-pass
do
  gcloud secrets create "$SECRET_NAME" \
    --project="<STAGING_PROJECT_ID>" \
    --replication-policy="automatic"
done

# Feed each Staging-only value securely via stdin (example pattern — never commit values):
# printf '%s' "postgresql://aixshop_app:<PASSWORD>@localhost/aixshop_staging?host=/cloudsql/<STAGING_PROJECT_ID>:asia-southeast1:<STAGING_CLOUD_SQL_INSTANCE>" | \
#   gcloud secrets versions add aixshop-staging-database-url --project="<STAGING_PROJECT_ID>" --data-file=-
# (Repeat with 64-hex key, sk_test_..., whsec_..., Resend SMTP user, Resend SMTP key;
#  optionally create aixshop-staging-shopify-api-key and aixshop-staging-shopify-api-secret.)
```

- **Expected Result:** Staging-prefixed secrets created exclusively inside `<STAGING_PROJECT_ID>` (`DATABASE_URL` uses Unix socket format `postgresql://...@localhost/aixshop_staging?host=/cloudsql/...`, `STRIPE_SECRET_KEY` uses `sk_test_...` only).
- **Post-Step Verification (`READ-ONLY` Metadata Only — Never Print Secret Payload):**
  ```bash
  gcloud secrets versions list aixshop-staging-database-url \
    --project="<STAGING_PROJECT_ID>" \
    --format="table(name,state,createTime)"
  ```

---

## Step 8 — Pin Numeric Secret Versions

### `READ-ONLY` Inspect Active Numeric Versions
```bash
for SECRET_NAME in \
  aixshop-staging-database-url \
  aixshop-staging-shopify-token-encryption-key \
  aixshop-staging-stripe-secret-key \
  aixshop-staging-stripe-webhook-secret \
  aixshop-staging-smtp-user \
  aixshop-staging-smtp-pass
do
  echo "=== $SECRET_NAME ==="
  gcloud secrets versions list "$SECRET_NAME" \
    --project="<STAGING_PROJECT_ID>" \
    --filter="state=ENABLED" \
    --limit=1 \
    --format="value(name)"
done
```

### `CREATE / UPDATE` Substitute Verified Values in Staging Templates (Local Operator Step)
- Substitute `<STAGING_PROJECT_ID>`, `<STAGING_CLOUD_SQL_INSTANCE>`, `<STAGING_IMAGE_DIGEST>`, uncomment `run.googleapis.com/cloudsql-instances`, and replace `REPLACE_WITH_PINNED_SECRET_VERSION` with the exact numeric version strings (e.g., `"1"`) across:
  - `deploy/cloudrun/staging-service.yaml`
  - `deploy/cloudrun/staging-migrate-job.yaml`
  - `deploy/cloudrun/staging-status-job.yaml`
  - `deploy/cloudrun/staging-retention-job.yaml`
- **Post-Step Verification (`READ-ONLY`):** Run `bun scripts/verify/validate-cloudrun-manifests.ts` and confirm `[AIXSHOP Staging Status] Template: TEMPLATE VALID | Deployment: NO PLACEHOLDERS (VERIFY IN GCP) (0 placeholder(s))`.
- **Environment & Stripe Preflight Note:** `deploy/cloudrun/staging-service.yaml` sets `APP_ENV: "staging"` alongside `NODE_ENV: "production"` so runtime validation enforces staging-only Stripe rules (`sk_test_...` / `rk_test_...` + `whsec_...` + Price IDs, or `BILLING_ENABLED=false`, while rejecting `sk_live_...` / `rk_live_...`). Verify staging environment posture with `npm run config:check -- --staging` (`stripePreflight`: `billing_enabled`, `stripe_test_key_valid`, `stripe_live_key_detected`, `stripe_webhook_secret_valid`, `stripe_price_configuration_valid`, `stripe_environment_compatible`).

---

## Step 9 — Create Least-Privilege Service Accounts

### `READ-ONLY` Inspect Service Accounts & Project IAM
```bash
gcloud iam service-accounts list --project="<STAGING_PROJECT_ID>"
```

### `CREATE / UPDATE` Service Accounts & Minimal Scoped Bindings (Zero JSON Keys)
```bash
gcloud iam service-accounts create aixshop-staging-runtime \
  --project="<STAGING_PROJECT_ID>" --display-name="AIXSHOP Staging Runtime SA"
gcloud iam service-accounts create aixshop-staging-migrator \
  --project="<STAGING_PROJECT_ID>" --display-name="AIXSHOP Staging Migrator SA"
gcloud iam service-accounts create aixshop-staging-retention \
  --project="<STAGING_PROJECT_ID>" --display-name="AIXSHOP Staging Retention SA"
gcloud iam service-accounts create aixshop-staging-scheduler \
  --project="<STAGING_PROJECT_ID>" --display-name="AIXSHOP Staging Scheduler Invoker SA"

# Cloud SQL client ONLY for service/jobs that connect to DB (NOT scheduler SA)
for SA in aixshop-staging-runtime aixshop-staging-migrator aixshop-staging-retention; do
  gcloud projects add-iam-policy-binding "<STAGING_PROJECT_ID>" \
    --member="serviceAccount:${SA}@<STAGING_PROJECT_ID>.iam.gserviceaccount.com" \
    --role="roles/cloudsql.client"
done

# Per-secret accessor bindings (NEVER project-wide secretAccessor):
# 1. Migrator & Retention receive DATABASE_URL ONLY
for SA in aixshop-staging-migrator aixshop-staging-retention; do
  gcloud secrets add-iam-policy-binding aixshop-staging-database-url \
    --project="<STAGING_PROJECT_ID>" \
    --member="serviceAccount:${SA}@<STAGING_PROJECT_ID>.iam.gserviceaccount.com" \
    --role="roles/secretmanager.secretAccessor"
done

# 2. Runtime receives only the 6 required Staging secrets (+ optional Shopify secrets if enabled)
for SECRET_NAME in \
  aixshop-staging-database-url \
  aixshop-staging-shopify-token-encryption-key \
  aixshop-staging-stripe-secret-key \
  aixshop-staging-stripe-webhook-secret \
  aixshop-staging-smtp-user \
  aixshop-staging-smtp-pass
do
  gcloud secrets add-iam-policy-binding "$SECRET_NAME" \
    --project="<STAGING_PROJECT_ID>" \
    --member="serviceAccount:aixshop-staging-runtime@<STAGING_PROJECT_ID>.iam.gserviceaccount.com" \
    --role="roles/secretmanager.secretAccessor"
done
```

- **Expected Result:** Four isolated Staging SAs with zero `Owner`/`Editor`/`cloudsql.admin`, zero project-wide `secretmanager.secretAccessor`, and zero exported JSON keys.
- **Post-Step Verification (`READ-ONLY`):** Inspect `gcloud projects get-iam-policy "<STAGING_PROJECT_ID>"` and `gcloud secrets get-iam-policy aixshop-staging-stripe-secret-key --project="<STAGING_PROJECT_ID>"` (confirm `migrator` and `retention` are absent).

---

## Step 10 — Configure Cloud Run Staging Web (Pre-Migration Prepare / Post-Migration Deploy)

*(Execute Step 11 & Step 12 database migrations BEFORE routing traffic to `aixshop-staging-web`, because `server.ts` fails closed on `/api/health/ready` if migrations are pending.)*

### `CREATE / UPDATE` Deploy Staging Service After Migrations (`Step 11–12`)
```bash
gcloud run services replace deploy/cloudrun/staging-service.yaml \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1"
```

### `READ-ONLY` Verification
```bash
gcloud run services describe aixshop-staging-web \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1" \
  --format="table(metadata.name,status.url,spec.template.spec.serviceAccountName,spec.template.spec.containers[0].image)"
```

- **Expected Result:** Service `aixshop-staging-web` active with `minScale: "0"`, `maxScale: "1"`, `serviceAccountName: aixshop-staging-runtime@...`, and `@sha256:<STAGING_IMAGE_DIGEST>`.

---

## Step 11 — Configure Migration Job

### `CREATE / UPDATE` Register & Run `aixshop-staging-db-migrate`
```bash
gcloud run jobs replace deploy/cloudrun/staging-migrate-job.yaml \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1"

gcloud run jobs execute aixshop-staging-db-migrate \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1" \
  --wait
```

### `READ-ONLY` Verification
```bash
gcloud run jobs executions list \
  --job="aixshop-staging-db-migrate" \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1" \
  --limit=5
```

- **Expected Result:** Exit code `0`; all 22 SQL migrations applied cleanly via PostgreSQL migration advisory lock.

---

## Step 12 — Configure Status Job

### `CREATE / UPDATE` Register & Run `aixshop-staging-db-status`
```bash
gcloud run jobs replace deploy/cloudrun/staging-status-job.yaml \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1"

gcloud run jobs execute aixshop-staging-db-status \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1" \
  --wait
```

### `READ-ONLY` Verification
```bash
gcloud run jobs executions list \
  --job="aixshop-staging-db-status" \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1" \
  --limit=5
```

- **Expected Result:** Exit code `0`; logs report `Total: 22, Applied: 22, Pending: 0, IntegrityVerified: true`. Proceed to Step 10 service deployment once verified.

---

## Step 13 — Configure Retention Cleanup Job

### `CREATE / UPDATE` Register & Verify One Manual Run of `aixshop-staging-retention-cleanup`
```bash
gcloud run jobs replace deploy/cloudrun/staging-retention-job.yaml \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1"

# Grant Scheduler invoker SA permission ONLY on this specific Cloud Run Job
gcloud run jobs add-iam-policy-binding aixshop-staging-retention-cleanup \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1" \
  --member="serviceAccount:aixshop-staging-scheduler@<STAGING_PROJECT_ID>.iam.gserviceaccount.com" \
  --role="roles/run.invoker"

# Manual smoke run before enabling cron trigger
gcloud run jobs execute aixshop-staging-retention-cleanup \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1" \
  --wait
```

### `READ-ONLY` Verification
```bash
gcloud run jobs describe aixshop-staging-retention-cleanup \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1"
```

- **Expected Result:** Manual execution exits `0` (`retention_cleanup_completed`, `coordinationMode: "postgres_advisory_lock"`, `status: "succeeded"`).

---

## Step 14 — Configure Cloud Scheduler

*(Do **NOT** leave this scheduler enabled while Staging Cloud SQL is stopped. Always run `gcloud scheduler jobs pause` before `--activation-policy=NEVER`, and `resume` only after Cloud SQL is `RUNNABLE` and healthy.)*

### `CREATE / UPDATE` Create Hourly Scheduler Trigger (`0 * * * *` UTC)
```bash
gcloud scheduler jobs create http aixshop-staging-retention-cron \
  --project="<STAGING_PROJECT_ID>" \
  --location="asia-southeast1" \
  --schedule="0 * * * *" \
  --time-zone="Etc/UTC" \
  --uri="https://asia-southeast1-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/<STAGING_PROJECT_ID>/jobs/aixshop-staging-retention-cleanup:run" \
  --http-method=POST \
  --oauth-service-account-email="aixshop-staging-scheduler@<STAGING_PROJECT_ID>.iam.gserviceaccount.com" \
  --oauth-token-scope="https://www.googleapis.com/auth/cloud-platform" \
  --attempt-deadline="320s" \
  --max-retry-attempts=0
```

### `CREATE / UPDATE` Pause / Resume Controls for Stopped-by-Default Cloud SQL
```bash
# Pause BEFORE stopping Cloud SQL:
gcloud scheduler jobs pause aixshop-staging-retention-cron \
  --project="<STAGING_PROJECT_ID>" --location="asia-southeast1"

# Resume ONLY AFTER Cloud SQL is RUNNABLE and /api/health/ready returns HTTP 200:
gcloud scheduler jobs resume aixshop-staging-retention-cron \
  --project="<STAGING_PROJECT_ID>" --location="asia-southeast1"
```

### `READ-ONLY` Verification
```bash
gcloud scheduler jobs describe aixshop-staging-retention-cron \
  --project="<STAGING_PROJECT_ID>" \
  --location="asia-southeast1"
```

- **Expected Result:** Schedule is `0 * * * *` (`Etc/UTC`), `state` is `ENABLED` during active tests or `PAUSED` while Cloud SQL is stopped, and `lastAttemptTime` / `status` records successful job invocation.

---

## Step 15 — Verify Logs and Execution History

### `READ-ONLY` Log & Execution Checks
```bash
gcloud run jobs executions list \
  --job="aixshop-staging-retention-cleanup" \
  --project="<STAGING_PROJECT_ID>" \
  --region="asia-southeast1" \
  --limit=10

gcloud logging read \
  'resource.type="cloud_run_job" AND resource.labels.job_name="aixshop-staging-retention-cleanup" AND jsonPayload.event=~"retention_cleanup_.*"' \
  --project="<STAGING_PROJECT_ID>" \
  --limit=30 \
  --format="table(timestamp,severity,jsonPayload.event,jsonPayload.status,jsonPayload.totalDeleted,jsonPayload.durationMs)"

gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="aixshop-staging-web" AND severity>=WARNING' \
  --project="<STAGING_PROJECT_ID>" \
  --limit=30
```

- **Expected Result:** Structured JSON events (`retention_cleanup_started`, `retention_cleanup_completed`) present with `coordinationMode: "postgres_advisory_lock"`, zero leaked `postgresql://user:pass@`, zero tokens/emails, and zero unhandled startup crashes.

---

## Step 16 — Run Backup / Restore Scratch Drill

*(Run against an isolated scratch PostgreSQL instance only — **NEVER** restore into Production or Staging, and **NEVER** use Production credentials as scratch credentials. Because GCP Staging has not been provisioned or deployed yet, this drill has not been executed against a live Staging Cloud SQL instance.)*

### Credential & Shell Safety Rules
- **Never** write real passwords, tokens, or connection strings into documentation, scripts, or CLI flags.
- **Never** pass database passwords directly in command-line arguments or inline prefixes that get recorded in shell history.
- **Never** enable shell tracing (`set -x`) while handling credentials (keep `set +x` active), and **never** `echo`/`printf` secret values.
- Use `read -rsp` to enter passwords interactively, `export` them strictly as environment variables for the target step, and `unset` all temporary credential variables immediately after use (including on failure via a `trap`).
- If a password contains URL-reserved characters (`@`, `:`, `/`, `#`, `%`, etc.), URL-encode it before building the PostgreSQL URI.

### `CREATE / UPDATE` Backup Snapshot + Mandatory Checksum Precheck + Scratch Restore Drill
```bash
# Safety baseline: disable shell tracing and ensure temporary credentials are always cleared on exit
set +x
trap 'unset STAGING_DB_PASSWORD SCRATCH_DB_PASSWORD DATABASE_URL DATABASE_SSL SCRATCH_DATABASE_URL CONFIRM_SCRATCH_RESTORE' EXIT

# 1. Trigger on-demand Cloud SQL backup in Staging (after Staging Cloud SQL is provisioned)
gcloud sql backups create \
  --project="<STAGING_PROJECT_ID>" \
  --instance="<STAGING_CLOUD_SQL_INSTANCE>"

# 2. Prompt interactively for Staging DB password and export DATABASE_URL (via Cloud SQL Auth Proxy)
read -rsp "Enter Staging DB password for aixshop_app (input hidden): " STAGING_DB_PASSWORD
echo
export DATABASE_URL="postgresql://aixshop_app:${STAGING_DB_PASSWORD}@127.0.0.1:5432/aixshop_staging"
unset STAGING_DB_PASSWORD

./scripts/ops/backup-postgres.sh ./tmp_backups
unset DATABASE_URL

# 3. MANDATORY SHA-256 verification BEFORE invoking restore-verify-postgres.sh
#    (restore-verify-postgres.sh only verifies the sidecar if present and would otherwise proceed,
#     so this external precheck MUST pass first; run from the same working directory used above.)
DUMP_FILE="./tmp_backups/<DUMP_FILE>.dump"
SHA_FILE="${DUMP_FILE}.sha256"

if [ ! -f "$DUMP_FILE" ]; then
  echo "[ERROR] Dump file not found: ${DUMP_FILE}. Aborting." >&2
  exit 1
fi
if [ ! -s "$SHA_FILE" ]; then
  echo "[ERROR] Missing or empty SHA-256 sidecar: ${SHA_FILE}. Aborting restore." >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c "$SHA_FILE"
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 -c "$SHA_FILE"
else
  echo "[ERROR] Neither sha256sum nor shasum is installed. Aborting restore." >&2
  exit 1
fi

# 4. Prompt interactively for isolated scratch DB password and run scratch-only restore drill
#    Safeguards enforced by scripts/ops/restore-verify-postgres.sh:
#      - Refuses execution if NODE_ENV=production
#      - Requires CONFIRM_SCRATCH_RESTORE=true
#      - Refuses SCRATCH_DATABASE_URL equal to DATABASE_URL or containing prod/production/live/primary
#      - Requires scratch DB name to contain scratch, restore_verify, drill, or test
read -rsp "Enter isolated scratch PostgreSQL password (input hidden): " SCRATCH_DB_PASSWORD
echo
export CONFIRM_SCRATCH_RESTORE="true"
export SCRATCH_DATABASE_URL="postgresql://postgres:${SCRATCH_DB_PASSWORD}@127.0.0.1:5433/aixshop_scratch_restore"
unset SCRATCH_DB_PASSWORD

./scripts/ops/restore-verify-postgres.sh "$DUMP_FILE"

# 5. Verify migrations (001-022) and checksums against the isolated scratch DB via npm run db:status
#    (`package.json` maps "db:status" -> "tsx src/server/db/migrate.ts --status")
export DATABASE_URL="$SCRATCH_DATABASE_URL"
export DATABASE_SSL="false"
npm run db:status

# Clear all temporary credential variables immediately after verification
unset DATABASE_URL DATABASE_SSL SCRATCH_DATABASE_URL CONFIRM_SCRATCH_RESTORE
```

### `READ-ONLY` Verification
```bash
gcloud sql backups list \
  --project="<STAGING_PROJECT_ID>" \
  --instance="<STAGING_CLOUD_SQL_INSTANCE>" \
  --limit=5
```

- **Expected Result & Tooling Verification Scope:**
  - `scripts/ops/backup-postgres.sh` accepts `[output_dir]` (default `/tmp/aixshop_pg_backups`), reads `DATABASE_URL` from the environment, runs `pg_dump --format=custom --no-owner --no-privileges`, and writes `<DUMP_FILE>.sha256` when `sha256sum` or `shasum` is available.
  - The mandatory external checksum precheck confirms `<DUMP_FILE>.sha256` exists, is non-empty, and passes `sha256sum -c` (or `shasum -a 256 -c`) before calling the restore script.
  - `scripts/ops/restore-verify-postgres.sh` exits `0` after restoring into the isolated scratch database and asserting `schema_migrations` count `>= 22` and presence of `022_ai_commerce_intelligence_and_domain_verification.sql` alongside core table row counts (including `domain_verification_challenges`, `store_knowledge_profiles`, `product_intelligence_snapshots`, and `feed_platform_statuses`).
  - `npm run db:status` (`tsx src/server/db/migrate.ts --status`) checks all 22 migration files (`001_initial_schema.sql` through `022_ai_commerce_intelligence_and_domain_verification.sql`) against `schema_migrations` and prints `[AIXSHOP Migration Status] Total: 22, Applied: 22, Pending: 0, IntegrityVerified: true` followed by `[AIXSHOP Migration Status] Schema and checksums are up to date.` (exit `0`).
  - **Known Tooling Limitations:**
    1. `npm run db:status` prints aggregate counts (`Total: 22, Applied: 22, Pending: 0`) rather than listing all 22 individual migration filenames (`001`–`022`) in stdout, and `IntegrityVerified: true` still holds if any legacy row has a `NULL` stored checksum (which is emitted separately as `[AIXSHOP Migration Audit] Legacy NULL-checksum migrations: ...` — verify zero such audit warnings appear).
    2. Because GCP Staging is **not** provisioned or deployed, this procedure has **not** yet been run against a live Staging Cloud SQL instance. Clean up temporary local dump files and the scratch database after executing the drill.

---

## Step 17 — Verify Staging Health and Security

### `READ-ONLY` Runtime, Digest Parity & Security Posture Verification
```bash
# 1. Verify liveness & readiness probes
curl -fsS "https://<STAGING_HOSTNAME>/api/health/live"
curl -fsS "https://<STAGING_HOSTNAME>/api/health/ready"

# 2. Verify exact immutable image digest parity across Web Service & all 3 Jobs
gcloud run services describe aixshop-staging-web \
  --project="<STAGING_PROJECT_ID>" --region="asia-southeast1" \
  --format="value(spec.template.spec.containers[0].image)"
for JOB in aixshop-staging-db-migrate aixshop-staging-db-status aixshop-staging-retention-cleanup; do
  gcloud run jobs describe "$JOB" \
    --project="<STAGING_PROJECT_ID>" --region="asia-southeast1" \
    --format="value(spec.template.template.spec.containers[0].image)"
done

# 3. Verify zero key: latest and zero placeholders in deployed resources
gcloud run services describe aixshop-staging-web \
  --project="<STAGING_PROJECT_ID>" --region="asia-southeast1" --format=yaml | grep -E "secretKeyRef|key:"

# 4. Verify AI Studio / prompt artifacts return HTTP 404
curl -s -o /dev/null -w "%{http_code}\n" "https://<STAGING_HOSTNAME>/assets/aistudio/image_3fddbe5b.png"
```

- **Expected Result:** `/api/health/live` and `/api/health/ready` return `HTTP 200`, all 4 Cloud Run workloads share the exact `@sha256:<STAGING_IMAGE_DIGEST>`, all secret references resolve to numeric versions, and `/assets/aistudio/...` returns `HTTP 404`.
- **Post-Provisioning Idle Cleanup (`CREATE / UPDATE`):** Once testing finishes, pause `aixshop-staging-retention-cron` **first** (`Step 14`) and stop Cloud SQL (`--activation-policy=NEVER`) to keep Staging cost at `~$2.35–$4.62/month`.
