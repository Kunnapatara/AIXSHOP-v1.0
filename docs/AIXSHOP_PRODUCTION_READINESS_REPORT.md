# AIXSHOP v1.0 — Production Readiness Report (Prepare Only — Not Approved for Release)

- **Generated At:** 2026-12-05T06:59:00Z (`2026-12-04T22:59:00-08:00`)
- **Production Release Status:** **NOT APPROVED (`BLOCKED`)** — Requires full Staging Acceptance Gate + Explicit Owner Production Release Approval
- **Target Region:** `asia-southeast1` (Singapore)
- **GCP Project Isolation:** Dedicated Production GCP Project (strictly separate from Staging)

> **Allowed Status Labels:** `VERIFIED` | `READY TO CONFIGURE` | `PENDING OWNER INPUT` | `NOT VERIFIED` | `BLOCKED` | `FAILED`

---

## 1. Production Readiness Checklist (Section 12 Required Areas)

| Area | Status | Evidence / Required Verification Before Release |
| :--- | :--- | :--- |
| **1. Stripe Thailand KYC/KYB & Live Payments** | `PENDING OWNER INPUT` | Test Mode is NOT proof of Live readiness. Owner must confirm in live Stripe Dashboard: KYC/KYB verification complete, Live Payments enabled (`sk_live_...`), zero account holds/restrictions. |
| **2. Stripe USD Subscription Eligibility** | `PENDING OWNER INPUT` | Stripe Thailand accounts can bill customers in USD, **but account-level Live USD recurring billing eligibility & Pricing (`4900`, `14900`, `49900` cents) must be verified directly in Owner's live Stripe account.** |
| **3. Stripe Payout Readiness (THB Settlement)** | `PENDING OWNER INPUT` | Thailand-registered Stripe accounts settle payouts **in THB** to a linked Thai bank account (with automatic USD→THB FX conversion). Bank linkage, FX terms, and payout schedule must be verified in live Stripe Dashboard. |
| **4. Production Domain & HTTPS** | `PENDING OWNER INPUT` | Owner must supply final custom HTTPS Production domain (never AI Studio preview URL), Cloud Run domain mapping / Load Balancer TLS cert, `APP_URL`, `PRODUCTION_APP_URL`, and `PRODUCTION_HOSTS`. |
| **5. Production SMTP Domain Authentication (Resend)** | `PENDING OWNER INPUT` | Dedicated Production sender domain/subdomain (separate from Staging), `SPF`, `DKIM`, `DMARC` DNS verification (`PASS` in real headers), `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING="true"`, and live inbox delivery proof. |
| **6. Separate Production GCP Project** | `PENDING OWNER INPUT` | Dedicated `PROD_PROJECT_ID` + Billing Account ID, separate `aixshop-runtime` / `aixshop-migrator` SAs, separate Artifact Registry / Cloud Run / Cloud SQL. |
| **7. Production Secret Manager Configuration** | `BLOCKED` | Separate `aixshop-*` secrets (`sk_live_...`, live `whsec_...`, Prod DB password, unique Prod `SHOPIFY_TOKEN_ENCRYPTION_KEY`, Resend Prod API key) with **explicit numeric secret versions pinned** (`key: "1"`, never `latest`). |
| **8. Production Cloud SQL Sizing & Connection Capacity** | `PENDING OWNER INPUT` | Do NOT provision or choose Production `maxScale` until Staging telemetry + exact `asia-southeast1` pricing are reconciled. **Compare Dedicated-Core Zonal vs HA Regional below.** |
| **9. Backup, PITR, Restore, RPO & RTO Evidence** | `BLOCKED` | Production requires **30-day automated backups + 7–14 day PITR WAL archiving**, plus verified Staging Scratch Restore Drill duration evidence confirming **RPO <= 5 min**, **RTO <= 45 min**. |
| **10. Security & Tenant Isolation Results** | `VERIFIED` *(Unit/CI)* / `BLOCKED` *(Live Staging)* | Passed in CI Run #70 (`47486306057`, including Live PG multi-connection tests); must pass Staging Stage 4 (`S4-TENANT-ISOLATION-STRICT`) before Production approval. |
| **11. Monthly Operating Cost** | `NOT VERIFIED` | See `docs/AIXSHOP_MONTHLY_COST_REPORT.md` — Dedicated-Core SLA options exceed the $30–$50 target (`NOT VERIFIED` exact `asia-southeast1` SKU rates until checked in Cloud Pricing Calculator). |
| **12. Rollback Plan** | `READY TO CONFIGURE` | Documented in `deploy/cloudrun/README.md:270-286` (forward-only migrations `001`–`021`; instant Cloud Run traffic rollback to previous immutable `@sha256:` revision + secret version pin; DB recovery via PITR clone to new isolated instance). |
| **13. Monitoring & Alerting** | `READY TO CONFIGURE` | App supports `/api/health/live`, `/api/health/ready`, authenticated `/api/health/diagnostics`, and `OPS_ALERT_WEBHOOK_URL`; GCP Cloud Monitoring uptime checks & billing budget alerts must be configured at Prod provisioning. |

