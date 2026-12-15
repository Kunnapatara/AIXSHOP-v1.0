# AIXSHOP v1.0 — Monthly Cost Report (`asia-southeast1` Honest Reconciliation)

- **Generated At:** 2026-12-05T06:59:00Z (`2026-12-04T22:59:00-08:00`)
- **Region Locked by Owner:** `asia-southeast1` (Singapore — Cloud Run Tier 2, Asia regional Cloud SQL pricing)
- **Owner Monthly Budget Target:** `$30–$50 / month`
- **Actual Cost Reality Summary:** Staging-only verification (`db-f1-micro` Stopped-by-Default) is **`~$2.35–$5.00/mo`**. Adding a **Dedicated-Core Production DB** (even Zonal `1 vCPU / 3.84 GB`, `NOT VERIFIED` est. `~$40–$55/mo` compute alone) **exceeds `$50/mo`** once storage, backups, PITR, Cloud Run/egress, domain, and Staging are included.

> **Allowed Status Labels:** `VERIFIED` | `READY TO CONFIGURE` | `PENDING OWNER INPUT` | `NOT VERIFIED` | `BLOCKED` | `FAILED`

---

## 1. Confirmed Pricing Structure vs `NOT VERIFIED` Inputs (`asia-southeast1`)

| Service / Meter | Verified Structure / Unit Rate | Unverified Exact Metric (`NOT VERIFIED`) |
| :--- | :--- | :--- |
| **Cloud Run (`asia-southeast1`, Tier 2)** | `$0.0000336 / vCPU-sec`, `$0.0000035 / GiB-sec` (global monthly free tier credit applies first); `minScale: "0"` = `$0` idle | Actual production `vCPU-sec`, request count, and `512Mi` load-test memory consumption |
| **Artifact Registry (`asia-southeast1`)** | First `0.5 GiB` free/mo, then `$0.10 / GiB-month`; same-region pull to Cloud Run = `$0` | Actual compressed Docker image size (GiB) & retained digest count |
| **Secret Manager** | First `6` active versions/billing-account/mo & `10,000` access ops free; excess `$0.06 / version / mo` + `$0.03 / 10k ops` | Final count of Staging + Prod active versions (depends on whether Shopify optional secrets are enabled; typically `12–16` total = `~$0.36–$0.60/mo`) |
| **Cloud Logging** | First `50 GiB/mo` per project free, then `$0.50 / GiB` ingested | Actual monthly log volume in GB |
| **Network Egress (`asia-southeast1`)** | Cloud Run ↔ Cloud SQL via Unix Socket in same region = **`$0` (Free)** | Public Internet Egress SKU cents per destination zone & actual outbound GiB/month |
| **Cloud SQL Compute (`asia-southeast1`)** | Shared-core flat rate (no SLA/CUD); Dedicated-Core per vCPU-hr + GiB-hr (HA = `2×` compute) | Exact live `asia-southeast1` SKU decimals in **Google Cloud Pricing Calculator** (`db-f1-micro` est. `~$11–$14/mo`, `db-g1-small` est. `~$36/mo`, Dedicated `1 vCPU/3.84GB` Zonal est. `~$40–$55/mo`, HA est. `~$80–$110/mo`) |
| **Cloud SQL SSD, Backups & PITR** | Billed per provisioned GiB-mo (SSD) + backup/PITR log GiB-mo | Exact `asia-southeast1` SSD/backup cents (`~$0.17–$0.24/GiB-mo` SSD baseline) & actual PITR WAL write churn |
| **Resend SMTP** | **Free Tier: `$0/mo`** up to `3,000 emails/month` & `100 emails/day` (1 domain); Pro `$20/mo` if exceeded | Actual monthly transactional email volume |
| **Custom Domain** | Registrar annual fee amortized (`~$1–$2/mo` for `.com`) | Actual registrar choice (`PENDING OWNER INPUT`) |

---

## 2. Itemized Monthly Cost Projection by Environment (USD / Month)

### A. Staging Environment (`asia-southeast1`, `db-f1-micro`, `maxScale=1`, `minScale=0`)

