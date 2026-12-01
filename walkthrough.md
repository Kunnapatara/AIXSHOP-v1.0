# Security Summary

**Reviewed Files**: 35
**Issues Resolved**: 6

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Browser Security Headers | `src/server/app.ts` | 71 | API and SPA responses lacked an explicit `Content-Security-Policy` header and cross-origin opener protections alongside existing framing/mime headers. | Medium | Fixed | Added production-strict and dev-compatible `Content-Security-Policy`, `Cross-Origin-Opener-Policy`, `X-Permitted-Cross-Domain-Policies`, and conditional HSTS headers in global middleware. |
| Raw Body Preservation for Compliance Webhooks | `src/server/app.ts` | 165 | Dedicated Shopify GDPR compliance endpoints needed unparsed raw request bytes before JSON parsing so HMAC signatures validate against exact wire bytes. | High | Fixed | Added `/api/shopify/webhooks/customers/data_request`, `/api/shopify/webhooks/customers/redact`, and `/api/shopify/webhooks/shop/redact` to `RAW_WEBHOOK_PATHS` to preserve exact `rawBody` buffers. |
| Mandatory GDPR Compliance Webhooks & Redaction | `src/server/shopify/webhookService.ts` | 906 | Compliance topics lacked dedicated HMAC-verified handlers, idempotent audit records, and automatic shop data redaction post-uninstall. | High | Fixed | Implemented `processShopifyComplianceWebhook` and `redactShopifyShopData` across Postgres and in-memory repositories, delegating compliance topics prior to active-connection lookup. |
| Shopify Callback Array HMAC Canonicalization | `src/server/shopify/oauthService.ts` | 121 | Multi-value query parameters in Shopify OAuth callbacks were coerced directly as strings rather than Shopify's array bracket canonical format. | Medium | Fixed | Updated `formatShopifyHmacParamValue` to format array parameters consistently before constant-time HMAC SHA-256 verification. |
| Account Email Verification Lifecycle | `src/server/routes/authRoutes.ts` | 431 | Newly registered users had no single-use account verification token lifecycle or rate-limited verification/resend endpoints. | Medium | Fixed | Added hashed single-use `email_verification_tokens`, `POST /api/auth/verify-email`, `POST /api/auth/resend-verification`, non-blocking registration verification emails, and optional `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING` enforcement. |
| Shopify Token Reauthorization & Remote Disconnect | `src/server/shopify/oauthService.ts` | 416 | Failed offline token refreshes did not alert merchants cleanly once per transition, and disconnect did not attempt remote webhook and permission cleanup. | Medium | Fixed | Added `notifyShopifyReauthRequired` (ops alert + single merchant email notification) and best-effort remote webhook subscription deletion + Admin API permission revocation on disconnect. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| API Keys & Credentials | `src/server/config/productionConfig.ts` | Production validation fails closed if secrets, Stripe keys, Shopify secrets, SMTP credentials, or encryption keys are missing or use placeholders; credentials are encrypted at rest and never returned in client responses. |
| Database Queries & Migration Integrity | `src/server/db/postgresRepository.ts` | Uses parameterized `$1..$N` SQL queries across all compliance redaction, email verification, webhook lease claim, and catalog operations inside transactional boundaries. |
| Session & Role Access Control | `src/server/middleware/auth.ts` | Authenticates via hashed HttpOnly `aixshop_session` cookies or Bearer tokens (never trusting the client hint cookie), enforces CSRF protection headers on cookie mutations, and gates admin/owner endpoints by role. |
| Billing Webhook & Checkout Security | `src/server/routes/billingRoutes.ts` | Verifies Stripe webhook signatures against raw bytes before processing idempotent subscription transitions and derives plan pricing authoritatively on the server. |
| Dependency Security | `bun.lock` | Audited 279 locked dependencies via `bun audit --audit-level=high` with 0 vulnerabilities found. |

## PoC Verification

### 1. Shopify GDPR Webhook Raw-Body HMAC Verification & Post-Uninstall Shop Redaction

