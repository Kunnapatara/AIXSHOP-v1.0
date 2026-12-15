import 'dotenv/config';
import {
  resolveAuthRateLimitFailurePolicy,
  StripePreflightStatus,
  validateProductionConfig,
  validateShopifyUrlConfig,
  validateStripeConfigurationForEnvironment,
} from './productionConfig';
import { validateStripePriceConfiguration } from '../billing/providerAdapter';
import { SmtpReadinessReport, validateSmtpConfig, verifySmtpConnection } from '../services/emailService';

export interface SecretSafeConfigCheckReport {
  valid: boolean;
  strictMode: boolean;
  environment: string;
  targetEnvironment: string;
  checks: {
    postgresConfigured: boolean;
    appUrlValid: boolean;
    encryptionKeyValid: boolean;
    billingConfigValid: boolean;
    stripePriceIdsValid: boolean;
    smtpConfigValid: boolean;
    shopifyConfigValid: boolean;
    shopifyUrlsValid: boolean;
    trustProxyValid: boolean;
    devOverridesDisabled: boolean;
    rateLimitPolicyValid: boolean;
  };
  stripePreflight: StripePreflightStatus;
  missingOrInvalid: string[];
  smtpReadiness: {
    smtp_configuration_valid: boolean;
    smtp_connection_verified: boolean;
    smtp_message_accepted: boolean | null;
    inbox_delivery_confirmed: false;
    connectionError?: string;
  };
  optionalIntegrations: {
    stripeConfigured: boolean;
    stripePriceIdsConfigured: boolean;
    shopifyAppConfigured: boolean;
    smtpConfigured: boolean;
    smtpStarttlsMode: string;
    reviewerSecretConfigured: boolean;
    rateLimitFailureMode: string;
  };
}

/**
 * Computes a secret-safe configuration report.
 * Strictly returns booleans and validation status names—never emits credential values.
 */
