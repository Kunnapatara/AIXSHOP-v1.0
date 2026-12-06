import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseYamlMappingSafely,
  validateCloudRunManifests,
  validateStagingCloudRunManifests,
} from './validate-cloudrun-manifests';

function copyCloudRunFixturesToTempDir(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aixshop-cloudrun-test-'));
  const targetCloudRunDir = path.join(tmpDir, 'deploy', 'cloudrun');
  fs.mkdirSync(targetCloudRunDir, { recursive: true });

  for (const file of ['service.yaml', 'migrate-job.yaml', 'status-job.yaml', 'README.md']) {
    fs.copyFileSync(
      path.join(process.cwd(), 'deploy', 'cloudrun', file),
      path.join(targetCloudRunDir, file)
    );
  }
  return tmpDir;
}

function copyStagingCloudRunFixturesToTempDir(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aixshop-staging-cr-test-'));
  const targetCloudRunDir = path.join(tmpDir, 'deploy', 'cloudrun');
  fs.mkdirSync(targetCloudRunDir, { recursive: true });

  for (const file of [
    'staging-service.yaml',
    'staging-migrate-job.yaml',
    'staging-status-job.yaml',
    'staging-retention-job.yaml',
  ]) {
    fs.copyFileSync(
      path.join(process.cwd(), 'deploy', 'cloudrun', file),
      path.join(targetCloudRunDir, file)
    );
  }
  return tmpDir;
}

