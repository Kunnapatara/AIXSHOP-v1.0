import { isIP } from 'node:net';
import { Request } from 'express';
import { getPostgresPoolConfig } from '../db/index';
import { getEncryptionKey } from '../security/encryption';
import { validateStripePriceConfiguration } from '../billing/providerAdapter';
import { validateSmtpConfig } from '../services/emailService';

export type StripeTargetEnvironment = 'staging' | 'production' | 'development' | 'test';

export interface StripePreflightStatus {
  billing_enabled: boolean;
  stripe_test_key_valid: boolean;
  stripe_live_key_detected: boolean;
  stripe_webhook_secret_valid: boolean;
  stripe_price_configuration_valid: boolean;
  stripe_environment_compatible: boolean;
}

export interface StripeEnvironmentValidationResult extends StripePreflightStatus {
  valid: boolean;
  environment: StripeTargetEnvironment;
  missingOrInvalid: string[];
}

export interface ProductionConfigValidationResult {
  valid: boolean;
  environment: string;
  targetEnvironment: StripeTargetEnvironment;
  missingOrInvalid: string[];
  stripePreflight: StripeEnvironmentValidationResult;
  checks: {
    postgresConfigured: boolean;
    appUrlValid: boolean;
    encryptionKeyValid: boolean;
    billingConfigValid: boolean;
    stripePriceIdsValid: boolean;
    smtpConfigValid: boolean;
    shopifyConfigValid: boolean;
    trustProxyValid: boolean;
    devOverridesDisabled: boolean;
    rateLimitPolicyValid: boolean;
  };
}

export type AuthRateLimitFailureMode = 'fail_closed' | 'fallback_local';

/**
 * Resolves the explicit failure policy for shared authentication rate limiting.
 * - Default in production (`NODE_ENV=production`): 'fail_closed' (HTTP 503 on shared store outage).
 * - Default in development/test: 'fallback_local' (bounded in-memory fallback).
 * - Can be explicitly overridden with `AUTH_RATE_LIMIT_FAILURE_MODE=fail_closed|fallback_local`.
 */
export function resolveAuthRateLimitFailurePolicy(
  env = process.env.NODE_ENV,
  configuredMode = process.env.AUTH_RATE_LIMIT_FAILURE_MODE
): {
  valid: boolean;
  mode: AuthRateLimitFailureMode;
  failClosedOnStorageError: boolean;
  explicitOverride: boolean;
  error?: string;
} {
  const isProd = env === 'production';
  const raw = configuredMode?.trim().toLowerCase();

  if (!raw) {
    return {
      valid: true,
      mode: isProd ? 'fail_closed' : 'fallback_local',
      failClosedOnStorageError: isProd,
      explicitOverride: false,
    };
  }

  if (raw === 'fail_closed') {
    return {
      valid: true,
      mode: 'fail_closed',
      failClosedOnStorageError: true,
      explicitOverride: true,
    };
  }

  if (raw === 'fallback_local') {
    return {
      valid: true,
      mode: 'fallback_local',
      failClosedOnStorageError: false,
      explicitOverride: true,
    };
  }

  return {
    valid: false,
    mode: isProd ? 'fail_closed' : 'fallback_local',
    failClosedOnStorageError: isProd,
    explicitOverride: false,
    error: `Unsupported AUTH_RATE_LIMIT_FAILURE_MODE setting "${configuredMode}". Expected "fail_closed" or "fallback_local".`,
  };
}

const KNOWN_PLACEHOLDER_URLS = new Set(['MY_APP_URL', 'http://localhost:3000', 'https://example.com']);

