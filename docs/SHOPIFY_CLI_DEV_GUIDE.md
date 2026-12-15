# AIXSHOP v1.0 — Local Shopify CLI & Dev Store Integration Guide

This guide describes how to run the existing AIXSHOP Express/Vite server (`server.ts`) locally with Shopify CLI (`@shopify/cli`), its built-in HTTPS development tunnel, and an existing Shopify Development Store—without paid hosting, Cloud Run, Cloud SQL, new API subscriptions, or modifying the existing **`FeedGenius`** Partner App.

---

## 1. Compatibility & Installation

- **Node.js**: `>= 22.12.0` (verified compatible with `@shopify/cli@5.2.4`; project uses Node 22).
- **Shopify CLI**: `@shopify/cli@^5.2.4`
- **Install globally** (recommended so `shopify.web.toml` + `package.json` dependencies / `bun.lock` remain untouched):

```bash
npm install -g @shopify/cli@^5.2.4
shopify version
```

Verify repository readiness before linking any Partner App:

```bash
npm run shopify:check
```

---

## 2. Safe Environment Setup (`.env` & Development Billing Sandbox)

Copy `.env.example` to `.env` (`.env` is gitignored; **never commit `.env` or secrets**):

```bash
cp .env.example .env
```

Set the minimum safe local development values in `.env`:

```env
NODE_ENV="development"
PORT="3000"

# Mandatory 256-bit AES-GCM key for encrypting Shopify OAuth tokens at rest:
# Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
SHOPIFY_TOKEN_ENCRYPTION_KEY="<64-char-hex-key>"

# Scopes and API version matching shopify.app.toml:
SHOPIFY_SCOPES="read_products"
SHOPIFY_API_VERSION="2026-10"

# Use the built-in development billing sandbox (no real Stripe account required):
BILLING_PROVIDER="sandbox"

# Leave SHOPIFY_API_KEY, SHOPIFY_API_SECRET, and SHOPIFY_APP_URL blank in .env when
# launching via `npm run shopify:dev` so Shopify CLI injects the active tunnel URL
# and non-production Dev App credentials automatically.
SHOPIFY_API_KEY=""
SHOPIFY_API_SECRET=""
SHOPIFY_APP_URL=""
```

> **Note on Persistence in Local Dev:** When `DATABASE_URL` / `SQL_HOST` are unset and `NODE_ENV="development"`, `server.ts` automatically falls back to `MemoryRepository`. No Cloud SQL or paid database is needed. (Optional local PostgreSQL is also supported if `DATABASE_URL` is provided.)

---

## 3. Partner App Isolation & `shopify.app.dev.toml` (`FeedGenius` Protection)

1. **`shopify.app.toml`** stays unmodified (`name = "aixshop"`, `scopes = "read_products"`, `api_version = "2026-10"`, unlinked).
2. **`FeedGenius` Protection Rule:**
   - Do **not** modify, rename, rotate secrets for, or publish a new App Version on `FeedGenius` without explicit operator review (see `docs/SHOPIFY_DEPLOYMENT_CHECKLIST.md` Section 1).
   - Do **not** run `shopify app deploy` or release an App Version during local testing.
   - Use an **operator-approved, dedicated non-production Development App** in your Partner / Dev Dashboard.
3. Create your gitignored local dev app config from the template:

```bash
cp shopify.app.dev.toml.example shopify.app.dev.toml
```

4. Authenticate Shopify CLI and link **only** the approved non-production Dev App to `dev` config:

```bash
shopify auth login
shopify app config link --config dev
```

- Keep `automatically_update_urls_on_dev = false` if you want to prevent Shopify CLI from altering remote app URLs automatically, and set your static/manual tunnel callback URLs explicitly.
- Set `automatically_update_urls_on_dev = true` **only** when `shopify.app.dev.toml`'s `client_id` belongs exclusively to an isolated non-production Dev App so Shopify CLI updates the temporary tunnel URLs automatically.

---

## 4. Starting AIXSHOP Through Shopify CLI + Supported HTTPS Tunnel

Run:

```bash
npm run shopify:dev
```

(This validates `shopify.web.toml` and `shopify.app.dev.toml`, then executes `shopify app dev --config dev`.)

What happens automatically:
- Shopify CLI starts its supported **Cloudflare HTTPS tunnel** (`https://<random>.trycloudflare.com`).
- Shopify CLI reads `shopify.web.toml` (`roles = ["frontend", "backend"]`, `webhooks_path = "/api/shopify/webhooks"`) and starts `npm run dev` (`tsx server.ts`).
- `server.ts` loads `.env` non-destructively (preserving CLI-injected `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL`, and CLI-assigned `PORT` / `SERVER_PORT` / `BACKEND_PORT`), serves Vite + Express APIs on that single port, and exits cleanly when Shopify CLI stops (`SIGINT` / `SIGTERM`).

