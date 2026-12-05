# AIXSHOP v1.0 — Staging External Verification Preparation & Execution Plan

- **Generated At:** 2026-12-05T06:58:00Z (`2026-12-04T22:58:00-08:00`)
- **Reference Baseline Commit:** `86ca3794c018fa4f200fae767092eaa2fd76e0aa`
- **Local Pre-External Config Audit (`bun run verify:config`):** `ALL_EXTERNAL_BLOCKED` (verified at `2026-12-05T06:56:27.029Z`)

> **Allowed Status Labels:** `VERIFIED` | `READY TO CONFIGURE` | `PENDING OWNER INPUT` | `NOT VERIFIED` | `BLOCKED` | `FAILED`

---

## 1. Overall Verification Matrix

| Verification Stage | Local Simulated Contract Status | Live External Staging Status | Exact Blocking Prerequisites |
| :--- | :--- | :--- | :--- |
| **Stage 1 — Shopify Partner App & Dev Store** | `VERIFIED` *(Simulated via CI Run #70 / `commercialVerificationHarness.test.ts` + `shopifyWriteBack.test.ts`)* | `BLOCKED` | `COMMERCIAL_VERIFY_EXTERNAL=true`, `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_TOKEN_ENCRYPTION_KEY`, `SHOPIFY_DEV_STORE_DOMAIN`, `SHOPIFY_DEV_ACCESS_TOKEN`, deployed Staging HTTPS URL |
| **Stage 2 — Stripe Test Mode** | `VERIFIED` *(Simulated via CI Run #70 / `billing.test.ts` + `stripeAndSmtpReadiness.test.ts`)* | `BLOCKED` | `COMMERCIAL_VERIFY_EXTERNAL=true`, `STRIPE_SECRET_KEY` (`sk_test_...`), `STRIPE_WEBHOOK_SECRET` (`whsec_...`), `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_ENTERPRISE` |
| **Stage 3 — Real SMTP Provider (Resend)** | `VERIFIED` *(Simulated via loopback `node:net` in `billingEmail.test.ts` + `customerJourney30Step.e2e.test.ts`)* | `BLOCKED` | `COMMERCIAL_VERIFY_EXTERNAL=true`, verified sender domain (`SPF`, `DKIM`, `DMARC`), `SMTP_HOST` (`smtp.resend.com`), `SMTP_USER` (`resend`), `SMTP_PASS`, `SMTP_FROM`, `SMTP_TEST_RECIPIENT` |
| **Stage 4 — Staging Commercial E2E** | `VERIFIED` *(Simulated via `customerJourney.e2e.test.ts` + `stagingE2EVerifier.test.ts`)* | `BLOCKED` | Deployed Staging HTTPS target (`STAGING_BASE_URL`), `STAGING_ALLOWED_HOSTS`, non-empty `PRODUCTION_HOSTS` / `PRODUCTION_APP_URL`, `STAGING_CONFIRM_NON_PRODUCTION=true`, plus Stage 1–3 credentials |

---

## 2. Stage 2 — Stripe Test Mode Checklist & Configuration Template

> **Safety Rule:** NEVER use `sk_live_...` in Staging. `scripts/verify/run-stripe.ts` and `stagingE2EVerifier.ts` fail closed if a live key is detected. **Do NOT claim Stripe Thailand Live readiness from Test Mode results.**

### 2.1 Test Mode Product & Price Matrix (Authoritative Locked Amounts)
| Tier | Env Var | Billing Interval | Exact Unit Amount (USD Cents) | Status |
| :--- | :--- | :--- | :---: | :--- |
| **Free Audit** | *(None — non-recurring)* | `none` | `0` ($0) | `VERIFIED` (code) |
| **Starter** | `STRIPE_PRICE_STARTER` | `month` (recurring USD) | **`4900`** ($49.00) | `PENDING OWNER INPUT` |
| **Growth** | `STRIPE_PRICE_GROWTH` | `month` (recurring USD) | **`14900`** ($149.00) | `PENDING OWNER INPUT` |
| **Enterprise** | `STRIPE_PRICE_ENTERPRISE` | `month` (recurring USD) | **`49900`** ($499.00) | `PENDING OWNER INPUT` |

### 2.2 Required Webhook Endpoint & All 8 Supported Events
- **Staging Webhook Endpoint URL:** `https://<STAGING_HOSTNAME>/api/billing/webhook`
- **All 8 Events Handled in `src/server/services/billingService.ts:1277-1911` (Must All Be Subscribed):**
  1. `checkout.session.completed` (`line 1277`)
  2. `customer.subscription.created` (`line 1430`)
  3. `customer.subscription.updated` (`line 1431`)
  4. `customer.subscription.deleted` (`line 1618`)
  5. `invoice.paid` (`line 1698`)
  6. `invoice.payment_succeeded` (`line 1699`)
  7. `invoice.payment_failed` (`line 1834`)
  8. `charge.refunded` (`line 1911`)
- **Customer Portal Configuration (Test Mode):** Enable plan switching between Starter / Growth / Enterprise, cancellation (scheduled at period end & immediate), and payment method update; set return URL to `https://<STAGING_HOSTNAME>/?page=settings&tab=subscription`.
- **Execution Command (After Env Configured):**
  - `COMMERCIAL_VERIFY_EXTERNAL=true npm run verify:stripe`
  - Enable `STRIPE_TEST_CLOCK_ENABLED=true` for renewal, upgrade, and cancellation lifecycle verification; confirm test card `4242 4242 4242 4242` (success) and `4000 0000 0000 0002` (decline -> `past_due` lock).

---

## 3. Stage 3 — SMTP Evaluation (Resend Recommended First) & Checklist

### 3.1 Resend Evaluation Result (`READY TO CONFIGURE`)
- **Provider:** Resend (`smtp.resend.com`) — aligns with AIXSHOP's `$0` budget target for Staging & early launch (**Free Tier: 3,000 emails/month, 100 emails/day, 1 verified sending domain**).
- **Exact AIXSHOP Env Mapping (Verified Against `src/server/services/emailService.ts` & `.env.example`):**
  - `SMTP_HOST="smtp.resend.com"`
  - `SMTP_PORT="587"` (`SMTP_SECURE="false"`, `SMTP_STARTTLS="true"`) **or** `SMTP_PORT="465"` (`SMTP_SECURE="true"`, `SMTP_STARTTLS="false"`)
  - `SMTP_REJECT_UNAUTHORIZED="true"`
  - `SMTP_USER="resend"` *(stored in Secret Manager `aixshop-smtp-user`)*
  - `SMTP_PASS="re_<RESEND_API_KEY>"` *(stored in Secret Manager `aixshop-smtp-pass`)*
  - `SMTP_FROM="AIXSHOP <noreply@<VERIFIED_SENDER_SUBDOMAIN>>"`
  - `SUPPORT_EMAIL="support@<VERIFIED_DOMAIN>"`
  - `SMTP_EHLO_DOMAIN="<VERIFIED_SENDER_SUBDOMAIN>"`
  - `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING="true"` *(per Owner Decision)*

### 3.2 Domain Isolation, DNS & Header Verification Plan
- **Sender-Domain Separation:** Use a dedicated sending subdomain for Staging (e.g., `mail-staging.<domain>`) separate from Production (`mail.<domain>`) to isolate sender reputation and bounce metrics.
- **Required DNS Records:** Resend-generated **SPF** (`TXT`), **DKIM** (`TXT` / `CNAME`), and **DMARC** (`_dmarc.<domain>`, e.g., `v=DMARC1; p=none;` during initial monitoring -> `p=quarantine;` before Prod scale); ensure DNS proxy (orange cloud if Cloudflare) is **OFF** for verification records.
- **Verification Gate (`250 OK` ≠ Inbox Delivery):**
  1. Run `COMMERCIAL_VERIFY_EXTERNAL=true npm run verify:smtp` (checks TLS/STARTTLS handshake, `AUTH`, and `250 OK`).
  2. Trigger real user flows on Staging: Account Email Verification (`POST /api/auth/verify-email`), Password Reset (`POST /api/auth/forgot-password`), and all 5 Billing Lifecycle Emails (`initial_payment_confirmed`, `recurring_renewal`, `plan_changed`, `payment_failed`, `subscription_canceled`).
  3. Inspect actual recipient inbox (`SMTP_TEST_RECIPIENT`), Spam/Junk folder placement, and raw email headers confirming `SPF: PASS`, `DKIM: PASS`, `DMARC: PASS`.

---

## 4. Stage 1 — Shopify Partner App & Development Store Checklist

- **Status:** `READY TO CONFIGURE` / `PENDING OWNER INPUT`
- **Partner App Setup:**
  - App URL: `https://<STAGING_HOSTNAME>` (`SHOPIFY_APP_URL`)
  - Allowed Redirection URL: `https://<STAGING_HOSTNAME>/api/shopify/callback` (`SHOPIFY_REDIRECT_URI`)
  - Default Scope: `read_products` (`SHOPIFY_SCOPES="read_products"`); optional merchant opt-in test for `write_products`
  - API Version: `SHOPIFY_API_VERSION="2026-10"`
  - Store Webhooks (`PRODUCTS_CREATE`, `PRODUCTS_UPDATE`, `PRODUCTS_DELETE`, `APP_UNINSTALLED`): `https://<STAGING_HOSTNAME>/api/shopify/webhooks`
  - **Mandatory GDPR Compliance Webhooks (Partner Dashboard):**
    - `customers/data_request`: `https://<STAGING_HOSTNAME>/api/shopify/webhooks/customers/data_request`
    - `customers/redact`: `https://<STAGING_HOSTNAME>/api/shopify/webhooks/customers/redact`
    - `shop/redact`: `https://<STAGING_HOSTNAME>/api/shopify/webhooks/shop/redact`
- **Development Store Test Fixture Requirements:** Multi-page catalog (`>50` products to verify GraphQL cursor pagination + `resume` flow), product with `>100` variants or variant pagination, valid & invalid SKU/GTIN values, and a controlled SKU ceiling test matching Starter (`250`) / Growth (`2,500`) boundaries.
- **Execution Command:** `COMMERCIAL_VERIFY_EXTERNAL=true npm run verify:shopify` + live browser checks in `docs/MANUAL_EXTERNAL_VERIFICATION_CHECKLIST.md` (`1.1–1.5`).

---

## 5. Stage 4 — Guarded Commercial End-to-End Plan

- **Status:** `BLOCKED` (awaiting deployed Staging service + Stage 1–3 verification)
- **Mandatory Pre-Flight Safety Guards Before Running Harness:**
  1. `STAGING_BASE_URL` = exact `https://<STAGING_HOSTNAME>`
  2. `STAGING_ALLOWED_HOSTS` = exact `<STAGING_HOSTNAME>`
  3. `PRODUCTION_HOSTS` & `PRODUCTION_APP_URL` = non-empty authoritative Production host/URL denylist (fail-closed guard)
  4. `STAGING_CONFIRM_NON_PRODUCTION="true"` & `STAGING_CLEANUP_ENABLED="true"`
  5. Separate Staging test user credentials (`STAGING_TEST_USER_EMAIL`, `STAGING_TEST_USER_PASSWORD`) and `sk_test_...` only
- **Command:** `COMMERCIAL_VERIFY_EXTERNAL=true npm run verify:commercial:report -- --write`
- **Post-Run Verification:** Confirm `Cleanup Status: CLEANED`, zero leftover `Staging Verify *` workspaces/test Stripe customers/test products, and zero Production targets reachable.
