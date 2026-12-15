import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runSecretSafeConfigCheck, runStagingPreflightCheck } from './checkConfig';
import {
  validateProductionConfig,
  validateStripeConfigurationForEnvironment,
} from './productionConfig';

const ENV_KEYS = [
  'NODE_ENV',
  'APP_ENV',
  'DEPLOYMENT_ENV',
  'DATABASE_URL',
  'APP_URL',
  'SHOPIFY_TOKEN_ENCRYPTION_KEY',
  'BILLING_ENABLED',
  'BILLING_PROVIDER',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRICE_STARTER',
  'STRIPE_PRICE_GROWTH',
  'STRIPE_PRICE_ENTERPRISE',
  'STRIPE_PRICE_ID_STARTER',
  'STRIPE_PRICE_ID_GROWTH',
  'STRIPE_PRICE_ID_ENTERPRISE',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_STARTTLS',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'SHOPIFY_APP_URL',
  'TRUST_PROXY',
  'AUTH_RATE_LIMIT_FAILURE_MODE',
  'PRODUCTION_HOSTS',
  'PRODUCTION_APP_URL',
] as const;

const ORIGINAL_ENV: Record<string, string | undefined> = Object.fromEntries(
  ENV_KEYS.map((k) => [k, process.env[k]])
);

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (ORIGINAL_ENV[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = ORIGINAL_ENV[key];
    }
  }
}

function setValidStagingEnv() {
  delete process.env.DEPLOYMENT_ENV;
  delete process.env.BILLING_ENABLED;
  delete process.env.BILLING_PROVIDER;
  delete process.env.STRIPE_PRICE_ID_STARTER;
  delete process.env.STRIPE_PRICE_ID_GROWTH;
  delete process.env.STRIPE_PRICE_ID_ENTERPRISE;
  process.env.NODE_ENV = 'production';
  process.env.APP_ENV = 'staging';
  process.env.DATABASE_URL = 'postgresql://aixshop_test:secret_pass_value@127.0.0.1:5432/aixshop_staging';
  process.env.APP_URL = 'https://staging.aixshop.io';
  process.env.SHOPIFY_APP_URL = 'https://staging.aixshop.io';
  process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake_staging_unit_key_12345';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_fake_staging_unit_secret_12345';
  process.env.STRIPE_PRICE_STARTER = 'price_test_starter_123';
  process.env.STRIPE_PRICE_GROWTH = 'price_test_growth_123';
  process.env.STRIPE_PRICE_ENTERPRISE = 'price_test_enterprise_123';
  process.env.SMTP_HOST = 'smtp.resend.com';
  process.env.SMTP_PORT = '465';
  process.env.SMTP_SECURE = 'true';
  process.env.SMTP_USER = 'smtp_user_secret';
  process.env.SMTP_PASS = 'smtp_pass_secret_never_log';
  process.env.SMTP_FROM = 'noreply@aixshop.io';
  process.env.TRUST_PROXY = '1';
  process.env.AUTH_RATE_LIMIT_FAILURE_MODE = 'fail_closed';
  process.env.PRODUCTION_HOSTS = 'app.aixshop.com,shop.aixshop.com';
}