To target a specific Dev Store explicitly:

```bash
npm run shopify:dev -- --store <your-dev-store>.myshopify.com
```

---

## 5. Connecting the Dev Store & Running OAuth Installation

1. Open the tunnel URL printed by `shopify app dev` (or press `p` in Shopify CLI) in your browser.
2. Register/sign in to an AIXSHOP workspace locally.
3. If testing paid-tier flows, switch/test using the built-in `sandbox` billing provider (`BILLING_PROVIDER="sandbox"`).
4. Go to **Settings > Connectors > Shopify**, enter `<your-dev-store>.myshopify.com`, and click **Connect Shopify Store**:
   - `GET /api/shopify/connect?shop=<your-dev-store>.myshopify.com` generates a 32-byte cryptographic `state` nonce and redirects to Shopify OAuth with `redirect_uri={SHOPIFY_APP_URL}/api/shopify/callback` and `scope=read_products`.
   - Approve installation on the Dev Store.
   - `GET /api/shopify/callback` verifies OAuth HMAC (`SHOPIFY_API_SECRET`) and one-time `state` nonce, exchanges the authorization code for an expiring offline token, encrypts tokens with `SHOPIFY_TOKEN_ENCRYPTION_KEY` (AES-256-GCM), verifies live Admin GraphQL connectivity, and best-effort registers the 4 webhook subscriptions.

---

## 6. Testing Product Synchronization

1. In **Settings > Connectors > Shopify**, click **Sync Full Catalog** (`POST /api/shopify/sync`).
2. Verify discovered/imported product and variant counts in the UI and audit catalog.
3. For read-only CLI catalog + webhook verification against a connected Dev Store token, you can also run:

```bash
SHOPIFY_DEV_STORE_DOMAIN="<your-dev-store>.myshopify.com" \
SHOPIFY_DEV_ACCESS_TOKEN="<token-from-dev-store>" \
COMMERCIAL_VERIFY_EXTERNAL="true" \
npm run verify:shopify
```

*(Never commit or log `SHOPIFY_DEV_ACCESS_TOKEN`.)*

---

## 7. Testing Webhook Delivery & HMAC Validation

1. In **Settings > Connectors > Shopify**:
   - Click **Register Webhooks** (`POST /api/shopify/webhooks/register`) to subscribe `PRODUCTS_CREATE`, `PRODUCTS_UPDATE`, `PRODUCTS_DELETE`, and `APP_UNINSTALLED` to `{SHOPIFY_APP_URL}/api/shopify/webhooks`.
   - Click **Verify Live** (`POST /api/shopify/webhooks/verify`) to confirm active subscriptions via Admin GraphQL `webhookSubscriptions`.
2. Trigger signed test webhook payloads through Shopify CLI while `shopify app dev` is running:

```bash
shopify app webhook trigger --config dev --topic products/update --delivery-method http --address https://<active-tunnel-host>/api/shopify/webhooks
```

- `src/server/app.ts` captures raw request bytes (`express.raw`) on `/api/shopify/webhooks` and compliance routes (`/api/shopify/webhooks/customers/data_request`, `/api/shopify/webhooks/customers/redact`, `/api/shopify/webhooks/shop/redact`), and `webhookService.ts` verifies `X-Shopify-Hmac-Sha256` against `SHOPIFY_API_SECRET`.
- Edit a product title/price in Shopify Dev Store Admin and verify the live webhook updates the AIXSHOP workspace catalog idempotently.

---

## 8. Testing Theme App Extension Activation (`aixshop-structured-data`)

While `npm run shopify:dev` is running, Shopify CLI serves a live development preview of `extensions/aixshop-structured-data/` (`blocks/product-schema.liquid`) without publishing or releasing a Partner App Version:

1. In AIXSHOP **Settings > Storefront Structured Data**, complete Consent B preflight and click **Open Theme Editor** (uses `activateAppId={SHOPIFY_API_KEY}/product-schema`).
2. Inside the Dev Store Theme Editor (**App embeds**), toggle **AIXSHOP Product Structured Data** ON and click **Save**.
3. Open a Dev Store product page (`https://<your-dev-store>.myshopify.com/products/<handle>`) and inspect page `<head>` for `<script type="application/ld+json" id="aixshop-product-schema">`.
4. Run **Verify Activation** inside AIXSHOP to confirm the live storefront JSON-LD matches Admin GraphQL product data.
5. Toggle the App Embed OFF and click **Save** to confirm clean removal.

---

## 9. Testing WebMCP Storefront Tools (`aixshop-webmcp`)

For the complete step-by-step Development Store install, Theme App Embed activation (`webmcp-tools.liquid`), product page inspection, Chrome WebMCP discovery/invocation, and cleanup checklist, follow:

- **`docs/SHOPIFY_DEV_STORE_TEST_RUNBOOK.md`**

