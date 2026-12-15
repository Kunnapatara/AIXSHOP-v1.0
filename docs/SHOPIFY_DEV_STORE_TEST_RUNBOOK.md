# AIXSHOP v1.0 — Shopify Development Store Test Runbook

> **Execution Scope & Blocker Rule:** This runbook defines the exact end-to-end procedure to validate the AIXSHOP Shopify App, Theme App Embed (`aixshop-webmcp`), and Structured Data extension (`aixshop-structured-data`) on a real Shopify Development Store. **Do not mark any step `VERIFIED` without an actual Development Store, Partner App credentials (`SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET`), and an interactive WebMCP-capable Chrome browser.** Until those external prerequisites exist, live Dev Store validation remains **`BLOCKED — EXTERNAL REQUIREMENT`**.

---

## 1. Prerequisites & Non-Production Safety Checks

1. **Dedicated Non-Production Dev Store & Partner App:**
   - Provision a clean Shopify **Development Store** (`<dev-store>.myshopify.com`) with at least 2 active multi-variant products and 1 draft product.
   - Use a **dedicated non-production Partner App** in `shopify.app.dev.toml` (copied from `shopify.app.dev.toml.example`). Never link or mutate the production `FeedGenius` app during development tests.
2. **Pre-Flight Offline Verification (Must Pass Before Opening Shopify):**
   ```bash
   npm run shopify:check
   npx tsx --test src/domain/webmcp/themeExtensionReadiness.test.ts src/domain/webmcp/catalogTools.test.ts src/server/webmcp.test.ts
   ```
3. **Start Local Dev Server + HTTPS Tunnel via Shopify CLI:**
   ```bash
   npm run shopify:dev -- --store <dev-store>.myshopify.com
   ```
   Confirm `shopify app dev` prints the active `https://<tunnel>.trycloudflare.com` URL and launches Express + Vite on its assigned port.

---

## 2. Step-by-Step Development Store Validation Procedure

### Step 1 — Install the Shopify App on the Development Store
1. Open the tunnel URL printed by `shopify app dev` and sign in / create a test AIXSHOP workspace.
2. Navigate to **Settings > Connectors > Shopify**, enter `<dev-store>.myshopify.com`, and click **Connect Shopify Store**.
3. Approve the read-only OAuth consent prompt (`read_products`).
4. Confirm callback returns to Settings with `status = connected` and click **Sync Full Catalog** (`POST /api/shopify/sync`).
5. **Expected Evidence:** Catalog products import with `sourceClassification = shopify_oauth`, valid `shopifyUpdatedAt`, variant prices, inventory counts, and canonical `https://<dev-store>.myshopify.com/products/<handle>` URLs. Draft/archived products are excluded from WebMCP public responses.

### Step 2 — Open the Shopify Theme Editor
1. In AIXSHOP **Settings > Storefront WebMCP**, confirm the panel shows your connected `<dev-store>.myshopify.com` and verified origin.
2. Click **Activate Theme App Embed** (or **Open Theme Editor**) to navigate to:
   `https://<dev-store>.myshopify.com/admin/themes/current/editor?context=apps&activateAppId=<SHOPIFY_API_KEY>/webmcp-tools`
3. Confirm the Theme Editor **App embeds** sidebar opens without translation or schema errors (`AIXSHOP WebMCP Storefront Tools` renders using `locales/en.default.json`).

### Step 3 — Activate AIXSHOP Theme App Embed & Configure Settings
1. Toggle **AIXSHOP WebMCP Storefront Tools** **ON**.
2. Set **Enable read-only WebMCP catalog tools** = `true`.
3. Set **AIXSHOP HTTPS API Base URL** = exact active `https://` origin of the AIXSHOP API (e.g., tunnel or staging URL; must not use `http://`).
4. Optionally enable **AIXSHOP Product Structured Data** (`product-schema.liquid`, `<head>` on product pages) in the same App embeds panel.

### Step 4 — Save the Theme
1. Click **Save** in the top-right corner of Shopify Theme Editor.
2. Reload the Theme Editor tab once and verify both toggles remain persisted as active.