describe('Staging Preflight Check (Secret-Safe)', () => {
  afterEach(() => {
    restoreEnv();
  });

  it('lists missing env vars cleanly when staging secrets are absent without emitting secret values', () => {
    delete process.env.DATABASE_URL;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY;
    delete process.env.PRODUCTION_HOSTS;
    delete process.env.PRODUCTION_APP_URL;
    process.env.NODE_ENV = 'development';
    process.env.APP_URL = 'http://localhost:3000';

    const report = runStagingPreflightCheck();
    assert.equal(report.ready, false);
    assert.equal(report.mode, 'staging');
    assert.equal(report.stagingGuards.stripeTestModeOnly, false);
    assert.equal(report.stagingGuards.stagingHttpsAppUrl, false);
    assert.equal(report.stagingGuards.productionDenylistConfigured, false);
    assert.ok(report.blockingIssues.length > 0);
    assert.ok(report.missingEnvVars.some((item) => item.includes('STRIPE_SECRET_KEY')));
    assert.ok(report.missingEnvVars.some((item) => item.includes('PRODUCTION_HOSTS')));
  });

  it('forbids sk_live_ Stripe keys and production host collisions in staging', () => {
    setValidStagingEnv();
    process.env.STRIPE_SECRET_KEY = 'sk_live_forbidden_in_staging_999';
    process.env.APP_URL = 'https://app.aixshop.com';
    process.env.SHOPIFY_APP_URL = 'https://app.aixshop.com';

    const report = runStagingPreflightCheck();
    assert.equal(report.ready, false);
    assert.equal(report.stagingGuards.stripeTestModeOnly, false);
    assert.equal(report.stagingGuards.appUrlExcludedFromProductionDenylist, false);
    assert.ok(report.blockingIssues.some((msg) => /sk_live_/i.test(msg)));
    assert.ok(report.blockingIssues.some((msg) => /matches PRODUCTION_HOSTS/i.test(msg)));

    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes('secret_pass_value'), false);
    assert.equal(serialized.includes('smtp_pass_secret_never_log'), false);
    assert.equal(serialized.includes('sk_live_forbidden_in_staging_999'), false);
  });

  it('passes only when valid test-mode Stripe, HTTPS staging URL, encryption, SMTP, and denylist are configured, with zero secret leakage', () => {
    setValidStagingEnv();

    const report = runStagingPreflightCheck();
    assert.equal(report.ready, true, `Expected ready staging report, got blockers: ${report.blockingIssues.join('; ')}`);
    assert.deepEqual(report.blockingIssues, []);
    assert.equal(report.stagingGuards.stripeTestModeOnly, true);
    assert.equal(report.stagingGuards.stagingHttpsAppUrl, true);
    assert.equal(report.stagingGuards.productionDenylistConfigured, true);
    assert.equal(report.stagingGuards.appUrlExcludedFromProductionDenylist, true);

    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes('secret_pass_value'), false);
    assert.equal(serialized.includes('smtp_pass_secret_never_log'), false);
    assert.equal(serialized.includes('sk_test_fake_staging_unit_key_12345'), false);
  });
});