export function runSecretSafeConfigCheck(
  options: { strict?: boolean; targetEnvironment?: 'staging' | 'production' } = {}
): SecretSafeConfigCheckReport {
  const prodValidation = validateProductionConfig({
    targetEnvironment: options.targetEnvironment,
  });
  const isProd = prodValidation.environment === 'production';
  const strictMode = Boolean(options.strict || isProd);

  const hasShopifyCredentials = Boolean(
    process.env.SHOPIFY_API_KEY?.trim() || process.env.SHOPIFY_API_SECRET?.trim()
  );
  const shopifyUrlCheck = validateShopifyUrlConfig();
  const shopifyUrlsValid = isProd && hasShopifyCredentials ? shopifyUrlCheck.valid : shopifyUrlCheck.valid || !isProd;

  const stripePriceCheck = validateStripePriceConfiguration();
  const stripeModeValidation =
    options.targetEnvironment === 'staging'
      ? prodValidation.stripePreflight
      : strictMode && !isProd
      ? validateStripeConfigurationForEnvironment({ environment: 'production' })
      : prodValidation.stripePreflight;
  const smtpCheck = validateSmtpConfig({ isProd: isProd || options.targetEnvironment === 'staging' });

  const missingOrInvalid = [...prodValidation.missingOrInvalid];
  if (strictMode && !isProd && options.targetEnvironment !== 'staging') {
    if (!prodValidation.checks.postgresConfigured && !missingOrInvalid.some((m) => m.includes('DATABASE_URL'))) {
      missingOrInvalid.push('DATABASE_URL (or SQL_HOST / PGHOST)');
    }
    if (!prodValidation.checks.encryptionKeyValid && !missingOrInvalid.some((m) => m.includes('SHOPIFY_TOKEN_ENCRYPTION_KEY'))) {
      missingOrInvalid.push('SHOPIFY_TOKEN_ENCRYPTION_KEY (64-char hex / 32-byte key required)');
    }
    if (!stripeModeValidation.valid) {
      for (const item of stripeModeValidation.missingOrInvalid) {
        if (!missingOrInvalid.includes(item)) {
          missingOrInvalid.push(item);
        }
      }
    }
    if (!smtpCheck.valid) {
      for (const item of smtpCheck.missingOrInvalid) {
        if (!missingOrInvalid.includes(item)) {
          missingOrInvalid.push(item);
        }
      }
    }
    if (!shopifyUrlCheck.valid && !missingOrInvalid.some((m) => m.includes('SHOPIFY_APP_URL'))) {
      missingOrInvalid.push(`SHOPIFY_APP_URL / APP_URL (${shopifyUrlCheck.error})`);
    }
  }

  const rateLimitPolicy = resolveAuthRateLimitFailurePolicy();
  const reviewerSecret = process.env.AIXSHOP_PLATFORM_REVIEWER_SECRET?.trim() || '';

  const stripePreflight: StripePreflightStatus = {
    billing_enabled: stripeModeValidation.billing_enabled,
    stripe_test_key_valid: stripeModeValidation.stripe_test_key_valid,
    stripe_live_key_detected: stripeModeValidation.stripe_live_key_detected,
    stripe_webhook_secret_valid: stripeModeValidation.stripe_webhook_secret_valid,
    stripe_price_configuration_valid: stripeModeValidation.stripe_price_configuration_valid,
    stripe_environment_compatible: stripeModeValidation.stripe_environment_compatible,
  };

  return {
    valid: strictMode ? missingOrInvalid.length === 0 : prodValidation.valid,
    strictMode,
    environment: prodValidation.environment,
    targetEnvironment: prodValidation.targetEnvironment,
    checks: {
      ...prodValidation.checks,
      billingConfigValid: strictMode ? stripeModeValidation.valid : prodValidation.checks.billingConfigValid,
      stripePriceIdsValid: strictMode
        ? stripePreflight.billing_enabled
          ? stripePriceCheck.valid
          : true
        : prodValidation.checks.stripePriceIdsValid,
      smtpConfigValid: strictMode ? smtpCheck.valid : prodValidation.checks.smtpConfigValid,
      shopifyUrlsValid,
    },
    stripePreflight,
    missingOrInvalid,
    smtpReadiness: {
      smtp_configuration_valid: smtpCheck.valid,
      // Configuration validity alone NEVER implies a verified SMTP connection or inbox delivery.
      smtp_connection_verified: false,
      smtp_message_accepted: null,
      inbox_delivery_confirmed: false,
    },
    optionalIntegrations: {
      stripeConfigured: Boolean(
        stripeModeValidation.billing_enabled &&
          (stripeModeValidation.stripe_test_key_valid || stripeModeValidation.stripe_live_key_detected) &&
          stripeModeValidation.stripe_webhook_secret_valid
      ),
      stripePriceIdsConfigured: stripePriceCheck.valid,
      shopifyAppConfigured: Boolean(
        process.env.SHOPIFY_API_KEY?.trim() && process.env.SHOPIFY_API_SECRET?.trim()
      ),
      smtpConfigured: smtpCheck.configured && smtpCheck.valid,
      smtpStarttlsMode: process.env.SMTP_STARTTLS?.trim() || smtpCheck.starttlsMode,
      reviewerSecretConfigured: reviewerSecret.length >= 32,
      rateLimitFailureMode: rateLimitPolicy.mode,
    },
  };
}

export async function runSecretSafeConfigCheckWithSmtpProbe(
  options: { strict?: boolean; timeoutMs?: number } = {}
): Promise<SecretSafeConfigCheckReport> {
  const report = runSecretSafeConfigCheck({ strict: options.strict });
  const probe: SmtpReadinessReport = await verifySmtpConnection({ timeoutMs: options.timeoutMs });
  return {
    ...report,
    smtpReadiness: {
      smtp_configuration_valid: probe.smtp_configuration_valid,
      smtp_connection_verified: probe.smtp_connection_verified,
      smtp_message_accepted: probe.smtp_message_accepted,
      inbox_delivery_confirmed: probe.inbox_delivery_confirmed,
      ...(probe.connectionError ? { connectionError: probe.connectionError } : {}),
    },
  };
}

export interface StagingPreflightReport {
  ready: boolean;
  mode: 'staging';
  configReport: SecretSafeConfigCheckReport;
  stripePreflight: StripePreflightStatus;
  stagingGuards: {
    stripeTestModeOnly: boolean;
    stagingHttpsAppUrl: boolean;
    productionDenylistConfigured: boolean;
    appUrlExcludedFromProductionDenylist: boolean;
  };
  missingEnvVars: string[];
  blockingIssues: string[];
}

function normalizeHostname(rawUrlOrHost: string): string | null {
  const trimmed = rawUrlOrHost.trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const parsed = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return parsed.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
}