#### Summary
| Field | Value |
|---|---|
| Issue Type | Webhook Authenticity & Post-Uninstall Tenant Data Redaction |
| Impact | High |
| Affected File | `src/server/shopify/webhookService.ts:906` |
| Test Scenario | `POST /api/shopify/webhooks/shop/redact` with an invalid or missing `X-Shopify-Hmac-Sha256` header, followed by a validly signed request after app uninstall/disconnect. |

#### How It Was Fixed
Compliance webhook routes are registered in `RAW_WEBHOOK_PATHS` (`src/server/app.ts:168-170`) so Express captures exact wire bytes prior to JSON parsing. `processShopifyComplianceWebhook` (`src/server/shopify/webhookService.ts:906-1039`) verifies the HMAC SHA-256 header in constant time against `SHOPIFY_API_SECRET` before inspecting the payload or looking up shop records, then purges encrypted tokens, OAuth states, and provenance rows via `redactShopifyShopData`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request reaches `app.use` raw-body matcher at `src/server/app.ts:173-183` | Exact request bytes saved on `req.rawBody` without mutation |
| 2 | Handler at `src/server/routes/shopifyRoutes.ts:567-575` calls `processShopifyComplianceWebhook` | Control enters verified webhook service |
| 3 | Signature check at `src/server/shopify/webhookService.ts:917-935` validates `X-Shopify-Hmac-Sha256` | Invalid or missing HMAC rejected with HTTP `401`; valid request proceeds |
| 4 | `shop/redact` branch (`src/server/shopify/webhookService.ts:1000`) invokes `repo.redactShopifyShopData(shop)` inside SQL transaction (`src/server/db/postgresRepository.ts:4358`) and records idempotent event | Encrypted tokens cleared, OAuth states removed, provenance deleted, HTTP `200` returned |

#### Conclusion
**Fix Verified** - Forged GDPR compliance requests are blocked at HTTP `401` before payload parsing, and authentic `shop/redact` deliveries cleanly redact shop credentials and provenance even after disconnect.

### 2. Single-Use Email Verification Token Replay & Billing Gate Check

#### Summary
| Field | Value |
|---|---|
| Issue Type | Verification Token Replay & Unverified Checkout Bypass |
| Impact | Medium |
| Affected File | `src/server/routes/authRoutes.ts:431` |
| Test Scenario | Replaying a consumed token on `POST /api/auth/verify-email` and calling `POST /api/billing/checkout-session` with `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING=true` while unverified. |

#### How It Was Fixed
Verification tokens are generated with 32 cryptographic random bytes, stored only as SHA-256 hashes in `email_verification_tokens` (`src/server/db/migrations/021_email_verification_and_compliance_events.sql:7-15`), and atomically consumed once via `consumeEmailVerificationToken` (`src/server/db/postgresRepository.ts:5211`). Billing checkout routes enforce `req.user?.emailVerified` when `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING=true` (`src/server/routes/billingRoutes.ts:86-94`).

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Unverified user sends `POST /api/billing/checkout-session` | Enters `billingRoutes.ts:81` after `requireAuth` and `requireRole` |
| 2 | Guard at `src/server/routes/billingRoutes.ts:86-94` checks `REQUIRE_EMAIL_VERIFICATION_FOR_BILLING === 'true' && !req.user?.emailVerified` | Rejected with HTTP `403` (`EMAIL_VERIFICATION_REQUIRED`) |
| 3 | User submits valid token to `POST /api/auth/verify-email` (`authRoutes.ts:431`) | Hashes token, marks `used_at` and `users.email_verified_at` atomically, returns `200` |
| 4 | Attacker replays the same token to `POST /api/auth/verify-email` | Atomic update finds `used_at IS NOT NULL`, returns `null` -> HTTP `400` (`INVALID_VERIFICATION_TOKEN`) |

#### Conclusion
**Fix Verified** - Email verification tokens cannot be replayed after first use, and billing checkout rejects unverified accounts when strict email verification is enabled.
