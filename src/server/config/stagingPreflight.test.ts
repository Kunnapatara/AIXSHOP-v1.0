import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runStagingPreflightCheck } from './checkConfig';

const ENV_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'APP_URL',
  'SHOPIFY_TOKEN_ENCRYPTION_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRICE_STARTER',
  'STRIPE_PRICE_GROWTH',
  'STRIPE_PRICE_ENTERPRISE',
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
  process.env.NODE_ENV = 'production';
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