function expandIpv6Hextets(rawAddr: string): number[] | null {
  const zoneIdx = rawAddr.indexOf('%');
  let addr = (zoneIdx >= 0 ? rawAddr.slice(0, zoneIdx) : rawAddr).toLowerCase();
  if (!addr) return null;

  // Handle dotted IPv4-embedded suffix (e.g. ::ffff:127.0.0.1 or ::127.0.0.1)
  const lastColon = addr.lastIndexOf(':');
  let ipv4TailHextets: number[] | null = null;
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const ipv4Part = addr.slice(lastColon + 1);
    if (isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map(Number);
    ipv4TailHextets = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    const prefix = addr.slice(0, lastColon);
    addr = prefix.endsWith(':') ? `${prefix}:` : prefix;
  }

  const dblParts = addr.split('::');
  if (dblParts.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  let hextets: number[];
  if (dblParts.length === 2) {
    const left = parseGroups(dblParts[0]);
    const right = parseGroups(dblParts[1]);
    if (!left || !right) return null;
    const tailLen = ipv4TailHextets ? ipv4TailHextets.length : 0;
    const missing = 8 - (left.length + right.length + tailLen);
    if (missing < 1) return null;
    hextets = [
      ...left,
      ...new Array<number>(missing).fill(0),
      ...right,
      ...(ipv4TailHextets || []),
    ];
  } else {
    const groups = parseGroups(addr);
    if (!groups) return null;
    hextets = [...groups, ...(ipv4TailHextets || [])];
  }

  return hextets.length === 8 ? hextets : null;
}

/**
 * Returns true if the parsed URL hostname resolves to a loopback or local-only address:
 * - localhost, localhost., *.localhost, localhost.localdomain
 * - IPv4 loopback (127.0.0.0/8) or unspecified 0.0.0.0/8
 * - IPv6 loopback ([::1], [0:0:0:0:0:0:0:1], [::0:1], uppercase) or unspecified ([::])
 * - IPv4-mapped / IPv4-compatible IPv6 loopback ([::ffff:127.0.0.1], [::ffff:7f00:1], [::127.0.0.1])
 */
export function isLoopbackOrLocalHostname(rawHostname: string): boolean {
  if (!rawHostname || typeof rawHostname !== 'string') {
    return false;
  }

  const trimmed = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!trimmed) return false;

  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']')
      ? trimmed.slice(1, -1)
      : trimmed;

  const zoneIdx = unbracketed.indexOf('%');
  const host = zoneIdx >= 0 ? unbracketed.slice(0, zoneIdx) : unbracketed;
  if (!host) return false;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'localhost.localdomain'
  ) {
    return true;
  }

  const ipVer = isIP(host);
  if (ipVer === 4) {
    const firstOctet = Number(host.split('.')[0]);
    return firstOctet === 127 || firstOctet === 0;
  }

  if (ipVer === 6) {
    const h = expandIpv6Hextets(host);
    if (!h) return true; // Fail closed on unparseable IPv6 literal

    const first6Zero =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;

    // :: (0:0:0:0:0:0:0:0) or ::1 (0:0:0:0:0:0:0:1)
    if (first6Zero && h[6] === 0 && (h[7] === 0 || h[7] === 1)) {
      return true;
    }

    // IPv4-mapped (::ffff:w.x.y.z) or IPv4-compatible (::w.x.y.z)
    const isMappedPrefix =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 &&
      (h[5] === 0xffff || h[5] === 0);
    if (isMappedPrefix) {
      const topOctet = h[6] >> 8;
      if (topOctet === 127 || (h[6] === 0 && h[7] === 0)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Validates and normalizes an application base URL.
 * In production, enforces HTTPS, no embedded credentials, no query/hash, and rejects dev/loopback hosts.
 */
export function validateProductionAppUrl(
  rawUrl: string | undefined,
  options: { allowHttpLocal?: boolean; varName?: string } = {}
): { valid: boolean; normalizedUrl?: string; origin?: string; error?: string } {
  const varName = options.varName || 'APP_URL';
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, error: `${varName} is not configured.` };
  }

  const trimmed = rawUrl.trim();
  if (KNOWN_PLACEHOLDER_URLS.has(trimmed)) {
    return { valid: false, error: `${varName} uses placeholder/local value "${trimmed}".` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: `${varName} is not a valid URL.` };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: `${varName} must not contain credentials.` };
  }

  if (parsed.search || parsed.hash) {
    return { valid: false, error: `${varName} must not contain query parameters or fragments.` };
  }

  const isLocalHost = isLoopbackOrLocalHostname(parsed.hostname);
  if (!options.allowHttpLocal) {
    if (parsed.protocol !== 'https:') {
      return { valid: false, error: `${varName} must use https:// in production.` };
    }
    if (isLocalHost) {
      return { valid: false, error: `${varName} must not point to localhost or loopback addresses in production.` };
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, error: `${varName} must use http:// or https://.` };
  }

  const normalizedUrl = `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
  return { valid: true, normalizedUrl, origin: parsed.origin };
}

export interface ShopifyUrlConfigResult {
  valid: boolean;
  appUrl: string;
  redirectUri: string;
  webhookUrl: string;
  error?: string;
}

function validateShopifyEndpointOverride(
  rawUrl: string,
  varName: string,
  trustedBaseUrl: string,
  isProd: boolean
): { valid: boolean; normalizedUrl?: string; error?: string } {
  const trimmed = rawUrl.trim();
  if (KNOWN_PLACEHOLDER_URLS.has(trimmed)) {
    return { valid: false, error: `${varName} uses placeholder/local value "${trimmed}".` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: `${varName} is not a valid URL.` };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: `${varName} must not contain credentials.` };
  }

  if (parsed.hash) {
    return { valid: false, error: `${varName} must not contain fragments.` };
  }

  const isLocalHost = isLoopbackOrLocalHostname(parsed.hostname);
  if (isProd) {
    if (parsed.protocol !== 'https:') {
      return { valid: false, error: `${varName} must use https:// in production.` };
    }
    if (isLocalHost) {
      return { valid: false, error: `${varName} must not point to localhost or loopback addresses in production.` };
    }
    const allowedOrigins = getAllowedRedirectOrigins(trustedBaseUrl);
    if (!allowedOrigins.has(parsed.origin)) {
      return { valid: false, error: `${varName} origin (${parsed.origin}) does not match trusted app origin (${new URL(trustedBaseUrl).origin}).` };
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, error: `${varName} must use http:// or https://.` };
  }

  return { valid: true, normalizedUrl: parsed.toString() };
}

