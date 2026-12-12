import fs from 'node:fs';
import path from 'node:path';

export const SHOPIFY_CLI_MIN_NODE_MAJOR = 22;
export const SHOPIFY_CLI_MIN_NODE_MINOR = 12;
export const SHOPIFY_CLI_RECOMMENDED_SPEC = '@shopify/cli@^5.2.4';

const PLACEHOLDER_CLIENT_ID_PATTERNS = [
  /^</,
  /your[_-]?/i,
  /placeholder/i,
  /replace[_-]?me/i,
  /^example/i,
  /^changeme/i,
  /^0+$/,
];

const SECRET_LEAK_RE = /shpat_[a-z0-9_]+|shpss_[a-z0-9_]+|api_secret\s*=|SHOPIFY_API_SECRET\s*=/i;

/**
 * Resolves the HTTP listen port cleanly for local dev, Shopify CLI (`PORT`,
 * `SERVER_PORT`, `BACKEND_PORT`, `FRONTEND_PORT`), and Cloud Run (`PORT`).
 */
export function resolveServerPort(
  env: Record<string, string | undefined> = process.env,
  fallbackPort = 3000
): number {
  const candidates = [env.PORT, env.SERVER_PORT, env.BACKEND_PORT, env.FRONTEND_PORT];
  for (const raw of candidates) {
    if (!raw || !raw.trim()) continue;
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  return fallbackPort;
}

/**
 * Ensures a Shopify CLI-injected SERVER_PORT / BACKEND_PORT / FRONTEND_PORT is not
 * shadowed by a static PORT="3000" loaded afterward from local `.env`.
 */
export function resolveStartupPort(
  inheritedParentPort: string | undefined,
  env: Record<string, string | undefined> = process.env,
  fallbackPort = 3000
): number {
  const parentPort = inheritedParentPort?.trim();
  if (parentPort) {
    const explicit = resolveServerPort({ PORT: parentPort }, -1);
    if (explicit !== -1) {
      return explicit;
    }
  }

  const cliAssignedPort =
    env.SERVER_PORT?.trim() ||
    env.BACKEND_PORT?.trim() ||
    env.FRONTEND_PORT?.trim();
  if (cliAssignedPort) {
    const cliParsed = resolveServerPort({ PORT: cliAssignedPort }, -1);
    if (cliParsed !== -1) {
      return cliParsed;
    }
  }

  return resolveServerPort(env, fallbackPort);
}

export interface ShopifyCliSetupValidationResult {
  valid: boolean;
  readyForShopifyAppDev: boolean;
  errors: string[];
  warnings: string[];
  files: {
    webTomlPresent: boolean;
    appTomlPresent: boolean;
    devExamplePresent: boolean;
    devTomlPresent: boolean;
    devClientIdConfigured: boolean;
  };
}

function readTomlStringValue(content: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = content.match(new RegExp(`^\\s*${escaped}\\s*=\\s*"([^"]*)"`, 'm'));
  return match ? match[1].trim() : null;
}

function readTomlBooleanValue(content: string, key: string): boolean | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = content.match(new RegExp(`^\\s*${escaped}\\s*=\\s*(true|false)\\b`, 'm'));
  if (!match) return null;
  return match[1] === 'true';
}

function isValidConfiguredClientId(rawClientId: string | null): boolean {
  if (!rawClientId) return false;
  const trimmed = rawClientId.trim();
  if (trimmed.length < 8) return false;
  return !PLACEHOLDER_CLIENT_ID_PATTERNS.some((re) => re.test(trimmed));
}

export function isCompatibleNodeVersion(nodeVersion = process.versions.node): boolean {
  const [majorStr, minorStr] = nodeVersion.split('.');
  const major = Number.parseInt(majorStr || '0', 10);
  const minor = Number.parseInt(minorStr || '0', 10);
  if (major > SHOPIFY_CLI_MIN_NODE_MAJOR) return true;
  if (major === SHOPIFY_CLI_MIN_NODE_MAJOR) return minor >= SHOPIFY_CLI_MIN_NODE_MINOR;
  return false;
}

/**
 * Secret-safe structural validation of Shopify CLI configuration files in the workspace.
 * Never returns credential values, client IDs, or secrets in errors or warnings.
 */