### Step 5 — Open Real Storefront Pages (Product Page & Storefront Navigation)
1. Click **View** on the Dev Store (`https://<dev-store>.myshopify.com`) and verify on:
   - **Home / Collection page:** inspect HTML DOM for:
     - `<div id="aixshop-webmcp-config" hidden data-shop-domain="<dev-store>.myshopify.com" data-api-base="https://..." ...>`
     - `<script id="aixshop-webmcp-script" src=".../aixshop-webmcp.js" defer></script>`
     - Confirm **zero visible layout shift** (`offsetHeight === 0` on hidden config div; no injected CSS styles).
   - **Real Product Page (`/products/<handle>`):** inspect both `aixshop-webmcp-config` / `aixshop-webmcp.js` in `<body>` AND `<script type="application/ld+json" id="aixshop-product-schema">` in `<head>` (if Structured Data embed is active).
2. Confirm browser DevTools Network & Console show **zero console errors**, **zero unhandled rejections**, zero Admin tokens (`shpat_`), and zero customer PII in DOM or requests.

### Step 6 — Real Chrome WebMCP Discovery Verification
*(Requires an interactive WebMCP-capable Chrome channel with `chrome://flags/#enable-webmcp-testing` enabled.)*
1. Confirm `typeof document.modelContext === 'object'` and `typeof document.modelContext.registerTool === 'function'`.
2. Trigger SPA/re-init check (`window.__webmcp` / inspector) and verify **exactly 4 tools** are registered with `annotations.readOnlyHint === true` and zero duplicate registrations:
   - `search_products`
   - `get_product_details`
   - `check_price_availability`
   - `compare_products`
3. Inspect each tool's registered `name`, `description`, `inputSchema`, `required` fields (`product_id` on `get_product_details` and `check_price_availability`; `product_ids` on `compare_products`), and `outputSchema`.

### Step 7 — Live WebMCP Tool Invocation & Data Verification
Invoke each tool through the Chrome WebMCP Inspector / Agent runtime and verify responses against Shopify Dev Store Admin:
1. **`search_products`** (`{ "query": "<active-product-keyword>" }`):
   - Returns HTTP `200`, only `active` products (no drafts), sanitized descriptions, valid canonical `product_url`, no unopted SKUs, and `total_matched`.
2. **`get_product_details`** (`{ "product_id": "<handle-or-id>" }`):
   - Returns variants, options (`color`, `size`), variant prices/availability, canonical URL, and respects merchant `allowSkuDisclosure` toggle (`false` by default).
3. **`check_price_availability`** (`{ "product_id": "<handle-or-id>", "variant_id": "<variant-id>" }`):
   - Returns `verification_status: "VERIFIED"`, exact `price`, `currency`, `availability`, `data_source: "aixshop_shopify_admin_sync"`, and `freshness` breakdown (`product_metadata`, `price`, `availability` all `"FRESH"` within 24h).
   - If offer price/inventory sync is missing or `> 24h`, confirm it returns `"NOT_VERIFIED"` and never exposes stale price masked by metadata edits.
4. **`compare_products`** (`{ "product_ids": ["<id1>", "<id2>"] }`):
   - Returns comparison matrix with explicit `comparison_limitations` when specs are missing or units/currencies differ.

### Step 8 — Error Handling, Kill-Switch & Cleanup Verification
1. **Invalid Input:** Invoke `get_product_details` with `{ "product_id": "bad/id!" }` -> returns `INVALID_INPUT` (`INVALID_PRODUCT_REF`) gracefully without page crash.
2. **Disallowed / Mutation Actions:** Confirm write/checkout tools (`add_to_cart`, `checkout`, `update_inventory`) do not exist, and `POST`/`PUT`/`DELETE` against `/api/webmcp/public/*` return HTTP `405 READ_ONLY_METHOD_REQUIRED`.
3. **Merchant Kill-Switch:** Toggle WebMCP **disabled** in AIXSHOP Settings -> live storefront public tool calls return HTTP `403 WEBMCP_DISABLED`. Re-enable after check.
4. **Unsupported Browser Fallback:** Open the same Dev Store URL in a standard browser without `document.modelContext` -> storefront loads normally with zero console errors or unhandled promise rejections.
5. **Lifecycle Cleanup:** Navigate away / fire `pagehide` -> verify `AbortController` + `unregisterTool()` clean up active tools, and post-cleanup invocations reject cleanly.
6. **App Embed Deactivation Cleanup:** Toggle **AIXSHOP WebMCP Storefront Tools** **OFF** in Theme Editor, click **Save**, and reload `/products/<handle>` to confirm `aixshop-webmcp-config` and `aixshop-webmcp.js` are cleanly removed.