---

## 2. Production Cloud SQL Tier Comparison & Connection Budget (Dedicated-Core Zonal vs HA Regional)

### 2.1 Verified Source-Code Connection Rules
- **1 Singleton `pg.Pool` (`max: 10`, `connectionTimeoutMillis: 10000`) per Node.js process** (`src/server/db/index.ts:7,93,129,147`).
- In Cloud Run (`deploy/cloudrun/service.yaml:104-107`), `BILLING_RECOVERY_ENABLED="false"` and `BILLING_EMAIL_RETRY_ENABLED="false"` so background schedulers consume `0` web pool slots; if standalone CLI jobs (`db:status`, `db:migrate`, `billing:recover`, `billing:retry-emails`) run, each checks out **1 active client** (`src/server/db/migrate.ts:145,458`; sequential loops in `recoverWebhooks.ts` / `recoverEmails.ts`) and closes its pool on exit.
- `withWorkspaceLock` + `withTransaction` (`postgresRepository.ts:136-186,1845`) reuses `ctx.client` (`1` connection per locked operation) and releases contended advisory lock clients immediately before sleep.

### 2.2 Why Shared-Core (`db-f1-micro` / `db-g1-small`) Is NOT Recommended as Long-Term Production
- Both shared-core tiers are **explicitly excluded from Google Cloud SQL's 99.95% SLA**, single-zone only (no HA failover), vulnerable to CPU throttling, and ineligible for Committed Use Discounts (CUDs).
- On `db-g1-small` (`default max_connections = 50`, `~45` usable after `5` PostgreSQL/Cloud SQL system slots): even at `maxScale=2` (`20` steady + `20` full `2+2` deploy overlap + `3` active jobs = `43`), **only `2` spare connections remain** under worst-case overlap — leaving minimal margin for connection spikes, admin diagnostics, or concurrent Cloud SQL proxy churn, and **without HA or SLA**. Therefore **`db-g1-small` (`maxScale=2`) must NOT be treated as production-safe**.

### 2.3 Dedicated-Core Comparison (`asia-southeast1` — Exact Prices `NOT VERIFIED`)
| Metric | Dedicated-Core Zonal (`1 vCPU / ~3.84 GB`, e.g., `db-custom-1-3840`) | Dedicated-Core HA Regional (`1 vCPU / ~3.84 GB`, HA) | Dedicated-Core Zonal/HA (`2 vCPU / ~7.5–8 GB`) |
| :--- | :---: | :---: | :---: |
| **vCPU / RAM** | 1 dedicated vCPU / `~3.84 GB` | 1 dedicated vCPU + Standby (`~3.84 GB` each) | 2 dedicated vCPUs / `~7.5–8 GB` |
| **Default `max_connections`** | **`100`** (`~95` usable after `5` system slots) | **`100`** (`~95` usable) | **`150–200`** (`NOT VERIFIED` exact preset threshold) |
| **Cloud SQL 99.95% SLA** | **No** (Zonal single instance) | **Yes (99.95% SLA + Auto Failover)** | Zonal: **No** / HA Regional: **Yes (99.95% SLA)** |
| **Safe `maxScale` (`pool.max=10`, non-overlapping budget)** | **`4`** (`40` steady + `40` full `4+4` deploy overlap + `3` jobs + `5` system = `88` → **`+12` genuine headroom**) | **`4`** (`88/100` → **`+12` genuine headroom**) | **`6–8`** (`maxScale=10` requires `100` steady + `10–100` overlap + `3` jobs + `5` sys; full `10+10` needs `≥210+`) |
| **Compute Cost (`asia-southeast1`)** | `NOT VERIFIED` *(est. ~$40–$55/mo)* | `NOT VERIFIED` *(est. ~$80–$110/mo)* | `NOT VERIFIED` *(est. ~$80–$110 Zonal / ~$160–$220 HA)* |
| **Recommended Role** | Early commercial launch when budget cannot reach HA yet (still accepts zonal maintenance risk) | **Target Commercial Production Standard** once paying subscribers justify SLA & failover | Scale-up path when concurrency exceeds `maxScale=4` |

*(Never artificially raise `max_connections` DB flags on low-RAM tiers without RAM/OOM and `work_mem` benchmarking.)*