/**
 * Validates and resolves Shopify OAuth & webhook URLs from environment variables.
 * - Precedence: SHOPIFY_APP_URL > APP_URL (> http://localhost:3000 in development/test only).
 * - In production (NODE_ENV=production): strictly requires valid HTTPS non-localhost URLs,
 *   never falls back to localhost, and never uses request Host/X-Forwarded-* headers.
 */
export function validateShopifyUrlConfig(): ShopifyUrlConfigResult {
  const isProd = process.env.NODE_ENV === 'production';
  const rawShopifyAppUrl = process.env.SHOPIFY_APP_URL?.trim() || '';
  const rawAppUrl = process.env.APP_URL?.trim() || '';
  const rawRedirectUri = process.env.SHOPIFY_REDIRECT_URI?.trim() || '';
  const rawWebhookUrl = process.env.SHOPIFY_WEBHOOK_URL?.trim() || '';

  let appUrl = '';

  if (isProd) {
    const candidate = rawShopifyAppUrl || rawAppUrl;
    const sourceVar = rawShopifyAppUrl ? 'SHOPIFY_APP_URL' : (rawAppUrl ? 'APP_URL' : 'SHOPIFY_APP_URL (or APP_URL)');
    const baseCheck = validateProductionAppUrl(candidate, { allowHttpLocal: false, varName: sourceVar });
    if (!baseCheck.valid || !baseCheck.normalizedUrl) {
      return {
        valid: false,
        appUrl: '',
        redirectUri: '',
        webhookUrl: '',
        error: baseCheck.error || 'Trusted production Shopify app URL is not configured.',
      };
    }
    appUrl = baseCheck.normalizedUrl;
  } else {
    if (rawShopifyAppUrl && rawShopifyAppUrl !== 'MY_APP_URL') {
      const devCheck = validateProductionAppUrl(rawShopifyAppUrl, { allowHttpLocal: true, varName: 'SHOPIFY_APP_URL' });
      if (!devCheck.valid || !devCheck.normalizedUrl) {
        return {
          valid: false,
          appUrl: '',
          redirectUri: '',
          webhookUrl: '',
          error: devCheck.error || 'SHOPIFY_APP_URL is invalid.',
        };
      }
      appUrl = devCheck.normalizedUrl;
    } else if (rawAppUrl && rawAppUrl !== 'MY_APP_URL') {
      const devAppCheck = validateProductionAppUrl(rawAppUrl, { allowHttpLocal: true, varName: 'APP_URL' });
      if (devAppCheck.valid && devAppCheck.normalizedUrl) {
        appUrl = devAppCheck.normalizedUrl;
      } else {
        appUrl = 'http://localhost:3000';
      }
    } else {
      appUrl = 'http://localhost:3000';
    }
  }

  let redirectUri = `${appUrl}/api/shopify/callback`;
  if (rawRedirectUri) {
    const redirectCheck = validateShopifyEndpointOverride(rawRedirectUri, 'SHOPIFY_REDIRECT_URI', appUrl, isProd);
    if (!redirectCheck.valid || !redirectCheck.normalizedUrl) {
      return {
        valid: false,
        appUrl,
        redirectUri: '',
        webhookUrl: '',
        error: redirectCheck.error,
      };
    }
    redirectUri = redirectCheck.normalizedUrl;
  }

  let webhookUrl = `${appUrl}/api/shopify/webhooks`;
  if (rawWebhookUrl) {
    const webhookCheck = validateShopifyEndpointOverride(rawWebhookUrl, 'SHOPIFY_WEBHOOK_URL', appUrl, isProd);
    if (!webhookCheck.valid || !webhookCheck.normalizedUrl) {
      return {
        valid: false,
        appUrl,
        redirectUri,
        webhookUrl: '',
        error: webhookCheck.error,
      };
    }
    webhookUrl = webhookCheck.normalizedUrl;
  }

  return { valid: true, appUrl, redirectUri, webhookUrl };
}

/**
 * Returns trusted Shopify OAuth & webhook URLs or throws an explicit configuration error.
 */
export function getTrustedShopifyUrls(): { appUrl: string; redirectUri: string; webhookUrl: string } {
  const result = validateShopifyUrlConfig();
  if (!result.valid) {
    const err: any = new Error(
      `[AIXSHOP Shopify Config] Trusted Shopify URL configuration invalid: ${result.error}`
    );
    err.statusCode = 500;
    err.code = process.env.NODE_ENV === 'production' ? 'INVALID_PRODUCTION_SHOPIFY_URL' : 'INVALID_SHOPIFY_URL';
    throw err;
  }
  return {
    appUrl: result.appUrl,
    redirectUri: result.redirectUri,
    webhookUrl: result.webhookUrl,
  };
}

/**
 * Parses explicit comma-separated ALLOWED_APP_ORIGINS whitelist.
 */
