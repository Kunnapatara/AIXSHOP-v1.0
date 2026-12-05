# AIXSHOP v1.0 — Final Baseline & Workspace Integrity Report

- **Generated At:** 2026-12-05T06:58:00Z (`2026-12-04T22:58:00-08:00`)
- **Repository:** `https://github.com/Kunnapatara/AIXSHOP-v1.0`
- **Target Branch:** `main`
- **Verified GitHub `main` HEAD Commit:** `86ca3794c018fa4f200fae767092eaa2fd76e0aa`
- **Verified GitHub Actions CI Run (#70):** `https://github.com/Kunnapatara/AIXSHOP-v1.0/actions/runs/47486306057`

> **Allowed Status Labels:** `VERIFIED` | `READY TO CONFIGURE` | `PENDING OWNER INPUT` | `NOT VERIFIED` | `BLOCKED` | `FAILED`

---

## 1. GitHub & Local Workspace Integrity Summary

| Verification Item | Status | Verifiable Execution Evidence |
| :--- | :--- | :--- |
| **GitHub `main` HEAD Commit** | `VERIFIED` | Public GitHub REST API `GET /repos/Kunnapatara/AIXSHOP-v1.0/commits/main` returned HTTP `200`, `sha: "86ca3794c018fa4f200fae767092eaa2fd76e0aa"`, author/committer `Kunnapatara`, timestamp `2026-12-05T05:55:56Z`. |
| **GitHub Actions CI Run #70 (`47486306057`)** | `VERIFIED` | Public GitHub REST API `GET /repos/Kunnapatara/AIXSHOP-v1.0/actions/runs?per_page=3` & `/actions/runs/47486306057/jobs` confirmed `head_sha: "86ca3794c018fa4f200fae767092eaa2fd76e0aa"`, `display_title: "chore: optimize CI and assets"`, `status: "completed"`, `conclusion: "success"` across all 4 jobs (`Lint, Test, and Build`, `Docker Production Image Build & Runtime Verification`, `Browser & Mobile E2E (Playwright Chromium)`, `Live PostgreSQL Migrations & Multi-Connection Tests`). |
| **Local Workspace Blob Parity vs GitHub `86ca379`** | `VERIFIED` | Compared recursive GitHub tree (`GET /git/trees/86ca3794c018fa4f200fae767092eaa2fd76e0aa?recursive=1`) against `/app/applet` using `git hash-object`: **`219 / 219` tracked blobs matched byte-for-byte** (`missingCount: 0`, `diffCount: 0`). Only pre-existing untracked generated artifact outside `.aistudio`/`node_modules`/`dist` was `reports/simulated-test-results.json`. |
| **Local `.git` Metadata Availability** | `BLOCKED` | `ls -la /app/applet` confirms `.git` directory does not exist in this AI Studio sandbox container; `git push`/`git commit` cannot execute directly from `/app/applet` (GitHub parity verified via GitHub REST API + `git hash-object` instead). |
| **TypeScript Check (`bun run lint`)** | `VERIFIED` | Executed `bun run lint` (`tsc --noEmit`) locally -> exit code `0`, zero errors. |
| **Cloud Run Manifest Validator** | `VERIFIED` | Executed `bun scripts/verify/validate-cloudrun-manifests.ts` -> `4/4` files passed (`deploy/cloudrun/service.yaml`, `migrate-job.yaml`, `status-job.yaml`, `deploy/cloudrun/README.md`) with `0` errors and `8` expected release warnings for `key: latest` secret placeholders. Executed `bun test scripts/verify/validate-cloudrun-manifests.test.ts` -> **`10 pass, 0 fail`**. |
| **Secret-Safe Env Config Checks** | `VERIFIED` | Executed `bun run config:check` (`valid: true`, `environment: "development"`, `postgresConfigured: false`) and `bun run verify:config` (`Overall Readiness Summary: ALL_EXTERNAL_BLOCKED` with zero leaked secrets). |

---

## 2. Locked Business & Architecture Invariants

| Invariant | Status | Source / Evidence |
| :--- | :--- | :--- |
| **Pricing & Payment Gates** | `VERIFIED` | `Free Audit` ($0), `Starter` ($49/mo), `Growth` ($149/mo), `Enterprise` ($499/mo) preserved unchanged; `403 REPORT_PAYMENT_REQUIRED` entitlement enforcement intact. |
| **Email Verification Before Billing Gate** | `READY TO CONFIGURE` | Implemented in `src/server/routes/billingRoutes.ts:87-94` (`REQUIRE_EMAIL_VERIFICATION_FOR_BILLING === 'true'`). Currently omitted in `deploy/cloudrun/service.yaml` (defaults to false); must be explicitly added as `"true"` in Staging/Prod manifests per Owner decision. |
| **PostgreSQL Migrations `001`–`021`** | `VERIFIED` | All 21 SQL migration files present in `src/server/db/migrations/` and byte-identical to GitHub `86ca3794c018fa4f200fae767092eaa2fd76e0aa`; CI Run #70 executed `db:migrate` + `db:status` on PostgreSQL 16 with `IntegrityVerified: true`. |
| **Shopify OAuth & Discovery Boundary** | `VERIFIED` | Public Store Discovery remains separated from authenticated OAuth (`read_products` default, opt-in `write_products`), AES-256-GCM token encryption (`SHOPIFY_TOKEN_ENCRYPTION_KEY`), and no synthetic `.myshopify.com` defaults. |
| **Zero Secret Exposure** | `VERIFIED` | No `.env` file in `/app/applet`; static check in CI Run #70 confirmed zero hardcoded `sk_live_` / `whsec_` literals in `src/` and cookie-only auth in `src/api/client.ts`. |

---

## 3. Sandbox CLI Availability Matrix

| Tool | Status | Purpose & Impact |
| :--- | :--- | :--- |
| `node`, `npm`, `bun`, `tsx`, `git` (`hash-object`) | `VERIFIED` | Available locally in `/app/applet` for static validation, config checks, and TypeScript verification. |
| `gh` (GitHub CLI) | `NOT VERIFIED` | Not installed in sandbox; public GitHub verification succeeded via REST API (`curl`). |
| `gcloud` (Google Cloud CLI) | `BLOCKED` | Not installed in sandbox and no GCP project/billing credentials provisioned; GCP commands must run in authenticated operator environment after Owner input. |
| `docker`, `psql`, `pg_dump`, `pg_restore` | `BLOCKED` | Not installed in sandbox (verified via `which`); Docker runtime verified in GitHub CI Run #70; Backup/Restore drill requires external PostgreSQL host + Postgres client tools. |