| Line Item | Staging Mode S1: Stopped-by-Default (~40 hrs testing/mo) | Staging Mode S2: Always-On (730 hrs/mo) | Status |
| :--- | :---: | :---: | :--- |
| Cloud SQL `db-f1-micro` Compute | `~$0.60 – $0.80` | `~$11.00 – $14.00` | `NOT VERIFIED` (exact SKU & hours) |
| Cloud SQL SSD Storage (`10 GiB`) | `~$1.70 – $2.40` *(billed 24/7)* | `~$1.70 – $2.40` | `NOT VERIFIED` |
| Cloud SQL Automated Backups (14d, PITR Off) | `~$0.00 – $0.80` | `~$0.00 – $0.80` | `NOT VERIFIED` |
| Cloud Run (`minScale: 0`, `maxScale: 1`) | `~$0.00` *(within free tier)* | `~$0.00 – $0.50` | `NOT VERIFIED` |
| Artifact Registry (shared w/ cleanup) | `~$0.05 – $0.30` | `~$0.05 – $0.30` | `NOT VERIFIED` |
| Secret Manager (`6–8` active versions) | `~$0.00 – $0.12` | `~$0.00 – $0.12` | `READY TO CONFIGURE` |
| Cloud Logging (`< 50 GiB` free tier) | `$0.00` | `$0.00` | `NOT VERIFIED` |
| Public Internet Egress | `~$0.00 – $0.20` | `~$0.00 – $0.20` | `NOT VERIFIED` |
| **Total Staging GCP Estimated** | **`~$2.35 – $4.62 / mo`** | **`~$12.75 – $18.32 / mo`** | `NOT VERIFIED` |

### B. Production Architecture Comparison (With Staging S1 Included for Total Monthly Spend)

| Cost Component | Budget Scenario 1: `db-f1-micro` Beta (`maxScale=1`, No SLA) | Budget Scenario 2: `db-g1-small` (`maxScale=2`, No SLA, ⚠️ Headroom=2) | Prod Standard A: Dedicated `1 vCPU / 3.84 GB` Zonal (`maxScale=4`, No HA) | Prod Standard B: Dedicated `1 vCPU / 3.84 GB` **HA Regional** (`maxScale=4`, **99.95% SLA**) |
| :--- | :---: | :---: | :---: | :---: |
| **Prod Cloud SQL Compute (`asia-southeast1`)** | `~$11.00 – $14.00` | `~$36.00` | `~$40.00 – $55.00` *(est.)* | `~$80.00 – $110.00` *(est.)* |
| **Prod SSD (`10 GiB`) + Backups (30d) + PITR (7d)** | `~$2.20 – $5.00` | `~$2.20 – $6.00` | `~$2.20 – $6.00` | `~$3.90 – $8.50` *(HA 2-zone disk)* |
| **Prod Cloud Run (`minScale: 0`)** | `~$0.00 – $2.00` | `~$0.00 – $5.00` | `~$0.00 – $5.00` | `~$0.00 – $5.00` |
| **Prod AR + Secret Mgr + Logging** | `~$0.46 – $1.50` | `~$0.46 – $1.60` | `~$0.46 – $1.60` | `~$0.46 – $1.60` |
| **Prod Internet Egress** | `~$0.50 – $2.00` | `~$0.50 – $3.00` | `~$0.50 – $3.00` | `~$0.50 – $3.00` |
| **Staging S1 (`db-f1-micro` Stopped-by-Default)** | `~$2.35 – $4.62` | `~$2.35 – $4.62` | `~$2.35 – $4.62` | `~$2.35 – $4.62` |
| **Total Monthly GCP Estimate** | **`~$16.51 – $29.12`** | **`~$41.51 – $56.22`** | **`~$45.51 – $75.22`** | **`~$87.21 – $132.72`** |
| **External: Domain + Resend Free Tier** | `+$1.00 – $2.00` | `+$1.00 – $2.00` | `+$1.00 – $2.00` | `+$1.00 – $2.00` |
| **Fits Strictly Within `$30–$50` Target?** | **Yes (Beta/No-SLA only)** | **Borderline / Risk >$50 + No SLA + Thin Headroom** | **Likely Exceeds $50** | **Exceeds $50 (Needs Paid Revenue)** |

---

## 3. Honest Budget Recommendation

1. **Immediate Action (Phase 1 — Staging Only):** Deploy **Staging S1 ONLY** (`~$2.35–$4.62/mo` when stopped between verification sessions). Do not provision Production DB until Staging Acceptance passes and exact `asia-southeast1` Calculator rates are verified.
2. **Production Choice When Ready:**
   - Do **not** assume `db-g1-small` (`maxScale=2`) is both `$30–$50` safe and production-safe: it lacks SLA, risks exceeding `$50/mo` with PITR + egress + Staging, and retains only `2` spare connections under worst-case deploy overlap.
   - Recommend targeting **Dedicated `1 vCPU / 3.84 GB` Zonal (`~$45–$75/mo`)** at initial paid customer onboarding (or **HA Regional `~$87–$133/mo`** once 1–2 Starter/Growth customers cover infrastructure cost with positive margin: 1 Growth plan = `$149/mo`).
   - **Never enable Cloud Run `minScale: "1"` under a `$30–$50` budget** (adds `~$90+/mo` in `asia-southeast1` for 1 vCPU / 512 MiB idle compute).