export function validateShopifyCliSetup(rootDir = process.cwd()): ShopifyCliSetupValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const webTomlPath = path.join(rootDir, 'shopify.web.toml');
  const appTomlPath = path.join(rootDir, 'shopify.app.toml');
  const devExamplePath = path.join(rootDir, 'shopify.app.dev.toml.example');
  const devTomlPath = path.join(rootDir, 'shopify.app.dev.toml');

  const webTomlPresent = fs.existsSync(webTomlPath);
  const appTomlPresent = fs.existsSync(appTomlPath);
  const devExamplePresent = fs.existsSync(devExamplePath);
  const devTomlPresent = fs.existsSync(devTomlPath);

  if (!webTomlPresent) {
    errors.push('Missing shopify.web.toml at repository root.');
  } else {
    const webToml = fs.readFileSync(webTomlPath, 'utf8');
    if (SECRET_LEAK_RE.test(webToml)) {
      errors.push('shopify.web.toml must not contain credentials or secrets.');
    }
    if (!/roles\s*=\s*\[[^\]]*"frontend"[^\]]*\]/.test(webToml) || !/roles\s*=\s*\[[^\]]*"backend"[^\]]*\]/.test(webToml)) {
      errors.push('shopify.web.toml must declare roles = ["frontend", "backend"].');
    }
    const webhooksPath = readTomlStringValue(webToml, 'webhooks_path');
    if (webhooksPath !== '/api/shopify/webhooks') {
      errors.push('shopify.web.toml must set webhooks_path = "/api/shopify/webhooks".');
    }
    const devCommand = readTomlStringValue(webToml, 'dev');
    if (!devCommand || !/\[commands\]/.test(webToml)) {
      errors.push('shopify.web.toml must define [commands] dev command.');
    }
  }

  if (!appTomlPresent) {
    errors.push('Missing shopify.app.toml at repository root.');
  } else {
    const appToml = fs.readFileSync(appTomlPath, 'utf8');
    if (SECRET_LEAK_RE.test(appToml)) {
      errors.push('shopify.app.toml must not contain credentials or secrets.');
    }
    if (readTomlStringValue(appToml, 'scopes') !== 'read_products') {
      errors.push('shopify.app.toml must preserve scopes = "read_products".');
    }
    if (readTomlStringValue(appToml, 'api_version') !== '2026-10') {
      errors.push('shopify.app.toml must preserve [webhooks] api_version = "2026-10".');
    }
    if (/\bwrite_themes\b|\bwrite_products\b/i.test(appToml)) {
      errors.push('shopify.app.toml must not enable write_themes or write_products.');
    }
  }

  if (!devExamplePresent) {
    errors.push('Missing shopify.app.dev.toml.example template at repository root.');
  } else {
    const devExample = fs.readFileSync(devExamplePath, 'utf8');
    if (SECRET_LEAK_RE.test(devExample)) {
      errors.push('shopify.app.dev.toml.example must not contain secrets.');
    }
    if (readTomlStringValue(devExample, 'scopes') !== 'read_products') {
      errors.push('shopify.app.dev.toml.example must preserve scopes = "read_products".');
    }
    if (readTomlStringValue(devExample, 'api_version') !== '2026-10') {
      errors.push('shopify.app.dev.toml.example must preserve api_version = "2026-10".');
    }
    if (readTomlBooleanValue(devExample, 'automatically_update_urls_on_dev') !== false) {
      errors.push('shopify.app.dev.toml.example must default automatically_update_urls_on_dev = false.');
    }
    if (!devExample.includes('/api/shopify/callback')) {
      errors.push('shopify.app.dev.toml.example must document the /api/shopify/callback redirect URL.');
    }
  }

  let devClientIdConfigured = false;
  if (!devTomlPresent) {
    warnings.push(
      'Local shopify.app.dev.toml is not created yet. Copy shopify.app.dev.toml.example to shopify.app.dev.toml and link an operator-approved non-production Dev App client_id before running `shopify app dev --config dev`.'
    );
  } else {
    const devToml = fs.readFileSync(devTomlPath, 'utf8');
    if (SECRET_LEAK_RE.test(devToml)) {
      errors.push('shopify.app.dev.toml must not contain API secrets or access tokens.');
    }
    if (/\bwrite_themes\b/i.test(devToml)) {
      errors.push('shopify.app.dev.toml must not include write_themes.');
    }
    const scopes = readTomlStringValue(devToml, 'scopes');
    if (scopes !== 'read_products') {
      errors.push('shopify.app.dev.toml must preserve scopes = "read_products".');
    }
    const apiVersion = readTomlStringValue(devToml, 'api_version');
    if (apiVersion !== '2026-10') {
      errors.push('shopify.app.dev.toml must preserve api_version = "2026-10".');
    }
    const clientId = readTomlStringValue(devToml, 'client_id');
    devClientIdConfigured = isValidConfiguredClientId(clientId);
    if (!devClientIdConfigured) {
      warnings.push(
        'shopify.app.dev.toml does not contain a valid non-placeholder client_id. Link an operator-approved non-production Dev App (never FeedGenius without explicit review).'
      );
    }
    const autoUpdateUrls = readTomlBooleanValue(devToml, 'automatically_update_urls_on_dev');
    if (autoUpdateUrls === true) {
      warnings.push(
        'automatically_update_urls_on_dev = true in shopify.app.dev.toml: confirm this client_id belongs strictly to an isolated non-production Dev App and NEVER FeedGenius.'
      );
    }
  }

  const valid = errors.length === 0;
  return {
    valid,
    readyForShopifyAppDev: valid && devTomlPresent && devClientIdConfigured,
    errors,
    warnings,
    files: {
      webTomlPresent,
      appTomlPresent,
      devExamplePresent,
      devTomlPresent,
      devClientIdConfigured,
    },
  };
}