describe('Stripe Preflight Hardening (Staging vs Production)', () => {
  afterEach(() => {
    restoreEnv();
  });

  it('passes staging preflight with valid sk_test_, whsec_, and standard Stripe price_* IDs', () => {
    setValidStagingEnv();
    process.env.STRIPE_SECRET_KEY = 'sk_test_stg_valid_key_999';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_stg_valid_secret_999';
    process.env.STRIPE_PRICE_STARTER = 'price_1Q9xYz_starter_01';
    process.env.STRIPE_PRICE_GROWTH = 'price_1Q9xYz_growth_02';
    process.env.STRIPE_PRICE_ENTERPRISE = 'price_1Q9xYz_ent_03';

    const report = runStagingPreflightCheck();
    assert.equal(report.ready, true, `Unexpected blockers: ${report.blockingIssues.join('; ')}`);
    assert.deepEqual(report.stripePreflight, {
      billing_enabled: true,
      stripe_test_key_valid: true,
      stripe_live_key_detected: false,
      stripe_webhook_secret_valid: true,
      stripe_price_configuration_valid: true,
      stripe_environment_compatible: true,
    });
  });

  it('fails staging preflight when STRIPE_SECRET_KEY uses sk_live_ key', () => {
    setValidStagingEnv();
    process.env.STRIPE_SECRET_KEY = 'sk_live_stg_case_reject_999';

    const report = runStagingPreflightCheck();
    assert.equal(report.ready, false);
    assert.equal(report.stripePreflight.stripe_live_key_detected, true);
    assert.equal(report.stripePreflight.stripe_test_key_valid, false);
    assert.equal(report.stripePreflight.stripe_environment_compatible, false);
    assert.equal(report.stagingGuards.stripeTestModeOnly, false);
    assert.ok(report.blockingIssues.some((msg) => /sk_live_/i.test(msg)));
  });

  it('fails staging preflight when STRIPE_SECRET_KEY uses rk_live_ restricted live key', () => {
    setValidStagingEnv();
    process.env.STRIPE_SECRET_KEY = 'rk_live_stg_case_reject_999';

    const report = runStagingPreflightCheck();
    assert.equal(report.ready, false);
    assert.equal(report.stripePreflight.stripe_live_key_detected, true);
    assert.equal(report.stripePreflight.stripe_test_key_valid, false);
    assert.equal(report.stripePreflight.stripe_environment_compatible, false);
    assert.equal(report.stagingGuards.stripeTestModeOnly, false);
    assert.ok(report.blockingIssues.some((msg) => /rk_live_/i.test(msg)));
  });

  it('fails staging preflight when STRIPE_SECRET_KEY is empty or missing while billing is enabled', () => {
    for (const badVal of [undefined, '', '   ']) {
      setValidStagingEnv();
      if (badVal === undefined) {
        delete process.env.STRIPE_SECRET_KEY;
      } else {
        process.env.STRIPE_SECRET_KEY = badVal;
      }

      const report = runStagingPreflightCheck();
      assert.equal(report.ready, false);
      assert.equal(report.stripePreflight.billing_enabled, true);
      assert.equal(report.stripePreflight.stripe_test_key_valid, false);
      assert.equal(report.stripePreflight.stripe_live_key_detected, false);
      assert.equal(report.stripePreflight.stripe_environment_compatible, false);
    }
  });

  it('rejects malformed, stub, wrong-type, placeholder, and whitespace STRIPE_SECRET_KEY values in staging', () => {
    const malformedKeys = [
      'sk_test_123',
      'sk_test_',
      'whsec_stg_wrong_key_999',
      'pk_test_stg_wrong_key_999',
      'sk_test_placeholder_key_999',
      'sk_test_xxxxxxxxxx',
      ' sk_test_stg_valid_key_999',
      'sk_test_stg_valid\nkey_999',
    ];

    for (const candidate of malformedKeys) {
      setValidStagingEnv();
      process.env.STRIPE_SECRET_KEY = candidate;

      const report = runStagingPreflightCheck();
      assert.equal(report.ready, false, `Expected failure for key "${candidate}"`);
      assert.equal(report.stripePreflight.stripe_test_key_valid, false);
      assert.equal(report.stripePreflight.stripe_environment_compatible, false);
    }
  });

  it('rejects missing, short, placeholder, wrong-type, or whitespace STRIPE_WEBHOOK_SECRET in staging', () => {
    const badWebhooks: Array<string | undefined> = [
      undefined,
      '',
      'whsec_123',
      'whsec_placeholder_secret_999',
      'sk_test_stg_wrong_secret_999',
      ' whsec_stg_valid_secret_999',
      'whsec_stg_bad secret_999',
    ];

    for (const candidate of badWebhooks) {
      setValidStagingEnv();
      if (candidate === undefined) {
        delete process.env.STRIPE_WEBHOOK_SECRET;
      } else {
        process.env.STRIPE_WEBHOOK_SECRET = candidate;
      }

      const report = runStagingPreflightCheck();
      assert.equal(report.ready, false);
      assert.equal(report.stripePreflight.stripe_webhook_secret_valid, false);
      assert.equal(report.stripePreflight.stripe_environment_compatible, false);
    }
  });

  it('allows valid sk_live_ key in production and rejects sk_test_ / rk_test_ keys in production', () => {
    setValidStagingEnv();
    delete process.env.APP_ENV;
    process.env.NODE_ENV = 'production';
    process.env.STRIPE_SECRET_KEY = 'sk_live_prod_case_valid_999';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_prod_case_valid_999';

    const validProd = validateProductionConfig();
    assert.equal(validProd.targetEnvironment, 'production');
    assert.equal(validProd.valid, true, `Unexpected prod errors: ${validProd.missingOrInvalid.join('; ')}`);
    assert.equal(validProd.stripePreflight.stripe_live_key_detected, true);
    assert.equal(validProd.stripePreflight.stripe_environment_compatible, true);

    const strictValid = runSecretSafeConfigCheck({ strict: true });
    assert.equal(strictValid.valid, true);
    assert.equal(strictValid.stripePreflight.stripe_environment_compatible, true);

    for (const prodTestKey of ['sk_test_prod_reject_999', 'rk_test_prod_reject_999']) {
      process.env.STRIPE_SECRET_KEY = prodTestKey;

      const failedProd = validateProductionConfig();
      assert.equal(failedProd.valid, false);
      assert.equal(failedProd.checks.billingConfigValid, false);
      assert.equal(failedProd.stripePreflight.stripe_environment_compatible, false);
      assert.ok(failedProd.missingOrInvalid.some((m) => /prohibited in production/i.test(m)));

      const strictFail = runSecretSafeConfigCheck({ strict: true });
      assert.equal(strictFail.valid, false);
      assert.equal(strictFail.checks.billingConfigValid, false);
      assert.equal(strictFail.stripePreflight.stripe_environment_compatible, false);
    }
  });

  it('rejects BILLING_ENABLED=false or BILLING_PROVIDER=disabled in production', () => {
    setValidStagingEnv();
    delete process.env.APP_ENV;
    process.env.NODE_ENV = 'production';
    process.env.STRIPE_SECRET_KEY = 'sk_live_prod_case_valid_999';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_prod_case_valid_999';
    process.env.BILLING_ENABLED = 'false';

    const prodResult = validateProductionConfig();
    assert.equal(prodResult.valid, false);
    assert.equal(prodResult.stripePreflight.billing_enabled, false);
    assert.equal(prodResult.stripePreflight.stripe_environment_compatible, false);
  });

  it('allows staging preflight to pass cleanly when billing is explicitly disabled and no live keys are set', () => {
    setValidStagingEnv();
    process.env.BILLING_ENABLED = 'false';
    process.env.BILLING_PROVIDER = 'disabled';
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_PRICE_STARTER;
    delete process.env.STRIPE_PRICE_GROWTH;
    delete process.env.STRIPE_PRICE_ENTERPRISE;

    const report = runStagingPreflightCheck();
    assert.equal(report.ready, true, `Unexpected blockers: ${report.blockingIssues.join('; ')}`);
    assert.equal(report.stripePreflight.billing_enabled, false);
    assert.equal(report.stripePreflight.stripe_live_key_detected, false);
    assert.equal(report.stripePreflight.stripe_environment_compatible, true);
    assert.equal(report.stagingGuards.stripeTestModeOnly, true);
  });

  it('still rejects sk_live_ or rk_live_ keys in staging even when BILLING_ENABLED=false', () => {
    for (const liveKey of ['sk_live_disabled_reject_999', 'rk_live_disabled_reject_999']) {
      setValidStagingEnv();
      process.env.BILLING_ENABLED = 'false';
      process.env.BILLING_PROVIDER = 'disabled';
      delete process.env.STRIPE_WEBHOOK_SECRET;
      process.env.STRIPE_SECRET_KEY = liveKey;

      const report = runStagingPreflightCheck();
      assert.equal(report.ready, false);
      assert.equal(report.stripePreflight.billing_enabled, false);
      assert.equal(report.stripePreflight.stripe_live_key_detected, true);
      assert.equal(report.stripePreflight.stripe_environment_compatible, false);
      assert.equal(report.stagingGuards.stripeTestModeOnly, false);
      assert.ok(report.blockingIssues.some((msg) => /forbidden in staging/i.test(msg)));
    }
  });

  it('fails staging preflight when Stripe Price IDs are missing, placeholders, or duplicated across tiers', () => {
    setValidStagingEnv();
    delete process.env.STRIPE_PRICE_STARTER;
    const missingPrice = runStagingPreflightCheck();
    assert.equal(missingPrice.ready, false);
    assert.equal(missingPrice.stripePreflight.stripe_price_configuration_valid, false);
    assert.equal(missingPrice.stripePreflight.stripe_environment_compatible, false);

    setValidStagingEnv();
    process.env.STRIPE_PRICE_GROWTH = 'price_placeholder_growth_123';
    const placeholderPrice = runStagingPreflightCheck();
    assert.equal(placeholderPrice.ready, false);
    assert.equal(placeholderPrice.stripePreflight.stripe_price_configuration_valid, false);

    setValidStagingEnv();
    process.env.STRIPE_PRICE_STARTER = 'price_stg_shared_tier_123';
    process.env.STRIPE_PRICE_GROWTH = 'price_stg_shared_tier_123';
    const duplicatePrice = runStagingPreflightCheck();
    assert.equal(duplicatePrice.ready, false);
    assert.equal(duplicatePrice.stripePreflight.stripe_price_configuration_valid, false);
  });

  it('honors APP_ENV=staging with NODE_ENV=production parity on validateProductionConfig', () => {
    setValidStagingEnv();
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'staging';

    const validStg = validateProductionConfig();
    assert.equal(validStg.targetEnvironment, 'staging');
    assert.equal(validStg.valid, true, `Unexpected staging errors: ${validStg.missingOrInvalid.join('; ')}`);

    process.env.STRIPE_SECRET_KEY = 'sk_live_stg_case_reject_999';
    const liveInStg = validateProductionConfig();
    assert.equal(liveInStg.targetEnvironment, 'staging');
    assert.equal(liveInStg.valid, false);
    assert.equal(liveInStg.stripePreflight.stripe_live_key_detected, true);
    assert.equal(liveInStg.stripePreflight.stripe_environment_compatible, false);
  });

  it('never leaks secret keys, webhook secrets, or partial key tokens in any preflight report', () => {
    setValidStagingEnv();
    process.env.STRIPE_SECRET_KEY = 'sk_live_leak_check_secret_999';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_leak_check_secret_999';

    const stagingFail = runStagingPreflightCheck();
    const strictFail = runSecretSafeConfigCheck({ strict: true, targetEnvironment: 'staging' });
    const envValidation = validateStripeConfigurationForEnvironment({ environment: 'staging' });

    for (const payload of [stagingFail, strictFail, envValidation]) {
      const json = JSON.stringify(payload);
      assert.equal(json.includes('sk_live_leak_check_secret_999'), false);
      assert.equal(json.includes('leak_check_secret_999'), false);
      assert.equal(json.includes('whsec_leak_check_secret_999'), false);
      assert.equal(json.includes('secret_pass_value'), false);
      assert.equal(json.includes('smtp_pass_secret_never_log'), false);
      assert.equal(json.includes('0123456789abcdef'), false);
    }
  });
});