export function getAllowedRedirectOrigins(baseUrl: string): Set<string> {
  const allowed = new Set<string>();
  const isProd = process.env.NODE_ENV === 'production';
  try {
    const parsedBase = new URL(baseUrl);
    if (
      !isProd ||
      (parsedBase.protocol === 'https:' &&
        !parsedBase.username &&
        !parsedBase.password &&
        !isLoopbackOrLocalHostname(parsedBase.hostname))
    ) {
      allowed.add(parsedBase.origin);
    }
  } catch {
    // ignore
  }

  const extra = process.env.ALLOWED_APP_ORIGINS || '';
  if (extra.trim()) {
    for (const part of extra.split(',')) {
      const candidate = part.trim();
      if (!candidate) continue;
      try {
        const parsed = new URL(candidate);
        if (parsed.username || parsed.password) {
          continue;
        }
        if (
          isProd &&
          (parsed.protocol !== 'https:' || isLoopbackOrLocalHostname(parsed.hostname))
        ) {
          continue;
        }
        allowed.add(parsed.origin);
      } catch {
        // ignore invalid entries
      }
    }
  }
  return allowed;
}

/**
 * Derives trusted base URL for checkout / portal / OAuth redirects.
 * - Production: strictly requires valid HTTPS APP_URL; NEVER inspects Host or X-Forwarded-* headers.
 * - Non-production: uses valid APP_URL if set, or safely falls back to sanitized local host.
 */
export function getTrustedBaseUrl(req?: Pick<Request, 'headers' | 'protocol'>): string {
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    const check = validateProductionAppUrl(process.env.APP_URL, { allowHttpLocal: false });
    if (!check.valid || !check.normalizedUrl) {
      const err: any = new Error(`Trusted production APP_URL configuration invalid: ${check.error}`);
      err.statusCode = 500;
      err.code = 'INVALID_PRODUCTION_APP_URL';
      throw err;
    }
    return check.normalizedUrl;
  }

  if (process.env.APP_URL && process.env.APP_URL.trim() && process.env.APP_URL.trim() !== 'MY_APP_URL') {
    const devCheck = validateProductionAppUrl(process.env.APP_URL, { allowHttpLocal: true });
    if (devCheck.valid && devCheck.normalizedUrl) {
      return devCheck.normalizedUrl;
    }
  }

  const rawHost = String(req?.headers?.host || 'localhost:3000').trim();
  const safeHost = /^([a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(:\d{1,5})?$/.test(rawHost)
    ? rawHost
    : 'localhost:3000';
  const rawProto = String(req?.headers?.['x-forwarded-proto'] || req?.protocol || 'http').split(',')[0].trim().toLowerCase();
  const protocol = rawProto === 'https' ? 'https' : 'http';
  return `${protocol}://${safeHost}`;
}

/**
 * Resolves client-supplied redirect URL against trusted base URL and optional origin allowlist.
 * Rejects protocol-relative redirects (e.g. //evil.com), backslashes, and cross-origin hosts.
 */
export function resolveTrustedRedirectUrl(
  baseUrl: string,
  clientUrl: string | undefined,
  defaultPath: string
): string {
  const fallback = `${baseUrl}${defaultPath}`;
  if (!clientUrl || typeof clientUrl !== 'string') {
    return fallback;
  }

  const trimmed = clientUrl.trim();
  if (!trimmed || /[\r\n\0\\]/.test(trimmed)) {
    return fallback;
  }

  const isProd = process.env.NODE_ENV === 'production';

  // Reject protocol-relative paths like //evil.com
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      return fallback;
    }
    try {
      const resolved = new URL(trimmed, baseUrl);
      if (resolved.origin === new URL(baseUrl).origin) {
        if (isProd && (resolved.protocol !== 'https:' || isLoopbackOrLocalHostname(resolved.hostname))) {
          return fallback;
        }
        return resolved.toString();
      }
    } catch {
      return fallback;
    }
    return fallback;
  }

  try {
    const parsedClient = new URL(trimmed);
    const allowedOrigins = getAllowedRedirectOrigins(baseUrl);
    if (
      isProd &&
      (parsedClient.protocol !== 'https:' || isLoopbackOrLocalHostname(parsedClient.hostname))
    ) {
      return fallback;
    }
    if (allowedOrigins.has(parsedClient.origin)) {
      return parsedClient.toString();
    }
  } catch {
    return fallback;
  }

  return fallback;
}

/**
 * Parses explicit Express trust proxy configuration from environment.
 */
export function parseTrustProxySetting(raw = process.env.TRUST_PROXY, env = process.env.NODE_ENV): {
  valid: boolean;
  value: boolean | number | string;
  error?: string;
} {
  if (raw === undefined || raw.trim() === '') {
    // Explicit default: trust 1 reverse-proxy hop in production (Cloud Run / LB), disabled in local dev
    return { valid: true, value: env === 'production' ? 1 : false };
  }

  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'false' || trimmed === '0') {
    return { valid: true, value: false };
  }
  if (trimmed === 'true') {
    // Bare 'true' trusts all proxies which permits IP spoofing unless intentionally isolated; warn/reject in prod
    if (env === 'production') {
      return { valid: false, value: 1, error: 'TRUST_PROXY="true" trusts arbitrary proxy chains; specify an explicit hop count (e.g. "1") or CIDR subnet.' };
    }
    return { valid: true, value: true };
  }
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (hops >= 0 && hops <= 10) {
      return { valid: true, value: hops };
    }
    return { valid: false, value: 1, error: 'TRUST_PROXY hop count must be between 0 and 10.' };
  }
  if (['loopback', 'linklocal', 'uniquelocal'].includes(trimmed)) {
    return { valid: true, value: trimmed };
  }

  return { valid: false, value: 1, error: `Unsupported TRUST_PROXY setting "${raw}".` };
}