describe('AIXSHOP Cloud Run Manifest YAML & Deployment Contract Guard', () => {
  test('validates real repository Cloud Run manifests and emits version-pinning warnings for key: latest', () => {
    const result = validateCloudRunManifests({ rootDir: process.cwd() });
    assert.equal(result.valid, true, `Expected valid manifests, errors: ${result.errors.join('; ')}`);
    assert.equal(result.errors.length, 0);
    assert.equal(result.files.length, 4);
    assert.ok(result.files.every((f) => f.valid));
    assert.equal(
      result.parsedSummary?.serviceImage,
      'REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop@sha256:IMAGE_DIGEST'
    );
    assert.equal(result.parsedSummary?.migrateJobImage, result.parsedSummary?.serviceImage);
    assert.equal(result.parsedSummary?.statusJobImage, result.parsedSummary?.serviceImage);
    assert.ok(
      result.warnings.some((w) => w.includes('key "latest"') && w.includes('numeric secret version')),
      'Expected warning reminding operators to pin numeric secret versions before production release'
    );
  });

  test('validates real repository Staging Cloud Run manifests including Cloud SQL annotations, strict SSL mode, and zero key: latest', () => {
    const result = validateStagingCloudRunManifests({ rootDir: process.cwd() });
    assert.equal(result.valid, true, `Expected valid staging manifests, errors: ${result.errors.join('; ')}`);
    assert.equal(result.errors.length, 0);
    assert.equal(result.files.length, 4);
    assert.ok(result.files.every((f) => f.valid));
    assert.equal(result.warnings.length, 0);
    assert.equal(result.templateStatus, 'TEMPLATE VALID');
    assert.equal(result.deploymentStatus, 'DEPLOYMENT BLOCKED: PLACEHOLDER');
    assert.equal(result.deployable, false);
    assert.equal(
      result.parsedSummary?.serviceImage,
      'asia-southeast1-docker.pkg.dev/STAGING_PROJECT_ID/aixshop/aixshop@sha256:STAGING_IMAGE_DIGEST'
    );
    assert.equal(result.parsedSummary?.migrateJobImage, result.parsedSummary?.serviceImage);
    assert.equal(result.parsedSummary?.statusJobImage, result.parsedSummary?.serviceImage);
    assert.equal(result.parsedSummary?.retentionJobImage, result.parsedSummary?.serviceImage);
    assert.equal(result.parsedSummary?.retentionJobName, 'aixshop-staging-retention-cleanup');
  });

  test('negative (staging): rejects missing Cloud SQL instance annotation, key: latest, or production secret leakage in staging manifests', () => {
    const tmpDir = copyStagingCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/staging-service.yaml');
      const svcUpdated = fs
        .readFileSync(svcPath, 'utf8')
        .replace('# run.googleapis.com/cloudsql-instances: STAGING_PROJECT_ID:asia-southeast1:STAGING_CLOUD_SQL_INSTANCE', '# removed-annotation')
        .replace('key: REPLACE_WITH_PINNED_SECRET_VERSION', 'key: latest');
      fs.writeFileSync(svcPath, svcUpdated, 'utf8');

      const migPath = path.join(tmpDir, 'deploy/cloudrun/staging-migrate-job.yaml');
      const migUpdated = fs
        .readFileSync(migPath, 'utf8')
        .replace('name: aixshop-staging-database-url', 'name: aixshop-database-url')
        .replace('# run.googleapis.com/cloudsql-instances: STAGING_PROJECT_ID:asia-southeast1:STAGING_CLOUD_SQL_INSTANCE', '# removed');
      fs.writeFileSync(migPath, migUpdated, 'utf8');

      const result = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('staging-service.yaml') && e.includes('cloudsql-instances')));
      assert.ok(result.errors.some((e) => e.includes('staging-migrate-job.yaml') && e.includes('cloudsql-instances')));
      assert.ok(result.errors.some((e) => e.includes('must never use key "latest"')));
      assert.ok(result.errors.some((e) => e.includes('aixshop-staging-database-url')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('parses .github/workflows/ci.yml safely as a valid YAML mapping', () => {
    const ciRaw = fs.readFileSync(path.join(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    const ciDoc = parseYamlMappingSafely(ciRaw, '.github/workflows/ci.yml');
    assert.equal(ciDoc.name, 'CI');
    assert.ok(ciDoc.jobs && typeof ciDoc.jobs === 'object');
  });

  test('negative: rejects malformed YAML syntax and indentation errors', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/service.yaml');
      fs.writeFileSync(
        svcPath,
        'apiVersion: serving.knative.dev/v1\nkind: Service\nmetadata:\n  name: aixshop-web\n   badIndent: [unclosed\n',
        'utf8'
      );
      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => /YAML|Unexpected|Parse/i.test(e)));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects tab indentation and unsafe YAML deserialization tags', () => {
    assert.throws(
      () => parseYamlMappingSafely('apiVersion: v1\n\tkind: Service\n', 'tab-test.yaml'),
      /Tab|YAML/i
    );
    assert.throws(
      () => parseYamlMappingSafely('payload: !!js/function "function(){}"\n', 'unsafe-tag.yaml'),
      /Unsafe YAML/i
    );
    assert.throws(
      () => parseYamlMappingSafely('kind: Service\n---\nkind: Job\n', 'multi-doc.yaml'),
      /single YAML mapping/i
    );
  });

  test('negative: rejects image digest mismatch between service.yaml and migrate-job.yaml', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const migratePath = path.join(tmpDir, 'deploy/cloudrun/migrate-job.yaml');
      const updated = fs
        .readFileSync(migratePath, 'utf8')
        .replace(
          '@sha256:IMAGE_DIGEST',
          '@sha256:0000000000000000000000000000000000000000000000000000000000000000'
        );
      fs.writeFileSync(migratePath, updated, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('Image parity mismatch')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects mutable :latest or :IMAGE_TAG references', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/service.yaml');
      const updated = fs
        .readFileSync(svcPath, 'utf8')
        .replace('@sha256:IMAGE_DIGEST', ':latest');
      fs.writeFileSync(svcPath, updated, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes(':latest')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects DATABASE_SSL="true" on Cloud SQL Unix Socket template', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const statusPath = path.join(tmpDir, 'deploy/cloudrun/status-job.yaml');
      const updated = fs
        .readFileSync(statusPath, 'utf8')
        .replace(
          '- name: DATABASE_SSL\n                  value: "false"',
          '- name: DATABASE_SSL\n                  value: "true"'
        );
      fs.writeFileSync(statusPath, updated, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('DATABASE_SSL must be "false"')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects wrong Job command/args in migrate-job.yaml and status-job.yaml', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const migratePath = path.join(tmpDir, 'deploy/cloudrun/migrate-job.yaml');
      const updatedMigrate = fs
        .readFileSync(migratePath, 'utf8')
        .replace('args: ["run", "db:migrate"]', 'args: ["run", "dev"]');
      fs.writeFileSync(migratePath, updatedMigrate, 'utf8');

      const statusPath = path.join(tmpDir, 'deploy/cloudrun/status-job.yaml');
      const updatedStatus = fs
        .readFileSync(statusPath, 'utf8')
        .replace('command: ["npm"]', 'command: ["node"]');
      fs.writeFileSync(statusPath, updatedStatus, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('migrate-job.yaml') && e.includes('db:migrate')));
      assert.ok(result.errors.some((e) => e.includes('status-job.yaml') && e.includes('db:status')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects wrong containerPort or health probe paths in service.yaml', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/service.yaml');
      const updated = fs
        .readFileSync(svcPath, 'utf8')
        .replace('containerPort: 8080', 'containerPort: 3000')
        .replace('path: /api/health/ready', 'path: /healthz');
      fs.writeFileSync(svcPath, updated, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('containerPort 8080')));
      assert.ok(result.errors.some((e) => e.includes('/api/health/ready')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects plaintext secrets in service.yaml and excess secrets in migrator job', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/service.yaml');
      const updatedSvc = fs
        .readFileSync(svcPath, 'utf8')
        .replace(
          /- name: STRIPE_SECRET_KEY\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:\s*\n\s*name: aixshop-stripe-secret-key\s*\n\s*key: latest/,
          `- name: STRIPE_SECRET_KEY\n              value: "${['sk', 'live', 'syntheticFixture01'].join('_')}"`
        );
      fs.writeFileSync(svcPath, updatedSvc, 'utf8');

      const migratePath = path.join(tmpDir, 'deploy/cloudrun/migrate-job.yaml');
      const updatedMigrate =
        fs.readFileSync(migratePath, 'utf8') +
        '                - name: STRIPE_SECRET_KEY\n' +
        '                  valueFrom:\n' +
        '                    secretKeyRef:\n' +
        '                      name: aixshop-stripe-secret-key\n' +
        '                      key: latest\n';
      fs.writeFileSync(migratePath, updatedMigrate, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('plaintext')));
      assert.ok(result.errors.some((e) => e.includes('least-privilege violation')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('staging-retention-job: discovers manifest and flags placeholder image digest / secret version as DEPLOYMENT BLOCKED: PLACEHOLDER (never deployable)', () => {
    const result = validateStagingCloudRunManifests({ rootDir: process.cwd() });
    const retentionFile = result.files.find((f) => f.file.includes('staging-retention-job.yaml'));
    assert.ok(retentionFile, 'Validator must discover deploy/cloudrun/staging-retention-job.yaml');
    assert.equal(retentionFile.valid, true);
    assert.equal(retentionFile.templateStatus, 'TEMPLATE VALID');
    assert.equal(retentionFile.deploymentStatus, 'DEPLOYMENT BLOCKED: PLACEHOLDER');
    assert.equal(retentionFile.deployable, false);
    assert.ok(retentionFile.placeholders?.includes('image:STAGING_IMAGE_DIGEST'));
    assert.ok(retentionFile.placeholders?.includes('DATABASE_URL:secretKeyRef.key=REPLACE_WITH_PINNED_SECRET_VERSION'));
    assert.ok(retentionFile.placeholders?.includes('annotation:cloudsql-instances'));
  });

  test('negative (staging-retention-job): fails with INVALID CONFIGURATION when manifest is missing', () => {
    const tmpDir = copyStagingCloudRunFixturesToTempDir();
    try {
      fs.rmSync(path.join(tmpDir, 'deploy/cloudrun/staging-retention-job.yaml'));
      const result = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.equal(result.templateStatus, 'INVALID CONFIGURATION');
      assert.equal(result.deploymentStatus, 'INVALID CONFIGURATION');
      assert.equal(result.deployable, false);
      const retentionFile = result.files.find((f) => f.file.includes('staging-retention-job.yaml'));
      assert.equal(retentionFile?.valid, false);
      assert.equal(retentionFile?.templateStatus, 'INVALID CONFIGURATION');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative (staging-retention-job): rejects :latest image, key: latest, invalid digest, wrong region, and image parity mismatch', () => {
    const tmpDir = copyStagingCloudRunFixturesToTempDir();
    try {
      const retPath = path.join(tmpDir, 'deploy/cloudrun/staging-retention-job.yaml');
      const base = fs.readFileSync(retPath, 'utf8');

      // 1. :latest + key: latest
      fs.writeFileSync(
        retPath,
        base
          .replace('@sha256:STAGING_IMAGE_DIGEST', ':latest')
          .replace('key: REPLACE_WITH_PINNED_SECRET_VERSION', 'key: latest'),
        'utf8'
      );
      let res = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(res.valid, false);
      assert.equal(res.templateStatus, 'INVALID CONFIGURATION');
      assert.ok(res.errors.some((e) => e.includes(':latest')));
      assert.ok(res.errors.some((e) => e.includes('must never use key "latest"')));

      // 2. Invalid image digest + wrong region
      fs.writeFileSync(
        retPath,
        base
          .replace('cloud.googleapis.com/location: asia-southeast1', 'cloud.googleapis.com/location: us-central1')
          .replace('asia-southeast1-docker.pkg.dev', 'us-central1-docker.pkg.dev')
          .replace('@sha256:STAGING_IMAGE_DIGEST', '@sha256:bad-short-digest'),
        'utf8'
      );
      res = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(res.valid, false);
      assert.ok(res.errors.some((e) => e.includes('cloud.googleapis.com/location')));
      assert.ok(res.errors.some((e) => e.includes('image region')));
      assert.ok(res.errors.some((e) => e.includes('64-character lowercase SHA-256 hex digest')));

      // 3. Valid sha256 format that mismatches staging-service.yaml digest
      fs.writeFileSync(
        retPath,
        base.replace(
          '@sha256:STAGING_IMAGE_DIGEST',
          `@sha256:${'a'.repeat(64)}`
        ),
        'utf8'
      );
      res = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(res.valid, false);
      assert.ok(res.errors.some((e) => e.includes('Staging image parity mismatch') && e.includes('staging-retention-job.yaml')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative (staging-retention-job): rejects non-numeric secret versions, Production secret, Production SA, and excess secrets', () => {
    const tmpDir = copyStagingCloudRunFixturesToTempDir();
    try {
      const retPath = path.join(tmpDir, 'deploy/cloudrun/staging-retention-job.yaml');
      const base = fs.readFileSync(retPath, 'utf8');

      // 1. Non-numeric secret version ("v1"), Production secret, Production SA, and forbidden extra secret
      const modified =
        base
          .replace('aixshop-staging-retention@STAGING_PROJECT_ID.iam.gserviceaccount.com', 'aixshop-retention@prod-proj.iam.gserviceaccount.com')
          .replace('name: aixshop-staging-database-url', 'name: aixshop-database-url')
          .replace('key: REPLACE_WITH_PINNED_SECRET_VERSION', 'key: v1') +
        '                - name: STRIPE_SECRET_KEY\n' +
        '                  valueFrom:\n' +
        '                    secretKeyRef:\n' +
        '                      name: aixshop-staging-stripe-secret-key\n' +
        '                      key: "1"\n';
      fs.writeFileSync(retPath, modified, 'utf8');

      const res = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(res.valid, false);
      assert.equal(res.templateStatus, 'INVALID CONFIGURATION');
      assert.ok(res.errors.some((e) => e.includes('aixshop-staging-retention@')));
      assert.ok(res.errors.some((e) => e.includes('Production secret "aixshop-database-url"')));
      assert.ok(res.errors.some((e) => e.includes('positive numeric version')));
      assert.ok(res.errors.some((e) => e.includes('least-privilege violation')));

      // 2. Numeric zero version "0" must also be rejected
      fs.writeFileSync(retPath, base.replace('key: REPLACE_WITH_PINNED_SECRET_VERSION', 'key: "0"'), 'utf8');
      const zeroRes = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(zeroRes.valid, false);
      assert.ok(zeroRes.errors.some((e) => e.includes('positive numeric version')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative (staging-retention-job): rejects missing/wrong command, invalid job settings, wrong name, and plaintext credentials', () => {
    const tmpDir = copyStagingCloudRunFixturesToTempDir();
    try {
      const retPath = path.join(tmpDir, 'deploy/cloudrun/staging-retention-job.yaml');
      const base = fs.readFileSync(retPath, 'utf8');

      // 1. Wrong command/args, wrong job name, invalid taskCount/parallelism/maxRetries/timeout/resources
      fs.writeFileSync(
        retPath,
        base
          .replace('name: aixshop-staging-retention-cleanup', 'name: aixshop-retention-cleanup')
          .replace('taskCount: 1', 'taskCount: 2')
          .replace('parallelism: 1', 'parallelism: 2')
          .replace('maxRetries: 0', 'maxRetries: 1')
          .replace('timeoutSeconds: 300', 'timeoutSeconds: 600')
          .replace('cpu: "500m"', 'cpu: "1000m"')
          .replace('memory: "256Mi"', 'memory: "512Mi"')
          .replace('args: ["run", "retention:cleanup"]', 'args: ["run", "dev"]'),
        'utf8'
      );

      let res = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(res.valid, false);
      assert.ok(res.errors.some((e) => e.includes('expected metadata.name "aixshop-staging-retention-cleanup"')));
      assert.ok(res.errors.some((e) => e.includes('taskCount must be 1')));
      assert.ok(res.errors.some((e) => e.includes('parallelism must be 1')));
      assert.ok(res.errors.some((e) => e.includes('maxRetries must be 0')));
      assert.ok(res.errors.some((e) => e.includes('timeoutSeconds must be > 0 and <= 300')));
      assert.ok(res.errors.some((e) => e.includes('resources.limits.cpu must be "500m"')));
      assert.ok(res.errors.some((e) => e.includes('resources.limits.memory must be "256Mi"')));
      assert.ok(res.errors.some((e) => e.includes('retention:cleanup')));

      // 2. Missing command altogether + plaintext DATABASE_URL value
      fs.writeFileSync(
        retPath,
        base
          .replace('              command: ["npm"]\n              args: ["run", "retention:cleanup"]\n', '')
          .replace(
            /- name: DATABASE_URL\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:\s*\n\s*name: aixshop-staging-database-url\s*\n\s*key: REPLACE_WITH_PINNED_SECRET_VERSION/,
            '- name: DATABASE_URL\n                  value: "postgresql://user:secretpass@10.0.0.1:5432/aixshop"'
          ),
        'utf8'
      );
      res = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(res.valid, false);
      assert.ok(res.errors.some((e) => e.includes('expected command ["npm"]')));
      assert.ok(res.errors.some((e) => e.includes('plaintext')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('positive (staging): fully resolved Staging configuration with immutable sha256 digest and numeric secret versions passes with zero placeholders', () => {
    const tmpDir = copyStagingCloudRunFixturesToTempDir();
    try {
      const digest = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const files = [
        'staging-service.yaml',
        'staging-migrate-job.yaml',
        'staging-status-job.yaml',
        'staging-retention-job.yaml',
      ];
      for (const file of files) {
        const p = path.join(tmpDir, 'deploy/cloudrun', file);
        let content = fs.readFileSync(p, 'utf8');
        content = content
          .replace(/# run\.googleapis\.com\/cloudsql-instances: STAGING_PROJECT_ID:asia-southeast1:STAGING_CLOUD_SQL_INSTANCE/g, 'run.googleapis.com/cloudsql-instances: aixshop-staging-001:asia-southeast1:aixshop-staging-pg')
          .replace(/STAGING_PROJECT_ID/g, 'aixshop-staging-001')
          .replace(/STAGING_IMAGE_DIGEST/g, digest)
          .replace(/REPLACE_WITH_PINNED_SECRET_VERSION/g, '"2"')
          .replace(/REPLACE_WITH_STAGING_HTTPS_DOMAIN/g, 'staging.aixshop.example')
          .replace(/REPLACE_WITH_STRIPE_TEST_PRICE_STARTER/g, 'price_test_starter_01')
          .replace(/REPLACE_WITH_STRIPE_TEST_PRICE_GROWTH/g, 'price_test_growth_01')
          .replace(/REPLACE_WITH_STRIPE_TEST_PRICE_ENTERPRISE/g, 'price_test_enterprise_01')
          .replace(/REPLACE_WITH_STAGING_SMTP_HOST/g, 'smtp.resend.com')
          .replace(/REPLACE_WITH_STAGING_SENDER_DOMAIN/g, 'mail-staging.aixshop.example');
        fs.writeFileSync(p, content, 'utf8');
      }

      const result = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, true, `Expected resolved staging manifests to pass, errors: ${result.errors.join('; ')}`);
      assert.equal(result.errors.length, 0);
      assert.equal(result.warnings.length, 0);
      assert.equal(result.files.length, 4);
      assert.equal(result.templateStatus, 'TEMPLATE VALID');
      assert.equal(result.deploymentStatus, 'NO PLACEHOLDERS (VERIFY IN GCP)');
      assert.equal(result.deployable, true);
      assert.deepEqual(result.placeholders, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