---

## 4. Staging Cost Control Guardrails (`$30–$50 USD/month` Target)

> **Data Classification Notice:** No live GCP Billing Export or Pricing Calculator SKU invoice is accessible from this workspace. **Actual Billing Cost = `NOT VERIFIED`**. All Staging figures below are **estimates only** derived from published GCP pricing structures for `asia-southeast1` and must be verified against actual Cloud Billing alerts after provisioning.

1. **Strict Staging Footprint Limits:**
   - **Cloud SQL:** `db-f1-micro` (`asia-southeast1`, `10 GiB` SSD, 14-day automated backups, PITR **Off**), operated **Stopped-by-Default** (`--activation-policy=NEVER` outside active verification runs). **Do NOT provision a Dedicated-Core Production Database during Staging preparation.**
   - **Cloud Run Web (`aixshop-staging-web`):** `minScale: "0"`, `maxScale: "1"`, `512Mi` memory (`$0` idle cost).
   - **Cloud Run Jobs (`migrate`, `status`, `aixshop-staging-retention-cleanup`):** Retention job constrained to `taskCount: 1`, `parallelism: 1`, `maxRetries: 0`, `timeoutSeconds: 300`, `cpu: "500m"`, `memory: "256Mi"`. Estimated compute (`~730` brief monthly runs if left running) remains **~$0.00/mo estimated** within Cloud Run's monthly free tier (`180,000 vCPU-sec`, `360,000 GiB-sec`), though exact billed consumption is **`NOT VERIFIED`**.
   - **Cloud Scheduler (`0 * * * *` UTC):** 1 scheduled job falls within GCP's free tier of 3 jobs per billing account per month (**`$0.00/mo` estimated**; `~$0.10/job/mo` if account exceeds 3 total jobs across projects).
2. **Mandatory Scheduler Pause Rule for Cost & Log Hygiene:**
   - Always run `gcloud scheduler jobs pause aixshop-staging-retention-cron` **before** stopping Staging Cloud SQL (`--activation-policy=NEVER`). Leaving the scheduler active while Cloud SQL is stopped triggers ~730 pointless hourly job invocations and error logs per month.
3. **Billing Budget Enforcement:**
   - Configure a `$35 USD/month` GCP Billing Budget with alerts at `50%`, `80%`, and `100%` before enabling Staging workloads so any unexpected egress, storage growth, or unpaused compute is caught well below the `$50 USD/month` ceiling.

---

## 5. Fixed vs. Variable vs. Scaling Cost Classification

| Cost Category | Line Items | Staging S1 (`Stopped-by-Default`) | Production Impact | Verification Status |
| :--- | :--- | :---: | :---: | :--- |
| **Fixed Baseline Costs** *(24/7 regardless of traffic)* | Cloud SQL provisioned SSD (`10 GiB`), Custom Domain (`.com` amortized), Staging idle Cloud SQL disk/backups (`~14d`), Production Cloud SQL Compute when Dedicated/Always-On | `~$1.70 – $3.20 / mo` | `+ $11 – $110 / mo` depending on tier (`db-f1-micro` vs Dedicated/HA) + `$1–$2/mo` domain | `NOT VERIFIED` *(exact live billing SKU invoice requires provisioned GCP project)* |
| **Usage-Variable Costs** *(Scale per hour / GB / secret version)* | Stopped-by-Default Cloud SQL compute hours (`~40 hrs/mo` active testing), Artifact Registry storage above `0.5 GiB` free tier, Secret Manager versions above `6` free versions, Resend SMTP (`$0` under `3,000/mo`) | `~$0.65 – $1.42 / mo` | `~$0.96 – $4.60 / mo` (normal beta) | `NOT VERIFIED` *(depends on active DB hours, image size, and email count)* |
| **Traffic / Customer Scaling Costs** *(Triggered as tenants & SKUs grow)* | Cloud Run vCPU-sec / GiB-sec above monthly free tier, Public Internet Egress above free quota, Cloud SQL SSD disk expansion (`>10 GiB`), PITR WAL logs (`7d`), Resend Pro (`$20/mo` if `>3,000 emails/mo`), Dedicated/HA DB upgrade | `$0.00 / mo` *(within GCP free tier at low traffic)* | Scales smoothly per paid merchant; `1 Growth plan ($149/mo)` covers Dedicated Zonal or HA Prod baseline | `NOT VERIFIED` *(load test metrics not yet measured in Staging)* |