const STRIPE_LIVE_PREFIX_RE = /^(?:sk|rk)_live_/i;
const STRIPE_TEST_PREFIX_RE = /^(?:sk|rk)_test_/i;
const STRIPE_TEST_KEY_FORMAT_RE = /^(?:sk|rk)_test_[A-Za-z0-9_]{8,}$/;
const STRIPE_LIVE_KEY_FORMAT_RE = /^(?:sk|rk)_live_[A-Za-z0-9_]{8,}$/;
const STRIPE_WEBHOOK_FORMAT_RE = /^whsec_[A-Za-z0-9_]{8,}$/;
const STRIPE_KEY_PLACEHOLDER_RE =
  /(placeholder|your_stripe|your_secret|your_key|replace_me|replace_with|changeme|todo|<|>|^(?:sk|rk)_(?:test|live)_[x0]+$)/i;
const STRIPE_WEBHOOK_PLACEHOLDER_RE =
  /(placeholder|your_webhook|your_signing|replace_me|replace_with|changeme|todo|<|>|^whsec_[x0]+$)/i;

export function validateStripeSecretKeyFormat(raw: string | undefined): {
  valid: boolean;
  mode: 'test' | 'live' | 'invalid' | 'missing';
  liveDetected: boolean;
  reason?: string;
} {
  if (typeof raw !== 'string') {
    return { valid: false, mode: 'missing', liveDetected: false, reason: 'missing' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, mode: 'missing', liveDetected: false, reason: 'missing' };
  }
  const liveDetected = STRIPE_LIVE_PREFIX_RE.test(trimmed);
  const testPrefix = STRIPE_TEST_PREFIX_RE.test(trimmed);

  if (raw !== trimmed || /[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    return {
      valid: false,
      mode: liveDetected ? 'live' : testPrefix ? 'test' : 'invalid',
      liveDetected,
      reason: 'malformed_whitespace',
    };
  }
  if (trimmed.startsWith('whsec_')) {
    return { valid: false, mode: 'invalid', liveDetected: false, reason: 'wrong_key_type_webhook_secret' };
  }
  if (/^pk_(?:test|live)_/i.test(trimmed)) {
    return { valid: false, mode: 'invalid', liveDetected: false, reason: 'wrong_key_type_publishable' };
  }
  if (STRIPE_KEY_PLACEHOLDER_RE.test(trimmed)) {
    return {
      valid: false,
      mode: liveDetected ? 'live' : testPrefix ? 'test' : 'invalid',
      liveDetected,
      reason: 'placeholder_value',
    };
  }
  if (STRIPE_LIVE_KEY_FORMAT_RE.test(trimmed)) {
    return { valid: true, mode: 'live', liveDetected: true };
  }
  if (STRIPE_TEST_KEY_FORMAT_RE.test(trimmed)) {
    return { valid: true, mode: 'test', liveDetected: false };
  }
  return {
    valid: false,
    mode: liveDetected ? 'live' : testPrefix ? 'test' : 'invalid',
    liveDetected,
    reason: 'invalid_format',
  };
}

export function validateStripeWebhookSecretFormat(raw: string | undefined): {
  valid: boolean;
  reason?: string;
} {
  if (typeof raw !== 'string') {
    return { valid: false, reason: 'missing' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, reason: 'missing' };
  }
  if (raw !== trimmed || /[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    return { valid: false, reason: 'malformed_whitespace' };
  }
  if (/^(?:sk|rk|pk)_(?:test|live)_/i.test(trimmed)) {
    return { valid: false, reason: 'wrong_key_type_api_key' };
  }
  if (STRIPE_WEBHOOK_PLACEHOLDER_RE.test(trimmed)) {
    return { valid: false, reason: 'placeholder_value' };
  }
  if (!STRIPE_WEBHOOK_FORMAT_RE.test(trimmed)) {
    return { valid: false, reason: 'invalid_format' };
  }
  return { valid: true };
}

function normalizeStripeTargetEnvironment(
  raw: string | undefined
): 'staging' | 'production' | undefined {
  const normalized = (raw || '').trim().toLowerCase();
  if (normalized === 'staging') return 'staging';
  if (normalized === 'production') return 'production';
  return undefined;
}

function formatKeyRejectionReason(reason: string | undefined): string {
  switch (reason) {
    case 'malformed_whitespace':
      return 'contains unexpected whitespace or control characters';
    case 'wrong_key_type_webhook_secret':
      return 'received a webhook signing secret (`whsec_`) instead of a Stripe secret key';
    case 'wrong_key_type_publishable':
      return 'received a publishable key (`pk_`) instead of a Stripe secret key';
    case 'placeholder_value':
      return 'uses a placeholder value which is rejected';
    case 'invalid_format':
      return 'malformed Stripe secret key format';
    default:
      return 'missing';
  }
}

function formatWebhookRejectionReason(reason: string | undefined): string {
  switch (reason) {
    case 'malformed_whitespace':
      return 'contains unexpected whitespace or control characters';
    case 'wrong_key_type_api_key':
      return 'received a Stripe API key instead of a webhook signing secret (`whsec_...`)';
    case 'placeholder_value':
      return 'uses a placeholder value which is rejected';
    case 'invalid_format':
      return 'must match `whsec_...` format';
    default:
      return 'missing';
  }
}

export function validateStripeConfigurationForEnvironment(
  options: {
    environment?: StripeTargetEnvironment;
    billingEnabled?: boolean;
    billingProvider?: string;
    stripeSecretKey?: string;
    stripeWebhookSecret?: string;
    priceMap?: Record<string, string>;
  } = {}
): StripeEnvironmentValidationResult {
  const rawNodeEnv = process.env.NODE_ENV || 'development';
  const envFromDeployVar = normalizeStripeTargetEnvironment(
    process.env.DEPLOYMENT_ENV || process.env.APP_ENV
  );
  const environment: StripeTargetEnvironment =
    options.environment ||
    envFromDeployVar ||
    (rawNodeEnv === 'production'
      ? 'production'
      : rawNodeEnv === 'test'
      ? 'test'
      : 'development');

  const rawProvider = (
    options.billingProvider ??
    process.env.BILLING_PROVIDER ??
    ''
  )
    .trim()
    .toLowerCase();
  const rawBillingEnabledFlag = (process.env.BILLING_ENABLED ?? '')
    .trim()
    .toLowerCase();
  const billingExplicitlyDisabled =
    options.billingEnabled === false ||
    rawBillingEnabledFlag === 'false' ||
    rawProvider === 'disabled' ||
    rawProvider === 'none' ||
    rawProvider === 'off';
  const billing_enabled = !billingExplicitlyDisabled;

  const rawSecretKey = options.stripeSecretKey ?? process.env.STRIPE_SECRET_KEY;
  const rawWebhookSecret =
    options.stripeWebhookSecret ?? process.env.STRIPE_WEBHOOK_SECRET;

  const keyCheck = validateStripeSecretKeyFormat(rawSecretKey);
  const webhookCheck = validateStripeWebhookSecretFormat(rawWebhookSecret);
  const priceCheck = validateStripePriceConfiguration(options.priceMap);

  const stripe_live_key_detected = keyCheck.liveDetected;
  const stripe_test_key_valid = keyCheck.valid && keyCheck.mode === 'test' && !stripe_live_key_detected;
  const stripeLiveKeyValid = keyCheck.valid && keyCheck.mode === 'live';
  const stripe_webhook_secret_valid = webhookCheck.valid;
  const stripe_price_configuration_valid = priceCheck.valid;

  const missingOrInvalid: string[] = [];

  if (environment === 'staging') {
    if (stripe_live_key_detected) {
      missingOrInvalid.push(
        'STRIPE_SECRET_KEY uses a live Stripe key (`sk_live_` / `rk_live_`), which is forbidden in staging'
      );
    }

    if (!billing_enabled) {
      // Billing explicitly disabled in staging: do NOT require fake/empty Stripe keys or prices,
      // but still fail if a live key or malformed non-empty key was left configured.
      if (!stripe_live_key_detected && rawSecretKey && rawSecretKey.trim() && !keyCheck.valid) {
        missingOrInvalid.push(
          `STRIPE_SECRET_KEY (${formatKeyRejectionReason(keyCheck.reason)})`
        );
      }
      if (rawWebhookSecret && rawWebhookSecret.trim() && !webhookCheck.valid) {
        missingOrInvalid.push(
          `STRIPE_WEBHOOK_SECRET (${formatWebhookRejectionReason(webhookCheck.reason)})`
        );
      }
      const stripe_environment_compatible = missingOrInvalid.length === 0;
      return {
        valid: stripe_environment_compatible,
        environment,
        billing_enabled,
        stripe_test_key_valid,
        stripe_live_key_detected,
        stripe_webhook_secret_valid,
        stripe_price_configuration_valid,
        stripe_environment_compatible,
        missingOrInvalid,
      };
    }

    if (rawProvider === 'sandbox') {
      missingOrInvalid.push(
        'BILLING_PROVIDER (sandbox prohibited when Stripe billing is enabled in staging preflight)'
      );
    }

    if (!stripe_test_key_valid && !stripe_live_key_detected) {
      if (keyCheck.reason === 'missing') {
        missingOrInvalid.push('STRIPE_SECRET_KEY (sk_test_... required for staging)');
      } else {
        missingOrInvalid.push(
          `STRIPE_SECRET_KEY (${formatKeyRejectionReason(keyCheck.reason)}; sk_test_... required for staging)`
        );
      }
    }

    if (!stripe_webhook_secret_valid) {
      missingOrInvalid.push(
        `STRIPE_WEBHOOK_SECRET (${formatWebhookRejectionReason(webhookCheck.reason)})`
      );
    }

    if (!stripe_price_configuration_valid) {
      for (const item of priceCheck.missingOrInvalid) {
        if (!missingOrInvalid.includes(item)) {
          missingOrInvalid.push(item);
        }
      }
    }

    const stripe_environment_compatible =
      missingOrInvalid.length === 0 &&
      !stripe_live_key_detected &&
      stripe_test_key_valid &&
      stripe_webhook_secret_valid &&
      stripe_price_configuration_valid;

    return {
      valid: stripe_environment_compatible,
      environment,
      billing_enabled,
      stripe_test_key_valid,
      stripe_live_key_detected,
      stripe_webhook_secret_valid,
      stripe_price_configuration_valid,
      stripe_environment_compatible,
      missingOrInvalid,
    };
  }

  if (environment === 'production') {
    if (!billing_enabled) {
      missingOrInvalid.push('BILLING_ENABLED / BILLING_PROVIDER (disabling billing is prohibited in production)');
    }
    if (rawProvider === 'sandbox') {
      missingOrInvalid.push('BILLING_PROVIDER (sandbox prohibited in production)');
    }
    if (keyCheck.mode === 'test') {
      missingOrInvalid.push(
        'STRIPE_SECRET_KEY uses a Stripe test key (`sk_test_` / `rk_test_`), which is prohibited in production'
      );
    } else if (!stripeLiveKeyValid) {
      if (keyCheck.reason === 'missing') {
        missingOrInvalid.push('STRIPE_SECRET_KEY (sk_live_... required in production)');
      } else {
        missingOrInvalid.push(
          `STRIPE_SECRET_KEY (${formatKeyRejectionReason(keyCheck.reason)}; live key required in production)`
        );
      }
    }

    if (!stripe_webhook_secret_valid) {
      missingOrInvalid.push(
        `STRIPE_WEBHOOK_SECRET (${formatWebhookRejectionReason(webhookCheck.reason)})`
      );
    }

    if (!stripe_price_configuration_valid) {
      for (const item of priceCheck.missingOrInvalid) {
        if (!missingOrInvalid.includes(item)) {
          missingOrInvalid.push(item);
        }
      }
    }

    const stripe_environment_compatible = missingOrInvalid.length === 0 && stripeLiveKeyValid;
    return {
      valid: stripe_environment_compatible,
      environment,
      billing_enabled,
      stripe_test_key_valid,
      stripe_live_key_detected,
      stripe_webhook_secret_valid,
      stripe_price_configuration_valid,
      stripe_environment_compatible,
      missingOrInvalid,
    };
  }

  // development / test: non-blocking by default, but report secret-safe compatibility flags
  const stripe_environment_compatible = !stripe_live_key_detected;
  return {
    valid: true,
    environment,
    billing_enabled,
    stripe_test_key_valid,
    stripe_live_key_detected,
    stripe_webhook_secret_valid,
    stripe_price_configuration_valid,
    stripe_environment_compatible,
    missingOrInvalid,
  };
}

/**
 * Secret-safe production environment and dependency configuration validation.
 * Never returns credential values in errors or payloads.
 */
export function validateProductionConfig(
  options: { targetEnvironment?: 'staging' | 'production' } = {}
): ProductionConfigValidationResult {
  const env = process.env.NODE_ENV || 'development';
  const explicitTarget =
    options.targetEnvironment ||
    normalizeStripeTargetEnvironment(process.env.DEPLOYMENT_ENV || process.env.APP_ENV);
  const targetEnvironment: StripeTargetEnvironment =
    explicitTarget || (env === 'production' ? 'production' : env === 'test' ? 'test' : 'development');
  const isProd = env === 'production' || targetEnvironment === 'staging' || targetEnvironment === 'production';

  const missingOrInvalid: string[] = [];

  // 1. PostgreSQL
  const postgresConfigured = Boolean(getPostgresPoolConfig());
  if (isProd && !postgresConfigured) {
    missingOrInvalid.push('DATABASE_URL (or SQL_HOST / PGHOST)');
  }

  // 2. APP_URL
  const appUrlCheck = validateProductionAppUrl(process.env.APP_URL, { allowHttpLocal: !isProd });
  const appUrlValid = isProd ? appUrlCheck.valid : true;
  if (isProd && !appUrlCheck.valid) {
    missingOrInvalid.push('APP_URL (valid HTTPS URL required)');
  }

  // 3. Encryption Key
  let encryptionKeyValid = true;
  try {
    getEncryptionKey();
  } catch {
    encryptionKeyValid = false;
  }
  if (isProd && !encryptionKeyValid) {
    missingOrInvalid.push('SHOPIFY_TOKEN_ENCRYPTION_KEY (64-char hex / 32-byte key required)');
  }

  // 4. Billing (Environment-aware Stripe secret + webhook + Price IDs)
  const stripePreflight = validateStripeConfigurationForEnvironment({
    environment: targetEnvironment,
  });
  const stripePriceIdsValid = isProd
    ? stripePreflight.billing_enabled
      ? stripePreflight.stripe_price_configuration_valid
      : true
    : true;
  const billingConfigValid = isProd ? stripePreflight.valid : true;
  if (isProd && !stripePreflight.valid) {
    for (const item of stripePreflight.missingOrInvalid) {
      if (!missingOrInvalid.includes(item)) {
        missingOrInvalid.push(item);
      }
    }
  }

  // 5. Shopify (validate key/secret pair and production Shopify URL configuration when Shopify is enabled or URLs overridden)
  const hasShopifyKey = Boolean(process.env.SHOPIFY_API_KEY?.trim());
  const hasShopifySecret = Boolean(process.env.SHOPIFY_API_SECRET?.trim());
  const hasShopifyUrlsConfigured = Boolean(
    process.env.SHOPIFY_APP_URL?.trim() ||
    process.env.SHOPIFY_REDIRECT_URI?.trim() ||
    process.env.SHOPIFY_WEBHOOK_URL?.trim()
  );
  let shopifyConfigValid = hasShopifyKey === hasShopifySecret;
  if (!shopifyConfigValid) {
    missingOrInvalid.push('SHOPIFY_API_KEY / SHOPIFY_API_SECRET (both required when Shopify is enabled)');
  }
  if (isProd && (hasShopifyKey || hasShopifySecret || hasShopifyUrlsConfigured)) {
    const shopifyUrlCheck = validateShopifyUrlConfig();
    if (!shopifyUrlCheck.valid) {
      shopifyConfigValid = false;
      missingOrInvalid.push(`SHOPIFY_APP_URL / SHOPIFY_REDIRECT_URI / SHOPIFY_WEBHOOK_URL (${shopifyUrlCheck.error})`);
    }
  }

  // 6. Proxy trust
  const proxySetting = parseTrustProxySetting(process.env.TRUST_PROXY, env);
  const trustProxyValid = proxySetting.valid;
  if (!trustProxyValid) {
    missingOrInvalid.push('TRUST_PROXY');
  }

  // 7. No dev flags active in production
  const devOverridesDisabled = isProd
    ? process.env.DISABLE_AUTH !== 'true' && process.env.ALLOW_INSECURE_HTTP !== 'true'
    : true;
  if (isProd && !devOverridesDisabled) {
    missingOrInvalid.push('Development security overrides must not be active in production');
  }

  // 8. Auth rate limiter failure policy
  const rateLimitPolicy = resolveAuthRateLimitFailurePolicy(env, process.env.AUTH_RATE_LIMIT_FAILURE_MODE);
  const rateLimitPolicyValid = rateLimitPolicy.valid;
  if (!rateLimitPolicyValid) {
    missingOrInvalid.push('AUTH_RATE_LIMIT_FAILURE_MODE');
  }

  // 9. SMTP transactional email readiness (mandatory and validated in production; validated if configured in dev/test)
  const smtpCheck = validateSmtpConfig({ isProd });
  const smtpConfigValid = isProd ? smtpCheck.valid : (!smtpCheck.configured || smtpCheck.valid);
  if (isProd && !smtpCheck.valid) {
    for (const item of smtpCheck.missingOrInvalid) {
      missingOrInvalid.push(item);
    }
  } else if (!isProd && smtpCheck.configured && !smtpCheck.valid) {
    for (const item of smtpCheck.missingOrInvalid) {
      missingOrInvalid.push(item);
    }
  }

  // 10. Optional support & EHLO domain hygiene
  const rawSupportEmail = process.env.SUPPORT_EMAIL?.trim() || '';
  if (rawSupportEmail) {
    const simpleEmailRe = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
    const supportDomain = rawSupportEmail.split('@')[1]?.toLowerCase() || '';
    if (!simpleEmailRe.test(rawSupportEmail) || (isProd && (!supportDomain || supportDomain.endsWith('.local') || supportDomain === 'example.com' || supportDomain.endsWith('.example.com')))) {
      missingOrInvalid.push('SUPPORT_EMAIL (valid non-local email address required)');
    }
  }
  const rawEhloDomain = process.env.SMTP_EHLO_DOMAIN?.trim() || '';
  if (rawEhloDomain && (/[\s\r\n]/.test(rawEhloDomain) || (isProd && rawEhloDomain.toLowerCase().endsWith('.local')))) {
    missingOrInvalid.push('SMTP_EHLO_DOMAIN (valid non-local hostname required)');
  }

  return {
    valid: missingOrInvalid.length === 0,
    environment: env,
    targetEnvironment,
    missingOrInvalid,
    stripePreflight,
    checks: {
      postgresConfigured,
      appUrlValid,
      encryptionKeyValid,
      billingConfigValid,
      stripePriceIdsValid,
      smtpConfigValid,
      shopifyConfigValid,
      trustProxyValid,
      devOverridesDisabled,
      rateLimitPolicyValid,
    },
  };
}