/**
 * Secret-safe staging preflight check: reports missing/invalid staging env var names,
 * validates Stripe test key / webhook secret / Price IDs (or billing-disabled posture),
 * and rejects live Stripe keys (`sk_live_`/`rk_live_`) or production host collisions.
 * Never logs or emits credential values.
 */
export function runStagingPreflightCheck(): StagingPreflightReport {
  const configReport = runSecretSafeConfigCheck({ strict: true, targetEnvironment: 'staging' });
  const stripePreflight = configReport.stripePreflight;

  const appUrlRaw = process.env.APP_URL?.trim() || '';
  const appHost = normalizeHostname(appUrlRaw);
  const stagingHttpsAppUrl = Boolean(appUrlRaw.startsWith('https://') && appHost);

  const stripeTestModeOnly = stripePreflight.billing_enabled
    ? stripePreflight.stripe_test_key_valid &&
      !stripePreflight.stripe_live_key_detected &&
      stripePreflight.stripe_environment_compatible
    : !stripePreflight.stripe_live_key_detected &&
      stripePreflight.stripe_environment_compatible;

  const prodDenylistHosts = new Set<string>();
  const rawProdHosts = process.env.PRODUCTION_HOSTS?.trim() || '';
  for (const part of rawProdHosts.split(',')) {
    const host = normalizeHostname(part);
    if (host) prodDenylistHosts.add(host);
  }
  const prodAppHost = process.env.PRODUCTION_APP_URL?.trim()
    ? normalizeHostname(process.env.PRODUCTION_APP_URL.trim())
    : null;
  if (prodAppHost) {
    prodDenylistHosts.add(prodAppHost);
  }

  const productionDenylistConfigured = prodDenylistHosts.size > 0;
  const appUrlExcludedFromProductionDenylist = !appHost || !prodDenylistHosts.has(appHost);

  const blockingIssues = [...configReport.missingOrInvalid];

  if (!productionDenylistConfigured) {
    blockingIssues.push('PRODUCTION_HOSTS or PRODUCTION_APP_URL (explicit production denylist required for staging safety)');
  } else if (!appUrlExcludedFromProductionDenylist) {
    blockingIssues.push('APP_URL matches PRODUCTION_HOSTS / PRODUCTION_APP_URL (staging must never target production hostnames)');
  }

  if (!stagingHttpsAppUrl && !blockingIssues.some((m) => m.includes('APP_URL'))) {
    blockingIssues.push('APP_URL (https:// staging URL required)');
  }

  const missingEnvVars = Array.from(
    new Set(
      blockingIssues.map((issue) => {
        const match = issue.match(/^([A-Z][A-Z0-9_]+(?:\s*\/\s*[A-Z0-9_]+)*)/);
        return match ? match[1] : issue;
      })
    )
  );

  return {
    ready:
      configReport.valid &&
      stripePreflight.stripe_environment_compatible &&
      stripeTestModeOnly &&
      stagingHttpsAppUrl &&
      productionDenylistConfigured &&
      appUrlExcludedFromProductionDenylist &&
      blockingIssues.length === 0,
    mode: 'staging',
    configReport,
    stripePreflight,
    stagingGuards: {
      stripeTestModeOnly,
      stagingHttpsAppUrl,
      productionDenylistConfigured,
      appUrlExcludedFromProductionDenylist,
    },
    missingEnvVars,
    blockingIssues,
  };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('checkConfig');

if (isDirectExecution) {
  const strict = process.argv.includes('--strict');
  const staging = process.argv.includes('--staging');
  const probeSmtp = process.argv.includes('--verify-smtp');
  if (staging) {
    const report = runStagingPreflightCheck();
    console.log(JSON.stringify(report, null, 2));
    if (!report.ready) {
      process.exitCode = 1;
    }
  } else if (probeSmtp) {
    runSecretSafeConfigCheckWithSmtpProbe({ strict })
      .then((report) => {
        console.log(JSON.stringify(report, null, 2));
        if (!report.valid || !report.smtpReadiness.smtp_connection_verified) {
          process.exitCode = 1;
        }
      })
      .catch((err) => {
        console.error('[AIXSHOP Config Check] Unexpected probe error:', err?.message || 'Unknown error');
        process.exitCode = 1;
      });
  } else {
    const report = runSecretSafeConfigCheck({ strict });
    console.log(JSON.stringify(report, null, 2));
    if (!report.valid) {
      process.exitCode = 1;
    }
  }
}
